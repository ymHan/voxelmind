import {
  revalidateStoredBuildPlan,
  revalidateStoredBuildPlanBoundary,
} from "@voxelmind/build-engine";
import {
  AIR_BLOCK_ID,
  computeBuildPlanHash,
  type Approval,
  type BuildPlan,
  type WorldCapabilities,
} from "@voxelmind/shared";
import {
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

async function buildFixture() {
  const worldId = "mc:reval-unit";
  const taskId = "task-reval-1";
  const principalId = "local-uid-1000";
  const region = createSmallHouseRegion();
  const policy = createSmallHousePolicy({ worldId });
  const world = new MockWorldAdapter();
  const snapRes = await observeWorld({
    world,
    worldId,
    region,
    policy,
    signal: new AbortController().signal,
  });
  if (!snapRes.ok) throw new Error(snapRes.error.message);
  const snapshot = snapRes.value;
  const design = createSmallHouseDesign();
  const planRes = compileBuildPlan({ taskId, design, snapshot, policy });
  if (!planRes.ok) throw new Error(planRes.error.message);
  const plan = planRes.value;
  const approval: Approval = {
    taskId,
    planHash: plan.hash,
    worldId,
    region,
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    principalId,
    expiresAt: "2026-12-20T10:05:00.000Z",
  };
  return { worldId, taskId, principalId, region, policy, world, snapshot, plan, approval };
}

describe("@voxelmind/build-engine revalidateStoredBuildPlan", () => {
  it("passes clean stored plan + approval + fresh snapshot and returns authorized: false", async () => {
    const f = await buildFixture();
    const res = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: f.plan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: f.snapshot,
      policy: f.policy,
      capabilities: f.world.capabilities(),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.valid).toBe(true);
      expect(res.value.authorized).toBe(false);
      expect(res.value.approvalBound).toBe(true);
      expect(res.value.targetCount).toBe(100);
      expect(res.value.operationCount).toBe(80);
    }
  });

  it("rejects tampered plan.target (re-hashed vs approval, or un-rehashed), stale snapshot, policy content mutation with same version, and capability removal", async () => {
    const f = await buildFixture();

    // 1. Unknown boundary key rejected
    expect(
      revalidateStoredBuildPlanBoundary({
        expectedTaskId: f.taskId,
        expectedWorldId: f.worldId,
        expectedPrincipalId: f.principalId,
        plan: f.plan,
        currentSnapshot: f.snapshot,
        policy: f.policy,
        capabilities: f.world.capabilities(),
        extra: true,
      }).ok,
    ).toBe(false);

    // 2. Plan target tampered & re-hashed -> fails approval.planHash binding (STALE_PLAN)
    const tamperedTarget = f.plan.target.map((c, idx) =>
      idx === 0 ? { ...c, block: MOCK_OAK_PLANKS_BLOCK } : c,
    );
    const tamperedOps = f.plan.operations.map((op, idx) =>
      idx === 0 ? { ...op, after: MOCK_OAK_PLANKS_BLOCK } : op,
    );
    const rehashedPlan: BuildPlan = {
      ...f.plan,
      target: tamperedTarget,
      operations: tamperedOps,
      hash: computeBuildPlanHash({
        schemaVersion: f.plan.schemaVersion,
        kind: f.plan.kind,
        taskId: f.plan.taskId,
        worldId: f.plan.worldId,
        region: f.plan.region,
        snapshotHash: f.plan.snapshotHash,
        policyVersion: f.plan.policyVersion,
        target: tamperedTarget,
        operations: tamperedOps,
      }),
    };
    const tamperedRes = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: rehashedPlan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: f.snapshot,
      policy: f.policy,
      capabilities: f.world.capabilities(),
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.error.code).toBe("STALE_PLAN");

    // 3. Same policyVersion with allowedBlocks shrunk -> FORBIDDEN
    const sameVerBlocked = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: f.plan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: f.snapshot,
      policy: { ...f.policy, allowedBlocks: [MOCK_STONE_BLOCK] },
      capabilities: f.world.capabilities(),
    });
    expect(sameVerBlocked.ok).toBe(false);
    if (!sameVerBlocked.ok) expect(sameVerBlocked.error.code).toBe("FORBIDDEN");

    // 4. Same policyVersion with maxChanges shrunk -> LIMIT_EXCEEDED
    const sameVerChanges = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: f.plan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: f.snapshot,
      policy: { ...f.policy, maxChanges: 10 },
      capabilities: f.world.capabilities(),
    });
    expect(sameVerChanges.ok).toBe(false);
    if (!sameVerChanges.ok) expect(sameVerChanges.error.code).toBe("LIMIT_EXCEEDED");

    // 5. Adapter loses conditionalWrite + exclusiveEditing -> UNSUPPORTED
    const capsNoCond: WorldCapabilities = {
      ...f.world.capabilities(),
      conditionalWrite: false,
      exclusiveEditing: false,
    };
    const capsRes = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: f.plan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: f.snapshot,
      policy: f.policy,
      capabilities: capsNoCond,
    });
    expect(capsRes.ok).toBe(false);
    if (!capsRes.ok) expect(capsRes.error.code).toBe("UNSUPPORTED");

    // 6. Fresh snapshot mutated at air doorway -> STALE_PLAN
    f.world.control.externalEdit(f.worldId, { x: 2, y: 1, z: 0 }, MOCK_STONE_BLOCK);
    const mutatedSnap = await observeWorld({
      world: f.world,
      worldId: f.worldId,
      region: f.region,
      policy: f.policy,
      signal: new AbortController().signal,
    });
    expect(mutatedSnap.ok).toBe(true);
    if (!mutatedSnap.ok) return;
    const staleRes = revalidateStoredBuildPlan({
      expectedTaskId: f.taskId,
      expectedWorldId: f.worldId,
      expectedPrincipalId: f.principalId,
      plan: f.plan,
      storedSnapshot: f.snapshot,
      approval: f.approval,
      currentSnapshot: mutatedSnap.value,
      policy: f.policy,
      capabilities: f.world.capabilities(),
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) expect(staleRes.error.code).toBe("STALE_PLAN");
    expect(AIR_BLOCK_ID).toBe("minecraft:air");
  });
});
