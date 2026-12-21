package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.RegionReader;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

final class RegionReaderTest {

    // Golden vectors copied directly from packages/world-engine/test/snapshot.test.ts (M1 cross-verification)
    private static final String TS_EXPECTED_CANONICAL_JSON_1 =
            "{\"hashVersion\":\"1\",\"worldId\":\"creative-main\","
                    + "\"region\":{\"min\":{\"x\":0,\"y\":0,\"z\":0},\"max\":{\"x\":1,\"y\":0,\"z\":0}},"
                    + "\"cells\":[{\"position\":{\"x\":0,\"y\":0,\"z\":0},\"block\":\"minecraft:air\"},"
                    + "{\"position\":{\"x\":1,\"y\":0,\"z\":0},\"block\":\"minecraft:stone\"}]}";
    private static final String TS_EXPECTED_SHA256_1 =
            "34a734328c8c81cfa06772418585540d5f1d4115df0aa47a1869e0f5ae5fcbc0";

    private static final String TS_EXPECTED_CANONICAL_JSON_NEG =
            "{\"hashVersion\":\"1\",\"worldId\":\"neg-world\","
                    + "\"region\":{\"min\":{\"x\":-10,\"y\":-2,\"z\":-10},\"max\":{\"x\":-9,\"y\":-2,\"z\":-10}},"
                    + "\"cells\":[{\"position\":{\"x\":-10,\"y\":-2,\"z\":-10},\"block\":\"minecraft:oak_planks\"},"
                    + "{\"position\":{\"x\":-9,\"y\":-2,\"z\":-10},\"block\":\"minecraft:air\"}]}";
    private static final String TS_EXPECTED_SHA256_NEG =
            "4f0bdadf59f601b12ccb724f3c0e22dbae18676f824ebd134b9c0998b9e6b3ba";

    @Test
    void matchesTypeScriptCanonicalSnapshotSerializationAndSha256GoldenVectors() {
        var r1 = new PocWorldOperations.RegionBounds(0, 0, 0, 1, 0, 0);
        // Intentionally supply cells in reverse order to verify canonical (y, x, z) sorting
        var cells1 = List.of(
                new RegionReader.CellData(1, 0, 0, "minecraft:stone"),
                new RegionReader.CellData(0, 0, 0, "minecraft:air"));
        assertEquals(TS_EXPECTED_CANONICAL_JSON_1, RegionReader.serializeCanonicalSnapshot("creative-main", r1, cells1));
        assertEquals(TS_EXPECTED_SHA256_1, RegionReader.computeSnapshotHash("creative-main", r1, cells1));

        var rNeg = new PocWorldOperations.RegionBounds(-10, -2, -10, -9, -2, -10);
        var cellsNeg = List.of(
                new RegionReader.CellData(-9, -2, -10, "minecraft:air"),
                new RegionReader.CellData(-10, -2, -10, "minecraft:oak_planks"));
        assertEquals(TS_EXPECTED_CANONICAL_JSON_NEG, RegionReader.serializeCanonicalSnapshot("neg-world", rNeg, cellsNeg));
        assertEquals(TS_EXPECTED_SHA256_NEG, RegionReader.computeSnapshotHash("neg-world", rNeg, cellsNeg));
    }

    @Test
    void enforcesInclusiveAxis16AndVolume4096LimitsWithoutOverflow() {
        // 1 cell, 100 cells, 4096 cells -> valid
        RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(0, 0, 0, 0, 0, 0));
        RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(0, 0, 0, 4, 3, 4));
        RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(0, 0, 0, 15, 15, 15));
        RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(-16, -64, -16, -1, -49, -1));

        // Axis 17 (0..16 inclusive) -> LIMIT_EXCEEDED
        var axisEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(0, 0, 0, 16, 0, 0)));
        assertEquals("LIMIT_EXCEEDED", axisEx.getErrorCode());

        // Huge int range that would overflow 32-bit int -> LIMIT_EXCEEDED
        var overflowEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.validateRegionLimits(
                        new PocWorldOperations.RegionBounds(Integer.MIN_VALUE, 0, 0, Integer.MAX_VALUE, 0, 0)));
        assertEquals("LIMIT_EXCEEDED", overflowEx.getErrorCode());

        // min > max -> INVALID_INPUT (IllegalArgumentException)
        assertThrows(
                IllegalArgumentException.class,
                () -> RegionReader.validateRegionLimits(new PocWorldOperations.RegionBounds(5, 0, 0, 4, 0, 0)));
    }

    @Test
    void inclusiveHorizontalEndpointsDoNotWrapAtMaxInt() {
        int edge = Integer.MAX_VALUE;
        StubWorldBlockSource world = new StubWorldBlockSource(-64, 320, 42L);
        world.markGenerated(Math.floorDiv(edge, 16), Math.floorDiv(edge, 16));
        var region = new PocWorldOperations.RegionBounds(edge - 1, 0, edge - 1, edge, 0, edge);
        var cells = RegionReader.scanSingleTick(world, region).cells();
        assertEquals(4, cells.size());
        assertEquals(edge, cells.get(3).x());
        assertEquals(edge, cells.get(3).z());
    }

    @Test
    void usesFloorDivForNegativeChunksPreparesAllChunksBeforeScanAndPreservesCaveAndVoidAir() {
        StubWorldBlockSource world = new StubWorldBlockSource(-64, 320, 42L);
        world.markGenerated(-1, -1);
        world.markGenerated(-1, 0);
        world.markGenerated(0, -1);
        world.markGenerated(0, 0);
        world.putBlock(-1, 0, -1, "minecraft:cave_air");
        world.putBlock(0, 0, -1, "minecraft:void_air");
        world.putBlock(-1, 0, 0, "minecraft:air");
        world.putBlock(0, 0, 0, "minecraft:stone");

        var region = new PocWorldOperations.RegionBounds(-1, 0, -1, 0, 0, 0);
        RegionReader.RawScanResult result = RegionReader.scanSingleTick(world, region);

        assertEquals(4, result.cells().size());
        assertEquals(4, result.chunkCount());
        assertEquals(42L, result.worldTick());

        // Verify ALL 4 chunks (-1,-1), (-1,0), (0,-1), (0,0) were prepared BEFORE first block read
        assertEquals(Set.of("-1,-1", "-1,0", "0,-1", "0,0"), world.loadedChunks);
        assertTrue(world.chunkLoadFinishedBeforeAnyBlockRead);

        // Verify canonical (y, x, z) order and ZERO coercion of cave_air / void_air
        assertEquals(new RegionReader.CellData(-1, 0, -1, "minecraft:cave_air"), result.cells().get(0));
        assertEquals(new RegionReader.CellData(-1, 0, 0, "minecraft:air"), result.cells().get(1));
        assertEquals(new RegionReader.CellData(0, 0, -1, "minecraft:void_air"), result.cells().get(2));
        assertEquals(new RegionReader.CellData(0, 0, 0, "minecraft:stone"), result.cells().get(3));

        // Negative single-chunk boundary (-16..-1) MUST only touch chunk (-1,-1), NOT (0,0)
        StubWorldBlockSource negOnly = new StubWorldBlockSource(-64, 320, 10L);
        negOnly.markGenerated(-1, -1);
        RegionReader.RawScanResult negScan = RegionReader.scanSingleTick(
                negOnly, new PocWorldOperations.RegionBounds(-16, 0, -16, -1, 0, -1));
        assertEquals(256, negScan.cells().size());
        assertEquals(1, negScan.chunkCount());
        assertEquals(Set.of("-1,-1"), negOnly.loadedChunks);
    }

    @Test
    void rejectsOutOfHeightBoundsUngeneratedChunksAndCrossTickScans() {
        StubWorldBlockSource world = new StubWorldBlockSource(-64, 320, 100L);
        world.markGenerated(0, 0);

        // Below minHeight (-65) -> OUT_OF_BOUNDS
        var lowEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.scanSingleTick(world, new PocWorldOperations.RegionBounds(0, -65, 0, 0, -64, 0)));
        assertEquals("OUT_OF_BOUNDS", lowEx.getErrorCode());

        // At exclusive maxHeight (320) -> OUT_OF_BOUNDS (valid max is 319)
        var highEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.scanSingleTick(world, new PocWorldOperations.RegionBounds(0, 319, 0, 0, 320, 0)));
        assertEquals("OUT_OF_BOUNDS", highEx.getErrorCode());

        // Valid max boundary 319 succeeds
        var topOk = RegionReader.scanSingleTick(world, new PocWorldOperations.RegionBounds(0, 319, 0, 0, 319, 0));
        assertEquals(1, topOk.cells().size());

        // Ungenerated chunk (500, 500) -> WORLD_UNAVAILABLE with ZERO block reads and ZERO generation
        var ungenEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.scanSingleTick(world, new PocWorldOperations.RegionBounds(8000, 0, 8000, 8000, 0, 8000)));
        assertEquals("WORLD_UNAVAILABLE", ungenEx.getErrorCode());
        assertFalse(world.loadedChunks.contains("500,500"));

        // Tick advancing mid-scan -> INTERNAL_ERROR (never certify cross-tick scan)
        StubWorldBlockSource tickingWorld = new StubWorldBlockSource(-64, 320, 100L);
        tickingWorld.markGenerated(0, 0);
        tickingWorld.advanceTickOnBlockRead = true;
        var tickEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> RegionReader.scanSingleTick(tickingWorld, new PocWorldOperations.RegionBounds(0, 0, 0, 1, 0, 0)));
        assertEquals("INTERNAL_ERROR", tickEx.getErrorCode());
    }

    @Test
    void matchesAdjacentPartitionUnionWithFullScanZeroMissingZeroDuplicates() {
        StubWorldBlockSource world = new StubWorldBlockSource(-64, 320, 77L);
        world.markGenerated(-1, -1);
        world.markGenerated(-1, 0);
        world.markGenerated(0, -1);
        world.markGenerated(0, 0);

        // Deterministic varied blocks across 4 chunks (-8..7, -64..-61, -8..7) = 16*4*16 = 1024 cells
        for (int y = -64; y <= -61; y++) {
            for (int x = -8; x <= 7; x++) {
                for (int z = -8; z <= 7; z++) {
                    String b = switch (y) {
                        case -64 -> "minecraft:bedrock";
                        case -63, -62 -> "minecraft:dirt";
                        default -> ((x + z) % 2 == 0) ? "minecraft:grass_block" : "minecraft:cave_air";
                    };
                    world.putBlock(x, y, z, b);
                }
            }
        }

        var fullRegion = new PocWorldOperations.RegionBounds(-8, -64, -8, 7, -61, 7);
        var fullScan = RegionReader.scanSingleTick(world, fullRegion);
        assertEquals(1024, fullScan.cells().size());

        List<PocWorldOperations.RegionBounds> partitions = List.of(
                new PocWorldOperations.RegionBounds(-8, -64, -8, -1, -61, -1),
                new PocWorldOperations.RegionBounds(-8, -64, 0, -1, -61, 7),
                new PocWorldOperations.RegionBounds(0, -64, -8, 7, -61, -1),
                new PocWorldOperations.RegionBounds(0, -64, 0, 7, -61, 7));

        List<RegionReader.CellData> combined = new ArrayList<>();
        Set<String> seenCoords = new HashSet<>();
        for (var part : partitions) {
            var partScan = RegionReader.scanSingleTick(world, part);
            assertEquals(256, partScan.cells().size());
            for (var cell : partScan.cells()) {
                String key = cell.x() + "," + cell.y() + "," + cell.z();
                assertTrue(seenCoords.add(key), "Duplicate coordinate across adjacent partitions: " + key);
                combined.add(cell);
            }
        }

        assertEquals(fullScan.cells().size(), combined.size());
        assertEquals(
                RegionReader.computeSnapshotHash("mc-paper:test", fullRegion, fullScan.cells()),
                RegionReader.computeSnapshotHash("mc-paper:test", fullRegion, combined));
    }

    @Test
    void validatesStrictUtcIsoTimestamps() {
        RegionReader.parseAndValidateUtcTimestamp("2026-12-21T01:23:45.678Z", "startedAt");
        RegionReader.parseAndValidateUtcTimestamp("2026-12-21T01:23:45Z", "startedAt");

        assertThrows(
                IllegalArgumentException.class,
                () -> RegionReader.parseAndValidateUtcTimestamp("2026-12-21T01:23:45+09:00", "startedAt"));
        assertThrows(
                IllegalArgumentException.class,
                () -> RegionReader.parseAndValidateUtcTimestamp("2026-02-30T00:00:00Z", "startedAt"));
        assertThrows(
                IllegalArgumentException.class,
                () -> RegionReader.parseAndValidateUtcTimestamp("not-a-timestamp", "startedAt"));
    }

    private static final class StubWorldBlockSource implements RegionReader.WorldBlockSource {
        private final int minY;
        private final int maxY;
        private long tick;
        private final Set<String> generatedChunks = new HashSet<>();
        private final Set<String> loadedChunks = new HashSet<>();
        private final Map<String, String> blocks = new HashMap<>();
        private boolean anyBlockRead = false;
        private boolean chunkLoadFinishedBeforeAnyBlockRead = true;
        private boolean advanceTickOnBlockRead = false;

        StubWorldBlockSource(int minY, int maxY, long initialTick) {
            this.minY = minY;
            this.maxY = maxY;
            this.tick = initialTick;
        }

        void markGenerated(int cx, int cz) {
            generatedChunks.add(cx + "," + cz);
        }

        void putBlock(int x, int y, int z, String blockId) {
            blocks.put(x + "," + y + "," + z, blockId);
        }

        @Override
        public int getMinHeight() {
            return minY;
        }

        @Override
        public int getMaxHeight() {
            return maxY;
        }

        @Override
        public long getFullTime() {
            return tick;
        }

        @Override
        public boolean isChunkLoaded(int chunkX, int chunkZ) {
            if (anyBlockRead) {
                chunkLoadFinishedBeforeAnyBlockRead = false;
            }
            return loadedChunks.contains(chunkX + "," + chunkZ);
        }

        @Override
        public boolean loadChunkWithoutGenerating(int chunkX, int chunkZ) {
            if (anyBlockRead) {
                chunkLoadFinishedBeforeAnyBlockRead = false;
            }
            String key = chunkX + "," + chunkZ;
            if (!generatedChunks.contains(key)) {
                return false;
            }
            loadedChunks.add(key);
            return true;
        }

        @Override
        public String getNamespacedBlockId(int x, int y, int z) {
            anyBlockRead = true;
            if (advanceTickOnBlockRead) {
                tick++;
            }
            return blocks.getOrDefault(x + "," + y + "," + z, "minecraft:air");
        }
    }
}
