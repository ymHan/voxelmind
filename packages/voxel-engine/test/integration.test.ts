import {
  compareVec3,
  positionKey,
  sortCellsCanonical,
  type BuildPlan,
  type Cell,
  type Snapshot,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestClock,
} from "@voxelmind/test-support";
import { compileBuildPlan, verifyBuildPlanIntegrity } from "@voxelmind/voxel-engine";
import { observeWorld, verifySnapshotIntegrity } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

/**
 * Test-only pure state projection over a Snapshot copy (never invokes WorldPort.apply).
 */
function projectFinalCellsPurely(snapshot: Snapshot, plan: BuildPlan): readonly Cell[] {
  const cellsByKey = new Map(snapshot.cells.map((c) => [positionKey(c.position), c.block]));
  for (const op of plan.operations) {
    const key = positionKey(op.position);
    expect(cellsByKey.get(key)).toBe(op.before);
    cellsByKey.set(key, op.after);
  }
  return sortCellsCanonical(
    snapshot.cells.map((c) => ({
      position: { ...c.position },
      block: cellsByKey.get(positionKey(c.position)) ?? c.block,
    })),
  );
}

describe("M1 assembly integration: MockWorldAdapter -> observeWorld -> compileBuildPlan", () => {
  it("observes empty 5x5x4 region, compiles reference house deterministically, verifies hashes, and issues 0 writes", async () => {
    const clock = createTestClock("2026-12-15T11:30:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const design = createSmallHouseDesign();

    // 1. Observe world through world-engine
    const observed = await observeWorld({
      world,
      worldId,
      region,
      policy,
      signal: new AbortController().signal,
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    const snapshot = observed.value;
    expect(verifySnapshotIntegrity(snapshot, { worldId, region }).ok).toBe(true);
    expect(snapshot.cells).toHaveLength(100);

    // 2. Compile reference small house plan through voxel-engine
    const compiled = compileBuildPlan({
      taskId: "task-house-integration-1",
      design,
      snapshot,
      policy,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const plan = compiled.value;
    expect(verifyBuildPlanIntegrity(plan).ok).toBe(true);
    expect(plan.target).toHaveLength(100);
    expect(plan.operations).toHaveLength(80);
    expect(plan.snapshotHash).toBe(snapshot.hash);

    // Verify all before=air, after in {stone, oak_planks}, strict ascending (y, x, z) order
    for (let i = 0; i < plan.operations.length; i += 1) {
      const op = plan.operations[i];
      if (op === undefined) continue;
      expect(op.before).toBe(MOCK_AIR_BLOCK);
      expect([MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK]).toContain(op.after);
      if (i > 0) {
        const prev = plan.operations[i - 1];
        if (prev !== undefined) {
          expect(compareVec3(prev.position, op.position)).toBeLessThan(0);
        }
      }
    }

    // 3. Pure state projection matches independent 100-cell reference house design
    const projectedFinal = projectFinalCellsPurely(snapshot, plan);
    expect(projectedFinal).toEqual(sortCellsCanonical(design.target));

    // 4. Zero writes issued and MockWorldAdapter state remains 100% air
    expect(world.control.getIssuedCount()).toBe(0);
    for (const cell of snapshot.cells) {
      expect(world.control.getBlock(worldId, cell.position)).toBe(MOCK_AIR_BLOCK);
    }
  });
});
