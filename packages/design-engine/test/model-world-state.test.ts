import {
  AIR_BLOCK_ID,
  MODEL_WORLD_STATE_ENCODING,
  computeSnapshotHash,
  sortCellsCanonical,
  validateModelWorldState,
  type Cell,
  type Region,
  type Snapshot,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import {
  decodeModelWorldStateToCells,
  encodeSnapshotToModelWorldState,
  selectDefaultBlockForCells,
} from "@voxelmind/design-engine";
import { describe, expect, it } from "vitest";

function buildSnapshot(worldId: string, region: Region, cells: readonly Cell[]): Snapshot {
  return {
    worldId,
    region,
    cells,
    hash: computeSnapshotHash({ worldId, region, cells }),
    observedAt: "2026-12-16T00:00:00.000Z",
  };
}

function fillRegion(
  region: Region,
  picker: (x: number, y: number, z: number, idx: number) => string,
): Cell[] {
  const cells: Cell[] = [];
  let idx = 0;
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        cells.push({ position: { x, y, z }, block: picker(x, y, z, idx) });
        idx += 1;
      }
    }
  }
  return cells;
}

describe("@voxelmind/design-engine ModelWorldState lossless compression", () => {
  it("compresses all-air, 90-air/10-stone, and 20-air/55-oak/25-stone regions losslessly", () => {
    const region = createSmallHouseRegion();

    // 1. All air (100 air)
    const allAirSnap = buildSnapshot(
      "world-mws",
      region,
      fillRegion(region, () => MOCK_AIR_BLOCK),
    );
    const encAllAir = encodeSnapshotToModelWorldState(allAirSnap);
    expect(encAllAir.ok).toBe(true);
    if (!encAllAir.ok) return;
    expect(encAllAir.value.encoding).toBe(MODEL_WORLD_STATE_ENCODING);
    expect(encAllAir.value.defaultBlock).toBe(MOCK_AIR_BLOCK);
    expect(encAllAir.value.exceptions).toEqual([]);
    const decAllAir = decodeModelWorldStateToCells(encAllAir.value);
    expect(decAllAir.ok).toBe(true);
    if (decAllAir.ok) {
      expect(computeSnapshotHash({ worldId: "world-mws", region, cells: decAllAir.value })).toBe(
        allAirSnap.hash,
      );
    }

    // 2. 90 air, 10 stone
    const snap9010 = buildSnapshot(
      "world-mws",
      region,
      fillRegion(region, (_x, _y, _z, i) => (i < 10 ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK)),
    );
    const enc9010 = encodeSnapshotToModelWorldState(snap9010);
    expect(enc9010.ok).toBe(true);
    if (!enc9010.ok) return;
    expect(enc9010.value.defaultBlock).toBe(MOCK_AIR_BLOCK);
    expect(enc9010.value.exceptions).toHaveLength(10);
    expect(enc9010.value.exceptions.every((c) => c.block === MOCK_STONE_BLOCK)).toBe(true);
    const dec9010 = decodeModelWorldStateToCells(enc9010.value);
    expect(dec9010.ok).toBe(true);
    if (dec9010.ok) {
      expect(computeSnapshotHash({ worldId: "world-mws", region, cells: dec9010.value })).toBe(
        snap9010.hash,
      );
    }

    // 3. 20 air, 55 oak_planks, 25 stone -> defaultBlock = oak_planks, exceptions = 45
    const snap205525 = buildSnapshot(
      "world-mws",
      region,
      fillRegion(region, (_x, _y, _z, i) => {
        if (i < 20) return MOCK_AIR_BLOCK;
        if (i < 75) return MOCK_OAK_PLANKS_BLOCK;
        return MOCK_STONE_BLOCK;
      }),
    );
    const enc205525 = encodeSnapshotToModelWorldState(snap205525);
    expect(enc205525.ok).toBe(true);
    if (!enc205525.ok) return;
    expect(enc205525.value.defaultBlock).toBe(MOCK_OAK_PLANKS_BLOCK);
    expect(enc205525.value.exceptions).toHaveLength(45);
    expect(enc205525.value.exceptions.some((c) => c.block === MOCK_OAK_PLANKS_BLOCK)).toBe(false);
    const dec205525 = decodeModelWorldStateToCells(enc205525.value);
    expect(dec205525.ok).toBe(true);
    if (dec205525.ok) {
      expect(computeSnapshotHash({ worldId: "world-mws", region, cells: dec205525.value })).toBe(
        snap205525.hash,
      );
    }
  });

  it("uses deterministic tie-breaking independent of input cell ordering, supports negative coords, and preserves input immutability", () => {
    const region: Region = { min: { x: -3, y: -2, z: -1 }, max: { x: -2, y: -1, z: -1 } };
    // 4 cells: 2 oak_planks + 2 stone -> tie -> lexicographically smallest: minecraft:oak_planks
    const canonicalCells: Cell[] = [
      { position: { x: -3, y: -2, z: -1 }, block: MOCK_STONE_BLOCK },
      { position: { x: -2, y: -2, z: -1 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: -3, y: -1, z: -1 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: -2, y: -1, z: -1 }, block: MOCK_STONE_BLOCK },
    ];
    const reversedCells = [...canonicalCells].reverse();

    expect(selectDefaultBlockForCells(canonicalCells)).toBe(MOCK_OAK_PLANKS_BLOCK);
    expect(selectDefaultBlockForCells(reversedCells)).toBe(MOCK_OAK_PLANKS_BLOCK);

    // Tie involving minecraft:air -> prefers minecraft:air
    const airTieCells: Cell[] = [
      { position: { x: -3, y: -2, z: -1 }, block: MOCK_STONE_BLOCK },
      { position: { x: -2, y: -2, z: -1 }, block: AIR_BLOCK_ID },
      { position: { x: -3, y: -1, z: -1 }, block: AIR_BLOCK_ID },
      { position: { x: -2, y: -1, z: -1 }, block: MOCK_STONE_BLOCK },
    ];
    expect(selectDefaultBlockForCells(airTieCells)).toBe(AIR_BLOCK_ID);

    const snapA = buildSnapshot("neg-world", region, canonicalCells);
    const snapB = buildSnapshot("neg-world", region, reversedCells);
    const snapACopy = structuredClone(snapA);

    const encA = encodeSnapshotToModelWorldState(snapA);
    const encB = encodeSnapshotToModelWorldState(snapB);
    expect(encA.ok).toBe(true);
    expect(encB.ok).toBe(true);
    if (!encA.ok || !encB.ok) return;

    expect(encA.value).toEqual(encB.value);
    expect(encA.value.exceptions).toEqual(sortCellsCanonical(encA.value.exceptions));
    expect(validateModelWorldState(encA.value).ok).toBe(true);
    expect(snapA).toEqual(snapACopy);

    // Mutating returned exceptions does not affect original snapshot
    (encA.value.exceptions[0] as { position: { x: number } }).position.x = 999;
    expect(snapA.cells[0]?.position.x).toBe(-3);
  });

  it("supports maximum 4,096 cells (16x16x16) and rejects tampered snapshot hash", () => {
    const maxRegion: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } };
    const cells = fillRegion(maxRegion, (x, y, z) =>
      x === y && y === z ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK,
    );
    expect(cells).toHaveLength(4096);
    const snap = buildSnapshot("max-world", maxRegion, cells);

    const enc = encodeSnapshotToModelWorldState(snap);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    expect(enc.value.defaultBlock).toBe(MOCK_AIR_BLOCK);
    expect(enc.value.exceptions).toHaveLength(16);

    const dec = decodeModelWorldStateToCells(enc.value);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.value).toHaveLength(4096);
      expect(
        computeSnapshotHash({ worldId: "max-world", region: maxRegion, cells: dec.value }),
      ).toBe(snap.hash);
    }

    // Tampered snapshot hash -> rejected
    const tampered = { ...snap, hash: "0".repeat(64) };
    const tamRes = encodeSnapshotToModelWorldState(tampered);
    expect(tamRes.ok).toBe(false);
    if (!tamRes.ok) {
      expect(tamRes.error.code).toBe("INVALID_INPUT");
    }
  });
});
