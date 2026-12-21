package dev.voxelmind.bridge.ipc;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.ledger.SessionFenceStore;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.ConditionalBlockWriter;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * Local AF_UNIX NDJSON server implementing ADR-0011 PoC 1.
 *
 * <p>Runs strictly on dedicated daemon accept/worker threads; NEVER performs socket I/O on the
 * Minecraft server primary thread.
 */
public final class BridgeUdsServer {

    public static final String SOCKET_FILE_NAME = "bridge.sock";
    public static final String TOKEN_FILE_NAME = "bridge.token";

    private static final int READ_CHUNK_BYTES = 8192;
    private static final int MAX_WORKERS = 4;

    public enum BridgeMode {
        POC_03,
        READ_ONLY,
        CONDITIONAL_WRITE,
        BRIDGE_V1
    }

    private final Path runtimeDir;
    private final Path socketPath;
    private final Path tokenPath;
    private final String bridgeToken;
    private final Logger logger;
    private final BridgeMode mode;
    private final Set<String> allowedMethods;
    private final BridgeRequestDispatcher dispatcher;
    private final SessionFenceStore sessionFenceStore;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicLong sessionEpochCounter = new AtomicLong(0);
    private final AtomicLong minAcceptedSessionEpoch = new AtomicLong(1);
    private final Set<SessionState> activeSessions = ConcurrentHashMap.newKeySet();

    private ServerSocketChannel serverChannel;
    private Thread acceptThread;
    private ExecutorService workerPool;

    public interface BridgeRequestDispatcher {
        JsonObject handleHandshake(JsonObject payload, long sessionEpoch);

        JsonObject handleHealth(long sessionEpoch);

        default JsonObject handleWorldReadRegion(JsonObject payload, long sessionEpoch) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "world.readRegion is not enabled in active bridge mode");
        }

        default JsonObject handleWorldApplyBlock(
                JsonObject payload,
                long sessionEpoch,
                ConditionalBlockWriter.SessionLivenessCheck sessionLiveness) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "world.applyBlock is not enabled in active bridge mode");
        }

        default JsonObject handleWorldResolveWrite(
                JsonObject payload, long sessionEpoch, Runnable closeOtherActiveSessions) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "world.resolveWrite is not enabled in active bridge mode");
        }

        default JsonObject handleWorldVerifyOwnership(JsonObject payload, long sessionEpoch) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "world.verifyOwnership is not enabled in active bridge mode");
        }

        default JsonObject handleReadRegion(JsonObject payload) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "poc.readRegion is not enabled in active bridge mode");
        }

        default JsonObject handleApplyConditional(JsonObject payload) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "poc.applyConditional is not enabled in active bridge mode");
        }

        default JsonObject handleCheckpointStatus() {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "poc.checkpointStatus is not enabled in active bridge mode");
        }
    }

    public BridgeUdsServer(Path runtimeDir, Logger logger, BridgeRequestDispatcher dispatcher) throws IOException {
        this(runtimeDir, logger, BridgeMode.POC_03, dispatcher, null);
    }

    public BridgeUdsServer(
            Path runtimeDir,
            Logger logger,
            BridgeMode mode,
            BridgeRequestDispatcher dispatcher) throws IOException {
        this(runtimeDir, logger, mode, dispatcher, null);
    }

    public BridgeUdsServer(
            Path runtimeDir,
            Logger logger,
            BridgeMode mode,
            BridgeRequestDispatcher dispatcher,
            SessionFenceStore sessionFenceStore) throws IOException {
        this.runtimeDir = FilesystemSecurity.ensureSecureDirectory0700(runtimeDir);
        this.socketPath = this.runtimeDir.resolve(SOCKET_FILE_NAME);
        this.tokenPath = this.runtimeDir.resolve(TOKEN_FILE_NAME);
        FilesystemSecurity.validateSocketPathUtf8Length(this.socketPath);
        this.bridgeToken = FilesystemSecurity.generateBridgeTokenHex();
        this.logger = logger;
        this.mode = mode;
        this.allowedMethods = switch (mode) {
            case READ_ONLY -> BridgeProtocol.READ_ONLY_METHODS;
            case CONDITIONAL_WRITE -> BridgeProtocol.CONDITIONAL_WRITE_METHODS;
            case BRIDGE_V1 -> BridgeProtocol.BRIDGE_V1_METHODS;
            case POC_03 -> BridgeProtocol.POC_03_METHODS;
        };
        this.dispatcher = dispatcher;
        this.sessionFenceStore = sessionFenceStore;
    }

    public Path getSocketPath() {
        return this.socketPath;
    }

    public Path getTokenPath() {
        return this.tokenPath;
    }

    public void start() throws IOException {
        if (!running.compareAndSet(false, true)) {
            return;
        }

        // Remove stale socket file left after an unclean shutdown (never follow symlinks!)
        if (Files.exists(socketPath, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(socketPath) || Files.isDirectory(socketPath, LinkOption.NOFOLLOW_LINKS)) {
                running.set(false);
                throw new IOException("Refusing to remove non-socket entry at " + socketPath);
            }
            Files.delete(socketPath);
        }

        // Write freshly rotated 32-byte CSPRNG bridge.token with 0600 permissions (never log token value!)
        FilesystemSecurity.writeFileAtomic0600(
                tokenPath, (bridgeToken + "\n").getBytes(StandardCharsets.UTF_8));

        UnixDomainSocketAddress address = UnixDomainSocketAddress.of(socketPath);
        this.serverChannel = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
        this.serverChannel.bind(address);
        Files.setPosixFilePermissions(socketPath, FilesystemSecurity.FILE_MODE_0600);
        FilesystemSecurity.fsyncDirectory(runtimeDir);

        AtomicLong workerIdx = new AtomicLong(0);
        this.workerPool = Executors.newFixedThreadPool(MAX_WORKERS, r -> {
            Thread t = new Thread(r, "VoxelMind-UDS-Worker-" + workerIdx.incrementAndGet());
            t.setDaemon(true);
            return t;
        });

        this.acceptThread = new Thread(this::acceptLoop, "VoxelMind-UDS-Accept");
        this.acceptThread.setDaemon(true);
        this.acceptThread.start();

        logger.info(
                "[VoxelMindBridge] UDS_STARTED socket="
                        + socketPath
                        + " tokenFile="
                        + tokenPath
                        + " protocol="
                        + BridgeProtocol.PROTOCOL_VERSION
                        + " maxBytes="
                        + BridgeProtocol.MAX_MESSAGE_BYTES);
    }

    public void stop() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        // Immediately invalidate all active sessions so queued main-thread tasks abort before mutating
        for (SessionState session : activeSessions) {
            session.invalidate();
        }
        activeSessions.clear();
        if (serverChannel != null) {
            try {
                serverChannel.close();
            } catch (IOException ex) {
                logger.log(Level.WARNING, "[VoxelMindBridge] Error closing UDS ServerSocketChannel", ex);
            }
        }
        if (acceptThread != null) {
            acceptThread.interrupt();
            try {
                acceptThread.join(2000);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }
        if (workerPool != null) {
            workerPool.shutdownNow();
            try {
                workerPool.awaitTermination(3, TimeUnit.SECONDS);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }
        try {
            if (Files.exists(socketPath, LinkOption.NOFOLLOW_LINKS) && !Files.isSymbolicLink(socketPath)) {
                Files.deleteIfExists(socketPath);
            }
            if (Files.exists(tokenPath, LinkOption.NOFOLLOW_LINKS) && !Files.isSymbolicLink(tokenPath)) {
                Files.deleteIfExists(tokenPath);
            }
        } catch (IOException ex) {
            logger.log(Level.WARNING, "[VoxelMindBridge] Failed cleaning UDS socket/token on stop", ex);
        }
        logger.info("[VoxelMindBridge] UDS_STOPPED socketCleaned=true tokenCleaned=true");
    }

    private void acceptLoop() {
        while (running.get()) {
            try {
                SocketChannel client = serverChannel.accept();
                if (!running.get()) {
                    client.close();
                    break;
                }
                workerPool.execute(() -> handleClient(client));
            } catch (IOException ex) {
                if (running.get()) {
                    logger.log(Level.WARNING, "[VoxelMindBridge] UDS accept error", ex);
                }
            }
        }
    }

    private void handleClient(SocketChannel client) {
        SessionState session = new SessionState(client);
        activeSessions.add(session);
        ByteBuffer readBuf = ByteBuffer.allocate(READ_CHUNK_BYTES);
        ByteArrayOutputStream frameBuf = new ByteArrayOutputStream(1024);

        try (SocketChannel ch = client) {
            while (running.get() && session.active.get()) {
                readBuf.clear();
                int n = ch.read(readBuf);
                if (n < 0) {
                    break;
                }
                if (n == 0) {
                    continue;
                }
                readBuf.flip();
                while (readBuf.hasRemaining()) {
                    byte b = readBuf.get();
                    if (b == '\n') {
                        byte[] rawFrame = frameBuf.toByteArray();
                        frameBuf.reset();
                        // Strip trailing \r if CRLF
                        if (rawFrame.length > 0 && rawFrame[rawFrame.length - 1] == '\r') {
                            byte[] trimmed = new byte[rawFrame.length - 1];
                            System.arraycopy(rawFrame, 0, trimmed, 0, trimmed.length);
                            rawFrame = trimmed;
                        }
                        FrameOutcome outcome = processFrame(rawFrame, session);
                        if (outcome.newlyAuthenticated()) {
                            session.markAuthenticated(outcome.sessionEpoch());
                        }
                        writeAll(ch, outcome.responseNdjson());
                        if (outcome.closeConnection()) {
                            return;
                        }
                    } else {
                        if (frameBuf.size() >= BridgeProtocol.MAX_MESSAGE_BYTES) {
                            // Never buffer unbounded oversized frames; send LIMIT_EXCEEDED and close immediately!
                            String errResp = BridgeProtocol.encodeErrorResponse(
                                    null,
                                    "LIMIT_EXCEEDED",
                                    "Frame exceeded maximum size of " + BridgeProtocol.MAX_MESSAGE_BYTES + " bytes",
                                    false);
                            writeAll(ch, errResp);
                            return;
                        }
                        frameBuf.write(b);
                    }
                }
            }
            if (frameBuf.size() > 0 && running.get()) {
                // Truncated NDJSON frame without trailing newline at EOF
                String errResp = BridgeProtocol.encodeErrorResponse(
                        null, "INVALID_INPUT", "Truncated NDJSON frame without newline delimiter", false);
                try {
                    writeAll(ch, errResp);
                } catch (IOException ignored) {
                    // Client already closed write half / socket
                }
            }
        } catch (IOException ignored) {
            // Normal client disconnect or server shutdown
        } finally {
            session.invalidate();
            activeSessions.remove(session);
        }
    }

    private FrameOutcome processFrame(byte[] rawFrame, SessionState session) {
        boolean authenticated = session.authenticated;
        long sessionEpoch = session.sessionEpoch;
        BridgeProtocol.ParseResult parsed = BridgeProtocol.parseRequestFrame(rawFrame, allowedMethods);
        if (!parsed.ok()) {
            boolean closeOnLimit = "LIMIT_EXCEEDED".equals(parsed.errorCode());
            return new FrameOutcome(
                    BridgeProtocol.encodeErrorResponse(
                            parsed.requestId(), parsed.errorCode(), parsed.errorMessage(), false),
                    false,
                    sessionEpoch,
                    closeOnLimit);
        }

        BridgeProtocol.BridgeRequest req = parsed.request();
        boolean productMode = mode == BridgeMode.READ_ONLY
                || mode == BridgeMode.CONDITIONAL_WRITE
                || mode == BridgeMode.BRIDGE_V1;
        try {
            if ("bridge.handshake".equals(req.method())) {
                if (authenticated && productMode) {
                    return new FrameOutcome(
                            BridgeProtocol.encodeErrorResponse(
                                    req.requestId(),
                                    "FORBIDDEN",
                                    "Re-handshake on an already authenticated session is forbidden",
                                    false),
                            false,
                            sessionEpoch,
                            true);
                }

                if (productMode) {
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(),
                            Set.of("token", "clientSessionId", "expectedCanonicalWorldId"),
                            "bridge.handshake.payload");
                    BridgeProtocol.requireNonEmptyString(req.payload(), "expectedCanonicalWorldId");
                } else {
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(), Set.of("token", "clientSessionId"), "bridge.handshake.payload");
                }

                String providedToken = BridgeProtocol.requireNonEmptyString(req.payload(), "token");
                BridgeProtocol.requireNonEmptyString(req.payload(), "clientSessionId");
                if (!FilesystemSecurity.constantTimeEquals(bridgeToken, providedToken)) {
                    return new FrameOutcome(
                            BridgeProtocol.encodeErrorResponse(
                                    req.requestId(), "FORBIDDEN", "Invalid bridge authentication token", false),
                            false,
                            sessionEpoch,
                            true);
                }
                long nextEpoch;
                if (sessionFenceStore != null) {
                    if (sessionFenceStore.isCorrupted()) {
                        return new FrameOutcome(
                                BridgeProtocol.encodeErrorResponse(
                                        req.requestId(),
                                        "JOURNAL_ERROR",
                                        "SessionFenceStore is corrupted; refusing new sessions",
                                        false),
                                false,
                                sessionEpoch,
                                true);
                    }
                    try {
                        nextEpoch = sessionFenceStore.allocateNextSessionEpoch();
                    } catch (IOException ex) {
                        return new FrameOutcome(
                                BridgeProtocol.encodeErrorResponse(
                                        req.requestId(),
                                        "JOURNAL_ERROR",
                                        "Failed persisting monotonic sessionEpoch",
                                        false),
                                false,
                                sessionEpoch,
                                true);
                    }
                } else {
                    nextEpoch = sessionEpochCounter.incrementAndGet();
                }
                JsonObject value;
                try {
                    value = dispatcher.handleHandshake(req.payload(), nextEpoch);
                } catch (PocWorldOperations.BridgeOpException ex) {
                    boolean close = "FORBIDDEN".equals(ex.getErrorCode());
                    return new FrameOutcome(
                            BridgeProtocol.encodeErrorResponse(
                                    req.requestId(), ex.getErrorCode(), ex.getMessage(), false),
                            false,
                            sessionEpoch,
                            close);
                }
                return new FrameOutcome(
                        BridgeProtocol.encodeOkResponseOrLimitExceeded(req.requestId(), value),
                        true,
                        nextEpoch,
                        false);
            }

            if (!authenticated) {
                return new FrameOutcome(
                        BridgeProtocol.encodeErrorResponse(
                                req.requestId(),
                                "FORBIDDEN",
                                "Authentication via bridge.handshake is required before calling " + req.method(),
                                false),
                        false,
                        sessionEpoch,
                        true);
            }

            if (!isSessionEpochCurrentlyAccepted(sessionEpoch)) {
                return new FrameOutcome(
                        BridgeProtocol.encodeErrorResponse(
                                req.requestId(),
                                "FORBIDDEN",
                                "Bridge session epoch has expired or been fenced",
                                false),
                        false,
                        sessionEpoch,
                        true);
            }

            JsonObject value = switch (req.method()) {
                case "bridge.health" -> {
                    if (productMode) {
                        BridgeProtocol.validateAllowedKeys(
                                req.payload(), Set.of("sessionEpoch"), "bridge.health.payload");
                        long providedEpoch = BridgeProtocol.requireExactLong(req.payload(), "sessionEpoch");
                        if (providedEpoch <= 0
                                || providedEpoch != sessionEpoch
                                || !isSessionEpochCurrentlyAccepted(providedEpoch)) {
                            throw new PocWorldOperations.BridgeOpException(
                                    "FORBIDDEN", "Invalid, fenced, or mismatched sessionEpoch for active bridge session");
                        }
                    } else {
                        BridgeProtocol.validateAllowedKeys(req.payload(), Set.of(), "bridge.health.payload");
                    }
                    yield dispatcher.handleHealth(sessionEpoch);
                }
                case "world.readRegion" -> {
                    if (!productMode) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "world.readRegion is only available in product bridge modes");
                    }
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(),
                            Set.of("worldUid", "region", "observationId", "startedAt", "sessionEpoch"),
                            "world.readRegion.payload");
                    if (req.payload().has("sessionEpoch")) {
                        long providedEpoch = BridgeProtocol.requireExactLong(req.payload(), "sessionEpoch");
                        if (providedEpoch <= 0
                                || providedEpoch != sessionEpoch
                                || !isSessionEpochCurrentlyAccepted(providedEpoch)) {
                            throw new PocWorldOperations.BridgeOpException(
                                    "FORBIDDEN", "Invalid, fenced, or mismatched sessionEpoch for active bridge session");
                        }
                    }
                    yield dispatcher.handleWorldReadRegion(req.payload(), sessionEpoch);
                }
                case "world.applyBlock" -> {
                    if (mode != BridgeMode.CONDITIONAL_WRITE && mode != BridgeMode.BRIDGE_V1) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "world.applyBlock is forbidden in active bridge mode");
                    }
                    Set<String> allowedApplyKeys = mode == BridgeMode.BRIDGE_V1
                            ? Set.of(
                                    "serverInstanceId",
                                    "canonicalWorldId",
                                    "worldUid",
                                    "dimensionKey",
                                    "sessionEpoch",
                                    "authorizedPlanId",
                                    "writeApprovalToken",
                                    "taskId",
                                    "executionId",
                                    "operationId",
                                    "position",
                                    "before",
                                    "after",
                                    "blockState",
                                    "recoveryGuard")
                            : Set.of(
                                    "serverInstanceId",
                                    "canonicalWorldId",
                                    "worldUid",
                                    "dimensionKey",
                                    "sessionEpoch",
                                    "authorizedPlanId",
                                    "writeApprovalToken",
                                    "taskId",
                                    "executionId",
                                    "operationId",
                                    "position",
                                    "before",
                                    "after",
                                    "blockState");
                    BridgeProtocol.validateAllowedKeys(req.payload(), allowedApplyKeys, "world.applyBlock.payload");
                    long providedEpoch = BridgeProtocol.requireExactLong(req.payload(), "sessionEpoch");
                    if (providedEpoch <= 0
                            || providedEpoch != sessionEpoch
                            || !isSessionEpochCurrentlyAccepted(providedEpoch)) {
                        throw new PocWorldOperations.BridgeOpException(
                                "FORBIDDEN", "Invalid, stale, fenced, or mismatched sessionEpoch for world.applyBlock");
                    }
                    ConditionalBlockWriter.SessionLivenessCheck liveness = requestedEpoch ->
                            running.get()
                                    && session.active.get()
                                    && requestedEpoch == session.sessionEpoch
                                    && isSessionEpochCurrentlyAccepted(requestedEpoch);
                    yield dispatcher.handleWorldApplyBlock(req.payload(), sessionEpoch, liveness);
                }
                case "world.resolveWrite" -> {
                    if (mode != BridgeMode.BRIDGE_V1) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "world.resolveWrite is only enabled in bridge-v1 mode");
                    }
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(),
                            Set.of(
                                    "worldUid",
                                    "canonicalWorldId",
                                    "operationId",
                                    "fencePriorSessions",
                                    "sessionEpoch"),
                            "world.resolveWrite.payload");
                    if (req.payload().has("sessionEpoch")) {
                        long providedEpoch = BridgeProtocol.requireExactLong(req.payload(), "sessionEpoch");
                        if (providedEpoch <= 0
                                || providedEpoch != sessionEpoch
                                || !isSessionEpochCurrentlyAccepted(providedEpoch)) {
                            throw new PocWorldOperations.BridgeOpException(
                                    "FORBIDDEN", "Invalid or fenced sessionEpoch for world.resolveWrite");
                        }
                    }
                    Runnable closeOthers = () -> closeOtherActiveSessions(session);
                    yield dispatcher.handleWorldResolveWrite(req.payload(), sessionEpoch, closeOthers);
                }
                case "world.verifyOwnership" -> {
                    if (mode != BridgeMode.BRIDGE_V1) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "world.verifyOwnership is only enabled in bridge-v1 mode");
                    }
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(),
                            Set.of(
                                    "serverInstanceId",
                                    "canonicalWorldId",
                                    "worldUid",
                                    "dimensionKey",
                                    "sessionEpoch",
                                    "sourceTaskId",
                                    "sourceOperationId",
                                    "position",
                                    "block",
                                    "ownershipEvidence"),
                            "world.verifyOwnership.payload");
                    long providedEpoch = BridgeProtocol.requireExactLong(req.payload(), "sessionEpoch");
                    if (providedEpoch <= 0
                            || providedEpoch != sessionEpoch
                            || !isSessionEpochCurrentlyAccepted(providedEpoch)) {
                        throw new PocWorldOperations.BridgeOpException(
                                "FORBIDDEN", "Invalid or fenced sessionEpoch for world.verifyOwnership");
                    }
                    yield dispatcher.handleWorldVerifyOwnership(req.payload(), sessionEpoch);
                }
                case "poc.readRegion" -> {
                    if (mode != BridgeMode.POC_03) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "poc.readRegion is forbidden outside poc-03 mode");
                    }
                    BridgeProtocol.validateAllowedKeys(req.payload(), Set.of("region"), "poc.readRegion.payload");
                    yield dispatcher.handleReadRegion(req.payload());
                }
                case "poc.applyConditional" -> {
                    if (mode != BridgeMode.POC_03) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "poc.applyConditional is forbidden outside poc-03 mode");
                    }
                    BridgeProtocol.validateAllowedKeys(
                            req.payload(),
                            Set.of(
                                    "operationId",
                                    "pocPlanId",
                                    "pocApprovalToken",
                                    "position",
                                    "before",
                                    "after",
                                    "applyPhysics"),
                            "poc.applyConditional.payload");
                    yield dispatcher.handleApplyConditional(req.payload());
                }
                case "poc.checkpointStatus" -> {
                    if (mode != BridgeMode.POC_03) {
                        throw new PocWorldOperations.BridgeOpException(
                                "UNSUPPORTED", "poc.checkpointStatus is forbidden outside poc-03 mode");
                    }
                    BridgeProtocol.validateAllowedKeys(req.payload(), Set.of(), "poc.checkpointStatus.payload");
                    yield dispatcher.handleCheckpointStatus();
                }
                default -> throw new PocWorldOperations.BridgeOpException(
                        "UNSUPPORTED", "Unsupported method: " + req.method());
            };
            return new FrameOutcome(
                    BridgeProtocol.encodeOkResponseOrLimitExceeded(req.requestId(), value),
                    false,
                    sessionEpoch,
                    false);
        } catch (PocWorldOperations.BridgeOpException ex) {
            return new FrameOutcome(
                    BridgeProtocol.encodeErrorResponse(req.requestId(), ex.getErrorCode(), ex.getMessage(), false),
                    false,
                    sessionEpoch,
                    false);
        } catch (IllegalArgumentException ex) {
            return new FrameOutcome(
                    BridgeProtocol.encodeErrorResponse(req.requestId(), "INVALID_INPUT", ex.getMessage(), false),
                    false,
                    sessionEpoch,
                    false);
        } catch (Exception ex) {
            logger.log(Level.WARNING, "[VoxelMindBridge] Unexpected IPC handler failure", ex);
            return new FrameOutcome(
                    BridgeProtocol.encodeErrorResponse(
                            req.requestId(), "INTERNAL_ERROR", "Internal bridge handler error", false),
                    false,
                    sessionEpoch,
                    false);
        }
    }

    private static void writeAll(SocketChannel channel, String ndjson) throws IOException {
        ByteBuffer out = ByteBuffer.wrap(ndjson.getBytes(StandardCharsets.UTF_8));
        while (out.hasRemaining()) {
            channel.write(out);
        }
    }

    public static JsonObject buildConservativeProductCapabilitiesJson() {
        JsonObject caps = new JsonObject();
        // Product WorldPort adapter & full ledger/closure/ownership are NOT yet implemented in Stage 03 PoC
        caps.addProperty("conditionalWrite", false);
        caps.addProperty("exclusiveEditing", false);
        caps.addProperty("placementWithoutSupport", false);
        JsonArray readable = new JsonArray();
        readable.add("minecraft:air");
        readable.add("minecraft:stone");
        readable.add("minecraft:oak_planks");
        caps.add("readableBlocks", readable);
        caps.add("writableBlocks", new JsonArray());
        return caps;
    }

    public static JsonObject buildReadOnlyHandshakeValue(
            WorldIdentityService.WorldIdentity worldId,
            long sessionEpoch,
            long currentCausalSeq) {
        JsonObject value = new JsonObject();
        value.addProperty("protocolVersion", BridgeProtocol.PROTOCOL_VERSION);
        value.addProperty("mode", "read-only");
        value.addProperty("pocMode", false);
        value.addProperty("serverInstanceId", worldId.serverInstanceId());
        value.addProperty("worldUid", worldId.worldUid());
        value.addProperty("dimensionKey", worldId.dimensionKey());
        value.addProperty("canonicalWorldId", worldId.canonicalWorldId());
        value.addProperty("worldName", worldId.worldName());
        value.addProperty("sessionEpoch", sessionEpoch);
        value.add("capabilities", buildConservativeProductCapabilitiesJson());
        value.addProperty("exclusiveEditingStatus", "READ_ONLY_MODE");
        value.addProperty("minY", worldId.minY());
        value.addProperty("maxY", worldId.maxY());
        value.addProperty("causalSeq", currentCausalSeq);
        return value;
    }

    public static JsonObject buildConditionalWriteCapabilitiesJson(boolean exclusiveIntact) {
        JsonObject caps = new JsonObject();
        caps.addProperty("conditionalWrite", exclusiveIntact);
        caps.addProperty("exclusiveEditing", exclusiveIntact);
        caps.addProperty("placementWithoutSupport", exclusiveIntact);
        JsonArray readable = new JsonArray();
        readable.add("minecraft:air");
        readable.add("minecraft:stone");
        readable.add("minecraft:oak_planks");
        caps.add("readableBlocks", readable);
        JsonArray writable = new JsonArray();
        if (exclusiveIntact) {
            writable.add("minecraft:stone");
            writable.add("minecraft:oak_planks");
        }
        caps.add("writableBlocks", writable);
        // Honest Stage 05 boundary: Stage 06 durable ledger, closure evidence & ownership are NOT ready yet
        caps.addProperty("productWriteReady", false);
        caps.addProperty("stage06DurableLedgerReady", false);
        caps.addProperty("stage06ClosureEvidenceReady", false);
        caps.addProperty("stage06OwnershipLedgerReady", false);
        return caps;
    }

    public static JsonObject buildConditionalWriteHandshakeValue(
            WorldIdentityService.WorldIdentity worldId,
            long sessionEpoch,
            long currentCausalSeq,
            ExclusiveEditingGuard guard,
            ShutdownCheckpointManager.ContinuityReport continuity) {
        boolean exclusiveIntact = guard.isExclusiveEditingIntact();
        JsonObject value = new JsonObject();
        value.addProperty("protocolVersion", BridgeProtocol.PROTOCOL_VERSION);
        value.addProperty("mode", "conditional-write");
        value.addProperty("pocMode", false);
        value.addProperty("serverInstanceId", worldId.serverInstanceId());
        value.addProperty("worldUid", worldId.worldUid());
        value.addProperty("dimensionKey", worldId.dimensionKey());
        value.addProperty("canonicalWorldId", worldId.canonicalWorldId());
        value.addProperty("worldName", worldId.worldName());
        value.addProperty("sessionEpoch", sessionEpoch);
        value.add("capabilities", buildConditionalWriteCapabilitiesJson(exclusiveIntact));
        value.addProperty("exclusiveEditingStatus", guard.getStatusLabel());
        value.add("exclusiveGuardStatus", guard.toStatusJson());
        value.add("checkpointStatus", continuity.toJson());
        value.addProperty("minY", worldId.minY());
        value.addProperty("maxY", worldId.maxY());
        value.addProperty("causalSeq", currentCausalSeq);
        return value;
    }

    public static JsonObject buildHandshakeValue(
            String serverInstanceId,
            PocWorldOperations.WorldIdentitySnapshot worldId,
            String canonicalWorldId,
            long sessionEpoch,
            ShutdownCheckpointManager.ContinuityReport continuity) {
        JsonObject value = new JsonObject();
        value.addProperty("protocolVersion", BridgeProtocol.PROTOCOL_VERSION);
        value.addProperty("pocMode", true);
        value.addProperty("serverInstanceId", serverInstanceId);
        value.addProperty("worldUid", worldId.worldUid());
        value.addProperty("dimensionKey", worldId.dimensionKey());
        value.addProperty("canonicalWorldId", canonicalWorldId);
        value.addProperty("sessionEpoch", sessionEpoch);
        value.add("capabilities", buildConservativeProductCapabilitiesJson());
        value.addProperty(
                "exclusiveEditingStatus",
                continuity.exclusiveContinuityIntact() ? "INTACT" : "BROKEN");
        value.addProperty("minY", worldId.minY());
        value.addProperty("maxY", worldId.maxY());
        value.add("checkpointStatus", continuity.toJson());
        return value;
    }

    private boolean isSessionEpochCurrentlyAccepted(long epoch) {
        if (sessionFenceStore != null) {
            return sessionFenceStore.isEpochAccepted(epoch);
        }
        return epoch >= minAcceptedSessionEpoch.get() && epoch > 0L;
    }

    private void closeOtherActiveSessions(SessionState caller) {
        for (SessionState other : activeSessions) {
            if (other != caller) {
                other.invalidateAndClose();
            }
        }
    }

    public static JsonObject buildBridgeV1CapabilitiesJson(boolean exclusiveIntact, boolean ledgersHealthy) {
        boolean writable = exclusiveIntact && ledgersHealthy;
        JsonObject caps = new JsonObject();
        caps.addProperty("conditionalWrite", writable);
        caps.addProperty("exclusiveEditing", exclusiveIntact);
        caps.addProperty("placementWithoutSupport", writable);
        JsonArray readable = new JsonArray();
        readable.add("minecraft:air");
        readable.add("minecraft:stone");
        readable.add("minecraft:oak_planks");
        caps.add("readableBlocks", readable);
        JsonArray writableBlocks = new JsonArray();
        if (writable) {
            writableBlocks.add("minecraft:stone");
            writableBlocks.add("minecraft:oak_planks");
        }
        caps.add("writableBlocks", writableBlocks);
        // Honest Stage 06 status: server-side durable ledger/closure/ownership ready,
        // while Stage 07 WorldPort adapter & Stage 08 CLI approval/journal assembly are STILL required!
        caps.addProperty("stage06DurableLedgerReady", ledgersHealthy);
        caps.addProperty("stage06ClosureEvidenceReady", ledgersHealthy);
        caps.addProperty("stage06OwnershipLedgerReady", ledgersHealthy);
        caps.addProperty("stage07WorldPortAdapterReady", false);
        caps.addProperty("stage08CliIntegrationReady", false);
        caps.addProperty("productWriteReady", false);
        return caps;
    }

    public static JsonObject buildBridgeV1HandshakeValue(
            WorldIdentityService.WorldIdentity worldId,
            long sessionEpoch,
            long minAcceptedSessionEpoch,
            long currentCausalSeq,
            ExclusiveEditingGuard guard,
            ShutdownCheckpointManager.ContinuityReport continuity,
            boolean ledgersHealthy) {
        JsonObject value = new JsonObject();
        value.addProperty("protocolVersion", BridgeProtocol.PROTOCOL_VERSION);
        value.addProperty("mode", "bridge-v1");
        value.addProperty("pocMode", false);
        value.addProperty("serverInstanceId", worldId.serverInstanceId());
        value.addProperty("worldUid", worldId.worldUid());
        value.addProperty("dimensionKey", worldId.dimensionKey());
        value.addProperty("canonicalWorldId", worldId.canonicalWorldId());
        value.addProperty("worldName", worldId.worldName());
        value.addProperty("sessionEpoch", sessionEpoch);
        value.addProperty("minAcceptedSessionEpoch", minAcceptedSessionEpoch);
        value.add("capabilities", buildBridgeV1CapabilitiesJson(guard.isExclusiveEditingIntact(), ledgersHealthy));
        value.addProperty("exclusiveEditingStatus", guard.getStatusLabel());
        value.add("exclusiveGuardStatus", guard.toStatusJson());
        value.add("checkpointStatus", continuity.toJson());
        value.addProperty("ledgersHealthy", ledgersHealthy);
        value.addProperty("minY", worldId.minY());
        value.addProperty("maxY", worldId.maxY());
        value.addProperty("causalSeq", currentCausalSeq);
        return value;
    }

    private static final class SessionState {
        final SocketChannel channel;
        final AtomicBoolean active = new AtomicBoolean(true);
        volatile boolean authenticated = false;
        volatile long sessionEpoch = 0L;

        SessionState(SocketChannel channel) {
            this.channel = channel;
        }

        void markAuthenticated(long epoch) {
            this.sessionEpoch = epoch;
            this.authenticated = true;
        }

        void invalidate() {
            this.active.set(false);
        }

        void invalidateAndClose() {
            this.active.set(false);
            if (channel != null) {
                try {
                    channel.close();
                } catch (IOException ignored) {
                    // already closed
                }
            }
        }
    }

    private record FrameOutcome(
            String responseNdjson,
            boolean newlyAuthenticated,
            long sessionEpoch,
            boolean closeConnection) {}
}
