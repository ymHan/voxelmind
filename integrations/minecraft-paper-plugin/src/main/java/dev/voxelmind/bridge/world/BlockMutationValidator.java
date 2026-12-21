package dev.voxelmind.bridge.world;

import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.bukkit.Material;

/**
 * Strict validator for M3 Stage 05 conditional block writes ({@code world.applyBlock}).
 *
 * <p>Enforces:
 * <ul>
 *   <li>Server/world identity binding ({@code serverInstanceId}, {@code canonicalWorldId},
 *       {@code worldUid}, {@code dimensionKey}).
 *   <li>M3 initial BUILD allowlist ({@code before = minecraft:air},
 *       {@code after ∈ {minecraft:stone, minecraft:oak_planks}}).
 *   <li>No air writes in BUILD, no existing-block destruction or replacement, no gravity/fluid/
 *       redstone/container/entity/NBT/arbitrary-BlockData writes.
 *   <li>Absolute Minecraft world bounds ({@code [-30_000_000, 30_000_000]} horizontal,
 *       {@code [minHeight, maxHeight - 1]} vertical) and server-side authorized plan bounds.
 *   <li>Future-ready M6 {@code blockState} hook (currently rejects non-empty state properties
 *       with {@code UNSUPPORTED} rather than silently ignoring them).
 * </ul>
 */
public final class BlockMutationValidator {

    public static final String AIR_BLOCK_ID = "minecraft:air";
    public static final int MIN_WORLD_XZ = -30_000_000;
    public static final int MAX_WORLD_XZ = 30_000_000;

    public static final Set<String> ALLOWED_BUILD_WRITABLE_BLOCKS =
            Set.of("minecraft:stone", "minecraft:oak_planks");

    private static final Map<String, Material> BUILD_MATERIAL_BY_ID = Map.of(
            "minecraft:stone", Material.STONE,
            "minecraft:oak_planks", Material.OAK_PLANKS);

    private static final Pattern BLOCK_ID_PATTERN =
            Pattern.compile("^[a-z0-9_.-]+:[a-z0-9_./-]+$");

    private BlockMutationValidator() {}

    public static void validateIdentifiers(
            String requestedServerInstanceId,
            String requestedCanonicalWorldId,
            String requestedWorldUid,
            String requestedDimensionKey,
            WorldIdentityService.WorldIdentity boundIdentity,
            String taskId,
            String executionId,
            String operationId) {
        Objects.requireNonNull(boundIdentity, "boundIdentity must not be null");
        RegionReader.validateNonEmptyId(requestedServerInstanceId, "serverInstanceId");
        RegionReader.validateNonEmptyId(requestedCanonicalWorldId, "canonicalWorldId");
        RegionReader.validateNonEmptyId(requestedWorldUid, "worldUid");
        RegionReader.validateNonEmptyId(requestedDimensionKey, "dimensionKey");
        RegionReader.validateNonEmptyId(taskId, "taskId");
        RegionReader.validateNonEmptyId(executionId, "executionId");
        RegionReader.validateNonEmptyId(operationId, "operationId");

        if (!FilesystemSecurity.constantTimeEquals(boundIdentity.serverInstanceId(), requestedServerInstanceId)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Requested serverInstanceId does not match bound server instance");
        }
        WorldIdentityService.verifyExpectedCanonicalWorldId(
                requestedCanonicalWorldId, boundIdentity.canonicalWorldId());
        WorldIdentityService.verifyRequestedWorldUid(requestedWorldUid, boundIdentity.worldUid());
        if (!FilesystemSecurity.constantTimeEquals(boundIdentity.dimensionKey(), requestedDimensionKey)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Requested dimensionKey does not match bound world dimension");
        }
    }

    public static void validateApprovalBinding(
            String expectedPlanId,
            String expectedApprovalToken,
            String requestedPlanId,
            String requestedApprovalToken) {
        RegionReader.validateNonEmptyId(requestedPlanId, "authorizedPlanId");
        RegionReader.validateNonEmptyId(requestedApprovalToken, "writeApprovalToken");
        if (!FilesystemSecurity.constantTimeEquals(expectedPlanId, requestedPlanId)
                || !FilesystemSecurity.constantTimeEquals(expectedApprovalToken, requestedApprovalToken)) {
            throw new PocWorldOperations.BridgeOpException(
                    "APPROVAL_REQUIRED",
                    "Write request failed server-side pre-approved plan or approval token verification");
        }
    }

    public static void validateHorizontalAndAuthorizedBounds(
            int x,
            int y,
            int z,
            List<PocWorldOperations.RegionBounds> authorizedWriteBounds) {
        if (x < MIN_WORLD_XZ || x > MAX_WORLD_XZ || z < MIN_WORLD_XZ || z > MAX_WORLD_XZ) {
            throw new PocWorldOperations.BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Target horizontal coordinate (" + x + "," + z + ") is outside Minecraft world bounds ["
                            + MIN_WORLD_XZ + "," + MAX_WORLD_XZ + "]");
        }
        if (authorizedWriteBounds == null || authorizedWriteBounds.isEmpty()) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "No server-side authorized write region is configured");
        }
        boolean insideAny = false;
        for (PocWorldOperations.RegionBounds bounds : authorizedWriteBounds) {
            if (bounds.containsPoint(x, y, z)) {
                insideAny = true;
                break;
            }
        }
        if (!insideAny) {
            throw new PocWorldOperations.BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Target coordinate (" + x + "," + y + "," + z
                            + ") is outside server-side authorized write bounds");
        }
    }

    public static void validateVerticalBounds(int y, int minHeight, int maxHeight) {
        if (y < minHeight || y >= maxHeight) {
            throw new PocWorldOperations.BridgeOpException(
                    "OUT_OF_BOUNDS",
                    "Target Y coordinate (" + y + ") is outside world height bounds ["
                            + minHeight + "," + (maxHeight - 1) + "]");
        }
    }

    /**
     * Validates M3 BUILD block policy (non-destructive inert solid placement from {@code minecraft:air}).
     *
     * @param before expected current BlockId (must be {@code minecraft:air} in BUILD)
     * @param after target BlockId (must be {@code minecraft:stone} or {@code minecraft:oak_planks})
     * @param blockStateProperties optional M6 BlockState map (must be null or empty in M3)
     */
    public static BlockTargetSpec validateBuildPolicy(
            String before,
            String after,
            Map<String, String> blockStateProperties) {
        validateBlockIdSyntax(before, "before");
        validateBlockIdSyntax(after, "after");

        if (blockStateProperties != null && !blockStateProperties.isEmpty()) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "BlockState properties are reserved for M6+ and are not supported in M3");
        }

        if (before.equals(after)) {
            throw new PocWorldOperations.BridgeOpException(
                    "INVALID_INPUT", "before and after BlockId must differ");
        }

        if (AIR_BLOCK_ID.equals(after)) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "Writing minecraft:air is forbidden in BUILD mode (reserved for read/goal/restricted recovery)");
        }

        if (!AIR_BLOCK_ID.equals(before)) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "BUILD conditional write requires before=minecraft:air (destroying or replacing existing blocks is forbidden)");
        }

        if (!ALLOWED_BUILD_WRITABLE_BLOCKS.contains(after)) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "Target BlockId '" + after + "' is not in M3 BUILD allowlist " + ALLOWED_BUILD_WRITABLE_BLOCKS);
        }

        return new BlockTargetSpec(after, Map.of());
    }

    /**
     * Validates M3 restricted RECOVERY policy: restores a previously placed allowed solid block
     * ({@code minecraft:stone} or {@code minecraft:oak_planks}) strictly back to {@code minecraft:air}.
     */
    public static BlockTargetSpec validateRecoveryPolicy(
            String before,
            String after,
            Map<String, String> blockStateProperties) {
        validateBlockIdSyntax(before, "before");
        validateBlockIdSyntax(after, "after");

        if (blockStateProperties != null && !blockStateProperties.isEmpty()) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "BlockState properties are not supported in M3 RECOVERY");
        }

        if (before.equals(after)) {
            throw new PocWorldOperations.BridgeOpException(
                    "INVALID_INPUT", "before and after BlockId must differ");
        }

        if (!AIR_BLOCK_ID.equals(after)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN",
                    "RECOVERY conditional write may ONLY restore to minecraft:air (got after=" + after + ")");
        }

        if (!ALLOWED_BUILD_WRITABLE_BLOCKS.contains(before)) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    "RECOVERY before BlockId '" + before
                            + "' is not in allowed placed block set " + ALLOWED_BUILD_WRITABLE_BLOCKS);
        }

        return new BlockTargetSpec(after, Map.of());
    }

    public static Material resolveRecoveryMaterial(String afterBlockId) {
        if (!AIR_BLOCK_ID.equals(afterBlockId)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "RECOVERY target material must be minecraft:air");
        }
        return Material.AIR;
    }

    public static Material resolveBuildMaterial(String afterBlockId) {
        Material mat = BUILD_MATERIAL_BY_ID.get(afterBlockId);
        if (mat == null) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED", "No allowed Paper Material mapping for BlockId: " + afterBlockId);
        }
        return mat;
    }

    public static void validateBlockIdSyntax(String raw, String fieldName) {
        if (raw == null || raw.isEmpty() || !raw.trim().equals(raw)) {
            throw new IllegalArgumentException(fieldName + " must be a non-empty trimmed BlockId");
        }
        if (raw.indexOf('[') >= 0 || raw.indexOf(']') >= 0 || raw.indexOf('{') >= 0 || raw.indexOf('}') >= 0) {
            throw new PocWorldOperations.BridgeOpException(
                    "UNSUPPORTED",
                    fieldName + " must not contain BlockData states or NBT payloads in M3: " + raw);
        }
        if (!BLOCK_ID_PATTERN.matcher(raw).matches()) {
            throw new IllegalArgumentException(fieldName + " is not a valid namespaced BlockId: " + raw);
        }
    }

    /**
     * Future-extensible target block specification for M6+ directional/stateful blocks.
     */
    public record BlockTargetSpec(String blockId, Map<String, String> blockStateProperties) {}
}
