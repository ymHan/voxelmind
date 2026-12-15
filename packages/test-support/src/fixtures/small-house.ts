import {
  SCHEMA_VERSION,
  computeSnapshotHash,
  type BlockId,
  type Cell,
  type Design,
  type Policy,
  type Region,
  type Snapshot,
  type Vec3,
} from "@voxelmind/shared";

const AIR: BlockId = "minecraft:air";
const STONE: BlockId = "minecraft:stone";
const OAK_PLANKS: BlockId = "minecraft:oak_planks";

export const SMALL_HOUSE_WIDTH_X = 5;
export const SMALL_HOUSE_HEIGHT_Y = 4;
export const SMALL_HOUSE_DEPTH_Z = 5;
export const SMALL_HOUSE_TOTAL_CELLS = 100;
export const SMALL_HOUSE_SOLID_COUNT = 80;
export const SMALL_HOUSE_AIR_COUNT = 20;

export const DEFAULT_SMALL_HOUSE_ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };

/**
 * Reference 5x5x4 small house region (inclusive).
 * Origin defaults to (0, 0, 0) -> min=(0,0,0), max=(4,3,4).
 * Ground beneath y=origin.y is intentionally excluded from the build region.
 */
export function createSmallHouseRegion(origin: Vec3 = DEFAULT_SMALL_HOUSE_ORIGIN): Region {
  return {
    min: { x: origin.x, y: origin.y, z: origin.z },
    max: {
      x: origin.x + SMALL_HOUSE_WIDTH_X - 1,
      y: origin.y + SMALL_HOUSE_HEIGHT_Y - 1,
      z: origin.z + SMALL_HOUSE_DEPTH_Z - 1,
    },
  };
}

/**
 * Returns the expected block at relative offset (dx, dy, dz) within the 5x5x4 reference house:
 * - dy=0 (floor): 25 minecraft:stone
 * - dy=1,2 (walls): outer perimeter minecraft:oak_planks (15 per layer = 30 total),
 *   except doorway at dx=2, dz=0 (2 air) and 3x3 interior (9 per layer = 18 air)
 * - dy=3 (roof): 25 minecraft:oak_planks
 */
export function getSmallHouseBlockAtOffset(dx: number, dy: number, dz: number): BlockId {
  if (dy === 0) {
    return STONE;
  }
  if (dy === 3) {
    return OAK_PLANKS;
  }
  // dy === 1 or dy === 2
  const isPerimeter = dx === 0 || dx === 4 || dz === 0 || dz === 4;
  if (!isPerimeter) {
    return AIR;
  }
  if (dx === 2 && dz === 0) {
    return AIR;
  }
  return OAK_PLANKS;
}

/**
 * Builds the reference 5x5x4 small house Design directly from specification
 * (independent of voxel-engine compiler).
 * Always emits all 100 explicit cells (80 solid + 20 air) in canonical (y, x, z) order.
 */
export function createSmallHouseDesign(origin: Vec3 = DEFAULT_SMALL_HOUSE_ORIGIN): Design {
  const region = createSmallHouseRegion(origin);
  const target: Cell[] = [];

  for (let dy = 0; dy < SMALL_HOUSE_HEIGHT_Y; dy += 1) {
    for (let dx = 0; dx < SMALL_HOUSE_WIDTH_X; dx += 1) {
      for (let dz = 0; dz < SMALL_HOUSE_DEPTH_Z; dz += 1) {
        target.push({
          position: {
            x: origin.x + dx,
            y: origin.y + dy,
            z: origin.z + dz,
          },
          block: getSmallHouseBlockAtOffset(dx, dy, dz),
        });
      }
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    region,
    target,
  };
}

export type EmptyHouseSnapshotOptions = Readonly<{
  origin?: Vec3;
  worldId?: string;
  observedAt?: string;
}>;

/**
 * Builds an all-air 100-cell Snapshot for the 5x5x4 house region with official SHA-256 hash.
 */
export function createEmptyHouseSnapshot(options: EmptyHouseSnapshotOptions = {}): Snapshot {
  const origin = options.origin ?? DEFAULT_SMALL_HOUSE_ORIGIN;
  const worldId = options.worldId ?? "mock-world-1";
  const observedAt = options.observedAt ?? "2026-12-15T00:00:00.000Z";
  const region = createSmallHouseRegion(origin);
  const cells: Cell[] = [];

  for (let dy = 0; dy < SMALL_HOUSE_HEIGHT_Y; dy += 1) {
    for (let dx = 0; dx < SMALL_HOUSE_WIDTH_X; dx += 1) {
      for (let dz = 0; dz < SMALL_HOUSE_DEPTH_Z; dz += 1) {
        cells.push({
          position: {
            x: origin.x + dx,
            y: origin.y + dy,
            z: origin.z + dz,
          },
          block: AIR,
        });
      }
    }
  }

  return {
    worldId,
    region,
    cells,
    hash: computeSnapshotHash({ worldId, region, cells }),
    observedAt,
  };
}

export type SmallHousePolicyOptions = Readonly<{
  origin?: Vec3;
  worldId?: string;
  version?: string;
  margin?: number;
}>;

/**
 * Builds a trusted Policy covering the small house region with NFR-01 default limits.
 */
export function createSmallHousePolicy(options: SmallHousePolicyOptions = {}): Policy {
  const origin = options.origin ?? DEFAULT_SMALL_HOUSE_ORIGIN;
  const margin = options.margin ?? 4;
  const houseRegion = createSmallHouseRegion(origin);

  return {
    version: options.version ?? "policy-v1",
    worldId: options.worldId ?? "mock-world-1",
    region: {
      min: {
        x: houseRegion.min.x - margin,
        y: houseRegion.min.y - margin,
        z: houseRegion.min.z - margin,
      },
      max: {
        x: houseRegion.max.x + margin,
        y: houseRegion.max.y + margin,
        z: houseRegion.max.z + margin,
      },
    },
    allowedBlocks: [STONE, OAK_PLANKS],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
  };
}
