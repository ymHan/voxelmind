import {
  computeSnapshotHash,
  errFrom,
  getRegionVolumeBigInt,
  isNonEmptyId,
  isPlainObject,
  isRegionSubset,
  isSha256Hex,
  ok,
  validateDesign,
  validatePolicy,
  validateSnapshot,
  type BlockId,
  type Design,
  type Policy,
  type Region,
  type Result,
  type Snapshot,
} from "@voxelmind/shared";

export const NFR01_MAX_COMPILE_AXIS = 16;
export const NFR01_MAX_COMPILE_VOLUME = 4096;
export const NFR01_MAX_COMPILE_CHANGES = 512;

export const AIR_BLOCK_ID: BlockId = "minecraft:air";

const UNSUPPORTED_DYNAMIC_BLOCKS: ReadonlySet<BlockId> = new Set([
  "minecraft:sand",
  "minecraft:red_sand",
  "minecraft:gravel",
  "minecraft:anvil",
  "minecraft:chipped_anvil",
  "minecraft:damaged_anvil",
  "minecraft:dragon_egg",
  "minecraft:water",
  "minecraft:lava",
  "minecraft:tnt",
  "minecraft:command_block",
  "minecraft:repeating_command_block",
  "minecraft:chain_command_block",
  "minecraft:redstone_wire",
  "minecraft:piston",
  "minecraft:sticky_piston",
  "minecraft:chest",
  "minecraft:trapped_chest",
  "minecraft:hopper",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:furnace",
  "minecraft:spawner",
]);

export type CompileBuildPlanInput = Readonly<{
  taskId: string;
  design: Design;
  snapshot: Snapshot;
  policy: Policy;
}>;

const REQUIRED_COMPILE_INPUT_KEYS = ["taskId", "design", "snapshot", "policy"] as const;
const ALLOWED_COMPILE_INPUT_KEY_SET: ReadonlySet<string> = new Set(REQUIRED_COMPILE_INPUT_KEYS);

function isSameRegion(a: Region, b: Region): boolean {
  return (
    a.min.x === b.min.x &&
    a.min.y === b.min.y &&
    a.min.z === b.min.z &&
    a.max.x === b.max.x &&
    a.max.y === b.max.y &&
    a.max.z === b.max.z
  );
}

export function isUnsupportedDynamicBlock(block: BlockId): boolean {
  return UNSUPPORTED_DYNAMIC_BLOCKS.has(block) || block.endsWith("_concrete_powder");
}

/**
 * Validates CompileBuildPlanInput structure, Snapshot SHA-256 integrity, world/region alignment,
 * and NFR-01 / trusted policy region scale limits before compiling any operations.
 */
export function validateCompileInput(raw: unknown): Result<CompileBuildPlanInput> {
  if (!isPlainObject(raw)) {
    return errFrom("INVALID_INPUT", "compileBuildPlan input must be a plain object");
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_COMPILE_INPUT_KEY_SET.has(key)) {
      return errFrom("INVALID_INPUT", `compileBuildPlan input contains unknown field "${key}"`);
    }
  }
  for (const key of REQUIRED_COMPILE_INPUT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      return errFrom("INVALID_INPUT", `compileBuildPlan input is missing required field "${key}"`);
    }
  }

  const taskId = raw["taskId"];
  if (!isNonEmptyId(taskId)) {
    return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
  }

  const policyResult = validatePolicy(raw["policy"], "policy");
  if (!policyResult.ok) {
    return policyResult;
  }
  const policy = policyResult.value;

  const designResult = validateDesign(raw["design"], "design");
  if (!designResult.ok) {
    return designResult;
  }
  const design = designResult.value;

  const snapshotResult = validateSnapshot(raw["snapshot"], "snapshot");
  if (!snapshotResult.ok) {
    return snapshotResult;
  }
  const snapshot = snapshotResult.value;

  if (!isSha256Hex(snapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  if (computeSnapshotHash(snapshot) !== snapshot.hash) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash does not match canonical SHA-256 digest of snapshot content",
    );
  }

  if (snapshot.worldId !== policy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Snapshot worldId "${snapshot.worldId}" does not match trusted policy worldId "${policy.worldId}"`,
    );
  }

  if (!isSameRegion(design.region, snapshot.region)) {
    return errFrom("INVALID_INPUT", "design.region must match snapshot.region");
  }

  if (!isRegionSubset(design.region, policy.region)) {
    return errFrom("OUT_OF_BOUNDS", "design.region is outside the trusted policy region");
  }

  const effectiveMaxAxis = BigInt(Math.min(policy.maxAxis, NFR01_MAX_COMPILE_AXIS));
  const dx = BigInt(design.region.max.x) - BigInt(design.region.min.x) + 1n;
  const dy = BigInt(design.region.max.y) - BigInt(design.region.min.y) + 1n;
  const dz = BigInt(design.region.max.z) - BigInt(design.region.min.z) + 1n;
  if (dx > effectiveMaxAxis || dy > effectiveMaxAxis || dz > effectiveMaxAxis) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region axis (${dx.toString()}x${dy.toString()}x${dz.toString()}) exceeds max axis limit ${effectiveMaxAxis.toString()}`,
    );
  }

  const effectiveMaxVolume = BigInt(Math.min(policy.maxVolume, NFR01_MAX_COMPILE_VOLUME));
  const volume = getRegionVolumeBigInt(design.region);
  if (volume > effectiveMaxVolume) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region volume (${volume.toString()}) exceeds max volume limit ${effectiveMaxVolume.toString()}`,
    );
  }

  return ok({
    taskId,
    design,
    snapshot,
    policy,
  });
}
