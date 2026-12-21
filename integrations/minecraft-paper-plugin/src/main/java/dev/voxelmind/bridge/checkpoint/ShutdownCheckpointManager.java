package dev.voxelmind.bridge.checkpoint;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.UUID;

/**
 * Clean-shutdown continuity checkpoint & SIGKILL/offline-tamper detector implementing ADR-0010 PoC 4/5.
 *
 * <p>Uses a two-phase lifecycle to prevent stale checkpoint replay after SIGKILL:
 * <ol>
 *   <li>Startup verifies {@code active-session.json} does NOT exist (crash marker), verifies
 *       {@code boot-history.json} latestStartedBootSeq matches {@code shutdown-checkpoint.json},
 *       verifies checkpoint SHA-256 integrity, world identity, and canonical logical block state hash.
 *   <li>Startup then immediately fsyncs a NEW {@code active-session.json} and advances
 *       {@code boot-history.json} to {@code bootSeq = N} BEFORE serving any bridge requests.
 *   <li>Clean shutdown writes {@code shutdown-checkpoint.json} (fsync + atomic rename) for
 *       {@code bootSeq = N} and removes {@code active-session.json} (dir fsync).
 * </ol>
 *
 * <p>Even if a server is SIGKILLed immediately after startup with 0 block mutations, the surviving
 * {@code active-session.json} and {@code bootSeq} mismatch guarantee that continuity is invalidated.
 */
public final class ShutdownCheckpointManager {

    public static final int CHECKPOINT_VERSION = 1;
    public static final String SERVER_IDENTITY_FILE = "server-identity.json";
    public static final String BOOT_HISTORY_FILE = "boot-history.json";
    public static final String ACTIVE_SESSION_FILE = "active-session.json";
    public static final String CHECKPOINT_FILE = "shutdown-checkpoint.json";

    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().setPrettyPrinting().create();

    private final Path dataDir;
    private String serverInstanceId;
    private long currentBootSeq;
    private String currentRunId;
    private ContinuityReport startupReport;

    public ShutdownCheckpointManager(Path dataDir) {
        this.dataDir = dataDir.toAbsolutePath().normalize();
    }

    public String ensureServerInstanceId() throws IOException {
        FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path identityPath = dataDir.resolve(SERVER_IDENTITY_FILE);
        if (Files.exists(identityPath)) {
            JsonObject obj = JsonParser.parseString(Files.readString(identityPath, StandardCharsets.UTF_8))
                    .getAsJsonObject();
            String id = obj.get("serverInstanceId").getAsString();
            if (id == null || id.isBlank()) {
                throw new IOException("server-identity.json has empty serverInstanceId");
            }
            this.serverInstanceId = id;
            return id;
        }
        String newId = UUID.randomUUID().toString();
        JsonObject obj = new JsonObject();
        obj.addProperty("version", 1);
        obj.addProperty("serverInstanceId", newId);
        obj.addProperty("createdAt", Instant.now().toString());
        FilesystemSecurity.writeFileAtomic0600(identityPath, GSON.toJson(obj).getBytes(StandardCharsets.UTF_8));
        this.serverInstanceId = newId;
        return newId;
    }

    public ContinuityReport evaluateAndBeginSession(
            String worldUid,
            String dimensionKey,
            String canonicalWorldId,
            PocWorldOperations.RegionBounds region,
            String observedRegionStateHash,
            Map<String, String> observedMcaHashes,
            int unexpectedPluginCount) throws IOException {
        if (this.serverInstanceId == null) {
            ensureServerInstanceId();
        }

        Path activePath = dataDir.resolve(ACTIVE_SESSION_FILE);
        Path historyPath = dataDir.resolve(BOOT_HISTORY_FILE);
        Path checkpointPath = dataDir.resolve(CHECKPOINT_FILE);

        long lastStartedBootSeq = readLastStartedBootSeq(historyPath);
        boolean activeMarkerPresent = Files.exists(activePath);
        boolean checkpointExists = Files.exists(checkpointPath);

        ContinuityReport report = evaluateContinuity(
                lastStartedBootSeq,
                activeMarkerPresent,
                checkpointExists,
                checkpointPath,
                worldUid,
                dimensionKey,
                canonicalWorldId,
                region,
                observedRegionStateHash,
                observedMcaHashes,
                unexpectedPluginCount);

        // Immediately advance bootSeq and persist active-session marker BEFORE any client work!
        this.currentBootSeq = lastStartedBootSeq + 1;
        this.currentRunId = UUID.randomUUID().toString();

        JsonObject historyObj = new JsonObject();
        historyObj.addProperty("version", 1);
        historyObj.addProperty("serverInstanceId", serverInstanceId);
        historyObj.addProperty("latestStartedBootSeq", currentBootSeq);
        historyObj.addProperty("latestRunId", currentRunId);
        historyObj.addProperty("updatedAt", Instant.now().toString());
        FilesystemSecurity.writeFileAtomic0600(
                historyPath, GSON.toJson(historyObj).getBytes(StandardCharsets.UTF_8));

        JsonObject activeObj = new JsonObject();
        activeObj.addProperty("version", 1);
        activeObj.addProperty("serverInstanceId", serverInstanceId);
        activeObj.addProperty("worldUid", worldUid);
        activeObj.addProperty("bootSeq", currentBootSeq);
        activeObj.addProperty("runId", currentRunId);
        activeObj.addProperty("startedAt", Instant.now().toString());
        FilesystemSecurity.writeFileAtomic0600(
                activePath, GSON.toJson(activeObj).getBytes(StandardCharsets.UTF_8));

        this.startupReport = report.withCurrentSession(currentBootSeq, currentRunId);
        return this.startupReport;
    }

    public JsonObject writeCleanShutdownCheckpoint(
            String worldUid,
            String dimensionKey,
            String canonicalWorldId,
            PocWorldOperations.RegionBounds region,
            String regionStateHash,
            Map<String, String> mcaHashes,
            long mutationCount) throws IOException {
        if (this.serverInstanceId == null || this.currentRunId == null) {
            throw new IllegalStateException("Session was not initialized before shutdown checkpoint");
        }

        JsonObject body = new JsonObject();
        body.addProperty("checkpointVersion", CHECKPOINT_VERSION);
        body.addProperty("serverInstanceId", serverInstanceId);
        body.addProperty("canonicalWorldId", canonicalWorldId);
        body.addProperty("worldUid", worldUid);
        body.addProperty("dimensionKey", dimensionKey);
        body.add("region", region.toJson());
        body.addProperty("regionStateHash", regionStateHash);
        body.addProperty("bootSeq", currentBootSeq);
        body.addProperty("runId", currentRunId);
        body.addProperty("mutationCount", mutationCount);
        body.addProperty("cleanShutdown", true);
        body.addProperty("createdAt", Instant.now().toString());

        JsonObject mcaObj = new JsonObject();
        for (Map.Entry<String, String> entry : new TreeMap<>(mcaHashes).entrySet()) {
            mcaObj.addProperty(entry.getKey(), entry.getValue());
        }
        body.add("mcaFileHashes", mcaObj);

        String integritySha256 = computeCheckpointIntegrityHash(body);
        body.addProperty("integritySha256", integritySha256);

        Path checkpointPath = dataDir.resolve(CHECKPOINT_FILE);
        FilesystemSecurity.writeFileAtomic0600(
                checkpointPath, GSON.toJson(body).getBytes(StandardCharsets.UTF_8));

        Path activePath = dataDir.resolve(ACTIVE_SESSION_FILE);
        Files.deleteIfExists(activePath);
        FilesystemSecurity.fsyncDirectory(dataDir);
        return body;
    }

    public ContinuityReport getStartupReport() {
        return this.startupReport;
    }

    public String getServerInstanceId() {
        return this.serverInstanceId;
    }

    public long getCurrentBootSeq() {
        return this.currentBootSeq;
    }

    public String getCurrentRunId() {
        return this.currentRunId;
    }

    public static Map<String, String> hashRegionMcaFiles(Path worldFolder, PocWorldOperations.RegionBounds region) {
        Map<String, String> hashes = new TreeMap<>();
        if (worldFolder == null) {
            return hashes;
        }
        Path regionDir = worldFolder.resolve("region");
        if (!Files.isDirectory(regionDir)) {
            return hashes;
        }
        int minRx = Math.floorDiv(Math.floorDiv(region.minX(), 16), 32);
        int maxRx = Math.floorDiv(Math.floorDiv(region.maxX(), 16), 32);
        int minRz = Math.floorDiv(Math.floorDiv(region.minZ(), 16), 32);
        int maxRz = Math.floorDiv(Math.floorDiv(region.maxZ(), 16), 32);
        for (int rx = minRx; rx <= maxRx; rx++) {
            for (int rz = minRz; rz <= maxRz; rz++) {
                String name = "r." + rx + "." + rz + ".mca";
                Path mcaPath = regionDir.resolve(name);
                if (Files.isRegularFile(mcaPath)) {
                    try {
                        hashes.put(name, FilesystemSecurity.sha256Hex(Files.readAllBytes(mcaPath)));
                    } catch (IOException ex) {
                        hashes.put(name, "READ_ERROR:" + ex.getMessage());
                    }
                }
            }
        }
        return hashes;
    }

    private ContinuityReport evaluateContinuity(
            long lastStartedBootSeq,
            boolean activeMarkerPresent,
            boolean checkpointExists,
            Path checkpointPath,
            String worldUid,
            String dimensionKey,
            String canonicalWorldId,
            PocWorldOperations.RegionBounds region,
            String observedRegionStateHash,
            Map<String, String> observedMcaHashes,
            int unexpectedPluginCount) {
        if (unexpectedPluginCount > 0) {
            return ContinuityReport.broken(
                    "UNEXPECTED_PLUGINS",
                    "Detected " + unexpectedPluginCount + " unauthorized plugin(s); exclusive continuity invalidated",
                    observedRegionStateHash,
                    null,
                    false);
        }

        if (activeMarkerPresent) {
            return ContinuityReport.broken(
                    "UNCLEAN_PREVIOUS_SHUTDOWN",
                    "Active session marker survived from prior run (SIGKILL/crash); prior checkpoint cannot be trusted",
                    observedRegionStateHash,
                    null,
                    false);
        }

        if (lastStartedBootSeq == 0 && !checkpointExists) {
            return ContinuityReport.initial(
                    "INITIAL_BOOT",
                    "First initialized bridge session for this isolated server; no prior checkpoint expected",
                    observedRegionStateHash);
        }

        if (!checkpointExists) {
            return ContinuityReport.broken(
                    "CHECKPOINT_MISSING",
                    "Prior boot history exists (bootSeq=" + lastStartedBootSeq + ") but shutdown-checkpoint.json is missing",
                    observedRegionStateHash,
                    null,
                    false);
        }

        JsonObject cp;
        try {
            String raw = Files.readString(checkpointPath, StandardCharsets.UTF_8);
            JsonElement parsed = JsonParser.parseString(raw);
            if (!parsed.isJsonObject()) {
                return ContinuityReport.broken(
                        "CHECKPOINT_CORRUPTED",
                        "shutdown-checkpoint.json is not a JSON object",
                        observedRegionStateHash,
                        null,
                        false);
            }
            cp = parsed.getAsJsonObject();
        } catch (IOException | JsonParseException ex) {
            return ContinuityReport.broken(
                    "CHECKPOINT_CORRUPTED",
                    "Failed to parse shutdown-checkpoint.json: " + ex.getMessage(),
                    observedRegionStateHash,
                    null,
                    false);
        }

        if (!cp.has("integritySha256")
                || !cp.has("checkpointVersion")
                || !cp.has("serverInstanceId")
                || !cp.has("worldUid")
                || !cp.has("dimensionKey")
                || !cp.has("canonicalWorldId")
                || !cp.has("regionStateHash")
                || !cp.has("bootSeq")
                || !cp.has("cleanShutdown")) {
            return ContinuityReport.broken(
                    "CHECKPOINT_CORRUPTED",
                    "shutdown-checkpoint.json is missing required fields",
                    observedRegionStateHash,
                    null,
                    false);
        }

        String recordedIntegrity = cp.get("integritySha256").getAsString();
        JsonObject verifyCopy = cp.deepCopy();
        verifyCopy.remove("integritySha256");
        String recomputedIntegrity = computeCheckpointIntegrityHash(verifyCopy);
        if (!FilesystemSecurity.constantTimeEquals(recomputedIntegrity, recordedIntegrity)) {
            return ContinuityReport.broken(
                    "CHECKPOINT_CORRUPTED",
                    "shutdown-checkpoint.json integrity SHA-256 mismatch",
                    observedRegionStateHash,
                    null,
                    false);
        }

        if (cp.get("checkpointVersion").getAsInt() != CHECKPOINT_VERSION
                || !cp.get("cleanShutdown").getAsBoolean()) {
            return ContinuityReport.broken(
                    "CHECKPOINT_CORRUPTED",
                    "Unsupported checkpointVersion or cleanShutdown!=true",
                    observedRegionStateHash,
                    null,
                    false);
        }

        String cpServerId = cp.get("serverInstanceId").getAsString();
        String cpWorldUid = cp.get("worldUid").getAsString();
        String cpDim = cp.get("dimensionKey").getAsString();
        String cpCanonical = cp.get("canonicalWorldId").getAsString();
        if (!Objects.equals(serverInstanceId, cpServerId)
                || !Objects.equals(worldUid, cpWorldUid)
                || !Objects.equals(dimensionKey, cpDim)
                || !Objects.equals(canonicalWorldId, cpCanonical)) {
            return ContinuityReport.broken(
                    "CHECKPOINT_WORLD_MISMATCH",
                    "Checkpoint world/server identity does not match current loaded world",
                    observedRegionStateHash,
                    cp.get("regionStateHash").getAsString(),
                    false);
        }

        long cpBootSeq = cp.get("bootSeq").getAsLong();
        if (cpBootSeq != lastStartedBootSeq) {
            return ContinuityReport.broken(
                    "CHECKPOINT_STALE_OR_REPLAYED",
                    "Checkpoint bootSeq (" + cpBootSeq + ") does not match latestStartedBootSeq ("
                            + lastStartedBootSeq + ")",
                    observedRegionStateHash,
                    cp.get("regionStateHash").getAsString(),
                    false);
        }

        String expectedStateHash = cp.get("regionStateHash").getAsString();
        boolean mcaMatches = compareMcaHashes(cp.getAsJsonObject("mcaFileHashes"), observedMcaHashes);
        if (!FilesystemSecurity.constantTimeEquals(expectedStateHash, observedRegionStateHash)) {
            return ContinuityReport.broken(
                    "OFFLINE_WORLD_TAMPER_DETECTED",
                    "Observed region logical block state hash differs from clean-shutdown checkpoint",
                    observedRegionStateHash,
                    expectedStateHash,
                    mcaMatches);
        }

        return ContinuityReport.intact(
                "CLEAN_CONTINUITY_VERIFIED",
                "Previous run closed cleanly (bootSeq=" + cpBootSeq + ") and region block state hash matches",
                observedRegionStateHash,
                expectedStateHash,
                mcaMatches);
    }

    private static boolean compareMcaHashes(JsonObject expectedObj, Map<String, String> observed) {
        if (expectedObj == null) {
            return false;
        }
        Map<String, String> expected = new TreeMap<>();
        for (String key : expectedObj.keySet()) {
            expected.put(key, expectedObj.get(key).getAsString());
        }
        return expected.equals(new TreeMap<>(observed));
    }

    private static long readLastStartedBootSeq(Path historyPath) throws IOException {
        if (!Files.exists(historyPath)) {
            return 0L;
        }
        try {
            JsonObject obj = JsonParser.parseString(Files.readString(historyPath, StandardCharsets.UTF_8))
                    .getAsJsonObject();
            return obj.get("latestStartedBootSeq").getAsLong();
        } catch (JsonParseException | NullPointerException | UnsupportedOperationException ex) {
            throw new IOException("Corrupted boot-history.json", ex);
        }
    }

    private static String computeCheckpointIntegrityHash(JsonObject bodyWithoutIntegrity) {
        String canonical = new GsonBuilder().disableHtmlEscaping().create().toJson(bodyWithoutIntegrity);
        return FilesystemSecurity.sha256Hex("voxelmind-checkpoint-v1|" + canonical);
    }

    public record ContinuityReport(
            boolean exclusiveContinuityIntact,
            boolean priorOwnershipTrusted,
            boolean lastCleanShutdownVerified,
            boolean mcaFileHashesMatched,
            String code,
            String message,
            String observedRegionStateHash,
            String checkpointRegionStateHash,
            long currentBootSeq,
            String currentRunId) {

        public static ContinuityReport initial(String code, String message, String observedHash) {
            return new ContinuityReport(true, false, false, true, code, message, observedHash, null, 0, null);
        }

        public static ContinuityReport intact(
                String code,
                String message,
                String observedHash,
                String checkpointHash,
                boolean mcaMatches) {
            return new ContinuityReport(
                    true, true, true, mcaMatches, code, message, observedHash, checkpointHash, 0, null);
        }

        public static ContinuityReport broken(
                String code,
                String message,
                String observedHash,
                String checkpointHash,
                boolean mcaMatches) {
            return new ContinuityReport(
                    false, false, false, mcaMatches, code, message, observedHash, checkpointHash, 0, null);
        }

        public ContinuityReport withCurrentSession(long bootSeq, String runId) {
            return new ContinuityReport(
                    exclusiveContinuityIntact,
                    priorOwnershipTrusted,
                    lastCleanShutdownVerified,
                    mcaFileHashesMatched,
                    code,
                    message,
                    observedRegionStateHash,
                    checkpointRegionStateHash,
                    bootSeq,
                    runId);
        }

        public JsonObject toJson() {
            JsonObject out = new JsonObject();
            out.addProperty("exclusiveContinuityIntact", exclusiveContinuityIntact);
            out.addProperty("priorOwnershipTrusted", priorOwnershipTrusted);
            out.addProperty("lastCleanShutdownVerified", lastCleanShutdownVerified);
            out.addProperty("mcaFileHashesMatched", mcaFileHashesMatched);
            out.addProperty("code", code);
            out.addProperty("message", message);
            out.addProperty("observedRegionStateHash", observedRegionStateHash);
            if (checkpointRegionStateHash != null) {
                out.addProperty("checkpointRegionStateHash", checkpointRegionStateHash);
            }
            out.addProperty("currentBootSeq", currentBootSeq);
            if (currentRunId != null) {
                out.addProperty("currentRunId", currentRunId);
            }
            return out;
        }
    }
}
