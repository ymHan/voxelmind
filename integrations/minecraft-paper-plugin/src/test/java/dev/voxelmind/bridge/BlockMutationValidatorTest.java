package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import dev.voxelmind.bridge.world.BlockMutationValidator;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.util.List;
import java.util.Map;
import org.bukkit.Material;
import org.junit.jupiter.api.Test;

final class BlockMutationValidatorTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String WORLD_UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private static final String DIM_KEY = "minecraft:overworld";
    private static final String CANONICAL_ID =
            WorldIdentityService.formatCanonicalWorldId(SERVER_ID, WORLD_UID, DIM_KEY);
    private static final WorldIdentityService.WorldIdentity IDENTITY =
            new WorldIdentityService.WorldIdentity(
                    SERVER_ID, "write05_world", WORLD_UID, DIM_KEY, CANONICAL_ID, -64, 320);

    @Test
    void permitsOnlyInertSolidBuildPlacementsFromAir() {
        var stoneSpec = BlockMutationValidator.validateBuildPolicy(
                "minecraft:air", "minecraft:stone", Map.of());
        assertEquals("minecraft:stone", stoneSpec.blockId());
        assertEquals(Material.STONE, BlockMutationValidator.resolveBuildMaterial("minecraft:stone"));

        var planksSpec = BlockMutationValidator.validateBuildPolicy(
                "minecraft:air", "minecraft:oak_planks", null);
        assertEquals("minecraft:oak_planks", planksSpec.blockId());
        assertEquals(Material.OAK_PLANKS, BlockMutationValidator.resolveBuildMaterial("minecraft:oak_planks"));
    }

    @Test
    void rejectsDisallowedBlocksDestructionAirWritesAndBlockStates() {
        // Writing air in BUILD mode is forbidden
        var airWrite = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy("minecraft:stone", "minecraft:air", null));
        assertEquals("UNSUPPORTED", airWrite.getErrorCode());

        // Replacing an existing non-air block is forbidden in BUILD
        var replace = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy("minecraft:stone", "minecraft:oak_planks", null));
        assertEquals("UNSUPPORTED", replace.getErrorCode());

        // Same before and after -> INVALID_INPUT
        var same = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy("minecraft:air", "minecraft:air", null));
        assertEquals("INVALID_INPUT", same.getErrorCode());

        // Gravity, fluid, redstone, container, command, unknown blocks -> UNSUPPORTED
        for (String disallowed : new String[] {
            "minecraft:sand",
            "minecraft:gravel",
            "minecraft:water",
            "minecraft:lava",
            "minecraft:tnt",
            "minecraft:chest",
            "minecraft:command_block",
            "minecraft:redstone_wire",
            "minecraft:bedrock",
            "minecraft:oak_stairs",
            "minecraft:cave_air",
            "minecraft:void_air"
        }) {
            var ex = assertThrows(
                    PocWorldOperations.BridgeOpException.class,
                    () -> BlockMutationValidator.validateBuildPolicy("minecraft:air", disallowed, null),
                    "Expected rejection for " + disallowed);
            assertEquals("UNSUPPORTED", ex.getErrorCode());
        }

        // Inline BlockData state string or NBT -> UNSUPPORTED
        var stateStr = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy(
                        "minecraft:air", "minecraft:oak_stairs[facing=north]", null));
        assertEquals("UNSUPPORTED", stateStr.getErrorCode());

        var nbtStr = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy(
                        "minecraft:air", "minecraft:chest{Items:[]}", null));
        assertEquals("UNSUPPORTED", nbtStr.getErrorCode());

        // M6 BlockState map hook rejected cleanly in M3 -> UNSUPPORTED
        var stateMap = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateBuildPolicy(
                        "minecraft:air", "minecraft:stone", Map.of("facing", "north")));
        assertEquals("UNSUPPORTED", stateMap.getErrorCode());

        // Malformed BlockId without namespace -> IllegalArgumentException
        assertThrows(
                IllegalArgumentException.class,
                () -> BlockMutationValidator.validateBuildPolicy("minecraft:air", "stone", null));
    }

    @Test
    void validatesBoundaryCoordinatesHorizontalWorldBorderHeightAndIntegerOverflow() {
        List<PocWorldOperations.RegionBounds> zones = List.of(
                new PocWorldOperations.RegionBounds(-40, -64, -40, 40, 319, 40));

        // All required Stage 05 boundary coordinates including chunk borders
        int[] requiredBoundaries = {-33, -32, -17, -16, -15, -1, 0, 1, 15, 16, 17, 31, 32};
        for (int coord : requiredBoundaries) {
            assertDoesNotThrow(() -> BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                    coord, 3, coord, zones));
        }

        // Valid vertical bounds: minHeight (-64) and maxHeight - 1 (319)
        assertDoesNotThrow(() -> BlockMutationValidator.validateVerticalBounds(-64, -64, 320));
        assertDoesNotThrow(() -> BlockMutationValidator.validateVerticalBounds(319, -64, 320));

        // Vertical out-of-bounds: -65, 320, Integer.MIN_VALUE, Integer.MAX_VALUE
        for (int badY : new int[] {-65, 320, Integer.MIN_VALUE, Integer.MAX_VALUE}) {
            var ex = assertThrows(
                    PocWorldOperations.BridgeOpException.class,
                    () -> BlockMutationValidator.validateVerticalBounds(badY, -64, 320));
            assertEquals("OUT_OF_BOUNDS", ex.getErrorCode());
        }

        // Outside authorized zone -> OUT_OF_BOUNDS
        var outsideZone = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateHorizontalAndAuthorizedBounds(41, 3, 0, zones));
        assertEquals("OUT_OF_BOUNDS", outsideZone.getErrorCode());

        // Outside Minecraft world horizontal border ±30,000,000 and Integer overflow boundaries
        List<PocWorldOperations.RegionBounds> hugeZone = List.of(
                new PocWorldOperations.RegionBounds(
                        Integer.MIN_VALUE, -64, Integer.MIN_VALUE,
                        Integer.MAX_VALUE, 319, Integer.MAX_VALUE));
        for (int badXZ : new int[] {-30_000_001, 30_000_001, Integer.MIN_VALUE, Integer.MAX_VALUE}) {
            var ex = assertThrows(
                    PocWorldOperations.BridgeOpException.class,
                    () -> BlockMutationValidator.validateHorizontalAndAuthorizedBounds(
                            badXZ, 3, 0, hugeZone));
            assertEquals("OUT_OF_BOUNDS", ex.getErrorCode());
        }
    }

    @Test
    void validatesServerWorldIdentityAndApprovalBindings() {
        assertDoesNotThrow(() -> BlockMutationValidator.validateIdentifiers(
                SERVER_ID, CANONICAL_ID, WORLD_UID, DIM_KEY, IDENTITY, "task-1", "exec-1", "op-1"));

        var wrongServer = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateIdentifiers(
                        "99999999-2222-3333-4444-555555555555",
                        CANONICAL_ID,
                        WORLD_UID,
                        DIM_KEY,
                        IDENTITY,
                        "task-1",
                        "exec-1",
                        "op-1"));
        assertEquals("FORBIDDEN", wrongServer.getErrorCode());

        var wrongDim = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateIdentifiers(
                        SERVER_ID,
                        CANONICAL_ID,
                        WORLD_UID,
                        "minecraft:the_nether",
                        IDENTITY,
                        "task-1",
                        "exec-1",
                        "op-1"));
        assertEquals("FORBIDDEN", wrongDim.getErrorCode());

        assertDoesNotThrow(() -> BlockMutationValidator.validateApprovalBinding(
                "plan-05", "tok-secret-05", "plan-05", "tok-secret-05"));

        var wrongApproval = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> BlockMutationValidator.validateApprovalBinding(
                        "plan-05", "tok-secret-05", "plan-05", "wrong-token"));
        assertEquals("APPROVAL_REQUIRED", wrongApproval.getErrorCode());
    }
}
