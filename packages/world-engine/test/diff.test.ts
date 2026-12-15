import { type Cell } from "@voxelmind/shared";
import { MOCK_AIR_BLOCK, MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import { createNormalizedSnapshot, diffSnapshots } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

const region = {
  min: { x: -1, y: 0, z: 0 },
  max: { x: 0, y: 1, z: 0 },
};

function makeSnapshot(
  worldId: string,
  cells: readonly Cell[],
  observedAt = "2026-12-15T09:00:00.000Z",
) {
  const res = createNormalizedSnapshot({ worldId, region, cells, observedAt });
  if (!res.ok) {
    throw new Error(`Unexpected snapshot creation failure: ${res.error.message}`);
  }
  return res.value;
}

describe("world-engine diffSnapshots", () => {
  it("returns 0 changes for identical snapshots even when input cell orders differed", () => {
    const cellsA: Cell[] = [
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: -1, y: 1, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: 0, y: 1, z: 0 }, block: MOCK_AIR_BLOCK },
    ];
    const snapA = makeSnapshot("world-1", cellsA, "2026-12-15T09:00:00.000Z");
    const snapB = makeSnapshot("world-1", [...cellsA].reverse(), "2026-12-15T09:05:00.000Z");

    const diff = diffSnapshots(snapA, snapB);
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.value.changes).toEqual([]);
      expect(diff.value.beforeHash).toBe(snapA.hash);
      expect(diff.value.afterHash).toBe(snapB.hash);
    }
  });

  it("classifies AIR_TO_SOLID, SOLID_TO_AIR, and SOLID_TO_SOLID changes in deterministic (y, x, z) order without mutating inputs", () => {
    const beforeCells: Cell[] = [
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: -1, y: 1, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: 0, y: 1, z: 0 }, block: MOCK_STONE_BLOCK },
    ];
    const afterCells: Cell[] = [
      { position: { x: 0, y: 1, z: 0 }, block: MOCK_STONE_BLOCK }, // unchanged
      { position: { x: -1, y: 1, z: 0 }, block: MOCK_STONE_BLOCK }, // SOLID_TO_SOLID
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }, // SOLID_TO_AIR
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK }, // AIR_TO_SOLID
    ];

    const before = makeSnapshot("world-1", beforeCells);
    const after = makeSnapshot("world-1", afterCells);
    const beforeCopy = structuredClone(before);
    const afterCopy = structuredClone(after);

    const diff = diffSnapshots(before, after);
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;

    expect(diff.value.changes).toEqual([
      {
        position: { x: -1, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_OAK_PLANKS_BLOCK,
        kind: "AIR_TO_SOLID",
      },
      {
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_STONE_BLOCK,
        after: MOCK_AIR_BLOCK,
        kind: "SOLID_TO_AIR",
      },
      {
        position: { x: -1, y: 1, z: 0 },
        before: MOCK_OAK_PLANKS_BLOCK,
        after: MOCK_STONE_BLOCK,
        kind: "SOLID_TO_SOLID",
      },
    ]);

    // Verify single-block change case too
    const singleAfter = makeSnapshot("world-1", [
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: -1, y: 1, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: 0, y: 1, z: 0 }, block: MOCK_STONE_BLOCK },
    ]);
    const singleDiff = diffSnapshots(before, singleAfter);
    expect(singleDiff.ok).toBe(true);
    if (singleDiff.ok) {
      expect(singleDiff.value.changes).toHaveLength(1);
      expect(singleDiff.value.changes[0]?.kind).toBe("AIR_TO_SOLID");
    }

    // Inputs remain completely untouched
    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
  });

  it("rejects comparing different worlds, different regions, or tampered snapshots", () => {
    const baseCells: Cell[] = [
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: -1, y: 1, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 0, y: 1, z: 0 }, block: MOCK_AIR_BLOCK },
    ];
    const snapW1 = makeSnapshot("world-1", baseCells);
    const snapW2 = makeSnapshot("world-2", baseCells);

    const diffWorld = diffSnapshots(snapW1, snapW2);
    expect(diffWorld.ok).toBe(false);
    if (!diffWorld.ok) expect(diffWorld.error.code).toBe("INVALID_INPUT");

    const otherRegionSnap = createNormalizedSnapshot({
      worldId: "world-1",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      cells: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }],
      observedAt: "2026-12-15T09:00:00.000Z",
    });
    expect(otherRegionSnap.ok).toBe(true);
    if (otherRegionSnap.ok) {
      const diffRegion = diffSnapshots(snapW1, otherRegionSnap.value);
      expect(diffRegion.ok).toBe(false);
      if (!diffRegion.ok) expect(diffRegion.error.code).toBe("INVALID_INPUT");
    }

    const tampered = { ...snapW1, hash: "0".repeat(64) };
    const diffTampered = diffSnapshots(tampered, snapW1);
    expect(diffTampered.ok).toBe(false);
    if (!diffTampered.ok) expect(diffTampered.error.code).toBe("INVALID_INPUT");
  });
});
