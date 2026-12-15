import {
  computeSnapshotHash,
  errFrom,
  getRegionVolumeBigInt,
  isNonEmptyId,
  isPositionInRegion,
  isSha256Hex,
  isUtcIsoTimestamp,
  ok,
  positionKey,
  sortCellsCanonical,
  validateCell,
  validateRegion,
  validateSnapshot,
  type Cell,
  type Region,
  type Result,
  type Snapshot,
} from "@voxelmind/shared";

export type CreateSnapshotInput = Readonly<{
  worldId: string;
  region: Region;
  cells: readonly Cell[];
  observedAt: string;
}>;

export type ExpectedSnapshotScope = Readonly<{
  worldId?: string;
  region?: Region;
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

function cloneRegion(region: Region): Region {
  return {
    min: { x: region.min.x, y: region.min.y, z: region.min.z },
    max: { x: region.max.x, y: region.max.y, z: region.max.z },
  };
}

/**
 * Creates a canonically sorted Snapshot with official SHA-256 hash from trusted internal cell data.
 * Rejects missing, duplicate, out-of-bounds, or invalid cells without ever substituting air.
 */
export function createNormalizedSnapshot(input: CreateSnapshotInput): Result<Snapshot> {
  if (!isNonEmptyId(input.worldId)) {
    return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
  }
  const regionResult = validateRegion(input.region, "region");
  if (!regionResult.ok) {
    return regionResult;
  }
  if (!isUtcIsoTimestamp(input.observedAt)) {
    return errFrom("INVALID_INPUT", "observedAt must be a valid UTC ISO 8601 timestamp");
  }
  if (!Array.isArray(input.cells)) {
    return errFrom("INVALID_INPUT", "cells must be an array");
  }

  const region = regionResult.value;
  const validatedCells: Cell[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < input.cells.length; i += 1) {
    const cellResult = validateCell(input.cells[i], `cells[${i}]`);
    if (!cellResult.ok) {
      return cellResult;
    }
    const cell = cellResult.value;
    if (!isPositionInRegion(cell.position, region)) {
      return errFrom("OUT_OF_BOUNDS", `cells[${i}].position is outside the declared region`);
    }
    const key = positionKey(cell.position);
    if (seen.has(key)) {
      return errFrom("INVALID_INPUT", `cells[${i}] duplicates position (${key})`);
    }
    seen.add(key);
    validatedCells.push(cell);
  }

  const expectedVolume = getRegionVolumeBigInt(region);
  if (BigInt(validatedCells.length) !== expectedVolume) {
    return errFrom(
      "INVALID_INPUT",
      `cells must cover every coordinate in region exactly once (expected ${expectedVolume.toString()}, got ${validatedCells.length})`,
    );
  }

  const sortedCells = sortCellsCanonical(validatedCells);
  const hash = computeSnapshotHash({
    worldId: input.worldId,
    region,
    cells: sortedCells,
  });

  return ok({
    worldId: input.worldId,
    region: cloneRegion(region),
    cells: sortedCells,
    hash,
    observedAt: input.observedAt,
  });
}

/**
 * Verifies an externally supplied Snapshot (e.g. from WorldPort.read()).
 * Enforces structural completeness, expected world/region match, and exact SHA-256 hash integrity.
 * Never silently overwrites an invalid or mismatched hash.
 */
export function verifySnapshotIntegrity(
  candidate: unknown,
  expected?: ExpectedSnapshotScope,
): Result<Snapshot> {
  const structural = validateSnapshot(candidate, "snapshot");
  if (!structural.ok) {
    return structural;
  }
  const snap = structural.value;

  if (expected?.worldId !== undefined && snap.worldId !== expected.worldId) {
    return errFrom(
      "INVALID_INPUT",
      `Snapshot worldId "${snap.worldId}" does not match expected worldId "${expected.worldId}"`,
    );
  }

  if (expected?.region !== undefined && !isSameRegion(snap.region, expected.region)) {
    return errFrom("INVALID_INPUT", "Snapshot region does not match expected region");
  }

  if (!isSha256Hex(snap.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "Snapshot hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const sortedCells = sortCellsCanonical(snap.cells);
  const expectedHash = computeSnapshotHash({
    worldId: snap.worldId,
    region: snap.region,
    cells: sortedCells,
  });

  if (snap.hash !== expectedHash) {
    return errFrom(
      "INVALID_INPUT",
      "Snapshot hash mismatch: snapshot content does not match declared SHA-256 hash",
    );
  }

  return ok({
    worldId: snap.worldId,
    region: cloneRegion(snap.region),
    cells: sortedCells,
    hash: snap.hash,
    observedAt: snap.observedAt,
  });
}
