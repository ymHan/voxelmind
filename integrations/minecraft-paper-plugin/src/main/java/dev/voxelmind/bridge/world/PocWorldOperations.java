package dev.voxelmind.bridge.world;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.plugin.Plugin;

/**
 * Main-thread-serialized PoC world observation and conditional block mutation operations.
 *
 * <p>Restricted strictly to a pre-configured bounded PoC region, pre-approved fixed PoC plan token,
 * and allowed inert solid blocks (stone, oak_planks) plus air for controlled test cleanup.
 */
public final class PocWorldOperations {

    public static final String AIR_BLOCK_ID = "minecraft:air";
    public static final Set<String> ALLOWED_POC_BLOCKS =
            Set.of("minecraft:stone", "minecraft:oak_planks", AIR_BLOCK_ID);
    private static final Map<String, Material> MATERIAL_BY_ID = Map.of(
            "minecraft:stone", Material.STONE,
            "minecraft:oak_planks", Material.OAK_PLANKS,
            AIR_BLOCK_ID, Material.AIR);

    public static final int MAX_POC_VOLUME = 4096;
    private static final long MAIN_THREAD_TIMEOUT_MS = 8_000L;

    private final Plugin plugin;
    private final String targetWorldName;
    private final RegionBounds allowedPocRegion;
    private final RegionBounds allowedGroundProbeRegion;
    private final String expectedPocPlanId;
    private final String expectedPocApprovalToken;
    private final AtomicLong pocMutationSeq = new AtomicLong(0);

    public PocWorldOperations(
            Plugin plugin,
            String targetWorldName,
            RegionBounds allowedPocRegion,
            RegionBounds allowedGroundProbeRegion,
            String expectedPocPlanId,
            String expectedPocApprovalToken) {
        this.plugin = plugin;
        this.targetWorldName = targetWorldName;
        this.allowedPocRegion = allowedPocRegion;
        this.allowedGroundProbeRegion = allowedGroundProbeRegion;
        this.expectedPocPlanId = expectedPocPlanId;
        this.expectedPocApprovalToken = expectedPocApprovalToken;
    }

    public RegionBounds getAllowedPocRegion() {
        return this.allowedPocRegion;
    }

    public long getMutationCount() {
        return this.pocMutationSeq.get();
    }

    public WorldIdentitySnapshot readWorldIdentityFromWorker() {
        assertNotMainThread();
        return callMainThread(this::readWorldIdentityOnMainThread);
    }

    public WorldIdentitySnapshot readWorldIdentityOnMainThread() {
        assertMainThread();
        World world = requireTargetWorld();
        return new WorldIdentitySnapshot(
                world.getName(),
                world.getUID().toString(),
                world.getKey().toString(),
                world.getMinHeight(),
                world.getMaxHeight());
    }

    public RegionSnapshot readRegionFromWorker(RegionBounds region) {
        assertNotMainThread();
        if (!allowedPocRegion.contains(region) && !allowedGroundProbeRegion.contains(region)) {
            throw new BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Requested read region is outside Stage 03 allowed PoC / ground-probe bounds");
        }
        return callMainThread(() -> readRegionOnMainThread(region));
    }

    public RegionSnapshot readRegionOnMainThread(RegionBounds region) {
        assertMainThread();
        World world = requireTargetWorld();
        validateVerticalBounds(world, region);

        long volume = region.volume();
        if (volume <= 0 || volume > MAX_POC_VOLUME) {
            throw new BridgeOpException("LIMIT_EXCEEDED", "Region volume out of PoC bounds: " + volume);
        }

        ensureChunksLoadedWithoutGenerating(world, region);

        StringBuilder canonical = new StringBuilder();
        canonical.append("poc-region-v1|")
                .append(world.getUID())
                .append("|")
                .append(region.minX).append(',').append(region.minY).append(',').append(region.minZ)
                .append(':')
                .append(region.maxX).append(',').append(region.maxY).append(',').append(region.maxZ)
                .append('|');

        JsonArray cells = new JsonArray();
        // Canonical (y, x, z) ascending order matching @voxelmind/shared
        for (int y = region.minY; y <= region.maxY; y++) {
            for (int x = region.minX; x <= region.maxX; x++) {
                for (int z = region.minZ; z <= region.maxZ; z++) {
                    Block block = world.getBlockAt(x, y, z);
                    String blockId = normalizeBlockId(block);

                    JsonObject cell = new JsonObject();
                    JsonObject pos = new JsonObject();
                    pos.addProperty("x", x);
                    pos.addProperty("y", y);
                    pos.addProperty("z", z);
                    cell.add("position", pos);
                    cell.addProperty("block", blockId);
                    cells.add(cell);

                    canonical.append(x).append(',').append(y).append(',').append(z)
                            .append('=').append(blockId).append(';');
                }
            }
        }

        String stateHash = FilesystemSecurity.sha256Hex(canonical.toString());
        return new RegionSnapshot(
                world.getUID().toString(),
                region,
                cells,
                stateHash,
                world.getFullTime());
    }

    public ConditionalApplyOutcome applyConditionalFromWorker(ConditionalApplyRequest req) {
        assertNotMainThread();
        if (!expectedPocPlanId.equals(req.pocPlanId())
                || !FilesystemSecurity.constantTimeEquals(expectedPocApprovalToken, req.pocApprovalToken())) {
            throw new BridgeOpException(
                    "APPROVAL_REQUIRED",
                    "Missing or invalid pre-approved Stage 03 PoC plan/approval token");
        }
        if (!allowedPocRegion.containsPoint(req.x(), req.y(), req.z())) {
            throw new BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Target coordinate (" + req.x() + "," + req.y() + "," + req.z()
                            + ") is outside Stage 03 allowed PoC region");
        }
        if (!ALLOWED_POC_BLOCKS.contains(req.beforeBlock()) || !ALLOWED_POC_BLOCKS.contains(req.afterBlock())) {
            throw new BridgeOpException(
                    "UNSUPPORTED",
                    "Block ID not permitted in Stage 03 PoC (before=" + req.beforeBlock()
                            + ", after=" + req.afterBlock() + ")");
        }
        if (req.beforeBlock().equals(req.afterBlock())) {
            throw new BridgeOpException("INVALID_INPUT", "before and after block IDs must differ");
        }

        Material targetMaterial = MATERIAL_BY_ID.get(req.afterBlock());
        if (targetMaterial == null) {
            throw new BridgeOpException("UNSUPPORTED", "Unsupported target material: " + req.afterBlock());
        }

        return callMainThread(() -> applyConditionalOnMainThread(req, targetMaterial));
    }

    private ConditionalApplyOutcome applyConditionalOnMainThread(
            ConditionalApplyRequest req, Material targetMaterial) {
        assertMainThread();
        World world = requireTargetWorld();
        RegionBounds singleCell = new RegionBounds(req.x(), req.y(), req.z(), req.x(), req.y(), req.z());
        validateVerticalBounds(world, singleCell);
        ensureChunksLoadedWithoutGenerating(world, singleCell);

        Block block = world.getBlockAt(req.x(), req.y(), req.z());
        String actualBefore = normalizeBlockId(block);
        long tickAtExecution = world.getFullTime();
        String threadName = Thread.currentThread().getName();
        boolean primaryThread = Bukkit.isPrimaryThread();

        if (!actualBefore.equals(req.beforeBlock())) {
            return new ConditionalApplyOutcome(
                    false,
                    "WORLD_CONFLICT",
                    req.operationId(),
                    actualBefore,
                    actualBefore,
                    req.applyPhysics(),
                    tickAtExecution,
                    primaryThread,
                    threadName,
                    pocMutationSeq.get());
        }

        // Atomic single-callback conditional write on Paper main thread (zero async gap)
        block.setType(targetMaterial, req.applyPhysics());
        String actualAfter = normalizeBlockId(world.getBlockAt(req.x(), req.y(), req.z()));
        if (!actualAfter.equals(req.afterBlock())) {
            throw new BridgeOpException(
                    "VERIFICATION_FAILED",
                    "Post-write block mismatch: expected " + req.afterBlock() + ", got " + actualAfter);
        }

        long seq = pocMutationSeq.incrementAndGet();
        return new ConditionalApplyOutcome(
                true,
                "APPLIED",
                req.operationId(),
                actualBefore,
                actualAfter,
                req.applyPhysics(),
                tickAtExecution,
                primaryThread,
                threadName,
                seq);
    }

    public static String normalizeBlockId(Block block) {
        // Never coerce minecraft:cave_air or minecraft:void_air into minecraft:air
        return block.getType().getKey().toString();
    }

    private World requireTargetWorld() {
        World world = Bukkit.getWorld(targetWorldName);
        if (world == null) {
            throw new BridgeOpException("WORLD_UNAVAILABLE", "Target test world is not loaded: " + targetWorldName);
        }
        return world;
    }

    private void validateVerticalBounds(World world, RegionBounds region) {
        if (region.minY < world.getMinHeight() || region.maxY >= world.getMaxHeight()) {
            throw new BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Region Y range [" + region.minY + "," + region.maxY + "] outside world height ["
                            + world.getMinHeight() + "," + (world.getMaxHeight() - 1) + "]");
        }
    }

    private void ensureChunksLoadedWithoutGenerating(World world, RegionBounds region) {
        int minCx = Math.floorDiv(region.minX, 16);
        int maxCx = Math.floorDiv(region.maxX, 16);
        int minCz = Math.floorDiv(region.minZ, 16);
        int maxCz = Math.floorDiv(region.maxZ, 16);
        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                if (!world.isChunkLoaded(cx, cz)) {
                    boolean loaded = world.loadChunk(cx, cz, false);
                    if (!loaded) {
                        throw new BridgeOpException(
                                "WORLD_UNAVAILABLE",
                                "Chunk (" + cx + "," + cz + ") is not generated/loaded (generate=false)");
                    }
                }
            }
        }
    }

    private <T> T callMainThread(java.util.concurrent.Callable<T> task) {
        assertNotMainThread();
        Future<T> future = Bukkit.getScheduler().callSyncMethod(plugin, task);
        try {
            return future.get(MAIN_THREAD_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException ex) {
            throw new BridgeOpException("TIMEOUT", "Paper main-thread task timed out");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new BridgeOpException("CANCELLED", "Interrupted while awaiting Paper main-thread task");
        } catch (ExecutionException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof BridgeOpException boe) {
                throw boe;
            }
            throw new BridgeOpException(
                    "INTERNAL_ERROR",
                    "Main-thread execution failed: " + (cause != null ? cause.getMessage() : ex.getMessage()));
        }
    }

    private static void assertNotMainThread() {
        if (Bukkit.isPrimaryThread()) {
            throw new IllegalStateException("Refusing to block primary Minecraft server thread on Future.get()");
        }
    }

    private static void assertMainThread() {
        if (!Bukkit.isPrimaryThread()) {
            throw new IllegalStateException("World API access attempted off primary Minecraft server thread");
        }
    }

    public static RegionBounds parseRegionFromJson(JsonObject obj) {
        BridgeProtocol.validateAllowedKeys(obj, Set.of("min", "max"), "region");
        JsonObject min = obj.getAsJsonObject("min");
        JsonObject max = obj.getAsJsonObject("max");
        if (min == null || max == null) {
            throw new IllegalArgumentException("region must contain min and max objects");
        }
        BridgeProtocol.validateAllowedKeys(min, Set.of("x", "y", "z"), "region.min");
        BridgeProtocol.validateAllowedKeys(max, Set.of("x", "y", "z"), "region.max");
        int minX = BridgeProtocol.requireExactInt(min, "x");
        int minY = BridgeProtocol.requireExactInt(min, "y");
        int minZ = BridgeProtocol.requireExactInt(min, "z");
        int maxX = BridgeProtocol.requireExactInt(max, "x");
        int maxY = BridgeProtocol.requireExactInt(max, "y");
        int maxZ = BridgeProtocol.requireExactInt(max, "z");
        if (minX > maxX || minY > maxY || minZ > maxZ) {
            throw new IllegalArgumentException("region min coordinates must be <= max coordinates");
        }
        return new RegionBounds(minX, minY, minZ, maxX, maxY, maxZ);
    }

    public record RegionBounds(int minX, int minY, int minZ, int maxX, int maxY, int maxZ) {
        public long volume() {
            return (long) (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
        }

        public boolean containsPoint(int x, int y, int z) {
            return x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ;
        }

        public boolean contains(RegionBounds other) {
            return other.minX >= minX
                    && other.maxX <= maxX
                    && other.minY >= minY
                    && other.maxY <= maxY
                    && other.minZ >= minZ
                    && other.maxZ <= maxZ;
        }

        public JsonObject toJson() {
            JsonObject min = new JsonObject();
            min.addProperty("x", minX);
            min.addProperty("y", minY);
            min.addProperty("z", minZ);
            JsonObject max = new JsonObject();
            max.addProperty("x", maxX);
            max.addProperty("y", maxY);
            max.addProperty("z", maxZ);
            JsonObject out = new JsonObject();
            out.add("min", min);
            out.add("max", max);
            return out;
        }
    }

    public record WorldIdentitySnapshot(
            String worldName,
            String worldUid,
            String dimensionKey,
            int minY,
            int maxY) {}

    public record RegionSnapshot(
            String worldUid,
            RegionBounds region,
            JsonArray cells,
            String stateHash,
            long worldTick) {}

    public record ConditionalApplyRequest(
            String operationId,
            String pocPlanId,
            String pocApprovalToken,
            int x,
            int y,
            int z,
            String beforeBlock,
            String afterBlock,
            boolean applyPhysics) {}

    public record ConditionalApplyOutcome(
            boolean applied,
            String outcome,
            String operationId,
            String observedBefore,
            String observedAfter,
            boolean applyPhysics,
            long worldTick,
            boolean executedOnPrimaryThread,
            String threadName,
            long mutationSeq) {}

    public static final class BridgeOpException extends RuntimeException {
        private static final long serialVersionUID = 1L;
        private final String errorCode;

        public BridgeOpException(String errorCode, String message) {
            super(message);
            this.errorCode = errorCode;
        }

        public String getErrorCode() {
            return errorCode;
        }
    }
}
