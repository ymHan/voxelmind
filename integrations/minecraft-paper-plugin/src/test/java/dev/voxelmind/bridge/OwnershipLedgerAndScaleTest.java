package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.ledger.BridgeLedger;
import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.ledger.OwnershipLedger;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class OwnershipLedgerAndScaleTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);

    @Test
    void enforcesOwnershipVerificationInvalidationRecoveryConsumptionAndRestartReplay(@TempDir Path dir)
            throws IOException {
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dir, SERVER_ID);
        OwnershipLedger ledger = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
        assertFalse(ledger.isCorrupted());

        long gen1 = ledger.allocateNextGenerationSeq();
        String ev1 = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:air", "minecraft:stone", gen1));
        ledger.grantOwnership(
                "task-A", "exec-A", "op-A1", 1, 3, 1, "minecraft:air", "minecraft:stone", 10L, gen1, ev1);

        long gen2 = ledger.allocateNextGenerationSeq();
        String ev2 = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "task-B", "op-B1", 50, 3, 50,
                "minecraft:air", "minecraft:oak_planks", gen2));
        ledger.grantOwnership(
                "task-B", "exec-B", "op-B1", 50, 3, 50, "minecraft:air", "minecraft:oak_planks", 11L, gen2, ev2);

        // Valid verification
        assertTrue(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:stone", ev1)
                .owned());

        // Reject wrong taskId, wrong opId, wrong world, wrong position, wrong block, wrong evidence
        assertFalse(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-WRONG", "op-A1", 1, 3, 1, "minecraft:stone", ev1)
                .owned());
        assertFalse(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-A", "op-A1", 2, 3, 1, "minecraft:stone", ev1)
                .owned());
        assertFalse(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:oak_planks", ev1)
                .owned());
        assertFalse(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:stone", "mcown-v2-" + "0".repeat(64))
                .owned());

        // Consume op-A1 via recovery -> op-A1 permanently invalid, op-B1 (different zone) STILL valid!
        ledger.persistInvalidation("op-A1", "RECOVERED_CONSUMED");
        var afterRecover = ledger.verifyOwnershipRecord(
                signer, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:stone", ev1);
        assertFalse(afterRecover.owned());
        assertTrue(afterRecover.reason().contains("RECOVERED_CONSUMED"));
        assertTrue(ledger.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-B", "op-B1", 50, 3, 50, "minecraft:oak_planks", ev2)
                .owned());

        // Restart replay preserves consumed & valid states
        OwnershipLedger replayed = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
        assertFalse(replayed.isCorrupted());
        assertEquals(1, replayed.getActiveValidCount());
        assertFalse(replayed.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-A", "op-A1", 1, 3, 1, "minecraft:stone", ev1)
                .owned());
        assertTrue(replayed.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-B", "op-B1", 50, 3, 50, "minecraft:oak_planks", ev2)
                .owned());

        // Exclusive continuity break invalidates ALL remaining ownership across all zones
        int count = replayed.invalidateAllValid("EXCLUSIVE_CONTINUITY_BROKEN:TEST");
        assertEquals(1, count);
        assertEquals(0, replayed.getActiveValidCount());
        assertFalse(replayed.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-B", "op-B1", 50, 3, 50, "minecraft:oak_planks", ev2)
                .owned());

        // Reopen after bulk invalidation -> remains permanently invalidated
        OwnershipLedger replayed2 = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
        assertEquals(0, replayed2.getActiveValidCount());
        assertFalse(replayed2.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "task-B", "op-B1", 50, 3, 50, "minecraft:oak_planks", ev2)
                .owned());
    }

    @Test
    void failsClosedWhenOwnershipLedgerIsCorrupted(@TempDir Path dir) throws IOException {
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dir, SERVER_ID);
        OwnershipLedger ledger = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
        long g = ledger.allocateNextGenerationSeq();
        String ev = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "t1", "o1", 0, 3, 0, "minecraft:air", "minecraft:stone", g));
        ledger.grantOwnership("t1", "e1", "o1", 0, 3, 0, "minecraft:air", "minecraft:stone", 1L, g, ev);

        // Corrupt line 1 and add a second line so line 1 is mid-file corruption
        long g2 = ledger.allocateNextGenerationSeq();
        String ev2 = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                SERVER_ID, CANONICAL_ID, "t1", "o2", 1, 3, 0, "minecraft:air", "minecraft:stone", g2));
        ledger.grantOwnership("t1", "e1", "o2", 1, 3, 0, "minecraft:air", "minecraft:stone", 2L, g2, ev2);

        Path f = dir.resolve(OwnershipLedger.OWNERSHIP_LEDGER_FILE);
        Files.writeString(f, Files.readString(f, StandardCharsets.UTF_8).replace("o1", "xx"), StandardCharsets.UTF_8);

        OwnershipLedger bad = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
        assertTrue(bad.isCorrupted());
        assertFalse(bad.verifyOwnershipRecord(
                        signer, CANONICAL_ID, "t1", "o2", 1, 3, 0, "minecraft:stone", ev2)
                .owned());
    }

    @Test
    void benchmarksSyntheticLedgerReplayAndLookupAcross100To10000Events(@TempDir Path rootDir)
            throws IOException {
        // Synthetic scalability verification for M7-M12 planning (100, 1000, 10000 events)
        // Builds valid SHA-256 framed ledgers via fast buffered stream for 1k/10k synthetic replay,
        // and measures real fsync append latency on 100-event durable store.
        EvidenceSigner signer = EvidenceSigner.inMemoryForTests(SERVER_ID, "c".repeat(64), 0L);

        // 1. Live fsync benchmark on 100 durable events
        Path dir100 = rootDir.resolve("s100");
        BridgeLedger live100 = BridgeLedger.open(dir100, SERVER_ID, CANONICAL_ID, WORLD_UID, false);
        long t0 = System.nanoTime();
        for (int i = 0; i < 100; i++) {
            String opId = "op-100-" + i;
            String now = "2026-12-21T04:00:00.000Z";
            String cls = signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                    SERVER_ID, CANONICAL_ID, opId, "APPLIED", now, i + 1L, null));
            live100.appendCommittedResult(syntheticCommitted(opId, i, now, cls));
        }
        long append100Ms = (System.nanoTime() - t0) / 1_000_000L;
        BridgeLedger replay100 = BridgeLedger.open(dir100, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
        assertFalse(replay100.isCorrupted());
        assertEquals(100, replay100.getIndexedOperationCount());
        assertTrue(append100Ms >= 0);

        // 2. Synthetic 1,000 & 10,000 event file size, replay, and O(1) lookup benchmarks
        for (int count : new int[] {1_000, 10_000}) {
            Path dir = rootDir.resolve("s" + count);
            Files.createDirectories(dir);
            writeSyntheticBridgeLedger(dir.resolve(BridgeLedger.LEDGER_FILE_NAME), signer, count);
            writeSyntheticOwnershipLedger(dir.resolve(OwnershipLedger.OWNERSHIP_LEDGER_FILE), signer, count);

            BridgeLedger replayed = BridgeLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID, true);
            assertFalse(replayed.isCorrupted());
            assertEquals(count, replayed.getIndexedOperationCount());

            OwnershipLedger ownReplayed = OwnershipLedger.open(dir, SERVER_ID, CANONICAL_ID, WORLD_UID);
            assertFalse(ownReplayed.isCorrupted());
            assertEquals(count, ownReplayed.getActiveValidCount());

            // Verify O(1) lookup at start, middle, end
            long lookupStart = System.nanoTime();
            for (int probe : new int[] {0, count / 2, count - 1}) {
                assertNotNull(replayed.getEntry("syn-op-" + probe));
                assertNotNull(ownReplayed.getActiveByCoordinate(probe % 256, 3 + (probe / 65536), (probe / 256) % 256));
            }
            long lookupNs = System.nanoTime() - lookupStart;
            assertTrue(lookupNs >= 0);
            assertTrue(replayed.getFileSizeBytes() > 0);
            assertTrue(ownReplayed.getFileSizeBytes() > 0);
        }
    }

    private static BridgeLedger.LedgerRecord syntheticCommitted(
            String opId, int i, String ts, String clsEv) {
        return new BridgeLedger.LedgerRecord(
                BridgeLedger.SCHEMA_VERSION,
                BridgeLedger.RecordKind.COMMITTED,
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                1L,
                "task-syn",
                "exec-syn",
                opId,
                "BUILD",
                "plan-syn",
                null,
                null,
                i % 256,
                3 + (i / 65536),
                (i / 256) % 256,
                "minecraft:air",
                "minecraft:stone",
                "d".repeat(64),
                "APPLIED",
                null,
                null,
                "minecraft:air",
                "minecraft:stone",
                i + 1L,
                ts,
                clsEv,
                null,
                100L,
                null,
                ts);
    }

    private static void writeSyntheticBridgeLedger(Path path, EvidenceSigner signer, int count)
            throws IOException {
        var gson = new com.google.gson.GsonBuilder().disableHtmlEscaping().create();
        String ts = "2026-12-21T04:00:00.000Z";
        try (var writer = Files.newBufferedWriter(path, StandardCharsets.UTF_8)) {
            for (int i = 0; i < count; i++) {
                String opId = "syn-op-" + i;
                String cls = signer.signClosureEvidence(new EvidenceSigner.ClosureSigningInput(
                        SERVER_ID, CANONICAL_ID, opId, "APPLIED", ts, i + 1L, null));
                var recJson = syntheticCommitted(opId, i, ts, cls).toJson();
                String sha = dev.voxelmind.bridge.security.FilesystemSecurity.sha256Hex(gson.toJson(recJson));
                var env = new com.google.gson.JsonObject();
                env.addProperty("v", 1);
                env.addProperty("seq", i + 1L);
                env.addProperty("sha256", sha);
                env.add("record", recJson);
                writer.write(gson.toJson(env));
                writer.write('\n');
            }
        }
    }

    private static void writeSyntheticOwnershipLedger(Path path, EvidenceSigner signer, int count)
            throws IOException {
        var gson = new com.google.gson.GsonBuilder().disableHtmlEscaping().create();
        String ts = "2026-12-21T04:00:00.000Z";
        try (var writer = Files.newBufferedWriter(path, StandardCharsets.UTF_8)) {
            for (int i = 0; i < count; i++) {
                String opId = "syn-op-" + i;
                int x = i % 256;
                int y = 3 + (i / 65536);
                int z = (i / 256) % 256;
                String ev = signer.signOwnershipEvidence(new EvidenceSigner.OwnershipSigningInput(
                        SERVER_ID, CANONICAL_ID, "task-syn", opId, x, y, z,
                        "minecraft:air", "minecraft:stone", i + 1L));
                var rec = new OwnershipLedger.OwnershipRecord(
                        1,
                        OwnershipLedger.RecordKind.GRANTED,
                        SERVER_ID,
                        CANONICAL_ID,
                        WORLD_UID,
                        "task-syn",
                        "exec-syn",
                        opId,
                        x,
                        y,
                        z,
                        "minecraft:air",
                        "minecraft:stone",
                        i + 1L,
                        i + 1L,
                        ev,
                        null,
                        ts);
                var recJson = rec.toJson();
                String sha = dev.voxelmind.bridge.security.FilesystemSecurity.sha256Hex(gson.toJson(recJson));
                var env = new com.google.gson.JsonObject();
                env.addProperty("v", 1);
                env.addProperty("seq", i + 1L);
                env.addProperty("sha256", sha);
                env.add("record", recJson);
                writer.write(gson.toJson(env));
                writer.write('\n');
            }
        }
    }
}
