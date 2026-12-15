import { createHash } from "node:crypto";
import { type Cell } from "./contracts.js";
import { type Region, type Vec3 } from "./geometry.js";

export const SNAPSHOT_HASH_VERSION = "1" as const;
export type SnapshotHashVersion = typeof SNAPSHOT_HASH_VERSION;

export type SnapshotHashInput = Readonly<{
  worldId: string;
  region: Region;
  cells: readonly Cell[];
}>;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

export function compareVec3(a: Vec3, b: Vec3): number {
  if (a.y !== b.y) {
    return a.y < b.y ? -1 : 1;
  }
  if (a.x !== b.x) {
    return a.x < b.x ? -1 : 1;
  }
  if (a.z !== b.z) {
    return a.z < b.z ? -1 : 1;
  }
  return 0;
}

export function sortCellsCanonical(cells: readonly Cell[]): readonly Cell[] {
  return cells
    .map((cell) => ({
      position: {
        x: cell.position.x === 0 ? 0 : cell.position.x,
        y: cell.position.y === 0 ? 0 : cell.position.y,
        z: cell.position.z === 0 ? 0 : cell.position.z,
      },
      block: cell.block,
    }))
    .sort((a, b) => compareVec3(a.position, b.position));
}

function serializeVec3(vec: Vec3): string {
  const x = vec.x === 0 ? 0 : vec.x;
  const y = vec.y === 0 ? 0 : vec.y;
  const z = vec.z === 0 ? 0 : vec.z;
  return `{"x":${x},"y":${y},"z":${z}}`;
}

function serializeRegion(region: Region): string {
  return `{"min":${serializeVec3(region.min)},"max":${serializeVec3(region.max)}}`;
}

function serializeCell(cell: Cell): string {
  return `{"position":${serializeVec3(cell.position)},"block":${JSON.stringify(cell.block)}}`;
}

/**
 * Serializes a Snapshot's hashable content into canonical UTF-8 JSON with explicit field order:
 * {"hashVersion":"1","worldId":...,"region":{"min":{x,y,z},"max":{x,y,z}},"cells":[{"position":{x,y,z},"block":...},...]}
 *
 * Excludes Snapshot.hash and Snapshot.observedAt.
 * Sorts cells in ascending numeric (y, x, z) order without mutating inputs.
 */
export function serializeCanonicalSnapshot(input: SnapshotHashInput): string {
  const sortedCells = sortCellsCanonical(input.cells);
  const serializedCells = sortedCells.map(serializeCell).join(",");
  return (
    `{"hashVersion":${JSON.stringify(SNAPSHOT_HASH_VERSION)},` +
    `"worldId":${JSON.stringify(input.worldId)},` +
    `"region":${serializeRegion(input.region)},` +
    `"cells":[${serializedCells}]}`
  );
}

/**
 * Computes the canonical SHA-256 hex digest (64 lowercase hex characters)
 * for a Snapshot per docs/INTERFACES.md Section 2.
 */
export function computeSnapshotHash(input: SnapshotHashInput): string {
  const canonicalJson = serializeCanonicalSnapshot(input);
  return createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}
