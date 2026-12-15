import { computeSnapshotHash, positionKey, type Snapshot } from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

describe("Reference 5x5x4 small house fixture and compilation scenarios", () => {
  it("independently verifies 100 unique cells: 25 stone floor, 30 oak walls, 25 oak roof, 18 interior air, and 2 doorway air", () => {
    const design = createSmallHouseDesign();
    expect(design.target).toHaveLength(100);

    const uniqueKeys = new Set(design.target.map((c) => positionKey(c.position)));
    expect(uniqueKeys.size).toBe(100);

    let floorStone = 0;
    let wallOak = 0;
    let roofOak = 0;
    let interiorAir = 0;
    let doorwayAir = 0;

    for (const cell of design.target) {
      const { x, y, z } = cell.position;
      if (y === 0) {
        expect(cell.block).toBe(MOCK_STONE_BLOCK);
        floorStone += 1;
      } else if (y === 3) {
        expect(cell.block).toBe(MOCK_OAK_PLANKS_BLOCK);
        roofOak += 1;
      } else {
        const isPerimeter = x === 0 || x === 4 || z === 0 || z === 4;
        if (!isPerimeter) {
          expect(cell.block).toBe(MOCK_AIR_BLOCK);
          interiorAir += 1;
        } else if (x === 2 && z === 0) {
          expect(cell.block).toBe(MOCK_AIR_BLOCK);
          doorwayAir += 1;
        } else {
          expect(cell.block).toBe(MOCK_OAK_PLANKS_BLOCK);
          wallOak += 1;
        }
      }
    }

    expect(floorStone).toBe(25);
    expect(wallOak).toBe(30);
    expect(roofOak).toBe(25);
    expect(floorStone + wallOak + roofOak).toBe(80);
    expect(wallOak + roofOak).toBe(55);
    expect(interiorAir).toBe(18);
    expect(doorwayAir).toBe(2);
    expect(interiorAir + doorwayAir).toBe(20);
  });

  it("compiles 80, 79, 40, and 0 operations while always preserving all 100 target cells (including unsupported roof above air)", () => {
    const design = createSmallHouseDesign();
    const policy = createSmallHousePolicy();
    const emptySnapshot = createEmptyHouseSnapshot();

    // 0 matching solid blocks -> 80 operations
    const plan80 = compileBuildPlan({
      taskId: "house-80",
      design,
      snapshot: emptySnapshot,
      policy,
    });
    expect(plan80.ok).toBe(true);
    if (!plan80.ok) return;
    expect(plan80.value.target).toHaveLength(100);
    expect(plan80.value.operations).toHaveLength(80);

    // Unsupported roof blocks (y=3 above interior air at y=2) are included in operations
    const unsupportedRoofOp = plan80.value.operations.find(
      (op) => op.position.x === 2 && op.position.y === 3 && op.position.z === 2,
    );
    expect(unsupportedRoofOp).toBeDefined();
    expect(unsupportedRoofOp?.after).toBe(MOCK_OAK_PLANKS_BLOCK);

    const solidTargets = design.target.filter((c) => c.block !== MOCK_AIR_BLOCK);

    const makePartiallyBuiltSnapshot = (matchedCount: number): Snapshot => {
      const matchedMap = new Map(
        solidTargets.slice(0, matchedCount).map((c) => [positionKey(c.position), c.block]),
      );
      const cells = emptySnapshot.cells.map((c) => ({
        position: { ...c.position },
        block: matchedMap.get(positionKey(c.position)) ?? MOCK_AIR_BLOCK,
      }));
      return {
        ...emptySnapshot,
        cells,
        hash: computeSnapshotHash({
          worldId: emptySnapshot.worldId,
          region: emptySnapshot.region,
          cells,
        }),
      };
    };

    // 1 already matching block -> 100 target, 79 operations
    const plan79 = compileBuildPlan({
      taskId: "house-79",
      design,
      snapshot: makePartiallyBuiltSnapshot(1),
      policy,
    });
    expect(plan79.ok).toBe(true);
    if (plan79.ok) {
      expect(plan79.value.target).toHaveLength(100);
      expect(plan79.value.operations).toHaveLength(79);
    }

    // 40 already matching blocks -> 100 target, 40 operations
    const plan40 = compileBuildPlan({
      taskId: "house-40",
      design,
      snapshot: makePartiallyBuiltSnapshot(40),
      policy,
    });
    expect(plan40.ok).toBe(true);
    if (plan40.ok) {
      expect(plan40.value.target).toHaveLength(100);
      expect(plan40.value.operations).toHaveLength(40);
    }

    // All 80 blocks already built -> 100 target, 0 operations
    const plan0 = compileBuildPlan({
      taskId: "house-0",
      design,
      snapshot: makePartiallyBuiltSnapshot(80),
      policy,
    });
    expect(plan0.ok).toBe(true);
    if (plan0.ok) {
      expect(plan0.value.target).toHaveLength(100);
      expect(plan0.value.operations).toHaveLength(0);
    }
  });

  it("rejects existing solid block in doorway without auto-destroying and preserves relative layout at negative origin", () => {
    const design = createSmallHouseDesign();
    const policy = createSmallHousePolicy();
    const emptySnapshot = createEmptyHouseSnapshot();

    // Solid block blocking doorway at (2, 1, 0)
    const blockedCells = emptySnapshot.cells.map((c) =>
      c.position.x === 2 && c.position.y === 1 && c.position.z === 0
        ? { position: { ...c.position }, block: MOCK_STONE_BLOCK }
        : { position: { ...c.position }, block: c.block },
    );
    const blockedSnapshot: Snapshot = {
      ...emptySnapshot,
      cells: blockedCells,
      hash: computeSnapshotHash({
        worldId: emptySnapshot.worldId,
        region: emptySnapshot.region,
        cells: blockedCells,
      }),
    };
    const blockedRes = compileBuildPlan({
      taskId: "house-blocked-door",
      design,
      snapshot: blockedSnapshot,
      policy,
    });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.error.code).toBe("UNSUPPORTED");
    }

    // Shifted negative origin (-10, -4, -7) produces identical relative structure
    const negOrigin = { x: -10, y: -4, z: -7 };
    const negDesign = createSmallHouseDesign(negOrigin);
    const negSnap = createEmptyHouseSnapshot({ origin: negOrigin });
    const negPolicy = createSmallHousePolicy({ origin: negOrigin });

    const basePlan = compileBuildPlan({
      taskId: "house-origin-0",
      design,
      snapshot: emptySnapshot,
      policy,
    });
    const negPlan = compileBuildPlan({
      taskId: "house-origin-neg",
      design: negDesign,
      snapshot: negSnap,
      policy: negPolicy,
    });
    expect(basePlan.ok && negPlan.ok).toBe(true);
    if (!basePlan.ok || !negPlan.ok) return;

    expect(negPlan.value.operations).toHaveLength(80);
    expect(
      negPlan.value.operations.map((op) => ({
        dx: op.position.x - negOrigin.x,
        dy: op.position.y - negOrigin.y,
        dz: op.position.z - negOrigin.z,
        before: op.before,
        after: op.after,
      })),
    ).toEqual(
      basePlan.value.operations.map((op) => ({
        dx: op.position.x,
        dy: op.position.y,
        dz: op.position.z,
        before: op.before,
        after: op.after,
      })),
    );
  });
});
