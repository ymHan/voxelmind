package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class CheckpointManagerTest {

    private static final PocWorldOperations.RegionBounds REGION =
            new PocWorldOperations.RegionBounds(0, 0, 0, 4, 4, 4);

    @Test
    void verifiesCleanRestartDetectsOfflineTamperAndPreventsSigkillReplay(@TempDir Path dataDir)
            throws IOException {
        ShutdownCheckpointManager m1 = new ShutdownCheckpointManager(dataDir);
        String serverId = m1.ensureServerInstanceId();
        String worldUid = "11111111-2222-3333-4444-555555555555";
        String dim = "minecraft:overworld";
        String canonical = "mc-paper:" + serverId + ":" + worldUid + ":" + dim;

        // Boot 1: initial boot -> clean shutdown
        var r1 = m1.evaluateAndBeginSession(worldUid, dim, canonical, REGION, "hash-a", Map.of("r.0.0.mca", "m1"), 0);
        assertTrue(r1.exclusiveContinuityIntact());
        assertEquals("INITIAL_BOOT", r1.code());
        m1.writeCleanShutdownCheckpoint(worldUid, dim, canonical, REGION, "hash-b", Map.of("r.0.0.mca", "m2"), 2);

        // Boot 2: clean restart with matching hash -> intact & priorOwnershipTrusted
        ShutdownCheckpointManager m2 = new ShutdownCheckpointManager(dataDir);
        var r2 = m2.evaluateAndBeginSession(worldUid, dim, canonical, REGION, "hash-b", Map.of("r.0.0.mca", "m2"), 0);
        assertTrue(r2.exclusiveContinuityIntact());
        assertTrue(r2.priorOwnershipTrusted());
        assertTrue(r2.lastCleanShutdownVerified());
        assertEquals("CLEAN_CONTINUITY_VERIFIED", r2.code());

        // Simulate SIGKILL on Boot 2 with ZERO block changes (do NOT call writeCleanShutdownCheckpoint!)
        // Boot 3: block state hash STILL equals "hash-b", yet active-session.json survived -> MUST detect crash!
        ShutdownCheckpointManager m3 = new ShutdownCheckpointManager(dataDir);
        var r3 = m3.evaluateAndBeginSession(worldUid, dim, canonical, REGION, "hash-b", Map.of("r.0.0.mca", "m2"), 0);
        assertFalse(r3.exclusiveContinuityIntact());
        assertFalse(r3.priorOwnershipTrusted());
        assertEquals("UNCLEAN_PREVIOUS_SHUTDOWN", r3.code());

        // Cleanly close Boot 3
        m3.writeCleanShutdownCheckpoint(worldUid, dim, canonical, REGION, "hash-b", Map.of("r.0.0.mca", "m2"), 0);

        // Boot 4: offline block modification changed logical state hash -> MUST detect tamper!
        ShutdownCheckpointManager m4 = new ShutdownCheckpointManager(dataDir);
        var r4 = m4.evaluateAndBeginSession(
                worldUid, dim, canonical, REGION, "hash-tampered", Map.of("r.0.0.mca", "m3"), 0);
        assertFalse(r4.exclusiveContinuityIntact());
        assertFalse(r4.priorOwnershipTrusted());
        assertEquals("OFFLINE_WORLD_TAMPER_DETECTED", r4.code());
        m4.writeCleanShutdownCheckpoint(worldUid, dim, canonical, REGION, "hash-tampered", Map.of("r.0.0.mca", "m3"), 0);

        // Boot 5: corrupted checkpoint file -> MUST reject
        Files.writeString(dataDir.resolve(ShutdownCheckpointManager.CHECKPOINT_FILE), "{truncated", StandardCharsets.UTF_8);
        ShutdownCheckpointManager m5 = new ShutdownCheckpointManager(dataDir);
        var r5 = m5.evaluateAndBeginSession(
                worldUid, dim, canonical, REGION, "hash-tampered", Map.of("r.0.0.mca", "m3"), 0);
        assertFalse(r5.exclusiveContinuityIntact());
        assertEquals("CHECKPOINT_CORRUPTED", r5.code());
        m5.writeCleanShutdownCheckpoint(worldUid, dim, canonical, REGION, "hash-tampered", Map.of("r.0.0.mca", "m3"), 0);

        // Boot 6: wrong world UID with existing checkpoint -> CHECKPOINT_WORLD_MISMATCH
        ShutdownCheckpointManager m6 = new ShutdownCheckpointManager(dataDir);
        var r6 = m6.evaluateAndBeginSession(
                "99999999-9999-9999-9999-999999999999",
                dim,
                "mc-paper:" + serverId + ":99999999-9999-9999-9999-999999999999:" + dim,
                REGION,
                "hash-tampered",
                Map.of("r.0.0.mca", "m3"),
                0);
        assertFalse(r6.exclusiveContinuityIntact());
        assertEquals("CHECKPOINT_WORLD_MISMATCH", r6.code());
    }
}
