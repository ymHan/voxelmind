import {
  computeSnapshotHash,
  positionKey,
  sortCellsCanonical,
  type BuildPlan,
  type Cell,
  type Snapshot,
} from "@voxelmind/shared";
import {
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

/**
 * Test-only pure state projector: applies plan operations onto a copy of snapshot
 * WITHOUT calling WorldPort.apply() or mutating any world state.
 */
function applyPlanOperationsPurely(snapshot: Snapshot, plan: BuildPlan): readonly Cell[] {
  const blockMap = new Map(snapshot.cells.map((c) => [positionKey(c.position), c.block]));
  for (const op of plan.operations) {
    const key = positionKey(op.position);
    expect(blockMap.get(key)).toBe(op.before);
    blockMap.set(key, op.after);
  }
  return sortCellsCanonical(
    snapshot.cells.map((c) => ({
      position: { ...c.position },
      block: blockMap.get(positionKey(c.position)) ?? c.block,
    })),
  );
}

describe("AT-06 compilation determinism: 10x recompile and 10x independent tasks", () => {
  it("produces identical planHash, operationIds, operations, and target across 10 recompiles of the same taskId (including shuffled inputs)", () => {
    const design = createSmallHouseDesign();
    const snapshot = createEmptyHouseSnapshot();
    const policy = createSmallHousePolicy();

    const plans: BuildPlan[] = [];
    for (let i = 0; i < 10; i += 1) {
      // Vary input cell ordering across runs
      const rotatedTarget = [
        ...design.target.slice((i * 7) % design.target.length),
        ...design.target.slice(0, (i * 7) % design.target.length),
      ];
      const rotatedCells = [
        ...snapshot.cells.slice((i * 11) % snapshot.cells.length),
        ...snapshot.cells.slice(0, (i * 11) % snapshot.cells.length),
      ];
      const shuffledSnapshot: Snapshot = {
        ...snapshot,
        cells: rotatedCells,
        hash: computeSnapshotHash({
          worldId: snapshot.worldId,
          region: snapshot.region,
          cells: rotatedCells,
        }),
      };

      const res = compileBuildPlan({
        taskId: "task-at06-same",
        design: { ...design, target: rotatedTarget },
        snapshot: shuffledSnapshot,
        policy,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        plans.push(res.value);
      }
    }

    expect(plans).toHaveLength(10);
    const reference = plans[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;

    for (const plan of plans) {
      expect(plan.hash).toBe(reference.hash);
      expect(plan.operations).toEqual(reference.operations);
      expect(plan.target).toEqual(reference.target);
    }
  });

  it("never reuses operationIds across 10 independent tasks while keeping positions, blocks, order, target, and projected final state identical", () => {
    const design = createSmallHouseDesign();
    const snapshot = createEmptyHouseSnapshot();
    const policy = createSmallHousePolicy();

    const allOperationIds = new Set<string>();
    const allPlanHashes = new Set<string>();
    const independentPlans: BuildPlan[] = [];

    for (let i = 1; i <= 10; i += 1) {
      const res = compileBuildPlan({
        taskId: `task-at06-indep-${i}`,
        design,
        snapshot,
        policy,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      independentPlans.push(res.value);
      allPlanHashes.add(res.value.hash);
      for (const op of res.value.operations) {
        expect(allOperationIds.has(op.operationId)).toBe(false);
        allOperationIds.add(op.operationId);
      }
    }

    expect(allPlanHashes.size).toBe(10);
    expect(allOperationIds.size).toBe(800); // 10 tasks * 80 operations, 0 reuse

    const first = independentPlans[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    const expectedFinalState = applyPlanOperationsPurely(snapshot, first);
    expect(expectedFinalState).toEqual(sortCellsCanonical(design.target));

    const stripId = (plan: BuildPlan) =>
      plan.operations.map(({ position, before, after }) => ({ position, before, after }));

    for (const plan of independentPlans) {
      expect(stripId(plan)).toEqual(stripId(first));
      expect(plan.target).toEqual(first.target);
      expect(applyPlanOperationsPurely(snapshot, plan)).toEqual(expectedFinalState);
    }
  });
});
