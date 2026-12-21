package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.ipc.BridgeUdsServer;
import dev.voxelmind.bridge.ledger.SessionFenceStore;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.world.BlockMutationValidator;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.channels.Channels;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Properties;
import java.util.UUID;
import java.util.logging.Logger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class BridgeV1ProtocolTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);
    private static final WorldIdentityService.WorldIdentity IDENTITY =
            new WorldIdentityService.WorldIdentity(
                    SERVER_ID, "ledger06_world", WORLD_UID, DIM_KEY, CANONICAL_ID, -64, 320);

    @Test
    void validatesRecoveryPolicyAndBridgeV1ConfigBoundaries() {
        // Recovery policy allows stone/oak_planks -> air ONLY
        assertEquals("minecraft:air",
                BlockMutationValidator.validateRecoveryPolicy("minecraft:stone", "minecraft:air", null).blockId());
        assertEquals("minecraft:air",
                BlockMutationValidator.validateRecoveryPolicy("minecraft:oak_planks", "minecraft:air", null).blockId());

        // Recovery to non-air -> FORBIDDEN
        var toSolid = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateRecoveryPolicy("minecraft:stone", "minecraft:oak_planks", null));
        assertEquals("FORBIDDEN", toSolid.getErrorCode());

        // Recovery from disallowed block (e.g. bedrock/dirt) -> UNSUPPORTED
        var fromBedrock = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateRecoveryPolicy("minecraft:bedrock", "minecraft:air", null));
        assertEquals("UNSUPPORTED", fromBedrock.getErrorCode());

        // bridge-v1 config accepts valid testFaultHook only in bridge-v1
        Properties props = new Properties();
        props.setProperty("mode", "bridge-v1");
        props.setProperty("runtimeDir", "/tmp/rt");
        props.setProperty("dataDir", "/tmp/data");
        props.setProperty("worldName", "ledger06_world");
        props.setProperty("authorizedPlanId", "plan-06");
        props.setProperty("writeApprovalToken", "tok-06");
        props.setProperty("allowedWriteBounds", "-20,-64,-20:20,319,20");
        props.setProperty("testFaultHookEnabled", "true");
        props.setProperty("testFaultHookPoint", "AFTER_INTENT_PERSIST");
        var cfg = VoxelMindBridgePlugin.parseBootstrapConfig(props);
        assertEquals("bridge-v1", cfg.mode());
        assertTrue(cfg.testFaultHookEnabled());
        assertEquals("AFTER_INTENT_PERSIST", cfg.testFaultHookPoint());

        // testFaultHook forbidden in read-only
        Properties ro = new Properties();
        ro.setProperty("mode", "read-only");
        ro.setProperty("runtimeDir", "/tmp/rt");
        ro.setProperty("dataDir", "/tmp/data");
        ro.setProperty("worldName", "obs04_world");
        ro.setProperty("testFaultHookEnabled", "true");
        assertThrows(IllegalArgumentException.class, () -> VoxelMindBridgePlugin.parseBootstrapConfig(ro));
    }

    @Test
    void enforcesHonestCapabilitiesAndDurableSessionFencingOverLiveUds(@TempDir Path tempDir)
            throws IOException {
        Path rtDir = tempDir.resolve("rt");
        Path dataDir = tempDir.resolve("data");
        SessionFenceStore fenceStore = SessionFenceStore.loadOrCreate(dataDir, SERVER_ID);

        var isolation = new ExclusiveEditingGuard.ServerIsolationSnapshot(
                "127.0.0.1", true, true, true, 0, List.of("VoxelMindBridge"), false, false, false);
        var continuity = ShutdownCheckpointManager.ContinuityReport.initial("INITIAL_BOOT", "ok", "0".repeat(64));
        var guard = new ExclusiveEditingGuard(
                "VoxelMindBridge", UUID.fromString(WORLD_UID), isolation, continuity, Logger.getLogger("t"));

        BridgeUdsServer server = new BridgeUdsServer(
                rtDir,
                Logger.getLogger("BridgeV1ProtocolTest"),
                BridgeUdsServer.BridgeMode.BRIDGE_V1,
                new BridgeUdsServer.BridgeRequestDispatcher() {
                    @Override
                    public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                        return BridgeUdsServer.buildBridgeV1HandshakeValue(
                                IDENTITY,
                                sessionEpoch,
                                fenceStore.getMinAcceptedSessionEpoch(),
                                0L,
                                guard,
                                continuity,
                                true);
                    }

                    @Override
                    public JsonObject handleHealth(long sessionEpoch) {
                        JsonObject out = new JsonObject();
                        out.addProperty("ready", true);
                        out.addProperty("sessionEpoch", sessionEpoch);
                        return out;
                    }

                    @Override
                    public JsonObject handleWorldResolveWrite(
                            JsonObject payload, long sessionEpoch, Runnable closeOtherActiveSessions) {
                        closeOtherActiveSessions.run();
                        try {
                            fenceStore.raiseMinAcceptedSessionEpoch(sessionEpoch);
                        } catch (IOException ex) {
                            throw new RuntimeException(ex);
                        }
                        JsonObject out = new JsonObject();
                        out.addProperty("operationId", payload.get("operationId").getAsString());
                        out.addProperty("processing", "CLOSED");
                        out.addProperty("outcome", "NOT_APPLIED");
                        return out;
                    }
                },
                fenceStore);

        server.start();
        try {
            String token = Files.readString(server.getTokenPath(), StandardCharsets.UTF_8).trim();
            try (SocketChannel writerCh = SocketChannel.open(StandardProtocolFamily.UNIX);
                    SocketChannel resolverCh = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                writerCh.connect(UnixDomainSocketAddress.of(server.getSocketPath()));
                resolverCh.connect(UnixDomainSocketAddress.of(server.getSocketPath()));

                JsonObject hs1 = sendAndReceive(
                        writerCh,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"h1\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"writer\","
                                + "\"expectedCanonicalWorldId\":\"" + CANONICAL_ID + "\"}}");
                assertTrue(hs1.get("ok").getAsBoolean());
                JsonObject caps = hs1.getAsJsonObject("value").getAsJsonObject("capabilities");
                assertTrue(caps.get("stage06DurableLedgerReady").getAsBoolean());
                assertTrue(caps.get("stage06ClosureEvidenceReady").getAsBoolean());
                assertTrue(caps.get("stage06OwnershipLedgerReady").getAsBoolean());
                assertFalse(caps.get("stage07WorldPortAdapterReady").getAsBoolean());
                assertFalse(caps.get("stage08CliIntegrationReady").getAsBoolean());
                assertFalse(caps.get("productWriteReady").getAsBoolean());
                long writerEpoch = hs1.getAsJsonObject("value").get("sessionEpoch").getAsLong();

                JsonObject hs2 = sendAndReceive(
                        resolverCh,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"h2\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"resolver\","
                                + "\"expectedCanonicalWorldId\":\"" + CANONICAL_ID + "\"}}");
                assertTrue(hs2.get("ok").getAsBoolean());
                long resolverEpoch = hs2.getAsJsonObject("value").get("sessionEpoch").getAsLong();
                assertTrue(resolverEpoch > writerEpoch);

                // Calling world.resolveWrite(fencePriorSessions: true) closes writerCh & raises durable fence
                JsonObject res = sendAndReceive(
                        resolverCh,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r1\",\"method\":\"world.resolveWrite\","
                                + "\"payload\":{\"worldUid\":\"" + WORLD_UID + "\",\"operationId\":\"op-unseen\","
                                + "\"fencePriorSessions\":true,\"sessionEpoch\":" + resolverEpoch + "}}");
                assertTrue(res.get("ok").getAsBoolean());
                assertEquals("CLOSED", res.getAsJsonObject("value").get("processing").getAsString());
                assertFalse(fenceStore.isEpochAccepted(writerEpoch));
                assertTrue(fenceStore.isEpochAccepted(resolverEpoch));
            }
        } finally {
            server.stop();
        }
    }

    private static JsonObject sendAndReceive(SocketChannel ch, String jsonLine) throws IOException {
        OutputStream out = Channels.newOutputStream(ch);
        out.write((jsonLine + "\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
        BufferedReader reader = new BufferedReader(
                new InputStreamReader(Channels.newInputStream(ch), StandardCharsets.UTF_8));
        String line = reader.readLine();
        assertTrue(line != null && !line.isEmpty());
        return JsonParser.parseString(line).getAsJsonObject();
    }
}
