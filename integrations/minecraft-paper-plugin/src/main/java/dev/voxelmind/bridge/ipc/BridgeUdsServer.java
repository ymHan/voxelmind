package dev.voxelmind.bridge.ipc;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.PocWorldOperations;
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

    private final Path runtimeDir;
    private final Path socketPath;
    private final Path tokenPath;
    private final String bridgeToken;
    private final Logger logger;
    private final BridgeRequestDispatcher dispatcher;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicLong sessionEpochCounter = new AtomicLong(0);

    private ServerSocketChannel serverChannel;
    private Thread acceptThread;
    private ExecutorService workerPool;

    public interface BridgeRequestDispatcher {
        JsonObject handleHandshake(JsonObject payload, long sessionEpoch);

        JsonObject handleHealth(long sessionEpoch);

        JsonObject handleReadRegion(JsonObject payload);

        JsonObject handleApplyConditional(JsonObject payload);

        JsonObject handleCheckpointStatus();
    }

    public BridgeUdsServer(Path runtimeDir, Logger logger, BridgeRequestDispatcher dispatcher) throws IOException {
        this.runtimeDir = FilesystemSecurity.ensureSecureDirectory0700(runtimeDir);
        this.socketPath = this.runtimeDir.resolve(SOCKET_FILE_NAME);
        this.tokenPath = this.runtimeDir.resolve(TOKEN_FILE_NAME);
        FilesystemSecurity.validateSocketPathUtf8Length(this.socketPath);
        this.bridgeToken = FilesystemSecurity.generateBridgeTokenHex();
        this.logger = logger;
        this.dispatcher = dispatcher;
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
        boolean authenticated = false;
        long sessionEpoch = 0L;
        ByteBuffer readBuf = ByteBuffer.allocate(READ_CHUNK_BYTES);
        ByteArrayOutputStream frameBuf = new ByteArrayOutputStream(1024);

        try (SocketChannel ch = client) {
            while (running.get()) {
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
                        FrameOutcome outcome = processFrame(rawFrame, authenticated, sessionEpoch);
                        if (outcome.newlyAuthenticated()) {
                            authenticated = true;
                            sessionEpoch = outcome.sessionEpoch();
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
        }
    }

    private FrameOutcome processFrame(byte[] rawFrame, boolean authenticated, long sessionEpoch) {
        BridgeProtocol.ParseResult parsed = BridgeProtocol.parseRequestFrame(rawFrame);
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
        try {
            if ("bridge.handshake".equals(req.method())) {
                BridgeProtocol.validateAllowedKeys(
                        req.payload(), Set.of("token", "clientSessionId"), "bridge.handshake.payload");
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
                long nextEpoch = sessionEpochCounter.incrementAndGet();
                JsonObject value = dispatcher.handleHandshake(req.payload(), nextEpoch);
                return new FrameOutcome(
                        BridgeProtocol.encodeOkResponse(req.requestId(), value), true, nextEpoch, false);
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

            JsonObject value = switch (req.method()) {
                case "bridge.health" -> {
                    BridgeProtocol.validateAllowedKeys(req.payload(), Set.of(), "bridge.health.payload");
                    yield dispatcher.handleHealth(sessionEpoch);
                }
                case "poc.readRegion" -> {
                    BridgeProtocol.validateAllowedKeys(req.payload(), Set.of("region"), "poc.readRegion.payload");
                    yield dispatcher.handleReadRegion(req.payload());
                }
                case "poc.applyConditional" -> {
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
                    BridgeProtocol.validateAllowedKeys(req.payload(), Set.of(), "poc.checkpointStatus.payload");
                    yield dispatcher.handleCheckpointStatus();
                }
                default -> throw new PocWorldOperations.BridgeOpException(
                        "UNSUPPORTED", "Unsupported method: " + req.method());
            };
            return new FrameOutcome(
                    BridgeProtocol.encodeOkResponse(req.requestId(), value), false, sessionEpoch, false);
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

    private record FrameOutcome(
            String responseNdjson,
            boolean newlyAuthenticated,
            long sessionEpoch,
            boolean closeConnection) {}
}
