import {
  AIR_BLOCK_ID,
  MODEL_WORLD_STATE_ENCODING,
  NFR01_DEFAULT_MAX_VOLUME,
  computeSnapshotHash,
  errFrom,
  getRegionVolumeBigInt,
  isSha256Hex,
  ok,
  positionKey,
  sortCellsCanonical,
  validateModelWorldState,
  validateSnapshot,
  type BlockId,
  type Cell,
  type ModelWorldState,
  type Result,
  type Snapshot,
} from "@voxelmind/shared";

function compareBlockIdsDeterministic(a: BlockId, b: BlockId): number {
  if (a === b) return 0;
  if (a === AIR_BLOCK_ID) return -1;
  if (b === AIR_BLOCK_ID) return 1;
  return a < b ? -1 : 1;
}

/**
 * Selects the default block for `default-exceptions-v1` compression deterministically:
 * 1. Highest occurrence count across all cells in the snapshot.
 * 2. Tie-breaker: prefer `minecraft:air` if tied for the maximum count;
 *    otherwise pick the lexicographically smallest namespaced BlockId.
 *
 * Result is completely independent of the input `cells` array order.
 */
export function selectDefaultBlockForCells(cells: readonly Cell[]): BlockId {
  if (cells.length === 0) {
    return AIR_BLOCK_ID;
  }

  const counts = new Map<BlockId, number>();
  for (const cell of cells) {
    counts.set(cell.block, (counts.get(cell.block) ?? 0) + 1);
  }

  let bestBlock: BlockId = AIR_BLOCK_ID;
  let bestCount = -1;

  for (const [block, count] of counts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount && compareBlockIdsDeterministic(block, bestBlock) < 0)
    ) {
      bestBlock = block;
      bestCount = count;
    }
  }

  return bestBlock;
}

/**
 * Losslessly compresses a verified Snapshot into a `default-exceptions-v1` ModelWorldState.
 * Never mutates the input snapshot and never includes approvals, secrets, journal data,
 * local filesystem paths, or extra connection metadata.
 */
export function encodeSnapshotToModelWorldState(snapshot: Snapshot): Result<ModelWorldState> {
  const validated = validateSnapshot(snapshot, "snapshot");
  if (!validated.ok) {
    return validated;
  }
  const validSnapshot = validated.value;

  if (!isSha256Hex(validSnapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const recomputedHash = computeSnapshotHash({
    worldId: validSnapshot.worldId,
    region: validSnapshot.region,
    cells: validSnapshot.cells,
  });
  if (recomputedHash !== validSnapshot.hash) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash does not match recomputed canonical SHA-256 digest",
    );
  }

  const volume = getRegionVolumeBigInt(validSnapshot.region);
  if (volume > BigInt(NFR01_DEFAULT_MAX_VOLUME)) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Snapshot region volume (${volume.toString()}) exceeds maximum supported model state volume ${NFR01_DEFAULT_MAX_VOLUME}`,
    );
  }

  const defaultBlock = selectDefaultBlockForCells(validSnapshot.cells);
  const canonicalCells = sortCellsCanonical(validSnapshot.cells);
  const exceptions: Cell[] = [];
  for (const cell of canonicalCells) {
    if (cell.block !== defaultBlock) {
      exceptions.push({
        position: { x: cell.position.x, y: cell.position.y, z: cell.position.z },
        block: cell.block,
      });
    }
  }

  return validateModelWorldState(
    {
      encoding: MODEL_WORLD_STATE_ENCODING,
      worldId: validSnapshot.worldId,
      region: {
        min: { ...validSnapshot.region.min },
        max: { ...validSnapshot.region.max },
      },
      defaultBlock,
      exceptions,
    },
    "modelWorldState",
  );
}

/**
 * Losslessly reconstructs the full canonical (y, x, z) cell list from a `default-exceptions-v1`
 * ModelWorldState for round-trip verification and inspection.
 */
export function decodeModelWorldStateToCells(state: ModelWorldState): Result<readonly Cell[]> {
  const validated = validateModelWorldState(state, "modelWorldState");
  if (!validated.ok) {
    return validated;
  }
  const valid = validated.value;

  const volume = getRegionVolumeBigInt(valid.region);
  if (volume > BigInt(NFR01_DEFAULT_MAX_VOLUME)) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `ModelWorldState region volume (${volume.toString()}) exceeds maximum supported volume ${NFR01_DEFAULT_MAX_VOLUME}`,
    );
  }

  const exceptionMap = new Map<string, BlockId>();
  for (const cell of valid.exceptions) {
    exceptionMap.set(positionKey(cell.position), cell.block);
  }

  const cells: Cell[] = [];
  for (let y = valid.region.min.y; y <= valid.region.max.y; y += 1) {
    for (let x = valid.region.min.x; x <= valid.region.max.x; x += 1) {
      for (let z = valid.region.min.z; z <= valid.region.max.z; z += 1) {
        const position = { x, y, z };
        cells.push({
          position,
          block: exceptionMap.get(positionKey(position)) ?? valid.defaultBlock,
        });
      }
    }
  }

  return ok(cells);
}
