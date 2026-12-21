package dev.voxelmind.bridge.world;

import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import java.io.IOException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.plugin.Plugin;

/**
 * Product conditional block writer implementing M3 Stage 05 ({@code world.applyBlock}).
 *
 * <p>Executes the entire 11-step conditional check-and-mutate sequence inside a single Paper
 * primary-thread callback with zero asynchronous gap, zero disk I/O, and zero socket I/O on the
 * primary thread:
 * <ol>
 *   <li>Live server/world identity verification
 *   <li>Active session &amp; {@code sessionEpoch} verification (prevents stale/cancelled queued runs)
 *   <li>Coordinate, world-height, and server-authorized plan bounds validation
 *   <li>Chunk readiness verification with {@code generate = false}
 *   <li>{@link ExclusiveEditingGuard} live integrity check
 *   <li>Current block observation
 *   <li>{@code before} value comparison (mismatch -> {@code NOT_APPLIED}/{@code WORLD_CONFLICT}, 0 writes)
 *   <li>Allowed block policy verification
 *   <li>Scoped {@code Block#setType(material, true)} mutation (ADR-0009 inert solid default)
 *   <li>Immediate post-write block verification
 *   <li>Monotonic linearized {@code causalSeq} allocation and result construction
 * </ol>
 *
 * <p>Note: Per M3 plan, in-session {@code operationId} idempotency/conflict detection is enforced
 * in memory here; durable {@code bridge-ledger.log}, cross-restart closure evidence, session epoch
 * fencing tombstones, and {@code OwnershipLedger}/{@code RecoveryGuard} remain M3 Stage 06 scope.
 */
public final class ConditionalBlockWriter {

    private static final long MAIN_THREAD_TIMEOUT_MS = 8_000L;

    private final Plugin plugin;
    private final WorldIdentityService identityService;
    private final EvidenceSigner evidenceSigner;
    private final ExclusiveEditingGuard exclusiveGuard;
    private final String authorizedPlanId;
    private final String writeApprovalToken;
    private final List<PocWorldOperations.RegionBounds> authorizedWriteBounds;

    // Accessed strictly on the Paper primary server thread (or single-threaded test runner)
    private final Map<String, RecordedSessionOperation> sessionOperations = new HashMap<>();
    private final AtomicLong appliedMutationCount = new AtomicLong(0);

    public ConditionalBlockWriter(
            Plugin plugin,
            WorldIdentityService identityService,
            EvidenceSigner evidenceSigner,
            ExclusiveEditingGuard exclusiveGuard,
            String authorizedPlanId,
            String writeApprovalToken,
            List<PocWorldOperations.RegionBounds> authorizedWriteBounds) {
        this.plugin = Objects.requireNonNull(plugin, "plugin must not be null");
        this.identityService = Objects.requireNonNull(identityService, "identityService must not be null");
        this.evidenceSigner = Objects.requireNonNull(evidenceSigner, "evidenceSigner must not be null");
        this.exclusiveGuard = Objects.requireNonNull(exclusiveGuard, "exclusiveGuard must not be null");
        RegionReader.validateNonEmptyId(authorizedPlanId, "authorizedPlanId");
        RegionReader.validateNonEmptyId(writeApprovalToken, "writeApprovalToken");
        if (authorizedWriteBounds == null || authorizedWriteBounds.isEmpty()) {
            throw new IllegalArgumentException("authorizedWriteBounds must be non-empty");
        }
        this.authorizedPlanId = authorizedPlanId;
        this.writeApprovalToken = writeApprovalToken;
        this.authorizedWriteBounds = List.copyOf(authorizedWriteBounds);
    }

    private ConditionalBlockWriter(
            EvidenceSigner evidenceSigner,
            ExclusiveEditingGuard exclusiveGuard,
            String authorizedPlanId,
            String writeApprovalToken,
            List<PocWorldOperations.RegionBounds> authorizedWriteBounds) {
        this.plugin = null;
        this.identityService = null;
        this.evidenceSigner = Objects.requireNonNull(evidenceSigner, "evidenceSigner must not be null");
        this.exclusiveGuard = Objects.requireNonNull(exclusiveGuard, "exclusiveGuard must not be null");
        RegionReader.validateNonEmptyId(authorizedPlanId, "authorizedPlanId");
        RegionReader.validateNonEmptyId(writeApprovalToken, "writeApprovalToken");
        if (authorizedWriteBounds == null || authorizedWriteBounds.isEmpty()) {
            throw new IllegalArgumentException("authorizedWriteBounds must be non-empty");
        }
        this.authorizedPlanId = authorizedPlanId;
        this.writeApprovalToken = writeApprovalToken;
        this.authorizedWriteBounds = List.copyOf(authorizedWriteBounds);
    }

    /**
     * Pure Bukkit-free factory for JUnit testing of {@link #executeAtomicOnPrimaryThread}.
     */
    public static ConditionalBlockWriter forUnitTests(
            EvidenceSigner evidenceSigner,
            ExclusiveEditingGuard exclusiveGuard,
            String authorizedPlanId,
            String writeApprovalToken,
            List<PocWorldOperations.RegionBounds> authorizedWriteBounds) {
        return new ConditionalBlockWriter(
                evidenceSigner, exclusiveGuard, authorizedPlanId, writeApprovalToken, authorizedWriteBounds);
    }

    public long getAppliedMutationCount() {
        return appliedMutationCount.get();
    }

    public List<PocWorldOperations.RegionBounds> getAuthorizedWriteBounds() {
        return authorizedWriteBounds;
    }

    /**
     * Entry point called from a UDS worker thread. Pre-validates request inputs off the main thread,
     * submits the atomic 11-step callback to the Paper primary thread, and durably persists
     * {@code causalSeq} off the primary thread before returning.
     */
    public BlockMutationResult applyBlockFromWorker(
            ApplyBlockRequest request, SessionLivenessCheck sessionLiveness) {
        assertNotMainThread();
        Objects.requireNonNull(request, "ApplyBlockRequest must not be null");
        Objects.requireNonNull(sessionLiveness, "SessionLivenessCheck must not be null");

        if (!sessionLiveness.isSessionActive(request.sessionEpoch())) {
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED", "Session is no longer active before main-thread scheduling (NOT_ISSUED)");
        }

        BlockMutationValidator.validateApprovalBinding(
                authorizedPlanId,
                writeApprovalToken,
                request.authorizedPlanId(),
                request.writeApprovalToken());
        BlockMutationValidator.validateBuildPolicy(
                request.before(), request.after(), request.blockStateProperties());
        BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                request.x(), request.y(), request.z(), authorizedWriteBounds);

        // Quick pre-check against bound world metadata before hitting the primary thread
        RegionReader.validateNonEmptyId(request.serverInstanceId(), "serverInstanceId");
        RegionReader.validateNonEmptyId(request.canonicalWorldId(), "canonicalWorldId");
        RegionReader.validateNonEmptyId(request.worldUid(), "worldUid");
        RegionReader.validateNonEmptyId(request.dimensionKey(), "dimensionKey");
        RegionReader.validateNonEmptyId(request.taskId(), "taskId");
        RegionReader.validateNonEmptyId(request.executionId(), "executionId");
        RegionReader.validateNonEmptyId(request.operationId(), "operationId");
        WorldIdentityService.verifyExpectedCanonicalWorldId(
                request.canonicalWorldId(), identityService.getBoundCanonicalWorldId());
        WorldIdentityService.verifyRequestedWorldUid(
                request.worldUid(), identityService.getBoundWorldUid());

        long enqueueNanos = System.nanoTime();
        BlockMutationResult result = callMainThread(() -> {
            World world = identityService.requireBoundWorldOnMainThread();
            WorldIdentityService.WorldIdentity liveIdentity = identityService.readLiveIdentityOnMainThread();
            List<String> livePlugins = collectLivePluginNames();
            return executeAtomicOnPrimaryThread(
                    request,
                    new BukkitMutableBlockSource(world),
                    liveIdentity,
                    livePlugins,
                    sessionLiveness,
                    enqueueNanos);
        });

        try {
            evidenceSigner.ensureCausalSeqDurable(result.causalSeq());
        } catch (IOException ex) {
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR", "Failed to durably persist causalSeq after write: " + ex.getMessage());
        }

        return result;
    }

    /**
     * Pure, Bukkit-independent 11-step atomic conditional write executor used by both live Paper
     * execution and JUnit unit tests.
     */
    public BlockMutationResult executeAtomicOnPrimaryThread(
            ApplyBlockRequest request,
            MutableWorldBlockSource source,
            WorldIdentityService.WorldIdentity liveIdentity,
            List<String> liveLoadedPlugins,
            SessionLivenessCheck sessionLiveness,
            long enqueueNanos) {
        long mainThreadStartNs = System.nanoTime();
        long queueWaitNanos = Math.max(0L, mainThreadStartNs - enqueueNanos);

        if (!source.isPrimaryThread()) {
            throw new IllegalStateException(
                    "ConditionalBlockWriter world mutation attempted off primary server thread");
        }

        // Step 1: Verify server & live world identity + approval binding
        BlockMutationValidator.validateApprovalBinding(
                authorizedPlanId,
                writeApprovalToken,
                request.authorizedPlanId(),
                request.writeApprovalToken());
        BlockMutationValidator.validateIdentifiers(
                request.serverInstanceId(),
                request.canonicalWorldId(),
                request.worldUid(),
                request.dimensionKey(),
                liveIdentity,
                request.taskId(),
                request.executionId(),
                request.operationId());

        // Step 2: Re-verify session liveness & sessionEpoch (aborts cancelled/invalidated queued tasks)
        if (!sessionLiveness.isSessionActive(request.sessionEpoch())) {
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED",
                    "Session invalidated or disconnected before main-thread write execution (0 mutations)");
        }

        // Step 3: Coordinate, world vertical height, and server-authorized plan bounds check
        BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                request.x(), request.y(), request.z(), authorizedWriteBounds);
        BlockMutationValidator.validateVerticalBounds(
                request.y(), source.getMinHeight(), source.getMaxHeight());

        // Step 4: Prepare target chunk WITHOUT generating ungenerated terrain (generate = false)
        int chunkX = Math.floorDiv(request.x(), 16);
        int chunkZ = Math.floorDiv(request.z(), 16);
        if (!source.isChunkLoaded(chunkX, chunkZ)) {
            boolean loaded = source.loadChunkWithoutGenerating(chunkX, chunkZ);
            if (!loaded || !source.isChunkLoaded(chunkX, chunkZ)) {
                throw new PocWorldOperations.BridgeOpException(
                        "WORLD_UNAVAILABLE",
                        "Chunk (" + chunkX + "," + chunkZ
                                + ") is not generated or unavailable (generate=false)");
            }
        }

        // Step 5: Verify exclusive editing protection is still intact (and no rogue plugins appeared)
        exclusiveGuard.assertExclusiveIntactOnMainThread(liveLoadedPlugins);

        // Step 5b: In-session operationId deduplication / payload-conflict check
        String fingerprint = computePayloadFingerprint(request);
        RecordedSessionOperation existing = sessionOperations.get(request.operationId());
        if (existing != null) {
            if (!existing.payloadFingerprint().equals(fingerprint)) {
                throw new PocWorldOperations.BridgeOpException(
                        "INVALID_INPUT",
                        "Duplicate operationId '" + request.operationId()
                                + "' submitted with different payload");
            }
            return existing.result().asDeduplicatedReplay();
        }

        // Step 6: Read current block
        long readStartNs = System.nanoTime();
        String actualBefore = source.getNamespacedBlockId(request.x(), request.y(), request.z());
        RegionReader.validateBlockId(actualBefore);
        long readNanos = Math.max(0L, System.nanoTime() - readStartNs);

        // Step 7 & 8: Compare before value and re-verify allowed block policy
        long validateStartNs = System.nanoTime();
        BlockMutationValidator.validateBuildPolicy(
                request.before(), request.after(), request.blockStateProperties());
        boolean beforeMatches = actualBefore.equals(request.before());
        long validateNanos = Math.max(0L, System.nanoTime() - validateStartNs);

        long worldTick = source.getFullTime();
        String threadName = source.getCurrentThreadName();
        boolean primaryThread = source.isPrimaryThread();

        if (!beforeMatches) {
            long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
            String closedAt = Instant.now().truncatedTo(ChronoUnit.MILLIS).toString();
            long totalMainThreadNanos = Math.max(0L, System.nanoTime() - mainThreadStartNs);
            BlockMutationResult conflict = new BlockMutationResult(
                    BlockMutationResult.WriteOutcome.NOT_APPLIED,
                    "WORLD_CONFLICT",
                    "Current block '" + actualBefore + "' does not match expected before '"
                            + request.before() + "'",
                    liveIdentity.serverInstanceId(),
                    liveIdentity.canonicalWorldId(),
                    liveIdentity.worldUid(),
                    liveIdentity.dimensionKey(),
                    request.taskId(),
                    request.executionId(),
                    request.operationId(),
                    request.x(),
                    request.y(),
                    request.z(),
                    request.before(),
                    request.after(),
                    actualBefore,
                    actualBefore,
                    causalSeq,
                    closedAt,
                    worldTick,
                    primaryThread,
                    threadName,
                    false,
                    new BlockMutationResult.TimingMetrics(
                            queueWaitNanos, readNanos, validateNanos, 0L, 0L, totalMainThreadNanos));
            sessionOperations.put(
                    request.operationId(), new RecordedSessionOperation(fingerprint, conflict));
            return conflict;
        }

        // Step 9: Perform actual conditional block write (ADR-0009 default applyPhysics=true for inert solids)
        long setTypeStartNs = System.nanoTime();
        exclusiveGuard.runScopedBridgeWrite(() -> {
            source.setBlockType(request.x(), request.y(), request.z(), request.after(), true);
            return null;
        });
        long setTypeNanos = Math.max(0L, System.nanoTime() - setTypeStartNs);

        // Step 10: Immediate post-write block state verification
        long verifyStartNs = System.nanoTime();
        String actualAfter = source.getNamespacedBlockId(request.x(), request.y(), request.z());
        RegionReader.validateBlockId(actualAfter);
        long verifyNanos = Math.max(0L, System.nanoTime() - verifyStartNs);

        if (!actualAfter.equals(request.after())) {
            throw new PocWorldOperations.BridgeOpException(
                    "VERIFICATION_FAILED",
                    "Post-write block verification mismatch at ("
                            + request.x() + "," + request.y() + "," + request.z()
                            + "): expected " + request.after() + ", observed " + actualAfter);
        }

        // Step 11: Allocate monotonic causalSeq and record APPLIED result
        long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
        String closedAt = Instant.now().truncatedTo(ChronoUnit.MILLIS).toString();
        long totalMainThreadNanos = Math.max(0L, System.nanoTime() - mainThreadStartNs);
        appliedMutationCount.incrementAndGet();

        BlockMutationResult applied = new BlockMutationResult(
                BlockMutationResult.WriteOutcome.APPLIED,
                null,
                null,
                liveIdentity.serverInstanceId(),
                liveIdentity.canonicalWorldId(),
                liveIdentity.worldUid(),
                liveIdentity.dimensionKey(),
                request.taskId(),
                request.executionId(),
                request.operationId(),
                request.x(),
                request.y(),
                request.z(),
                request.before(),
                request.after(),
                actualBefore,
                actualAfter,
                causalSeq,
                closedAt,
                worldTick,
                primaryThread,
                threadName,
                false,
                new BlockMutationResult.TimingMetrics(
                        queueWaitNanos,
                        readNanos,
                        validateNanos,
                        setTypeNanos,
                        verifyNanos,
                        totalMainThreadNanos));
        sessionOperations.put(
                request.operationId(), new RecordedSessionOperation(fingerprint, applied));
        return applied;
    }

    private List<String> collectLivePluginNames() {
        org.bukkit.plugin.Plugin[] plugins = plugin.getServer().getPluginManager().getPlugins();
        List<String> names = new ArrayList<>(plugins.length);
        for (org.bukkit.plugin.Plugin p : plugins) {
            names.add(p.getName());
        }
        return names;
    }

    private <T> T callMainThread(Callable<T> task) {
        assertNotMainThread();
        Future<T> future = Bukkit.getScheduler().callSyncMethod(plugin, task);
        try {
            return future.get(MAIN_THREAD_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException ex) {
            throw new PocWorldOperations.BridgeOpException(
                    "TIMEOUT", "Paper main-thread conditional write timed out");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED", "Interrupted while awaiting Paper main-thread conditional write");
        } catch (ExecutionException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof PocWorldOperations.BridgeOpException boe) {
                throw boe;
            }
            if (cause instanceof IllegalArgumentException iae) {
                throw iae;
            }
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR",
                    "Main-thread conditional write failed: "
                            + (cause != null ? cause.getMessage() : ex.getMessage()));
        }
    }

    private static void assertNotMainThread() {
        if (Bukkit.isPrimaryThread()) {
            throw new IllegalStateException(
                    "Refusing to block primary Minecraft server thread on Future.get()");
        }
    }

    private static String computePayloadFingerprint(ApplyBlockRequest req) {
        return req.serverInstanceId()
                + "|" + req.canonicalWorldId()
                + "|" + req.worldUid()
                + "|" + req.dimensionKey()
                + "|" + req.authorizedPlanId()
                + "|" + req.taskId()
                + "|" + req.executionId()
                + "|" + req.operationId()
                + "|" + req.x() + "," + req.y() + "," + req.z()
                + "|" + req.before()
                + "->" + req.after();
    }

    @FunctionalInterface
    public interface SessionLivenessCheck {
        boolean isSessionActive(long requestedSessionEpoch);
    }

    public interface MutableWorldBlockSource extends RegionReader.WorldBlockSource {
        boolean isPrimaryThread();

        String getCurrentThreadName();

        void setBlockType(int x, int y, int z, String blockId, boolean applyPhysics);
    }

    private static final class BukkitMutableBlockSource implements MutableWorldBlockSource {
        private final World world;

        BukkitMutableBlockSource(World world) {
            this.world = world;
        }

        @Override
        public int getMinHeight() {
            return world.getMinHeight();
        }

        @Override
        public int getMaxHeight() {
            return world.getMaxHeight();
        }

        @Override
        public long getFullTime() {
            return world.getFullTime();
        }

        @Override
        public boolean isChunkLoaded(int chunkX, int chunkZ) {
            return world.isChunkLoaded(chunkX, chunkZ);
        }

        @Override
        public boolean loadChunkWithoutGenerating(int chunkX, int chunkZ) {
            return world.loadChunk(chunkX, chunkZ, false);
        }

        @Override
        public String getNamespacedBlockId(int x, int y, int z) {
            return world.getBlockAt(x, y, z).getType().getKey().toString();
        }

        @Override
        public boolean isPrimaryThread() {
            return Bukkit.isPrimaryThread();
        }

        @Override
        public String getCurrentThreadName() {
            return Thread.currentThread().getName();
        }

        @Override
        public void setBlockType(int x, int y, int z, String blockId, boolean applyPhysics) {
            Material material = BlockMutationValidator.resolveBuildMaterial(blockId);
            Block block = world.getBlockAt(x, y, z);
            block.setType(material, applyPhysics);
        }
    }

    public record ApplyBlockRequest(
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String dimensionKey,
            long sessionEpoch,
            String authorizedPlanId,
            String writeApprovalToken,
            String taskId,
            String executionId,
            String operationId,
            int x,
            int y,
            int z,
            String before,
            String after,
            Map<String, String> blockStateProperties) {}

    private record RecordedSessionOperation(
            String payloadFingerprint, BlockMutationResult result) {}
}
