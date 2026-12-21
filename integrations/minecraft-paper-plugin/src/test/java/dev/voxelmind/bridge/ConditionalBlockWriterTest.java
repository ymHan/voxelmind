package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.ipc.BridgeUdsServer;
import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.world.BlockMutationResult;
import dev.voxelmind.bridge.world.ConditionalBlockWriter;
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
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.logging.Logger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class ConditionalBlockWriterTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);
    private static final WorldIdentityService.WorldIdentity IDENTITY =
            new WorldIdentityService.WorldIdentity(
                    SERVER_ID, "write05_world", WORLD_UID, DIM_KEY, CANONICAL_ID, -64, 320);
    private static final String PLAN_ID = "m3-stage05-plan-v1";
    private static final String APPROVAL_TOKEN = "stage05-approval-secret-0123456789abcdef";

    private static ConditionalBlockWriter newWriter(
            ExclusiveEditingGuard guard,
            EvidenceSigner signer,
            List<PocWorldOperations.RegionBounds> bounds) {
        return ConditionalBlockWriter.forUnitTests(
                signer, guard, PLAN_ID, APPROVAL_TOKEN, bounds);
    }

    private static ExclusiveEditingGuard newCleanGuard() {
        var isolation = new ExclusiveEditingGuard.ServerIsolationSnapshot(
                "127.0.0.1", true, true, true, 0, List.of("VoxelMindBridge"), false, false, false);
        var continuity = ShutdownCheckpointManager.ContinuityReport.initial(
                "INITIAL_BOOT", "ok", "0".repeat(64));
        return new ExclusiveEditingGuard(
                "VoxelMindBridge",
                UUID.fromString(WORLD_UID),
                isolation,
                continuity,
                Logger.getLogger("ConditionalBlockWriterTest"));
    }

    private static ConditionalBlockWriter.ApplyBlockRequest req(
            String opId, int x, int y, int z, String before, String after) {
        return new ConditionalBlockWriter.ApplyBlockRequest(
                SERVER_ID,
                CANONICAL_ID,
                WORLD_UID,
                DIM_KEY,
                1L,
                PLAN_ID,
                APPROVAL_TOKEN,
                "task-05",
                "exec-05",
                opId,
                x,
                y,
                z,
                before,
                after,
                Map.of());
    }

    @Test
    void executesAtomicConditionalWriteConflictDedupAndRaceDeterministically() throws Exception {
        var guard = newCleanGuard();
        var signer = EvidenceSigner.inMemoryForTests(SERVER_ID, "a".repeat(64), 10L);
        var bounds = List.of(
                new PocWorldOperations.RegionBounds(-40, -64, -40, 40, 319, 40));
        var writer = newWriter(guard, signer, bounds);
        var world = new InMemoryMutableWorld();

        // 1. Successful placement air -> stone at negative chunk boundary (-16, 3, -17)
        var res1 = writer.executeAtomicOnPrimaryThread(
                req("op-1", -16, 3, -17, "minecraft:air", "minecraft:stone"),
                world,
                IDENTITY,
                List.of("VoxelMindBridge"),
                epoch -> epoch == 1L,
                System.nanoTime());
        assertEquals(BlockMutationResult.WriteOutcome.APPLIED, res1.outcome());
        assertEquals("minecraft:air", res1.observedBefore());
        assertEquals("minecraft:stone", res1.observedAfter());
        assertEquals(11L, res1.causalSeq());
        assertFalse(res1.deduplicatedReplay());
        assertTrue(res1.executedOnPrimaryThread());
        assertEquals(1, world.setBlockCalls);
        assertEquals(1L, writer.getAppliedMutationCount());

        // 2. Duplicate same operationId + identical payload -> idempotent cached replay, 0 extra writes
        var replay = writer.executeAtomicOnPrimaryThread(
                req("op-1", -16, 3, -17, "minecraft:air", "minecraft:stone"),
                world,
                IDENTITY,
                List.of("VoxelMindBridge"),
                epoch -> epoch == 1L,
                System.nanoTime());
        assertEquals(BlockMutationResult.WriteOutcome.APPLIED, replay.outcome());
        assertTrue(replay.deduplicatedReplay());
        assertEquals(11L, replay.causalSeq());
        assertEquals(1, world.setBlockCalls);

        // 3. Same operationId + different payload -> INVALID_INPUT, 0 extra writes
        var conflictId = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> writer.executeAtomicOnPrimaryThread(
                        req("op-1", -16, 3, -17, "minecraft:air", "minecraft:oak_planks"),
                        world,
                        IDENTITY,
                        List.of("VoxelMindBridge"),
                        epoch -> epoch == 1L,
                        System.nanoTime()));
        assertEquals("INVALID_INPUT", conflictId.getErrorCode());
        assertEquals(1, world.setBlockCalls);

        // 4. Competing second operation on same already-occupied coordinate -> NOT_APPLIED + WORLD_CONFLICT
        var raceLoser = writer.executeAtomicOnPrimaryThread(
                req("op-2", -16, 3, -17, "minecraft:air", "minecraft:oak_planks"),
                world,
                IDENTITY,
                List.of("VoxelMindBridge"),
                epoch -> epoch == 1L,
                System.nanoTime());
        assertEquals(BlockMutationResult.WriteOutcome.NOT_APPLIED, raceLoser.outcome());
        assertEquals("WORLD_CONFLICT", raceLoser.errorCode());
        assertEquals("minecraft:stone", raceLoser.observedBefore());
        assertEquals("minecraft:stone", raceLoser.observedAfter());
        assertEquals(12L, raceLoser.causalSeq());
        assertEquals(1, world.setBlockCalls);
    }

    @Test
    void abortsBeforeMutatingWhenSessionInvalidatedChunkUngeneratedOrExclusiveBroken() throws Exception {
        var guard = newCleanGuard();
        var signer = EvidenceSigner.inMemoryForTests(SERVER_ID, "b".repeat(64), 0L);
        var bounds = List.of(
                new PocWorldOperations.RegionBounds(-500, -64, -500, 500, 319, 500));
        var writer = newWriter(guard, signer, bounds);
        var world = new InMemoryMutableWorld();

        // 1. Session invalidated before main-thread execution -> CANCELLED, 0 mutations
        AtomicBoolean sessionLive = new AtomicBoolean(false);
        var cancelled = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> writer.executeAtomicOnPrimaryThread(
                        req("op-cancel", 0, 3, 0, "minecraft:air", "minecraft:stone"),
                        world,
                        IDENTITY,
                        List.of("VoxelMindBridge"),
                        epoch -> sessionLive.get() && epoch == 1L,
                        System.nanoTime()));
        assertEquals("CANCELLED", cancelled.getErrorCode());
        assertEquals(0, world.setBlockCalls);

        // 2. Ungenerated chunk (generate=false) -> WORLD_UNAVAILABLE, 0 mutations
        world.ungeneratedChunks.add("20,20"); // covers x=320..335, z=320..335
        var ungen = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> writer.executeAtomicOnPrimaryThread(
                        req("op-ungen", 325, 3, 325, "minecraft:air", "minecraft:stone"),
                        world,
                        IDENTITY,
                        List.of("VoxelMindBridge"),
                        epoch -> epoch == 1L,
                        System.nanoTime()));
        assertEquals("WORLD_UNAVAILABLE", ungen.getErrorCode());
        assertEquals(0, world.setBlockCalls);

        // 3. Exclusive editing broken -> FORBIDDEN, 0 mutations
        guard.markTainted("TEST_EXTERNAL_EDIT", "simulated tamper");
        var tainted = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> writer.executeAtomicOnPrimaryThread(
                        req("op-taint", 0, 3, 0, "minecraft:air", "minecraft:stone"),
                        world,
                        IDENTITY,
                        List.of("VoxelMindBridge"),
                        epoch -> epoch == 1L,
                        System.nanoTime()));
        assertEquals("FORBIDDEN", tainted.getErrorCode());
        assertEquals(0, world.setBlockCalls);
    }

    @Test
    void parsesConditionalWriteConfigAndRejectsClientApprovedFlagOverLiveUds(@TempDir Path tempDir)
            throws IOException {
        // Config validation: multi-zone allowedWriteBounds parsed cleanly, poc keys forbidden
        Properties props = new Properties();
        props.setProperty("mode", "conditional-write");
        props.setProperty("runtimeDir", "/tmp/rt");
        props.setProperty("dataDir", "/tmp/data");
        props.setProperty("worldName", "write05_world");
        props.setProperty("authorizedPlanId", PLAN_ID);
        props.setProperty("writeApprovalToken", APPROVAL_TOKEN);
        props.setProperty("allowedWriteBounds", "-35,-64,-35:35,319,35;100,0,100:115,15,115");
        var cfg = VoxelMindBridgePlugin.parseBootstrapConfig(props);
        assertEquals("conditional-write", cfg.mode());
        assertEquals("fail", cfg.unexpectedPluginPolicy());
        assertEquals(2, cfg.allowedWriteBounds().size());

        // PoC keys forbidden in conditional-write mode
        props.setProperty("pocApprovalToken", "legacy");
        assertThrows(
                IllegalArgumentException.class,
                () -> VoxelMindBridgePlugin.parseBootstrapConfig(props));

        // Write keys forbidden in read-only mode
        Properties roProps = new Properties();
        roProps.setProperty("mode", "read-only");
        roProps.setProperty("runtimeDir", "/tmp/rt");
        roProps.setProperty("dataDir", "/tmp/data");
        roProps.setProperty("worldName", "obs04_world");
        roProps.setProperty("writeApprovalToken", "leak");
        assertThrows(
                IllegalArgumentException.class,
                () -> VoxelMindBridgePlugin.parseBootstrapConfig(roProps));

        // Live UDS protocol boundary test for CONDITIONAL_WRITE mode
        Path rtDir = tempDir.resolve("rt");
        var guard = newCleanGuard();
        var continuity = ShutdownCheckpointManager.ContinuityReport.initial(
                "INITIAL_BOOT", "ok", "0".repeat(64));

        BridgeUdsServer server = new BridgeUdsServer(
                rtDir,
                Logger.getLogger("ConditionalWriteUdsTest"),
                BridgeUdsServer.BridgeMode.CONDITIONAL_WRITE,
                new BridgeUdsServer.BridgeRequestDispatcher() {
                    @Override
                    public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                        return BridgeUdsServer.buildConditionalWriteHandshakeValue(
                                IDENTITY, sessionEpoch, 0L, guard, continuity);
                    }

                    @Override
                    public JsonObject handleHealth(long sessionEpoch) {
                        JsonObject out = new JsonObject();
                        out.addProperty("ready", true);
                        return out;
                    }

                    @Override
                    public JsonObject handleWorldApplyBlock(
                            JsonObject payload,
                            long sessionEpoch,
                            ConditionalBlockWriter.SessionLivenessCheck sessionLiveness) {
                        JsonObject out = new JsonObject();
                        out.addProperty("outcome", "APPLIED");
                        return out;
                    }
                });

        server.start();
        try {
            String token = Files.readString(server.getTokenPath(), StandardCharsets.UTF_8).trim();
            try (SocketChannel ch = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                ch.connect(UnixDomainSocketAddress.of(server.getSocketPath()));

                JsonObject hs = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"h1\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"cw-1\","
                                + "\"expectedCanonicalWorldId\":\"" + CANONICAL_ID + "\"}}");
                assertTrue(hs.get("ok").getAsBoolean());
                JsonObject caps = hs.getAsJsonObject("value").getAsJsonObject("capabilities");
                assertTrue(caps.get("conditionalWrite").getAsBoolean());
                assertFalse(caps.get("productWriteReady").getAsBoolean());
                assertFalse(caps.get("stage06DurableLedgerReady").getAsBoolean());
                long epoch = hs.getAsJsonObject("value").get("sessionEpoch").getAsLong();

                // Client-injected arbitrary "approved": true flag MUST be rejected by closed schema
                JsonObject fakeApproved = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"a1\",\"method\":\"world.applyBlock\","
                                + "\"payload\":{\"serverInstanceId\":\"" + SERVER_ID + "\","
                                + "\"canonicalWorldId\":\"" + CANONICAL_ID + "\","
                                + "\"worldUid\":\"" + WORLD_UID + "\","
                                + "\"dimensionKey\":\"" + DIM_KEY + "\","
                                + "\"sessionEpoch\":" + epoch + ","
                                + "\"authorizedPlanId\":\"" + PLAN_ID + "\","
                                + "\"writeApprovalToken\":\"" + APPROVAL_TOKEN + "\","
                                + "\"taskId\":\"t1\",\"executionId\":\"e1\",\"operationId\":\"o1\","
                                + "\"position\":{\"x\":0,\"y\":3,\"z\":0},"
                                + "\"before\":\"minecraft:air\",\"after\":\"minecraft:stone\","
                                + "\"approved\":true}}");
                assertFalse(fakeApproved.get("ok").getAsBoolean());
                assertEquals("INVALID_INPUT", fakeApproved.getAsJsonObject("error").get("code").getAsString());

                // Stale / mismatched sessionEpoch MUST be rejected with FORBIDDEN
                JsonObject staleEpoch = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"a2\",\"method\":\"world.applyBlock\","
                                + "\"payload\":{\"serverInstanceId\":\"" + SERVER_ID + "\","
                                + "\"canonicalWorldId\":\"" + CANONICAL_ID + "\","
                                + "\"worldUid\":\"" + WORLD_UID + "\","
                                + "\"dimensionKey\":\"" + DIM_KEY + "\","
                                + "\"sessionEpoch\":" + (epoch + 5) + ","
                                + "\"authorizedPlanId\":\"" + PLAN_ID + "\","
                                + "\"writeApprovalToken\":\"" + APPROVAL_TOKEN + "\","
                                + "\"taskId\":\"t1\",\"executionId\":\"e1\",\"operationId\":\"o2\","
                                + "\"position\":{\"x\":0,\"y\":3,\"z\":0},"
                                + "\"before\":\"minecraft:air\",\"after\":\"minecraft:stone\"}}");
                assertFalse(staleEpoch.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", staleEpoch.getAsJsonObject("error").get("code").getAsString());

                // PoC methods & arbitrary console commands MUST be rejected with UNSUPPORTED
                for (String forbidden : new String[] {
                    "poc.applyConditional", "server.execCommand", "world.resolveWrite", "world.verifyOwnership"
                }) {
                    JsonObject blocked = sendAndReceive(
                            ch,
                            "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"blk\",\"method\":\""
                                    + forbidden + "\",\"payload\":{}}");
                    assertFalse(blocked.get("ok").getAsBoolean());
                    assertEquals("UNSUPPORTED", blocked.getAsJsonObject("error").get("code").getAsString());
                }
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

    private static final class InMemoryMutableWorld
            implements ConditionalBlockWriter.MutableWorldBlockSource {
        final Map<String, String> blocks = new HashMap<>();
        final Set<String> ungeneratedChunks = new HashSet<>();
        int setBlockCalls = 0;

        @Override
        public int getMinHeight() {
            return -64;
        }

        @Override
        public int getMaxHeight() {
            return 320;
        }

        @Override
        public long getFullTime() {
            return 100L;
        }

        @Override
        public boolean isChunkLoaded(int chunkX, int chunkZ) {
            return !ungeneratedChunks.contains(chunkX + "," + chunkZ);
        }

        @Override
        public boolean loadChunkWithoutGenerating(int chunkX, int chunkZ) {
            return !ungeneratedChunks.contains(chunkX + "," + chunkZ);
        }

        @Override
        public String getNamespacedBlockId(int x, int y, int z) {
            return blocks.getOrDefault(x + "," + y + "," + z, "minecraft:air");
        }

        @Override
        public boolean isPrimaryThread() {
            return true;
        }

        @Override
        public String getCurrentThreadName() {
            return "Server thread";
        }

        @Override
        public void setBlockType(int x, int y, int z, String blockId, boolean applyPhysics) {
            setBlockCalls++;
            blocks.put(x + "," + y + "," + z, blockId);
        }
    }
}
