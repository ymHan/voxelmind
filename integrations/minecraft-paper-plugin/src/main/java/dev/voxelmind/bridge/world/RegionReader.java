package dev.voxelmind.bridge.world;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.io.IOException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.plugin.Plugin;

/**
 * Production read-only region observer implementing M3 Stage 04.
 *
 * <p>Guarantees:
 * <ul>
 *   <li>Inclusive bounds, axis limit {@value #MAX_AXIS}, volume limit {@value #MAX_VOLUME} (NFR-01).
 *   <li>Negative coordinate chunk math via {@link Math#floorDiv(int, int)}.
 *   <li>Never generates ungenerated chunks ({@code loadChunk(cx, cz, false)} -> {@code WORLD_UNAVAILABLE}).
 *   <li>Prepares all covered chunks first, then scans the entire region within a single Paper primary
 *       server thread tick in canonical ascending {@code (y, x, z)} order.
 *   <li>Preserves original namespaced {@code BlockId} from {@code Material#getKey().toString()} without
 *       ever coercing {@code minecraft:cave_air} or {@code minecraft:void_air} into {@code minecraft:air}.
 *   <li>Computes canonical Snapshot SHA-256 identical to {@code @voxelmind/shared}'s
 *       {@code computeSnapshotHash()} (version {@code "1"}).
 *   <li>Durably persists monotonic {@code causalSeq} and signs ADR-0011 {@code mcobs-v2} HMAC provenance.
 *   <li>Performs ZERO world writes.
 * </ul>
 */
public final class RegionReader {

    public static final int MAX_AXIS = 16;
    public static final int MAX_VOLUME = 4096;
    public static final String SNAPSHOT_HASH_VERSION = "1";
    public static final String EVIDENCE_CONTRACT_VERSION = "2";

    private static final long MAIN_THREAD_TIMEOUT_MS = 8_000L;
    private static final Pattern BLOCK_ID_PATTERN =
            Pattern.compile("^[a-z0-9_.-]+:[a-z0-9_./-]+$");
    private static final Pattern UTC_ISO_TIMESTAMP_PATTERN =
            Pattern.compile("^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,9}))?Z$");
    private static final Gson COMPACT_GSON = new GsonBuilder().disableHtmlEscaping().create();

    private static final Comparator<CellData> CANONICAL_CELL_COMPARATOR =
            Comparator.comparingInt(CellData::y)
                    .thenComparingInt(CellData::x)
                    .thenComparingInt(CellData::z);

    private final Plugin plugin;
    private final WorldIdentityService identityService;
    private final EvidenceSigner evidenceSigner;

    public RegionReader(
            Plugin plugin,
            WorldIdentityService identityService,
            EvidenceSigner evidenceSigner) {
        this.plugin = Objects.requireNonNull(plugin, "plugin must not be null");
        this.identityService = Objects.requireNonNull(identityService, "identityService must not be null");
        this.evidenceSigner = Objects.requireNonNull(evidenceSigner, "evidenceSigner must not be null");
    }

    /**
     * Reads a bounded region from a UDS worker thread, executing the chunk preparation and
     * single-tick scan on the Paper primary thread, then persisting {@code causalSeq} and
     * computing canonical SHA-256 and {@code mcobs-v2} HMAC off the primary thread.
     */
    public ReadRegionResult readRegionFromWorker(ReadRegionRequest request) {
        assertNotMainThread();
        Objects.requireNonNull(request, "ReadRegionRequest must not be null");

        validateRegionLimits(request.region());
        Instant startedInstant = parseAndValidateUtcTimestamp(request.startedAt(), "startedAt");
        validateNonEmptyId(request.observationId(), "observationId");
        WorldIdentityService.verifyRequestedWorldUid(
                request.worldUid(), identityService.getBoundWorldUid());

        MainThreadScanOutcome scan = callMainThread(() -> {
            World world = identityService.requireBoundWorldOnMainThread();
            WorldIdentityService.WorldIdentity liveId = identityService.readLiveIdentityOnMainThread();
            WorldIdentityService.verifyRequestedWorldUid(request.worldUid(), liveId.worldUid());

            RawScanResult raw = scanSingleTick(new BukkitWorldBlockSource(world), request.region());
            Instant observedInstant = Instant.now().truncatedTo(ChronoUnit.MILLIS);
            if (observedInstant.isBefore(startedInstant)) {
                throw new PocWorldOperations.BridgeOpException(
                        "INVALID_INPUT",
                        "startedAt (" + request.startedAt() + ") must not be later than server observation time");
            }
            long causalSeq = evidenceSigner.allocateLinearizedCausalSeq();
            return new MainThreadScanOutcome(
                    liveId,
                    raw,
                    observedInstant.toString(),
                    causalSeq,
                    Bukkit.isPrimaryThread());
        });

        try {
            evidenceSigner.ensureCausalSeqDurable(scan.causalSeq());
        } catch (IOException ex) {
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR", "Failed to durably persist causalSeq: " + ex.getMessage());
        }

        String snapshotHash = computeSnapshotHash(
                scan.identity().canonicalWorldId(), request.region(), scan.rawScan().cells());

        String provenance = evidenceSigner.signObservationProvenance(
                new EvidenceSigner.ObservationSigningInput(
                        scan.identity().serverInstanceId(),
                        scan.identity().canonicalWorldId(),
                        request.observationId(),
                        request.region(),
                        snapshotHash,
                        request.startedAt(),
                        scan.observedAt(),
                        scan.causalSeq()));

        return new ReadRegionResult(
                EVIDENCE_CONTRACT_VERSION,
                scan.identity().serverInstanceId(),
                scan.identity().canonicalWorldId(),
                scan.identity().worldUid(),
                scan.identity().dimensionKey(),
                request.observationId(),
                request.region(),
                scan.rawScan().cells(),
                snapshotHash,
                request.startedAt(),
                scan.observedAt(),
                scan.causalSeq(),
                provenance,
                scan.rawScan().worldTick(),
                scan.rawScan().scanDurationNanos(),
                scan.rawScan().chunkCount(),
                scan.executedOnPrimaryThread());
    }

    /**
     * Pure, Bukkit-independent single-tick region scanner for both production execution and JUnit tests.
     *
     * <ol>
     *   <li>Validates axis ({@value #MAX_AXIS}) and volume ({@value #MAX_VOLUME}) limits.
     *   <li>Validates world vertical height bounds {@code [minHeight, maxHeight - 1]}.
     *   <li>Computes chunk ranges with {@link Math#floorDiv(int, int)} and ensures every covered chunk
     *       is loaded with {@code generate = false} BEFORE scanning any block.
     *   <li>Scans all cells in canonical ascending {@code (y, x, z)} order within a single tick,
     *       verifying tick invariance and preserving original namespaced {@code BlockId}s.
     * </ol>
     */
    public static RawScanResult scanSingleTick(
            WorldBlockSource source, PocWorldOperations.RegionBounds region) {
        Objects.requireNonNull(source, "WorldBlockSource must not be null");
        validateRegionLimits(region);

        int minHeight = source.getMinHeight();
        int maxHeight = source.getMaxHeight();
        if (region.minY() < minHeight || region.maxY() >= maxHeight) {
            throw new PocWorldOperations.BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Region Y range [" + region.minY() + "," + region.maxY()
                            + "] is outside world height bounds [" + minHeight + "," + (maxHeight - 1) + "]");
        }

        // Phase 1: Prepare all covered chunks with generate=false using floorDiv for negative coordinates
        int minCx = Math.floorDiv(region.minX(), 16);
        int maxCx = Math.floorDiv(region.maxX(), 16);
        int minCz = Math.floorDiv(region.minZ(), 16);
        int maxCz = Math.floorDiv(region.maxZ(), 16);
        int chunkCount = 0;

        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                chunkCount++;
                if (!source.isChunkLoaded(cx, cz)) {
                    boolean loaded = source.loadChunkWithoutGenerating(cx, cz);
                    if (!loaded || !source.isChunkLoaded(cx, cz)) {
                        throw new PocWorldOperations.BridgeOpException(
                                "WORLD_UNAVAILABLE",
                                "Chunk (" + cx + "," + cz + ") is not generated or unavailable (generate=false)");
                    }
                }
            }
        }

        // Phase 2: Single-tick batch scan in canonical (y, x, z) ascending order
        int expectedVolume = (int) regionVolumeLong(region);
        List<CellData> cells = new ArrayList<>(expectedVolume);

        long tickBefore = source.getFullTime();
        long startNanos = System.nanoTime();
        // Validated spans are at most 15. Increment offsets so an inclusive MAX_VALUE cannot wrap.
        for (int dy = 0; dy <= region.maxY() - region.minY(); dy++) {
            int y = region.minY() + dy;
            for (int dx = 0; dx <= region.maxX() - region.minX(); dx++) {
                int x = region.minX() + dx;
                for (int dz = 0; dz <= region.maxZ() - region.minZ(); dz++) {
                    int z = region.minZ() + dz;
                    String blockId = source.getNamespacedBlockId(x, y, z);
                    validateBlockId(blockId);
                    cells.add(new CellData(x, y, z, blockId));
                }
            }
        }
        long durationNanos = Math.max(0L, System.nanoTime() - startNanos);
        long tickAfter = source.getFullTime();

        if (tickBefore != tickAfter) {
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR",
                    "World tick advanced during single-tick scan (" + tickBefore + " -> " + tickAfter + ")");
        }
        if (cells.size() != expectedVolume) {
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR",
                    "Scanned cell count mismatch (expected " + expectedVolume + ", got " + cells.size() + ")");
        }

        return new RawScanResult(List.copyOf(cells), tickBefore, durationNanos, chunkCount);
    }

    public static void validateRegionLimits(PocWorldOperations.RegionBounds region) {
        if (region == null) {
            throw new IllegalArgumentException("region must not be null");
        }
        if (region.minX() > region.maxX()
                || region.minY() > region.maxY()
                || region.minZ() > region.maxZ()) {
            throw new IllegalArgumentException("region must satisfy min <= max on every axis");
        }
        long dx = (long) region.maxX() - (long) region.minX() + 1L;
        long dy = (long) region.maxY() - (long) region.minY() + 1L;
        long dz = (long) region.maxZ() - (long) region.minZ() + 1L;
        if (dx > MAX_AXIS || dy > MAX_AXIS || dz > MAX_AXIS) {
            throw new PocWorldOperations.BridgeOpException(
                    "LIMIT_EXCEEDED",
                    "Region axis (" + dx + "x" + dy + "x" + dz + ") exceeds max axis limit " + MAX_AXIS);
        }
        long volume = dx * dy * dz;
        if (volume <= 0 || volume > MAX_VOLUME) {
            throw new PocWorldOperations.BridgeOpException(
                    "LIMIT_EXCEEDED",
                    "Region volume (" + volume + ") exceeds max volume limit " + MAX_VOLUME);
        }
    }

    public static long regionVolumeLong(PocWorldOperations.RegionBounds region) {
        long dx = (long) region.maxX() - (long) region.minX() + 1L;
        long dy = (long) region.maxY() - (long) region.minY() + 1L;
        long dz = (long) region.maxZ() - (long) region.minZ() + 1L;
        return dx * dy * dz;
    }

    /**
     * Serializes a Snapshot's hashable content into canonical UTF-8 JSON matching
     * {@code packages/shared/src/snapshot-hash.ts}'s {@code serializeCanonicalSnapshot} byte-for-byte:
     * {@code {"hashVersion":"1","worldId":...,"region":{"min":{"x":...,"y":...,"z":...},"max":{"x":...,"y":...,"z":...}},"cells":[...]}}
     */
    public static String serializeCanonicalSnapshot(
            String worldId, PocWorldOperations.RegionBounds region, List<CellData> cells) {
        validateNonEmptyId(worldId, "worldId");
        Objects.requireNonNull(region, "region must not be null");
        Objects.requireNonNull(cells, "cells must not be null");

        List<CellData> sorted = new ArrayList<>(cells);
        sorted.sort(CANONICAL_CELL_COMPARATOR);

        StringBuilder sb = new StringBuilder(128 + sorted.size() * 64);
        sb.append("{\"hashVersion\":").append(COMPACT_GSON.toJson(SNAPSHOT_HASH_VERSION));
        sb.append(",\"worldId\":").append(COMPACT_GSON.toJson(worldId));
        sb.append(",\"region\":{\"min\":{\"x\":").append(region.minX())
                .append(",\"y\":").append(region.minY())
                .append(",\"z\":").append(region.minZ())
                .append("},\"max\":{\"x\":").append(region.maxX())
                .append(",\"y\":").append(region.maxY())
                .append(",\"z\":").append(region.maxZ())
                .append("}},\"cells\":[");

        for (int i = 0; i < sorted.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            CellData cell = sorted.get(i);
            sb.append("{\"position\":{\"x\":").append(cell.x())
                    .append(",\"y\":").append(cell.y())
                    .append(",\"z\":").append(cell.z())
                    .append("},\"block\":").append(COMPACT_GSON.toJson(cell.block()))
                    .append('}');
        }
        sb.append("]}");
        return sb.toString();
    }

    /**
     * Computes canonical SHA-256 hex digest identical to {@code @voxelmind/shared}'s {@code computeSnapshotHash}.
     */
    public static String computeSnapshotHash(
            String worldId, PocWorldOperations.RegionBounds region, List<CellData> cells) {
        return FilesystemSecurity.sha256Hex(serializeCanonicalSnapshot(worldId, region, cells));
    }

    public static Instant parseAndValidateUtcTimestamp(String raw, String fieldName) {
        if (raw == null) {
            throw new IllegalArgumentException(fieldName + " must be a valid UTC ISO 8601 timestamp");
        }
        Matcher matcher = UTC_ISO_TIMESTAMP_PATTERN.matcher(raw);
        if (!matcher.matches()) {
            throw new IllegalArgumentException(fieldName + " must be a valid UTC ISO 8601 timestamp");
        }
        int year = Integer.parseInt(matcher.group(1));
        int month = Integer.parseInt(matcher.group(2));
        int day = Integer.parseInt(matcher.group(3));
        int hour = Integer.parseInt(matcher.group(4));
        int minute = Integer.parseInt(matcher.group(5));
        int second = Integer.parseInt(matcher.group(6));

        if (month < 1 || month > 12 || day < 1 || day > 31
                || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
            throw new IllegalArgumentException(fieldName + " contains out-of-range calendar fields");
        }
        try {
            LocalDate date = LocalDate.of(year, month, day);
            if (date.getYear() != year || date.getMonthValue() != month || date.getDayOfMonth() != day) {
                throw new IllegalArgumentException(fieldName + " is not a valid calendar date");
            }
            return Instant.parse(raw);
        } catch (RuntimeException ex) {
            throw new IllegalArgumentException(fieldName + " is not a valid UTC ISO 8601 timestamp", ex);
        }
    }

    public static void validateBlockId(String blockId) {
        if (blockId == null || !BLOCK_ID_PATTERN.matcher(blockId).matches()) {
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR", "Observed invalid non-namespaced BlockId: " + blockId);
        }
    }

    public static void validateNonEmptyId(String value, String fieldName) {
        if (value == null || value.isEmpty() || !value.trim().equals(value)) {
            throw new IllegalArgumentException(fieldName + " must be a non-empty trimmed ID");
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c <= 0x1F || c == 0x7F) {
                throw new IllegalArgumentException(fieldName + " must not contain control characters");
            }
        }
    }

    private <T> T callMainThread(Callable<T> task) {
        assertNotMainThread();
        Future<T> future = Bukkit.getScheduler().callSyncMethod(plugin, task);
        try {
            return future.get(MAIN_THREAD_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException ex) {
            throw new PocWorldOperations.BridgeOpException("TIMEOUT", "Paper main-thread observation timed out");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED", "Interrupted while awaiting Paper main-thread observation");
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
                    "Main-thread observation failed: " + (cause != null ? cause.getMessage() : ex.getMessage()));
        }
    }

    private static void assertNotMainThread() {
        if (Bukkit.isPrimaryThread()) {
            throw new IllegalStateException("Refusing to block primary Minecraft server thread on Future.get()");
        }
    }

    public interface WorldBlockSource {
        int getMinHeight();

        int getMaxHeight();

        long getFullTime();

        boolean isChunkLoaded(int chunkX, int chunkZ);

        boolean loadChunkWithoutGenerating(int chunkX, int chunkZ);

        String getNamespacedBlockId(int x, int y, int z);
    }

    private static final class BukkitWorldBlockSource implements WorldBlockSource {
        private final World world;

        BukkitWorldBlockSource(World world) {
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
            // Strictly preserve original namespaced BlockId (never coerce cave_air or void_air to air)
            return world.getBlockAt(x, y, z).getType().getKey().toString();
        }
    }

    public record CellData(int x, int y, int z, String block) {
        public JsonObject toJson() {
            JsonObject pos = new JsonObject();
            pos.addProperty("x", x);
            pos.addProperty("y", y);
            pos.addProperty("z", z);
            JsonObject cell = new JsonObject();
            cell.add("position", pos);
            cell.addProperty("block", block);
            return cell;
        }
    }

    public record ReadRegionRequest(
            String worldUid,
            PocWorldOperations.RegionBounds region,
            String observationId,
            String startedAt) {}

    public record RawScanResult(
            List<CellData> cells,
            long worldTick,
            long scanDurationNanos,
            int chunkCount) {}

    private record MainThreadScanOutcome(
            WorldIdentityService.WorldIdentity identity,
            RawScanResult rawScan,
            String observedAt,
            long causalSeq,
            boolean executedOnPrimaryThread) {}

    public record ReadRegionResult(
            String evidenceVersion,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String dimensionKey,
            String observationId,
            PocWorldOperations.RegionBounds region,
            List<CellData> cells,
            String snapshotHash,
            String startedAt,
            String observedAt,
            long causalSeq,
            String adapterProvenance,
            long worldTick,
            long scanDurationNanos,
            int chunkCount,
            boolean executedOnPrimaryThread) {

        public JsonObject toJson() {
            JsonObject out = new JsonObject();
            out.addProperty("evidenceVersion", evidenceVersion);
            out.addProperty("serverInstanceId", serverInstanceId);
            out.addProperty("canonicalWorldId", canonicalWorldId);
            out.addProperty("worldUid", worldUid);
            out.addProperty("dimensionKey", dimensionKey);
            out.addProperty("observationId", observationId);
            out.add("region", region.toJson());

            JsonArray cellsArray = new JsonArray(cells.size());
            for (CellData cell : cells) {
                cellsArray.add(cell.toJson());
            }
            out.add("cells", cellsArray);

            out.addProperty("snapshotHash", snapshotHash);
            out.addProperty("startedAt", startedAt);
            out.addProperty("observedAt", observedAt);
            out.addProperty("causalSeq", causalSeq);
            out.addProperty("adapterProvenance", adapterProvenance);
            out.addProperty("worldTick", worldTick);
            out.addProperty("scanDurationNanos", scanDurationNanos);
            out.addProperty("chunkCount", chunkCount);
            out.addProperty("executedOnPrimaryThread", executedOnPrimaryThread);
            return out;
        }
    }
}
