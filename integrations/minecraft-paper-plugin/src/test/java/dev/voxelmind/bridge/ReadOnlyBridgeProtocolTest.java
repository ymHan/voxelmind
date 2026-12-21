package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.ipc.BridgeUdsServer;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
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
import java.util.Properties;
import java.util.logging.Logger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class ReadOnlyBridgeProtocolTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);

    @Test
    void parsesReadOnlyConfigAndForbidsPocWriteKeys() {
        Properties ok = new Properties();
        ok.setProperty("mode", "read-only");
        ok.setProperty("runtimeDir", "/tmp/rt");
        ok.setProperty("dataDir", "/tmp/data");
        ok.setProperty("worldName", "obs04_world");
        var cfg = VoxelMindBridgePlugin.parseBootstrapConfig(ok);
        assertEquals("read-only", cfg.mode());
        assertEquals("obs04_world", cfg.worldName());

        // PoC write config keys MUST be rejected in product read-only mode
        Properties withPoc = new Properties();
        withPoc.setProperty("mode", "read-only");
        withPoc.setProperty("runtimeDir", "/tmp/rt");
        withPoc.setProperty("dataDir", "/tmp/data");
        withPoc.setProperty("worldName", "obs04_world");
        withPoc.setProperty("pocApprovalToken", "secret");
        assertThrows(
                IllegalArgumentException.class,
                () -> VoxelMindBridgePlugin.parseBootstrapConfig(withPoc));
    }

    @Test
    void blocksAllPocAndWriteMethodsInReadOnlyMode() {
        for (String forbiddenMethod : new String[] {
            "poc.applyConditional",
            "poc.readRegion",
            "poc.checkpointStatus",
            "world.applyBlock",
            "world.resolveWrite",
            "world.verifyOwnership",
            "server.execCommand"
        }) {
            String frame = "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r-1\","
                    + "\"method\":\"" + forbiddenMethod + "\",\"payload\":{}}";
            var res = BridgeProtocol.parseRequestFrame(
                    frame.getBytes(StandardCharsets.UTF_8), BridgeProtocol.READ_ONLY_METHODS);
            assertFalse(res.ok(), "Expected rejection for method: " + forbiddenMethod);
            assertEquals("UNSUPPORTED", res.errorCode(), "Expected UNSUPPORTED for method: " + forbiddenMethod);
        }

        for (String allowed : new String[] {"bridge.handshake", "bridge.health", "world.readRegion"}) {
            String frame = "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r-ok\","
                    + "\"method\":\"" + allowed + "\",\"payload\":{}}";
            var res = BridgeProtocol.parseRequestFrame(
                    frame.getBytes(StandardCharsets.UTF_8), BridgeProtocol.READ_ONLY_METHODS);
            assertTrue(res.ok(), "Expected allowed method: " + allowed);
        }
    }

    @Test
    void neverTruncatesResponsesExceeding256KiBAndReturnsExplicitLimitExceeded() {
        // Compute exact overhead for {"protocolVersion":"mc-bridge-v1","requestId":"r-lim","ok":true,"value":{"pad":""}}\n
        JsonObject probe = new JsonObject();
        probe.addProperty("pad", "");
        int baseLen = BridgeProtocol.encodeOkResponse("r-lim", probe).getBytes(StandardCharsets.UTF_8).length;

        // Exact 256 KiB (262,144 UTF-8 bytes) -> MUST succeed
        JsonObject exact256k = new JsonObject();
        exact256k.addProperty("pad", "x".repeat(BridgeProtocol.MAX_MESSAGE_BYTES - baseLen));
        String exactOut = BridgeProtocol.encodeOkResponseOrLimitExceeded("r-lim", exact256k);
        assertEquals(BridgeProtocol.MAX_MESSAGE_BYTES, exactOut.getBytes(StandardCharsets.UTF_8).length);
        JsonObject exactParsed = JsonParser.parseString(exactOut.trim()).getAsJsonObject();
        assertTrue(exactParsed.get("ok").getAsBoolean());

        // 256 KiB + 1 byte (262,145 UTF-8 bytes) -> MUST NOT truncate, MUST return LIMIT_EXCEEDED
        JsonObject overByOne = new JsonObject();
        overByOne.addProperty("pad", "x".repeat(BridgeProtocol.MAX_MESSAGE_BYTES - baseLen + 1));
        String overOut = BridgeProtocol.encodeOkResponseOrLimitExceeded("r-lim", overByOne);
        assertTrue(overOut.getBytes(StandardCharsets.UTF_8).length < 512);
        JsonObject overParsed = JsonParser.parseString(overOut.trim()).getAsJsonObject();
        assertFalse(overParsed.get("ok").getAsBoolean());
        assertEquals("LIMIT_EXCEEDED", overParsed.getAsJsonObject("error").get("code").getAsString());

        // Realistic 4,096 cells of minecraft:oak_planks (~267 KiB > 256 KiB) -> explicit LIMIT_EXCEEDED
        JsonArray cells = new JsonArray(4096);
        for (int y = 0; y < 16; y++) {
            for (int x = 0; x < 16; x++) {
                for (int z = 0; z < 16; z++) {
                    JsonObject pos = new JsonObject();
                    pos.addProperty("x", x);
                    pos.addProperty("y", y);
                    pos.addProperty("z", z);
                    JsonObject c = new JsonObject();
                    c.add("position", pos);
                    c.addProperty("block", "minecraft:oak_planks");
                    cells.add(c);
                }
            }
        }
        JsonObject dense4096 = new JsonObject();
        dense4096.add("cells", cells);
        String denseOut = BridgeProtocol.encodeOkResponseOrLimitExceeded("r-4096", dense4096);
        JsonObject denseParsed = JsonParser.parseString(denseOut.trim()).getAsJsonObject();
        assertFalse(denseParsed.get("ok").getAsBoolean());
        assertEquals("LIMIT_EXCEEDED", denseParsed.getAsJsonObject("error").get("code").getAsString());
    }

    @Test
    void enforcesAuthExpectedWorldSessionEpochAndNoPocWritesOverLiveUds(@TempDir Path tempDir)
            throws IOException {
        Path rtDir = tempDir.resolve("rt");
        var worldId = new WorldIdentityService.WorldIdentity(
                SERVER_ID, "obs04_world", WORLD_UID, DIM_KEY, CANONICAL_ID, -64, 320);

        BridgeUdsServer server = new BridgeUdsServer(
                rtDir,
                Logger.getLogger("ReadOnlyBridgeProtocolTest"),
                BridgeUdsServer.BridgeMode.READ_ONLY,
                new BridgeUdsServer.BridgeRequestDispatcher() {
                    @Override
                    public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                        String expected = BridgeProtocol.requireNonEmptyString(payload, "expectedCanonicalWorldId");
                        WorldIdentityService.verifyExpectedCanonicalWorldId(expected, worldId.canonicalWorldId());
                        return BridgeUdsServer.buildReadOnlyHandshakeValue(worldId, sessionEpoch, 0L);
                    }

                    @Override
                    public JsonObject handleHealth(long sessionEpoch) {
                        JsonObject out = new JsonObject();
                        out.addProperty("ready", true);
                        out.addProperty("sessionEpoch", sessionEpoch);
                        out.addProperty("canonicalWorldId", worldId.canonicalWorldId());
                        return out;
                    }

                    @Override
                    public JsonObject handleWorldReadRegion(JsonObject payload, long sessionEpoch) {
                        String uid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                        WorldIdentityService.verifyRequestedWorldUid(uid, worldId.worldUid());
                        // If observationId == "oversized", return > 256 KiB to verify wire-level LIMIT_EXCEEDED
                        if ("oversized".equals(BridgeProtocol.requireNonEmptyString(payload, "observationId"))) {
                            JsonObject big = new JsonObject();
                            big.addProperty("blob", "a".repeat(BridgeProtocol.MAX_MESSAGE_BYTES));
                            return big;
                        }
                        JsonObject ok = new JsonObject();
                        ok.addProperty("canonicalWorldId", worldId.canonicalWorldId());
                        return ok;
                    }
                });

        server.start();
        try {
            String token = Files.readString(server.getTokenPath(), StandardCharsets.UTF_8).trim();
            Path sock = server.getSocketPath();

            // 1. Unauthenticated bridge.health -> FORBIDDEN
            try (SocketChannel ch = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                ch.connect(UnixDomainSocketAddress.of(sock));
                JsonObject resp = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"u1\",\"method\":\"bridge.health\",\"payload\":{\"sessionEpoch\":1}}");
                assertFalse(resp.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", resp.getAsJsonObject("error").get("code").getAsString());
            }

            // 2. Wrong expectedCanonicalWorldId on handshake -> FORBIDDEN
            try (SocketChannel ch = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                ch.connect(UnixDomainSocketAddress.of(sock));
                JsonObject resp = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"w1\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"c1\","
                                + "\"expectedCanonicalWorldId\":\"mc-paper:" + SERVER_ID
                                + ":99999999-9999-9999-9999-999999999999:minecraft:overworld\"}}");
                assertFalse(resp.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", resp.getAsJsonObject("error").get("code").getAsString());
            }

            // 3. Valid handshake -> health epoch check, PoC write blocked, wrong worldUid blocked, >256KiB blocked
            try (SocketChannel ch = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                ch.connect(UnixDomainSocketAddress.of(sock));
                JsonObject hs = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"h1\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"c2\","
                                + "\"expectedCanonicalWorldId\":\"" + CANONICAL_ID + "\"}}");
                assertTrue(hs.get("ok").getAsBoolean());
                long epoch = hs.getAsJsonObject("value").get("sessionEpoch").getAsLong();
                assertTrue(epoch >= 1);

                // Valid health
                JsonObject healthOk = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"hp1\",\"method\":\"bridge.health\","
                                + "\"payload\":{\"sessionEpoch\":" + epoch + "}}");
                assertTrue(healthOk.get("ok").getAsBoolean());

                // Wrong sessionEpoch -> FORBIDDEN
                JsonObject healthBad = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"hp2\",\"method\":\"bridge.health\","
                                + "\"payload\":{\"sessionEpoch\":" + (epoch + 99) + "}}");
                assertFalse(healthBad.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", healthBad.getAsJsonObject("error").get("code").getAsString());

                // PoC write method -> UNSUPPORTED
                JsonObject pocBlocked = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"p1\",\"method\":\"poc.applyConditional\","
                                + "\"payload\":{}}");
                assertFalse(pocBlocked.get("ok").getAsBoolean());
                assertEquals("UNSUPPORTED", pocBlocked.getAsJsonObject("error").get("code").getAsString());

                // Wrong worldUid in world.readRegion -> FORBIDDEN
                JsonObject wrongWorld = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r1\",\"method\":\"world.readRegion\","
                                + "\"payload\":{\"worldUid\":\"99999999-9999-9999-9999-999999999999\","
                                + "\"region\":{\"min\":{\"x\":0,\"y\":0,\"z\":0},\"max\":{\"x\":0,\"y\":0,\"z\":0}},"
                                + "\"observationId\":\"obs-1\",\"startedAt\":\"2026-12-21T00:00:00Z\"}}");
                assertFalse(wrongWorld.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", wrongWorld.getAsJsonObject("error").get("code").getAsString());

                // Oversized response -> explicit LIMIT_EXCEEDED without truncation
                JsonObject over = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r2\",\"method\":\"world.readRegion\","
                                + "\"payload\":{\"worldUid\":\"" + WORLD_UID + "\","
                                + "\"region\":{\"min\":{\"x\":0,\"y\":0,\"z\":0},\"max\":{\"x\":0,\"y\":0,\"z\":0}},"
                                + "\"observationId\":\"oversized\",\"startedAt\":\"2026-12-21T00:00:00Z\"}}");
                assertFalse(over.get("ok").getAsBoolean());
                assertEquals("LIMIT_EXCEEDED", over.getAsJsonObject("error").get("code").getAsString());

                // Re-handshake on authenticated connection -> FORBIDDEN
                JsonObject reHs = sendAndReceive(
                        ch,
                        "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"h2\",\"method\":\"bridge.handshake\","
                                + "\"payload\":{\"token\":\"" + token + "\",\"clientSessionId\":\"c2\","
                                + "\"expectedCanonicalWorldId\":\"" + CANONICAL_ID + "\"}}");
                assertFalse(reHs.get("ok").getAsBoolean());
                assertEquals("FORBIDDEN", reHs.getAsJsonObject("error").get("code").getAsString());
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
        assertTrue(line != null && !line.isEmpty(), "Expected NDJSON response line");
        return JsonParser.parseString(line).getAsJsonObject();
    }
}
