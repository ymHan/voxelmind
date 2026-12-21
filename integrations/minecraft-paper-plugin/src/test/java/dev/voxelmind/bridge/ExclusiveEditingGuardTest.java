package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.util.List;
import java.util.UUID;
import java.util.logging.Logger;
import org.junit.jupiter.api.Test;

final class ExclusiveEditingGuardTest {

    private static final UUID WORLD_UUID = UUID.fromString("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    private static final Logger LOGGER = Logger.getLogger("ExclusiveEditingGuardTest");

    private static ExclusiveEditingGuard.ServerIsolationSnapshot cleanIsolation() {
        return new ExclusiveEditingGuard.ServerIsolationSnapshot(
                "127.0.0.1",
                true,
                true,
                true,
                0,
                List.of("VoxelMindBridge"),
                false,
                false,
                false);
    }

    private static ShutdownCheckpointManager.ContinuityReport cleanContinuity() {
        return ShutdownCheckpointManager.ContinuityReport.initial("INITIAL_BOOT", "ok", "0".repeat(64));
    }

    @Test
    void startsIntactOnlyWhenIsolationPluginsAndContinuityAreAllClean() {
        ExclusiveEditingGuard guard = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, cleanIsolation(), cleanContinuity(), LOGGER);
        assertTrue(guard.isExclusiveEditingIntact());
        assertEquals("INTACT", guard.getStatusLabel());
        assertDoesNotThrow(() -> guard.assertExclusiveIntactOnMainThread(List.of("VoxelMindBridge")));
    }

    @Test
    void taintsImmediatelyOnUnexpectedPluginsUnsafeConfigOrBrokenContinuity() {
        // 1. Unexpected plugin at startup
        var withExtraPlugin = new ExclusiveEditingGuard.ServerIsolationSnapshot(
                "127.0.0.1",
                true,
                true,
                true,
                0,
                List.of("VoxelMindBridge", "DummyExternalPlugin"),
                false,
                false,
                false);
        var g1 = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, withExtraPlugin, cleanContinuity(), LOGGER);
        assertFalse(g1.isExclusiveEditingIntact());
        assertEquals("UNEXPECTED_PLUGINS", g1.getFirstTaint().code());
        var ex1 = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> g1.assertExclusiveIntactOnMainThread(List.of("VoxelMindBridge")));
        assertEquals("FORBIDDEN", ex1.getErrorCode());

        // 2. Unsafe server config (e.g. RCON enabled or non-loopback IP or max-players > 0)
        var unsafeCfg = new ExclusiveEditingGuard.ServerIsolationSnapshot(
                "0.0.0.0", false, false, false, 20, List.of("VoxelMindBridge"), true, true, true);
        var violations = ExclusiveEditingGuard.evaluateServerIsolationConfig(unsafeCfg);
        assertTrue(violations.size() >= 6);
        var g2 = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, unsafeCfg, cleanContinuity(), LOGGER);
        assertFalse(g2.isExclusiveEditingIntact());
        assertEquals("UNSAFE_SERVER_CONFIG", g2.getFirstTaint().code());

        // 3. Broken startup continuity (SIGKILL / offline tamper)
        var brokenContinuity = ShutdownCheckpointManager.ContinuityReport.broken(
                "OFFLINE_WORLD_TAMPER_DETECTED", "tampered", "1".repeat(64), "2".repeat(64), false);
        var g3 = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, cleanIsolation(), brokenContinuity, LOGGER);
        assertFalse(g3.isExclusiveEditingIntact());
        assertEquals("CONTINUITY_BROKEN_OFFLINE_WORLD_TAMPER_DETECTED", g3.getFirstTaint().code());
    }

    @Test
    void blocksMutatingCommandsAndTaintsWhileAllowingReadOnlyDiagnosticCommands() {
        ExclusiveEditingGuard guard = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, cleanIsolation(), cleanContinuity(), LOGGER);

        // Read-only commands allowed without tainting
        assertFalse(guard.handleCommandAttempt("console", "stop"));
        assertFalse(guard.handleCommandAttempt("console", "plugins"));
        assertFalse(guard.handleCommandAttempt("console", "version"));
        assertFalse(guard.handleCommandAttempt("console", "list"));
        assertTrue(guard.isExclusiveEditingIntact());

        // Mutating commands (including namespaced variants) MUST be blocked and taint permanently
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("setblock 0 3 0 minecraft:stone"));
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("/minecraft:setblock 0 3 0 minecraft:stone"));
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("/fill 0 0 0 2 2 2 minecraft:air"));
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("execute in overworld run setblock 0 0 0 stone"));
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("forceload add 0 0"));
        assertTrue(ExclusiveEditingGuard.isMutatingCommand("op player1"));

        assertTrue(guard.handleCommandAttempt("console", "setblock 1 3 1 minecraft:stone"));
        assertFalse(guard.isExclusiveEditingIntact());
        assertEquals("BROKEN", guard.getStatusLabel());
        assertEquals(1L, guard.getBlockedExternalEventsCount());
        assertNotNull(guard.getFirstTaint());
        assertEquals("BLOCKED_MUTATING_COMMAND", guard.getFirstTaint().code());

        // All subsequent write assertions fail closed
        var ex = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> guard.assertExclusiveIntactOnMainThread(List.of("VoxelMindBridge")));
        assertEquals("FORBIDDEN", ex.getErrorCode());
    }

    @Test
    void taintsImmediatelyWhenUnauthorizedPluginAppearsDynamically() {
        ExclusiveEditingGuard guard = new ExclusiveEditingGuard(
                "VoxelMindBridge", WORLD_UUID, cleanIsolation(), cleanContinuity(), LOGGER);
        assertTrue(guard.isExclusiveEditingIntact());

        assertFalse(guard.handleDynamicPluginEnable("VoxelMindBridge"));
        assertTrue(guard.isExclusiveEditingIntact());

        assertTrue(guard.handleDynamicPluginEnable("RoguePlugin"));
        assertFalse(guard.isExclusiveEditingIntact());
        assertEquals("UNEXPECTED_PLUGIN_ENABLED", guard.getFirstTaint().code());
    }
}
