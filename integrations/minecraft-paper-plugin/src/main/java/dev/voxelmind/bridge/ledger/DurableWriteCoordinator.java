package dev.voxelmind.bridge.ledger;

import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.security.TestFaultHook;
import dev.voxelmind.bridge.world.BlockMutationResult;
import dev.voxelmind.bridge.world.BlockMutationValidator;
import dev.voxelmind.bridge.world.ConditionalBlockWriter;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.RegionReader;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.IOException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.logging.Logger;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.plugin.Plugin;

/**
 * Stage 06 durable write, resolution/fencing, ownership verification, and atomic {@code RecoveryGuard}
 * coordinator implementing ADR-0008, ADR-0010, and ADR-0011.
 *
 * <p>Coordinates:
 * <ul>
 *   <li>Durable WAL write intent ({@code IN_PROGRESS}) before Paper primary-thread mutation,
 *       followed by durable ownership grant/consumption and {@code COMMITTED} result with
 *       {@code mccls-v2} HMAC closure evidence.
 *   <li>Persistent {@code minAcceptedSessionEpoch} fencing + primary-thread barrier +
 *       {@code TOMBSTONED}/{@code CRASH_CLOSED_UNKNOWN} closure in {@code world.resolveWrite}.
 *   <li>{@code world.verifyOwnership} and atomic {@code RecoveryGuard} restoration strictly to
 *       {@code minecraft:air}.
 * </ul>
 */
public final class DurableWriteCoordinator {

    private static final long MAIN_THREAD_TIMEOUT_MS = 8_000L;

    private final Plugin plugin;
    private final WorldIdentityService identityService;
    private final EvidenceSigner evidenceSigner;
    private final ExclusiveEditingGuard exclusiveGuard;
    private final ShutdownCheckpointManager checkpointManager;
    private final BridgeLedger bridgeLedger;
    private final SessionFenceStore sessionFenceStore;
    private final OwnershipLedger ownershipLedger;
    private final String authorizedPlanId;
    private final String writeApprovalToken;
    private final List<PocWorldOperations.RegionBounds> authorizedWriteBounds;
    private final TestFaultHook faultHook;
    private final Logger logger;

    private final Set<String> inFlightOperations = ConcurrentHashMap.newKeySet();
    private final Set<String> tombstoningOperations = ConcurrentHashMap.newKeySet();
    private final AtomicLong appliedMutationCount = new AtomicLong(0);

    public DurableWriteCoordinator(
            Plugin plugin,
            WorldIdentityService identityService,
            EvidenceSigner evidenceSigner,
            ExclusiveEditingGuard exclusiveGuard,
            ShutdownCheckpointManager checkpointManager,
            BridgeLedger bridgeLedger,
            SessionFenceStore sessionFenceStore,
            OwnershipLedger ownershipLedger,
            String authorizedPlanId,
            String writeApprovalToken,
            List<PocWorldOperations.RegionBounds> authorizedWriteBounds,
            TestFaultHook faultHook,
            Logger logger) {
        this.plugin = plugin;
        this.identityService = identityService;
        this.evidenceSigner = Objects.requireNonNull(evidenceSigner, "evidenceSigner must not be null");
        this.exclusiveGuard = Objects.requireNonNull(exclusiveGuard, "exclusiveGuard must not be null");
        this.checkpointManager = checkpointManager;
        this.bridgeLedger = Objects.requireNonNull(bridgeLedger, "bridgeLedger must not be null");
        this.sessionFenceStore = Objects.requireNonNull(sessionFenceStore, "sessionFenceStore must not be null");
        this.ownershipLedger = Objects.requireNonNull(ownershipLedger, "ownershipLedger must not be null");
        RegionReader.validateNonEmptyId(authorizedPlanId, "authorizedPlanId");
        RegionReader.validateNonEmptyId(writeApprovalToken, "writeApprovalToken");
        if (authorizedWriteBounds == null || authorizedWriteBounds.isEmpty()) {
            throw new IllegalArgumentException("authorizedWriteBounds must be non-empty");
        }
        this.authorizedPlanId = authorizedPlanId;
        this.writeApprovalToken = writeApprovalToken;
        this.authorizedWriteBounds = List.copyOf(authorizedWriteBounds);
        this.faultHook = faultHook != null ? faultHook : TestFaultHook.NOOP;
        this.logger = Objects.requireNonNull(logger, "logger must not be null");

        // Link live exclusive-editing taint immediately to durable OwnershipLedger invalidation
        this.exclusiveGuard.setOnTaintListener(taint -> {
            try {
                int invalidated = this.ownershipLedger.invalidateAllValid(
                        "EXCLUSIVE_CONTINUITY_BROKEN:" + taint.code());
                this.logger.warning(
                        "[VoxelMindBridge] OWNERSHIP_INVALIDATED_ON_TAINT code="
                                + taint.code()
                                + " invalidatedCount="
                                + invalidated);
            } catch (IOException ex) {
                this.logger.severe(
                        "[VoxelMindBridge] OWNERSHIP_TAINT_PERSIST_FAILED reason=" + ex.getMessage());
            }
        });
    }

    public boolean areLedgersHealthy() {
        return !bridgeLedger.isCorrupted()
                && !ownershipLedger.isCorrupted()
                && !sessionFenceStore.isCorrupted();
    }

    public long getAppliedMutationCount() {
        return appliedMutationCount.get();
    }

    public BridgeLedger getBridgeLedger() {
        return bridgeLedger;
    }

    public SessionFenceStore getSessionFenceStore() {
        return sessionFenceStore;
    }

    public OwnershipLedger getOwnershipLedger() {
        return ownershipLedger;
    }

    // -------------------------------------------------------------------------
    // 1. world.applyBlock (Durable WAL BUILD & Atomic RecoveryGuard RECOVERY)
    // -------------------------------------------------------------------------

    public JsonObject applyBlockFromWorker(
            ApplyBlockRequest req, ConditionalBlockWriter.SessionLivenessCheck sessionLiveness) {
        assertNotMainThread();
        Objects.requireNonNull(req, "ApplyBlockRequest must not be null");
        Objects.requireNonNull(sessionLiveness, "SessionLivenessCheck must not be null");

        if (!areLedgersHealthy()) {
            throw new PocWorldOperations.BridgeOpException(
                    "JOURNAL_ERROR", "Server durable ledger/fence/ownership store is corrupted; writes blocked");
        }
        if (!sessionFenceStore.isEpochAccepted(req.sessionEpoch())
                || !sessionLiveness.isSessionActive(req.sessionEpoch())) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Session epoch is fenced or inactive before write intent persistence");
        }

        BlockMutationValidator.validateApprovalBinding(
                authorizedPlanId, writeApprovalToken, req.authorizedPlanId(), req.writeApprovalToken());

        boolean isRecovery = req.recoveryGuard() != null;
        if (isRecovery) {
            validateRecoveryGuardInput(req.recoveryGuard(), req.operationId());
            BlockMutationValidator.validateRecoveryPolicy(
                    req.before(), req.after(), req.blockStateProperties());
        } else {
            BlockMutationValidator.validateBuildPolicy(
                    req.before(), req.after(), req.blockStateProperties());
        }

        BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                req.x(), req.y(), req.z(), authorizedWriteBounds);

        RegionReader.validateNonEmptyId(req.serverInstanceId(), "serverInstanceId");
        RegionReader.validateNonEmptyId(req.canonicalWorldId(), "canonicalWorldId");
        RegionReader.validateNonEmptyId(req.worldUid(), "worldUid");
        RegionReader.validateNonEmptyId(req.dimensionKey(), "dimensionKey");
        RegionReader.validateNonEmptyId(req.taskId(), "taskId");
        RegionReader.validateNonEmptyId(req.executionId(), "executionId");
        RegionReader.validateNonEmptyId(req.operationId(), "operationId");

        WorldIdentityService.verifyExpectedCanonicalWorldId(
                req.canonicalWorldId(), identityService.getBoundCanonicalWorldId());
        WorldIdentityService.verifyRequestedWorldUid(req.worldUid(), identityService.getBoundWorldUid());

        String planKind = isRecovery ? "RECOVERY" : "BUILD";
        String payloadDigest = computePayloadDigest(req, planKind);

        // Quick check against durable BridgeLedger BEFORE appending IN_PROGRESS WAL
        BridgeLedger.OperationLedgerEntry existing = bridgeLedger.getEntry(req.operationId());
        if (existing != null) {
            return handleExistingLedgerEntry(existing, payloadDigest, req.operationId());
        }
        if (tombstoningOperations.contains(req.operationId())) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Operation is being tombstoned by resolveWrite; execution forbidden");
        }

        // Persist durable IN_PROGRESS WAL BEFORE touching Paper primary thread!
        faultHook.checkpoint("BEFORE_INTENT_PERSIST", req.operationId());
        BridgeLedger.LedgerRecord intentRecord = new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.IN_PROGRESS,
                req.serverInstanceId(),
                req.canonicalWorldId(),
                req.worldUid(),
                req.dimensionKey(),
                req.sessionEpoch(),
                req.taskId(),
                req.executionId(),
                req.operationId(),
                planKind,
                req.authorizedPlanId(),
                isRecovery ? req.recoveryGuard().sourceTaskId() : null,
                isRecovery ? req.recoveryGuard().sourceOperationId() : null,
                req.x(),
                req.y(),
                req.z(),
                req.before(),
                req.after(),
                payloadDigest,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                BridgeLedger.nowUtcMillis());

        BridgeLedger.AppendIntentOutcome intentOutcome;
        try {
            intentOutcome = bridgeLedger.appendInProgressIntent(intentRecord);
        } catch (IOException ex) {
            throw new PocWorldOperations.BridgeOpException(
                    "JOURNAL_ERROR", "Failed to durably persist IN_PROGRESS write intent: " + ex.getMessage());
        }

        if (intentOutcome.status() != BridgeLedger.AppendIntentStatus.CREATED) {
            return handleExistingLedgerEntry(intentOutcome.entry(), payloadDigest, req.operationId());
        }

        faultHook.checkpoint("AFTER_INTENT_PERSIST", req.operationId());
        inFlightOperations.add(req.operationId());

        try {
            long enqueueNanos = System.nanoTime();
            MainThreadApplyOutcome mt = callMainThread(() -> {
                World world = identityService.requireBoundWorldOnMainThread();
                WorldIdentityService.WorldIdentity liveIdentity = identityService.readLiveIdentityOnMainThread();
                List<String> livePlugins = collectLivePluginNames();
                return executeAtomicOnPrimaryThread(
                        req,
                        isRecovery,
                        new BukkitMutableBlockSource(world),
                        liveIdentity,
                        livePlugins,
                        sessionLiveness,
                        enqueueNanos);
            });

            if (mt.preMutationAbortCode() != null) {
                // Proven 0 mutations occurred because abort happened BEFORE Block#setType;
                // cleanly close IN_PROGRESS WAL as NOT_APPLIED!
                try {
                    evidenceSigner.ensureCausalSeqDurable(mt.causalSeq());
                    String closureEv = evidenceSigner.signClosureEvidence(
                            new EvidenceSigner.ClosureSigningInput(
                                    req.serverInstanceId(),
                                    req.canonicalWorldId(),
                                    req.operationId(),
                                    "NOT_APPLIED",
                                    mt.closedAt(),
                                    mt.causalSeq(),
                                    null));
                    BridgeLedger.LedgerRecord closedAbort = buildCommittedRecord(
                            req,
                            planKind,
                            payloadDigest,
                            "NOT_APPLIED",
                            mt.preMutationAbortCode(),
                            mt.preMutationAbortMessage(),
                            mt.observedBefore(),
                            mt.observedAfter(),
                            mt.causalSeq(),
                            mt.closedAt(),
                            closureEv,
                            null,
                            mt.worldTick());
                    bridgeLedger.appendCommittedResult(closedAbort);
                } catch (IOException ex) {
                    throw new PocWorldOperations.BridgeOpException(
                            "JOURNAL_ERROR",
                            "Failed persisting pre-mutation abort closure: " + ex.getMessage());
                }
                throw new PocWorldOperations.BridgeOpException(
                        mt.preMutationAbortCode(), mt.preMutationAbortMessage());
            }

            // Persist monotonic causalSeq durably off the primary thread
            try {
                evidenceSigner.ensureCausalSeqDurable(mt.causalSeq());
            } catch (IOException ex) {
                throw new PocWorldOperations.BridgeOpException(
                        "JOURNAL_ERROR", "Failed persisting causalSeq: " + ex.getMessage());
            }

            // Ownership ledger durability (BUILD grant OR RECOVERY consumption)
            String ownershipEvidence = null;
            if ("APPLIED".equals(mt.outcome())) {
                if (!isRecovery) {
                    ownershipEvidence = evidenceSigner.signOwnershipEvidence(
                            new EvidenceSigner.OwnershipSigningInput(
                                    req.serverInstanceId(),
                                    req.canonicalWorldId(),
                                    req.taskId(),
                                    req.operationId(),
                                    req.x(),
                                    req.y(),
                                    req.z(),
                                    req.before(),
                                    req.after(),
                                    mt.ownershipGenerationSeq()));
                    faultHook.checkpoint("DURING_OWNERSHIP_PERSIST", req.operationId());
                    try {
                        ownershipLedger.grantOwnership(
                                req.taskId(),
                                req.executionId(),
                                req.operationId(),
                                req.x(),
                                req.y(),
                                req.z(),
                                req.before(),
                                req.after(),
                                mt.causalSeq(),
                                mt.ownershipGenerationSeq(),
                                ownershipEvidence);
                    } catch (IOException ex) {
                        throw new PocWorldOperations.BridgeOpException(
                                "JOURNAL_ERROR",
                                "Failed durably persisting OwnershipLedger grant: " + ex.getMessage());
                    }
                } else {
                    try {
                        ownershipLedger.persistInvalidation(
                                req.recoveryGuard().sourceOperationId(), "RECOVERED_CONSUMED");
                    } catch (IOException ex) {
                        throw new PocWorldOperations.BridgeOpException(
                                "JOURNAL_ERROR",
                                "Failed durably persisting OwnershipLedger consumption: " + ex.getMessage());
                    }
                }
            }

            // Sign mccls-v2 closure evidence (ownershipEvidence ONLY for BUILD APPLIED)
            String closureEvidence = evidenceSigner.signClosureEvidence(
                    new EvidenceSigner.ClosureSigningInput(
                            req.serverInstanceId(),
                            req.canonicalWorldId(),
                            req.operationId(),
                            mt.outcome(),
                            mt.closedAt(),
                            mt.causalSeq(),
                            ownershipEvidence));

            faultHook.checkpoint(
                    isRecovery ? "BEFORE_RECOVERY_RESULT_PERSIST" : "BEFORE_RESULT_PERSIST",
                    req.operationId());

            BridgeLedger.LedgerRecord committedRecord = buildCommittedRecord(
                    req,
                    planKind,
                    payloadDigest,
                    mt.outcome(),
                    mt.errorCode(),
                    mt.errorMessage(),
                    mt.observedBefore(),
                    mt.observedAfter(),
                    mt.causalSeq(),
                    mt.closedAt(),
                    closureEvidence,
                    ownershipEvidence,
                    mt.worldTick());

            try {
                bridgeLedger.appendCommittedResult(committedRecord);
            } catch (IOException ex) {
                throw new PocWorldOperations.BridgeOpException(
                        "JOURNAL_ERROR", "Failed durably persisting COMMITTED write result: " + ex.getMessage());
            }

            faultHook.checkpoint("AFTER_RESULT_PERSIST", req.operationId());
            faultHook.checkpoint("BEFORE_RESPONSE_SEND", req.operationId());

            return buildApplyResponseJson(
                    committedRecord,
                    mt.executedOnPrimaryThread(),
                    mt.threadName(),
                    false,
                    mt.timings());
        } finally {
            inFlightOperations.remove(req.operationId());
        }
    }

    private JsonObject handleExistingLedgerEntry(
            BridgeLedger.OperationLedgerEntry existing,
            String requestedPayloadDigest,
            String operationId) {
        if (existing.state() == BridgeLedger.OperationState.TOMBSTONED) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN",
                    "Operation '" + operationId + "' was already tombstoned; delayed execution is forbidden");
        }
        String storedDigest = existing.payloadDigest();
        if (storedDigest != null && !FilesystemSecurity.constantTimeEquals(storedDigest, requestedPayloadDigest)) {
            throw new PocWorldOperations.BridgeOpException(
                    "INVALID_INPUT",
                    "Duplicate operationId '" + operationId + "' submitted with different payload");
        }
        return switch (existing.state()) {
            case COMMITTED -> buildApplyResponseJson(
                    existing.finalRecord(),
                    true,
                    "ledger-replay",
                    true,
                    new BlockMutationResult.TimingMetrics(0L, 0L, 0L, 0L, 0L, 0L));
            case CRASH_CLOSED_UNKNOWN -> throw new PocWorldOperations.BridgeOpException(
                    "WORLD_CONFLICT",
                    "Operation '" + operationId
                            + "' was previously closed as UNKNOWN after crash; automatic reissue forbidden");
            case IN_PROGRESS_CURRENT_JVM, IN_PROGRESS_PRIOR_CRASH -> throw new PocWorldOperations.BridgeOpException(
                    "WORLD_CONFLICT",
                    "Operation '" + operationId
                            + "' is already in progress or unresolved; duplicate reissue forbidden");
            case TOMBSTONED -> throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Operation '" + operationId + "' was tombstoned");
        };
    }

    private MainThreadApplyOutcome executeAtomicOnPrimaryThread(
            ApplyBlockRequest req,
            boolean isRecovery,
            ConditionalBlockWriter.MutableWorldBlockSource source,
            WorldIdentityService.WorldIdentity liveIdentity,
            List<String> liveLoadedPlugins,
            ConditionalBlockWriter.SessionLivenessCheck sessionLiveness,
            long enqueueNanos) {
        long mainStartNs = System.nanoTime();
        long queueWaitNanos = Math.max(0L, mainStartNs - enqueueNanos);

        if (!source.isPrimaryThread()) {
            throw new IllegalStateException("World mutation attempted off primary server thread");
        }

        // Pre-mutation checks (any failure here proves 0 mutations!)
        try {
            BlockMutationValidator.validateIdentifiers(
                    req.serverInstanceId(),
                    req.canonicalWorldId(),
                    req.worldUid(),
                    req.dimensionKey(),
                    liveIdentity,
                    req.taskId(),
                    req.executionId(),
                    req.operationId());
        } catch (PocWorldOperations.BridgeOpException ex) {
            return preMutationAbort(ex.getErrorCode(), ex.getMessage(), source.getFullTime(), mainStartNs, queueWaitNanos);
        }

        if (!sessionFenceStore.isEpochAccepted(req.sessionEpoch())
                || !sessionLiveness.isSessionActive(req.sessionEpoch())) {
            return preMutationAbort(
                    "FORBIDDEN",
                    "Session was fenced or disconnected before main-thread block mutation (0 mutations)",
                    source.getFullTime(),
                    mainStartNs,
                    queueWaitNanos);
        }

        if (tombstoningOperations.contains(req.operationId())) {
            return preMutationAbort(
                    "FORBIDDEN",
                    "Operation was tombstoned before main-thread execution (0 mutations)",
                    source.getFullTime(),
                    mainStartNs,
                    queueWaitNanos);
        }

        try {
            BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                    req.x(), req.y(), req.z(), authorizedWriteBounds);
            BlockMutationValidator.validateVerticalBounds(req.y(), source.getMinHeight(), source.getMaxHeight());
        } catch (PocWorldOperations.BridgeOpException ex) {
            return preMutationAbort(ex.getErrorCode(), ex.getMessage(), source.getFullTime(), mainStartNs, queueWaitNanos);
        }

        int cx = Math.floorDiv(req.x(), 16);
        int cz = Math.floorDiv(req.z(), 16);
        if (!source.isChunkLoaded(cx, cz)) {
            boolean loaded = source.loadChunkWithoutGenerating(cx, cz);
            if (!loaded || !source.isChunkLoaded(cx, cz)) {
                return preMutationAbort(
                        "WORLD_UNAVAILABLE",
                        "Chunk (" + cx + "," + cz + ") is not generated or unavailable (generate=false)",
                        source.getFullTime(),
                        mainStartNs,
                        queueWaitNanos);
            }
        }

        try {
            exclusiveGuard.assertExclusiveIntactOnMainThread(liveLoadedPlugins);
        } catch (PocWorldOperations.BridgeOpException ex) {
            return preMutationAbort(ex.getErrorCode(), ex.getMessage(), source.getFullTime(), mainStartNs, queueWaitNanos);
        }

        long worldTick = source.getFullTime();
        String threadName = source.getCurrentThreadName();

        // Atomic RecoveryGuard ownership check inside the same primary-thread callback as setType()!
        if (isRecovery) {
            OwnershipLedger.OwnershipCheckResult ownCheck = ownershipLedger.verifyOwnershipRecord(
                    evidenceSigner,
                    liveIdentity.canonicalWorldId(),
                    req.recoveryGuard().sourceTaskId(),
                    req.recoveryGuard().sourceOperationId(),
                    req.x(),
                    req.y(),
                    req.z(),
                    req.before(),
                    req.recoveryGuard().ownershipEvidence());
            if (!ownCheck.owned()) {
                long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
                String closedAt = BridgeLedger.nowUtcMillis();
                long totalNs = Math.max(0L, System.nanoTime() - mainStartNs);
                String observed = source.getNamespacedBlockId(req.x(), req.y(), req.z());
                return new MainThreadApplyOutcome(
                        "NOT_APPLIED",
                        "OWNERSHIP_UNPROVEN",
                        "Atomic RecoveryGuard rejected recovery: " + ownCheck.reason(),
                        null,
                        null,
                        observed,
                        observed,
                        causalSeq,
                        closedAt,
                        0L,
                        worldTick,
                        true,
                        threadName,
                        new BlockMutationResult.TimingMetrics(queueWaitNanos, 0L, 0L, 0L, 0L, totalNs));
            }
        }

        // Read current block
        long readStartNs = System.nanoTime();
        String actualBefore = source.getNamespacedBlockId(req.x(), req.y(), req.z());
        RegionReader.validateBlockId(actualBefore);
        long readNanos = Math.max(0L, System.nanoTime() - readStartNs);

        // Compare before value
        long valStartNs = System.nanoTime();
        boolean beforeMatches = actualBefore.equals(req.before());
        long valNanos = Math.max(0L, System.nanoTime() - valStartNs);

        if (!beforeMatches) {
            long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
            String closedAt = BridgeLedger.nowUtcMillis();
            long totalNs = Math.max(0L, System.nanoTime() - mainStartNs);
            return new MainThreadApplyOutcome(
                    "NOT_APPLIED",
                    "WORLD_CONFLICT",
                    "Current block '" + actualBefore + "' does not match expected before '" + req.before() + "'",
                    null,
                    null,
                    actualBefore,
                    actualBefore,
                    causalSeq,
                    closedAt,
                    0L,
                    worldTick,
                    true,
                    threadName,
                    new BlockMutationResult.TimingMetrics(queueWaitNanos, readNanos, valNanos, 0L, 0L, totalNs));
        }

        // Fault hook right BEFORE Block#setType() on Paper primary thread
        faultHook.checkpoint("BEFORE_MAIN_THREAD_MUTATION", req.operationId());

        // Perform scoped mutation
        long setStartNs = System.nanoTime();
        exclusiveGuard.runScopedBridgeWrite(() -> {
            source.setBlockType(req.x(), req.y(), req.z(), req.after(), true);
            return null;
        });
        long setNanos = Math.max(0L, System.nanoTime() - setStartNs);

        // Fault hook right AFTER Block#setType() on Paper primary thread
        faultHook.checkpoint(
                isRecovery ? "AFTER_RECOVERY_MUTATION" : "AFTER_BLOCK_MUTATION",
                req.operationId());

        // Immediate post-write verification
        long verStartNs = System.nanoTime();
        String actualAfter = source.getNamespacedBlockId(req.x(), req.y(), req.z());
        RegionReader.validateBlockId(actualAfter);
        long verNanos = Math.max(0L, System.nanoTime() - verStartNs);

        if (!actualAfter.equals(req.after())) {
            throw new PocWorldOperations.BridgeOpException(
                    "VERIFICATION_FAILED",
                    "Post-write block verification mismatch: expected " + req.after() + ", got " + actualAfter);
        }

        long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
        String closedAt = BridgeLedger.nowUtcMillis();
        long genSeq = 0L;
        if (!isRecovery) {
            genSeq = ownershipLedger.allocateNextGenerationSeq();
        } else {
            // Immediately consume ownership in memory inside the primary thread to prevent double recovery
            ownershipLedger.reserveConsumedInMemory(
                    req.recoveryGuard().sourceOperationId(), "RECOVERED_CONSUMED");
        }
        appliedMutationCount.incrementAndGet();

        long totalNs = Math.max(0L, System.nanoTime() - mainStartNs);
        return new MainThreadApplyOutcome(
                "APPLIED",
                null,
                null,
                null,
                null,
                actualBefore,
                actualAfter,
                causalSeq,
                closedAt,
                genSeq,
                worldTick,
                true,
                threadName,
                new BlockMutationResult.TimingMetrics(
                        queueWaitNanos, readNanos, valNanos, setNanos, verNanos, totalNs));
    }

    private MainThreadApplyOutcome preMutationAbort(
            String code, String msg, long worldTick, long mainStartNs, long queueWaitNanos) {
        long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
        String closedAt = BridgeLedger.nowUtcMillis();
        long totalNs = Math.max(0L, System.nanoTime() - mainStartNs);
        return new MainThreadApplyOutcome(
                "NOT_APPLIED",
                code,
                msg,
                code,
                msg,
                null,
                null,
                causalSeq,
                closedAt,
                0L,
                worldTick,
                true,
                Thread.currentThread().getName(),
                new BlockMutationResult.TimingMetrics(queueWaitNanos, 0L, 0L, 0L, 0L, totalNs));
    }

    // -------------------------------------------------------------------------
    // 2. world.resolveWrite (Session Fencing, Tombstone, mccls-v2 Closure)
    // -------------------------------------------------------------------------

    public JsonObject resolveWriteFromWorker(
            ResolveWriteRequest req,
            long callerSessionEpoch,
            Runnable closeOtherActiveSessions) {
        assertNotMainThread();
        Objects.requireNonNull(req, "ResolveWriteRequest must not be null");
        RegionReader.validateNonEmptyId(req.worldUid(), "worldUid");
        RegionReader.validateNonEmptyId(req.operationId(), "operationId");

        // Verify bound worldUid (reject wrong world with FORBIDDEN)
        WorldIdentityService.verifyRequestedWorldUid(req.worldUid(), identityService.getBoundWorldUid());
        if (req.canonicalWorldId() != null && !req.canonicalWorldId().isEmpty()) {
            WorldIdentityService.verifyExpectedCanonicalWorldId(
                    req.canonicalWorldId(), identityService.getBoundCanonicalWorldId());
        }

        // Fail-closed: NEVER issue fake CLOSED if durable ledger or fence store is corrupted!
        if (bridgeLedger.isCorrupted() || sessionFenceStore.isCorrupted()) {
            return buildUnclosedResolutionJson(req.operationId(), "UNKNOWN");
        }

        String opId = req.operationId();
        String canonicalWorldId = identityService.getBoundCanonicalWorldId();
        String serverInstanceId = identityService.getServerInstanceId();

        // Step 1: If fencePriorSessions == true, terminate prior sessions, durably raise
        // minAcceptedSessionEpoch, and synchronize through a Paper primary-thread barrier!
        long fencedFloor = sessionFenceStore.getMinAcceptedSessionEpoch();
        if (req.fencePriorSessions()) {
            if (closeOtherActiveSessions != null) {
                closeOtherActiveSessions.run();
            }
            faultHook.checkpoint("DURING_SESSION_FENCE_PERSIST", opId);
            try {
                fencedFloor = sessionFenceStore.raiseMinAcceptedSessionEpoch(callerSessionEpoch);
            } catch (IOException ex) {
                return buildUnclosedResolutionJson(opId, "UNKNOWN");
            }
            // Primary-thread synchronization barrier guarantees any already-queued main-thread
            // write from a prior session has either completed or seen the fence and aborted.
            callMainThread(() -> {
                identityService.requireBoundWorldOnMainThread();
                return Boolean.TRUE;
            });
        }

        // Step 2: Check live in-flight state FIRST (never tombstone an actively executing write!)
        if (inFlightOperations.contains(opId)) {
            return buildUnclosedResolutionJson(opId, "PENDING");
        }

        // Step 3: Inspect durable BridgeLedger
        BridgeLedger.OperationLedgerEntry entry = bridgeLedger.getEntry(opId);
        if (entry != null) {
            return switch (entry.state()) {
                case COMMITTED -> buildClosedResolutionJson(entry.finalRecord());
                case TOMBSTONED -> buildClosedResolutionJson(entry.finalRecord());
                case CRASH_CLOSED_UNKNOWN -> buildClosedResolutionJson(entry.finalRecord());
                case IN_PROGRESS_CURRENT_JVM -> buildUnclosedResolutionJson(opId, "PENDING");
                case IN_PROGRESS_PRIOR_CRASH -> finalizePriorCrashAsUnknown(
                        opId, serverInstanceId, canonicalWorldId, req.worldUid(), callerSessionEpoch);
            };
        }

        // Step 4: Operation absent from ledger & not in flight
        if (!req.fencePriorSessions()) {
            // Without fencing prior sessions, delayed arrival cannot be ruled out -> UNKNOWN
            return buildUnclosedResolutionJson(opId, "UNKNOWN");
        }

        // Step 5: Reserve opId on primary thread, allocate linearized causalSeq, and durably fsync TOMBSTONED
        tombstoningOperations.add(opId);
        try {
            // Primary-thread atomic check: confirm opId still did not enter flight or ledger
            Long allocatedSeq = callMainThread(() -> {
                identityService.requireBoundWorldOnMainThread();
                if (inFlightOperations.contains(opId) || bridgeLedger.getEntry(opId) != null) {
                    return null;
                }
                return evidenceSigner.allocateLinearizedCausalSeq();
            });

            if (allocatedSeq == null) {
                // Re-inspect after race
                if (inFlightOperations.contains(opId)) {
                    return buildUnclosedResolutionJson(opId, "PENDING");
                }
                BridgeLedger.OperationLedgerEntry raced = bridgeLedger.getEntry(opId);
                if (raced != null && raced.finalRecord() != null) {
                    return buildClosedResolutionJson(raced.finalRecord());
                }
                return buildUnclosedResolutionJson(opId, "UNKNOWN");
            }

            faultHook.checkpoint("DURING_TOMBSTONE_PERSIST", opId);
            try {
                evidenceSigner.ensureCausalSeqDurable(allocatedSeq);
                String closedAt = BridgeLedger.nowUtcMillis();
                String closureEvidence = evidenceSigner.signClosureEvidence(
                        new EvidenceSigner.ClosureSigningInput(
                                serverInstanceId,
                                canonicalWorldId,
                                opId,
                                "NOT_APPLIED",
                                closedAt,
                                allocatedSeq,
                                null));
                BridgeLedger.LedgerRecord tombstone = new BridgeLedger.LedgerRecord(
                        BridgeLedger.SCHEMA_VERSION,
                        BridgeLedger.RecordKind.TOMBSTONED,
                        serverInstanceId,
                        canonicalWorldId,
                        req.worldUid(),
                        identityService.getBoundDimensionKey(),
                        callerSessionEpoch,
                        null,
                        null,
                        opId,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        "NOT_APPLIED",
                        null,
                        null,
                        null,
                        null,
                        allocatedSeq,
                        closedAt,
                        closureEvidence,
                        null,
                        null,
                        fencedFloor,
                        closedAt);
                BridgeLedger.OperationLedgerEntry persisted = bridgeLedger.appendTombstone(tombstone);
                faultHook.checkpoint("AFTER_CLOSED_EVIDENCE_PERSIST", opId);
                return buildClosedResolutionJson(persisted.finalRecord());
            } catch (IOException ex) {
                return buildUnclosedResolutionJson(opId, "UNKNOWN");
            }
        } finally {
            tombstoningOperations.remove(opId);
        }
    }

    private JsonObject finalizePriorCrashAsUnknown(
            String opId,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            long callerSessionEpoch) {
        long allocatedSeq = callMainThread(() -> {
            identityService.requireBoundWorldOnMainThread();
            return evidenceSigner.allocateLinearizedCausalSeq();
        });
        try {
            evidenceSigner.ensureCausalSeqDurable(allocatedSeq);
            String closedAt = BridgeLedger.nowUtcMillis();
            // Prior crashed JVM cannot execute delayed writes -> CLOSED, outcome=UNKNOWN, ownership=null
            String closureEvidence = evidenceSigner.signClosureEvidence(
                    new EvidenceSigner.ClosureSigningInput(
                            serverInstanceId,
                            canonicalWorldId,
                            opId,
                            "UNKNOWN",
                            closedAt,
                            allocatedSeq,
                            null));
            BridgeLedger.LedgerRecord crashClosed = new BridgeLedger.LedgerRecord(
                    BridgeLedger.SCHEMA_VERSION,
                    BridgeLedger.RecordKind.CRASH_CLOSED_UNKNOWN,
                    serverInstanceId,
                    canonicalWorldId,
                    worldUid,
                    identityService.getBoundDimensionKey(),
                    callerSessionEpoch,
                    null,
                    null,
                    opId,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    "UNKNOWN",
                    null,
                    "Prior server JVM crashed with IN_PROGRESS intent; delayed execution impossible, actual block state unproven",
                    null,
                    null,
                    allocatedSeq,
                    closedAt,
                    closureEvidence,
                    null,
                    null,
                    sessionFenceStore.getMinAcceptedSessionEpoch(),
                    closedAt);
            BridgeLedger.OperationLedgerEntry updated = bridgeLedger.appendCrashClosedUnknown(crashClosed);
            return buildClosedResolutionJson(updated.finalRecord());
        } catch (IOException ex) {
            return buildUnclosedResolutionJson(opId, "UNKNOWN");
        }
    }

    // -------------------------------------------------------------------------
    // 3. world.verifyOwnership (Read-Only Authoritative Ownership Verification)
    // -------------------------------------------------------------------------

    public JsonObject verifyOwnershipFromWorker(VerifyOwnershipRequest req) {
        assertNotMainThread();
        Objects.requireNonNull(req, "VerifyOwnershipRequest must not be null");
        RegionReader.validateNonEmptyId(req.serverInstanceId(), "serverInstanceId");
        RegionReader.validateNonEmptyId(req.canonicalWorldId(), "canonicalWorldId");
        RegionReader.validateNonEmptyId(req.worldUid(), "worldUid");
        RegionReader.validateNonEmptyId(req.dimensionKey(), "dimensionKey");
        RegionReader.validateNonEmptyId(req.sourceTaskId(), "sourceTaskId");
        RegionReader.validateNonEmptyId(req.sourceOperationId(), "sourceOperationId");
        RegionReader.validateNonEmptyId(req.ownershipEvidence(), "ownershipEvidence");
        BlockMutationValidator.validateBlockIdSyntax(req.block(), "block");

        WorldIdentityService.verifyExpectedCanonicalWorldId(
                req.canonicalWorldId(), identityService.getBoundCanonicalWorldId());
        WorldIdentityService.verifyRequestedWorldUid(req.worldUid(), identityService.getBoundWorldUid());

        VerifyOwnershipMainOutcome outcome = callMainThread(() -> {
            World world = identityService.requireBoundWorldOnMainThread();
            WorldIdentityService.WorldIdentity live = identityService.readLiveIdentityOnMainThread();
            if (!FilesystemSecurity.constantTimeEquals(live.serverInstanceId(), req.serverInstanceId())
                    || !FilesystemSecurity.constantTimeEquals(live.dimensionKey(), req.dimensionKey())) {
                throw new PocWorldOperations.BridgeOpException(
                        "FORBIDDEN", "Server or dimension identity mismatch in world.verifyOwnership");
            }

            if (ownershipLedger.isCorrupted() || bridgeLedger.isCorrupted()) {
                return VerifyOwnershipMainOutcome.denied("LEDGER_CORRUPTED", false);
            }
            if (!exclusiveGuard.isExclusiveEditingIntact()) {
                return VerifyOwnershipMainOutcome.denied("EXCLUSIVE_CONTINUITY_BROKEN", false);
            }
            if (checkpointManager != null
                    && checkpointManager.getStartupReport() != null
                    && !checkpointManager.getStartupReport().exclusiveContinuityIntact()) {
                return VerifyOwnershipMainOutcome.denied("CHECKPOINT_CONTINUITY_BROKEN", false);
            }

            List<String> livePlugins = collectLivePluginNames();
            try {
                exclusiveGuard.assertExclusiveIntactOnMainThread(livePlugins);
            } catch (PocWorldOperations.BridgeOpException ex) {
                return VerifyOwnershipMainOutcome.denied("EXCLUSIVE_CONTINUITY_BROKEN", false);
            }

            OwnershipLedger.OwnershipCheckResult ledgerCheck = ownershipLedger.verifyOwnershipRecord(
                    evidenceSigner,
                    live.canonicalWorldId(),
                    req.sourceTaskId(),
                    req.sourceOperationId(),
                    req.x(),
                    req.y(),
                    req.z(),
                    req.block(),
                    req.ownershipEvidence());
            if (!ledgerCheck.owned()) {
                return VerifyOwnershipMainOutcome.denied(ledgerCheck.reason(), false);
            }

            if (req.y() < world.getMinHeight() || req.y() >= world.getMaxHeight()) {
                return VerifyOwnershipMainOutcome.denied("OUT_OF_BOUNDS", false);
            }
            int cx = Math.floorDiv(req.x(), 16);
            int cz = Math.floorDiv(req.z(), 16);
            if (!world.isChunkLoaded(cx, cz) && !world.loadChunk(cx, cz, false)) {
                return VerifyOwnershipMainOutcome.denied("WORLD_UNAVAILABLE", false);
            }

            String liveBlock = world.getBlockAt(req.x(), req.y(), req.z()).getType().getKey().toString();
            if (!liveBlock.equals(req.block())) {
                // Live world diverged from granted block -> invalidate ownership permanently!
                ownershipLedger.reserveConsumedInMemory(
                        req.sourceOperationId(), "EXTERNAL_MUTATION_DETECTED");
                return VerifyOwnershipMainOutcome.denied("CURRENT_BLOCK_MISMATCH", true);
            }

            return VerifyOwnershipMainOutcome.owned(ledgerCheck.entry());
        });

        if (outcome.shouldPersistExternalInvalidation()) {
            try {
                ownershipLedger.persistInvalidation(req.sourceOperationId(), "EXTERNAL_MUTATION_DETECTED");
            } catch (IOException ex) {
                logger.severe(
                        "[VoxelMindBridge] Failed persisting external block mismatch invalidation: "
                                + ex.getMessage());
            }
        }

        JsonObject out = new JsonObject();
        out.addProperty("owned", outcome.owned());
        out.addProperty("canonicalWorldId", identityService.getBoundCanonicalWorldId());
        out.addProperty("sourceTaskId", req.sourceTaskId());
        out.addProperty("sourceOperationId", req.sourceOperationId());
        if (outcome.owned() && outcome.entry() != null) {
            out.addProperty("generationSeq", outcome.entry().generationSeq());
            out.addProperty("causalSeq", outcome.entry().causalSeq());
        } else if (outcome.reason() != null) {
            out.addProperty("reason", outcome.reason());
        }
        return out;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static void validateRecoveryGuardInput(RecoveryGuardInput guard, String recoveryOperationId) {
        RegionReader.validateNonEmptyId(guard.sourceTaskId(), "recoveryGuard.sourceTaskId");
        RegionReader.validateNonEmptyId(guard.sourceOperationId(), "recoveryGuard.sourceOperationId");
        RegionReader.validateNonEmptyId(guard.ownershipEvidence(), "recoveryGuard.ownershipEvidence");
        if (guard.sourceOperationId().equals(recoveryOperationId)) {
            throw new IllegalArgumentException(
                    "recoveryGuard.sourceOperationId must differ from recovery operationId");
        }
    }

    private static String computePayloadDigest(ApplyBlockRequest req, String planKind) {
        String raw = req.serverInstanceId()
                + "|" + req.canonicalWorldId()
                + "|" + req.worldUid()
                + "|" + req.dimensionKey()
                + "|" + planKind
                + "|" + req.authorizedPlanId()
                + "|" + req.taskId()
                + "|" + req.executionId()
                + "|" + req.operationId()
                + "|" + (req.recoveryGuard() != null ? req.recoveryGuard().sourceTaskId() : "")
                + "|" + (req.recoveryGuard() != null ? req.recoveryGuard().sourceOperationId() : "")
                + "|" + req.x() + "," + req.y() + "," + req.z()
                + "|" + req.before()
                + "->" + req.after();
        return FilesystemSecurity.sha256Hex(raw);
    }

    private static BridgeLedger.LedgerRecord buildCommittedRecord(
            ApplyBlockRequest req,
            String planKind,
            String payloadDigest,
            String outcome,
            String errorCode,
            String errorMessage,
            String observedBefore,
            String observedAfter,
            long causalSeq,
            String closedAt,
            String closureEvidence,
            String ownershipEvidence,
            long worldTick) {
        return new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.COMMITTED,
                req.serverInstanceId(),
                req.canonicalWorldId(),
                req.worldUid(),
                req.dimensionKey(),
                req.sessionEpoch(),
                req.taskId(),
                req.executionId(),
                req.operationId(),
                planKind,
                req.authorizedPlanId(),
                req.recoveryGuard() != null ? req.recoveryGuard().sourceTaskId() : null,
                req.recoveryGuard() != null ? req.recoveryGuard().sourceOperationId() : null,
                req.x(),
                req.y(),
                req.z(),
                req.before(),
                req.after(),
                payloadDigest,
                outcome,
                errorCode,
                errorMessage,
                observedBefore,
                observedAfter,
                causalSeq,
                closedAt,
                closureEvidence,
                ownershipEvidence,
                worldTick,
                null,
                closedAt);
    }

    private static JsonObject buildApplyResponseJson(
            BridgeLedger.LedgerRecord rec,
            boolean executedOnPrimaryThread,
            String threadName,
            boolean deduplicatedReplay,
            BlockMutationResult.TimingMetrics timings) {
        JsonObject out = new JsonObject();
        out.addProperty("outcome", rec.outcome());
        if (rec.errorCode() != null) {
            out.addProperty("errorCode", rec.errorCode());
        }
        if (rec.errorMessage() != null) {
            out.addProperty("errorMessage", rec.errorMessage());
        }
        out.addProperty("planKind", rec.planKind());
        out.addProperty("serverInstanceId", rec.serverInstanceId());
        out.addProperty("canonicalWorldId", rec.canonicalWorldId());
        out.addProperty("worldUid", rec.worldUid());
        if (rec.dimensionKey() != null) {
            out.addProperty("dimensionKey", rec.dimensionKey());
        }
        out.addProperty("taskId", rec.taskId());
        out.addProperty("executionId", rec.executionId());
        out.addProperty("operationId", rec.operationId());

        JsonObject pos = new JsonObject();
        pos.addProperty("x", rec.x());
        pos.addProperty("y", rec.y());
        pos.addProperty("z", rec.z());
        out.add("position", pos);

        out.addProperty("expectedBefore", rec.before());
        out.addProperty("requestedAfter", rec.after());
        if (rec.observedBefore() != null) {
            out.addProperty("observedBefore", rec.observedBefore());
        }
        if (rec.observedAfter() != null) {
            out.addProperty("observedAfter", rec.observedAfter());
        }
        out.addProperty("causalSeq", rec.causalSeq());
        out.addProperty("closedAt", rec.closedAt());
        out.addProperty("closureEvidence", rec.closureEvidence());
        if (rec.ownershipEvidence() != null) {
            out.addProperty("ownershipEvidence", rec.ownershipEvidence());
        }
        if (rec.worldTick() != null) {
            out.addProperty("worldTick", rec.worldTick());
        }
        out.addProperty("executedOnPrimaryThread", executedOnPrimaryThread);
        out.addProperty("threadName", threadName);
        out.addProperty("deduplicatedReplay", deduplicatedReplay);
        out.add("timings", timings.toJson());
        return out;
    }

    /**
     * Emits an ADR-0008 v2 {@code ClosedWrite} JSON object directly matching
     * {@code @voxelmind/shared}'s {@code validateClosedWrite()} schema.
     */
    public static JsonObject buildClosedResolutionJson(BridgeLedger.LedgerRecord rec) {
        JsonObject out = new JsonObject();
        out.addProperty("evidenceVersion", RegionReader.EVIDENCE_CONTRACT_VERSION);
        out.addProperty("worldId", rec.canonicalWorldId());
        out.addProperty("operationId", rec.operationId());
        out.addProperty("processing", "CLOSED");
        out.addProperty("outcome", rec.outcome());
        out.addProperty("closureEvidence", rec.closureEvidence());
        out.addProperty("closedAt", rec.closedAt());
        if (rec.causalSeq() != null) {
            out.addProperty("causalSeq", rec.causalSeq());
        }
        if ("APPLIED".equals(rec.outcome()) && rec.ownershipEvidence() != null) {
            out.addProperty("ownershipEvidence", rec.ownershipEvidence());
        }
        return out;
    }

    /**
     * Emits an ADR-0008 v2 {@code UnclosedWriteResolution} JSON object directly matching
     * {@code @voxelmind/shared}'s {@code validateWriteResolution()} schema.
     */
    public static JsonObject buildUnclosedResolutionJson(String operationId, String processing) {
        JsonObject out = new JsonObject();
        out.addProperty("operationId", operationId);
        out.addProperty("processing", processing);
        out.addProperty("outcome", "UNKNOWN");
        return out;
    }

    private List<String> collectLivePluginNames() {
        Plugin[] plugins = plugin.getServer().getPluginManager().getPlugins();
        List<String> names = new ArrayList<>(plugins.length);
        for (Plugin p : plugins) {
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
                    "TIMEOUT", "Paper main-thread durable write/resolve operation timed out");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED", "Interrupted while awaiting Paper main-thread operation");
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
                    "Main-thread operation failed: " + (cause != null ? cause.getMessage() : ex.getMessage()));
        }
    }

    private static void assertNotMainThread() {
        if (Bukkit.isPrimaryThread()) {
            throw new IllegalStateException(
                    "Refusing to block primary Minecraft server thread on Future.get()");
        }
    }

    private static final class BukkitMutableBlockSource
            implements ConditionalBlockWriter.MutableWorldBlockSource {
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
            Material material = BlockMutationValidator.AIR_BLOCK_ID.equals(blockId)
                    ? BlockMutationValidator.resolveRecoveryMaterial(blockId)
                    : BlockMutationValidator.resolveBuildMaterial(blockId);
            Block block = world.getBlockAt(x, y, z);
            block.setType(material, applyPhysics);
        }
    }

    public record RecoveryGuardInput(
            String sourceTaskId, String sourceOperationId, String ownershipEvidence) {}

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
            Map<String, String> blockStateProperties,
            RecoveryGuardInput recoveryGuard) {}

    public record ResolveWriteRequest(
            String worldUid,
            String canonicalWorldId,
            String operationId,
            boolean fencePriorSessions) {}

    public record VerifyOwnershipRequest(
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String dimensionKey,
            String sourceTaskId,
            String sourceOperationId,
            int x,
            int y,
            int z,
            String block,
            String ownershipEvidence) {}

    private record MainThreadApplyOutcome(
            String outcome,
            String errorCode,
            String errorMessage,
            String preMutationAbortCode,
            String preMutationAbortMessage,
            String observedBefore,
            String observedAfter,
            long causalSeq,
            String closedAt,
            long ownershipGenerationSeq,
            long worldTick,
            boolean executedOnPrimaryThread,
            String threadName,
            BlockMutationResult.TimingMetrics timings) {}

    private record VerifyOwnershipMainOutcome(
            boolean owned,
            String reason,
            OwnershipLedger.OwnershipEntry entry,
            boolean shouldPersistExternalInvalidation) {

        static VerifyOwnershipMainOutcome owned(OwnershipLedger.OwnershipEntry entry) {
            return new VerifyOwnershipMainOutcome(true, null, entry, false);
        }

        static VerifyOwnershipMainOutcome denied(String reason, boolean persistInvalidation) {
            return new VerifyOwnershipMainOutcome(false, reason, null, persistInvalidation);
        }
    }
}
