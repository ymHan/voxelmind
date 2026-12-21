package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.ledger.BridgeLedger;
import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.ledger.SessionFenceStore;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class BridgeLedgerAndFenceTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);

    private static BridgeLedger.LedgerRecord intent(String opId, String digest) {
        return new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.IN_PROGRESS,
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                2L,
                "task-1",
                "exec-1",
                opId,
                "BUILD",
                "plan-06",
                null,
                null,
                1,
                3,
                1,
                "minecraft:air",
                "minecraft:stone",
                digest,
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
    }

    @Test
    void persistsIntentCommittedTombstoneAndPriorCrashUnknownAcrossRestarts(@TempDir Path dir)
            throws IOException {
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dir, SERVER_ID);
        BridgeLedger ledger = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, false);
        assertFalse(ledger.isCorrupted());

        // 1. op-1: IN_PROGRESS -> COMMITTED(APPLIED)
        var in1 = ledger.appendInProgressIntent(intent("op-1", "digest-1"));
        assertEquals(BridgeLedger.AppendIntentStatus.CREATED, in1.status());

        // Duplicate same digest while IN_PROGRESS -> ALREADY_IN_PROGRESS
        var dupInFlight = ledger.appendInProgressIntent(intent("op-1", "digest-1"));
        assertEquals(BridgeLedger.AppendIntentStatus.ALREADY_IN_PROGRESS, dupInFlight.status());

        // Different payload digest -> PAYLOAD_CONFLICT
        var conflict = ledger.appendInProgressIntent(intent("op-1", "digest-different"));
        assertEquals(BridgeLedger.AppendIntentStatus.PAYLOAD_CONFLICT, conflict.status());

        String closedAt = BridgeLedger.nowUtcMillis();
        String ownEv = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "task-1", "op-1", 1, 3, 1, "minecraft:air", "minecraft:stone", 1L));
        String clsEv = signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                SERVER_ID, CANONICAL_ID, "op-1", "APPLIED", closedAt, 1L, ownEv));

        ledger.appendCommittedResult(new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.COMMITTED,
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                2L,
                "task-1",
                "exec-1",
                "op-1",
                "BUILD",
                "plan-06",
                null,
                null,
                1,
                3,
                1,
                "minecraft:air",
                "minecraft:stone",
                "digest-1",
                "APPLIED",
                null,
                null,
                "minecraft:air",
                "minecraft:stone",
                1L,
                closedAt,
                clsEv,
                ownEv,
                100L,
                null,
                closedAt));

        // 2. op-2: IN_PROGRESS left uncommitted (simulates SIGKILL crash before COMMITTED)
        var in2 = ledger.appendInProgressIntent(intent("op-2", "digest-2"));
        assertEquals(BridgeLedger.AppendIntentStatus.CREATED, in2.status());

        // 3. op-3: TOMBSTONED(NOT_APPLIED)
        String tombCls = signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                SERVER_ID, CANONICAL_ID, "op-3", "NOT_APPLIED", closedAt, 2L, null));
        ledger.appendTombstone(new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.TOMBSTONED,
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                2L,
                null,
                null,
                "op-3",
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
                2L,
                closedAt,
                tombCls,
                null,
                null,
                2L,
                closedAt));

        // Simulate restart: reopen from disk
        BridgeLedger reopened = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
        assertFalse(reopened.isCorrupted());
        assertEquals(1, reopened.getPriorCrashInProgressCount());
        assertEquals(BridgeLedger.OperationState.COMMITTED, reopened.getEntry("op-1").state());
        assertEquals(BridgeLedger.OperationState.IN_PROGRESS_PRIOR_CRASH, reopened.getEntry("op-2").state());
        assertEquals(BridgeLedger.OperationState.TOMBSTONED, reopened.getEntry("op-3").state());

        // Re-submitting op-1 same payload -> ALREADY_COMMITTED_SAME_PAYLOAD
        assertEquals(
                BridgeLedger.AppendIntentStatus.ALREADY_COMMITTED_SAME_PAYLOAD,
                reopened.appendInProgressIntent(intent("op-1", "digest-1")).status());
        // Re-submitting op-3 tombstoned -> ALREADY_TOMBSTONED
        assertEquals(
                BridgeLedger.AppendIntentStatus.ALREADY_TOMBSTONED,
                reopened.appendInProgressIntent(intent("op-3", "digest-3")).status());

        // Close op-2 prior crash as CRASH_CLOSED_UNKNOWN (ownership=null)
        String unkCls = signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                SERVER_ID, CANONICAL_ID, "op-2", "UNKNOWN", closedAt, 3L, null));
        reopened.appendCrashClosedUnknown(new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.CRASH_CLOSED_UNKNOWN,
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                3L,
                null,
                null,
                "op-2",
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
                "prior crash",
                null,
                null,
                3L,
                closedAt,
                unkCls,
                null,
                null,
                3L,
                closedAt));
        assertEquals(BridgeLedger.OperationState.CRASH_CLOSED_UNKNOWN, reopened.getEntry("op-2").state());
    }

    @Test
    void recoversIncompleteTailSafelyButFailsClosedOnMidFileCorruptionOrWorldMismatch(@TempDir Path dir)
            throws IOException {
        BridgeLedger ledger = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, false);
        ledger.appendInProgressIntent(intent("op-tail-ok", "d1"));

        // 1. Append partial torn last line (simulates SIGKILL mid-write) -> safely truncated
        Path file = dir.resolve(BridgeLedger.LEDGER_FILE_NAME);
        Files.writeString(file, "{\"v\":1,\"seq\":2,\"sha256\":\"partial", StandardOpenOption.APPEND);
        BridgeLedger recovered = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
        assertFalse(recovered.isCorrupted());
        assertTrue(recovered.wasTruncatedTailRecovered());
        assertNotNull(recovered.getEntry("op-tail-ok"));

        // 2. Opening with wrong worldUid -> fail-closed corrupted
        BridgeLedger wrongWorld = BridgeLedger.open(
                dir, SERVER_ID, CANONICAL_ID, "99999999-bbbb-cccc-dddd-eeeeeeeeeeee", true);
        assertTrue(wrongWorld.isCorrupted());

        // 3. Mid-file corruption -> fail-closed corrupted
        recovered.appendInProgressIntent(intent("op-second", "d2"));
        String content = Files.readString(file, StandardCharsets.UTF_8);
        String tampered = content.replace("op-tail-ok", "op-tampered");
        Files.writeString(file, tampered, StandardCharsets.UTF_8);
        BridgeLedger badMid = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
        assertTrue(badMid.isCorrupted());
        assertThrows(IOException.class, () -> badMid.appendInProgressIntent(intent("op-after-bad", "d3")));

        // 4. Missing expected ledger file -> fail-closed corrupted
        Files.delete(file);
        BridgeLedger missing = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
        assertTrue(missing.isCorrupted());
    }

    @Test
    void persistsMonotonicSessionEpochsAndFencesAcrossRestarts(@TempDir Path dir) throws IOException {
        SessionFenceStore store1 = SessionFenceStore.loadOrCreate(dir, SERVER_ID);
        assertFalse(store1.isCorrupted());
        long e1 = store1.allocateNextSessionEpoch();
        long e2 = store1.allocateNextSessionEpoch();
        assertEquals(1L, e1);
        assertEquals(2L, e2);
        assertTrue(store1.isEpochAccepted(e1));

        // Fence prior sessions up to e2 -> e1 permanently rejected, e2 still accepted
        long floor = store1.raiseMinAcceptedSessionEpoch(e2);
        assertEquals(2L, floor);
        assertFalse(store1.isEpochAccepted(e1));
        assertTrue(store1.isEpochAccepted(e2));

        // Restart: ALL prior boot epochs (including e2) are immediately fenced!
        SessionFenceStore store2 = SessionFenceStore.loadOrCreate(dir, SERVER_ID);
        assertFalse(store2.isCorrupted());
        assertFalse(store2.isEpochAccepted(e1));
        assertFalse(store2.isEpochAccepted(e2));
        long e3 = store2.allocateNextSessionEpoch();
        assertEquals(3L, e3);
        assertTrue(store2.isEpochAccepted(e3));

        // Corrupted fence file -> fail-closed
        Files.writeString(dir.resolve(SessionFenceStore.SESSION_FENCE_FILE), "{bad json", StandardCharsets.UTF_8);
        SessionFenceStore bad = SessionFenceStore.loadOrCreate(dir, SERVER_ID);
        assertTrue(bad.isCorrupted());
        assertFalse(bad.isEpochAccepted(e3));
    }

    @Test
    void signsAndVerifiesMcClsV2ClosureAndMcOwnV2OwnershipDeterministically() {
        EvidenceSigner signer = EvidenceSigner.inMemoryForTests(SERVER_ID, "a".repeat(64), 0L);

        // Closure signing with ownershipEvidence
        var ownIn = new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "task-1", "op-1", -16, 3, -1, "minecraft:air", "minecraft:stone", 1L);
        String ownEv = signer.signOwnershipEvidence(ownIn);
        assertTrue(ownEv.startsWith("mcown-v2-"));
        assertTrue(signer.verifyOwnershipEvidence(ownIn, ownEv));
        // Tamper coordinate -> must fail
        assertFalse(signer.verifyOwnershipEvidence(
                new EvidenceSigner.OwnershipSigningInput(
                        SERVER_ID, CANONICAL_ID, "task-1", "op-1", -15, 3, -1,
                        "minecraft:air", "minecraft:stone", 1L),
                ownEv));

        var clsIn = new EvidenceSigner.ClosureSigningInput(
                SERVER_ID, CANONICAL_ID, "op-1", "APPLIED", "2026-12-21T04:00:00.000Z", 5L, ownEv);
        String clsEv = signer.signClosureEvidence(clsIn);
        assertTrue(clsEv.startsWith("mccls-v2-"));
        assertTrue(signer.verifyClosureEvidence(clsIn, clsEv));

        // Tamper operationId, worldId, outcome, closedAt, causalSeq -> all MUST fail
        assertFalse(signer.verifyClosureEvidence(
                new EvidenceSigner.ClosureSigningInput(
                        SERVER_ID, CANONICAL_ID, "op-2", "APPLIED", "2026-12-21T04:00:00.000Z", 5L, ownEv),
                clsEv));
        assertFalse(signer.verifyClosureEvidence(
                new EvidenceSigner.ClosureSigningInput(
                        SERVER_ID, CANONICAL_ID, "op-1", "UNKNOWN", "2026-12-21T04:00:00.000Z", 5L, ownEv),
                clsEv));
        assertFalse(signer.verifyClosureEvidence(
                new EvidenceSigner.ClosureSigningInput(
                        SERVER_ID, CANONICAL_ID, "op-1", "APPLIED", "2026-12-21T04:00:00.000Z", 6L, ownEv),
                clsEv));

        // NOT_APPLIED with non-null ownershipEvidence MUST throw IllegalArgumentException
        assertThrows(
                IllegalArgumentException.class,
                () -> signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                        SERVER_ID, CANONICAL_ID, "op-1", "NOT_APPLIED", "2026-12-21T04:00:00.000Z", 5L, ownEv)));
    }
}
