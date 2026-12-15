import {
  errFrom,
  ok,
  positionKey,
  type BlockId,
  type Cell,
  type Region,
  type Result,
  type Snapshot,
  type Vec3,
} from "@voxelmind/shared";
import { verifySnapshotIntegrity } from "./snapshot.js";

const AIR_BLOCK_ID: BlockId = "minecraft:air";

export const CELL_CHANGE_KINDS = ["AIR_TO_SOLID", "SOLID_TO_AIR", "SOLID_TO_SOLID"] as const;
export type CellChangeKind = (typeof CELL_CHANGE_KINDS)[number];

export type CellDiff = Readonly<{
  position: Vec3;
  before: BlockId;
  after: BlockId;
  kind: CellChangeKind;
}>;

export type SnapshotDiff = Readonly<{
  worldId: string;
  region: Region;
  beforeHash: string;
  afterHash: string;
  changes: readonly CellDiff[];
}>;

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

function classifyChange(before: BlockId, after: BlockId): CellChangeKind {
  if (before === AIR_BLOCK_ID) {
    return "AIR_TO_SOLID";
  }
  if (after === AIR_BLOCK_ID) {
    return "SOLID_TO_AIR";
  }
  return "SOLID_TO_SOLID";
}

/**
 * Pure deterministic diff between two verified Snapshots of the same world and region.
 *
 * Complexity (S = cells per snapshot):
 * - O(S log S) per snapshot for verifySnapshotIntegrity (canonical sort + SHA-256 check)
 * - O(S) for coordinate-indexed comparison (avoids O(S^2) nested lookup)
 * Total: O(S log S), space O(S). Returns changed cells in canonical (y, x, z) order
 * without mutating inputs or converting changes into write operations.
 */
export function diffSnapshots(before: Snapshot, after: Snapshot): Result<SnapshotDiff> {
  const beforeCheck = verifySnapshotIntegrity(before);
  if (!beforeCheck.ok) {
    return errFrom("INVALID_INPUT", `Invalid before snapshot: ${beforeCheck.error.message}`);
  }
  const afterCheck = verifySnapshotIntegrity(after);
  if (!afterCheck.ok) {
    return errFrom("INVALID_INPUT", `Invalid after snapshot: ${afterCheck.error.message}`);
  }

  const validBefore = beforeCheck.value;
  const validAfter = afterCheck.value;

  if (validBefore.worldId !== validAfter.worldId) {
    return errFrom(
      "INVALID_INPUT",
      `Cannot diff snapshots from different worlds ("${validBefore.worldId}" vs "${validAfter.worldId}")`,
    );
  }

  if (!isSameRegion(validBefore.region, validAfter.region)) {
    return errFrom("INVALID_INPUT", "Cannot diff snapshots with different regions");
  }

  const afterByKey = new Map<string, Cell>();
  for (const cell of validAfter.cells) {
    afterByKey.set(positionKey(cell.position), cell);
  }

  const changes: CellDiff[] = [];
  for (const beforeCell of validBefore.cells) {
    const key = positionKey(beforeCell.position);
    const afterCell = afterByKey.get(key);
    if (afterCell === undefined) {
      return errFrom("INVALID_INPUT", `After snapshot is missing coordinate (${key})`);
    }
    if (beforeCell.block !== afterCell.block) {
      changes.push({
        position: {
          x: beforeCell.position.x,
          y: beforeCell.position.y,
          z: beforeCell.position.z,
        },
        before: beforeCell.block,
        after: afterCell.block,
        kind: classifyChange(beforeCell.block, afterCell.block),
      });
    }
  }

  return ok({
    worldId: validBefore.worldId,
    region: {
      min: { ...validBefore.region.min },
      max: { ...validBefore.region.max },
    },
    beforeHash: validBefore.hash,
    afterHash: validAfter.hash,
    changes,
  });
}
