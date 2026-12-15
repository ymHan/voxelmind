import { AIR_BLOCK_ID, positionKey, type TaskRequest } from "@voxelmind/shared";
import {
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestClock,
} from "@voxelmind/test-support";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";
import { assembleRawBuildPlan, buildSnapshotForRegion, rehashBuildPlan } from "./helpers.js";

describe("build-engine end-to-end reference house integration (MockWorld -> observeWorld -> compileBuildPlan -> validateBuildPlanForPolicy)", () => {
  it("validates reference house for 80, 79, 40, and 0 operations plus negative origin with 0 world writes", async () => {
    const scenarios = [
      { name: "empty (80 ops)", origin: { x: 0, y: 0, z: 0 }, matchedCount: 0, expectedOps: 80 },
      {
        name: "1 matched (79 ops)",
        origin: { x: 0, y: 0, z: 0 },
        matchedCount: 1,
        expectedOps: 79,
      },
      {
        name: "40 matched (40 ops)",
        origin: { x: 0, y: 0, z: 0 },
        matchedCount: 40,
        expectedOps: 40,
      },
      { name: "complete (0 ops)", origin: { x: 0, y: 0, z: 0 }, matchedCount: 80, expectedOps: 0 },
      {
        name: "negative origin (-10,-4,-7) empty (80 ops)",
        origin: { x: -10, y: -4, z: -7 },
        matchedCount: 0,
        expectedOps: 80,
      },
    ];

    for (const s of scenarios) {
      const clock = createTestClock("2026-12-15T12:00:00.000Z");
      const worldId = "mock-world-1";
      const design = createSmallHouseDesign(s.origin);
      const region = createSmallHouseRegion(s.origin);
      const policy = createSmallHousePolicy({ origin: s.origin, worldId });
      const solidTargets = design.target.filter((c) => c.block !== AIR_BLOCK_ID);

      const world = new MockWorldAdapter({
        clock,
        initialWorlds: {
          [worldId]: solidTargets.slice(0, s.matchedCount),
        },
      });

      const observed = await observeWorld({
        world,
        worldId,
        region,
        policy,
        signal: new AbortController().signal,
      });
      expect(observed.ok, s.name).toBe(true);
      if (!observed.ok) return;

      const taskId = `task-house-e2e-${s.matchedCount}-${s.origin.x}`;
      const compiled = compileBuildPlan({
        taskId,
        design,
        snapshot: observed.value,
        policy,
      });
      expect(compiled.ok, s.name).toBe(true);
      if (!compiled.ok) return;

      const request: TaskRequest = { goal: "Build reference small house", worldId, region };
      const validated = validateBuildPlanForPolicy({
        expectedTaskId: taskId,
        request,
        design,
        snapshot: observed.value,
        plan: compiled.value,
        policy,
        capabilities: world.capabilities(),
      });

      expect(validated.ok, s.name).toBe(true);
      if (validated.ok) {
        expect(validated.value.targetCount).toBe(100);
        expect(validated.value.operationCount).toBe(s.expectedOps);
        expect(validated.value.authorized).toBe(false);
        expect(validated.value.planHash).toBe(compiled.value.hash);
        expect(validated.value.snapshotHash).toBe(observed.value.hash);
      }

      // Zero writes issued across the entire pipeline
      expect(world.control.getIssuedCount()).toBe(0);
    }
  });

  it("independently rejects doorway obstruction, policy drift, narrowed limits, unsupported adapter, wrong world, and re-hashed design mismatch with 0 writes", async () => {
    const clock = createTestClock("2026-12-15T12:00:00.000Z");
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const design = createSmallHouseDesign();
    const request: TaskRequest = { goal: "Build reference small house", worldId, region };
    const world = new MockWorldAdapter({ clock });

    const observed = await observeWorld({
      world,
      worldId,
      region,
      policy,
      signal: new AbortController().signal,
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    const compiled = compileBuildPlan({
      taskId: "task-house-fail-1",
      design,
      snapshot: observed.value,
      policy,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const validPlan = compiled.value;

    // 1. Independently assembled plan with solid block obstructing doorway (2, 1, 0) -> UNSUPPORTED
    const blockedSnapshot = buildSnapshotForRegion(worldId, region, [
      { position: { x: 2, y: 1, z: 0 }, block: MOCK_STONE_BLOCK },
    ]);
    const destructivePlan = assembleRawBuildPlan({
      taskId: "task-door-blocked",
      design,
      snapshot: blockedSnapshot,
      policyVersion: policy.version,
    });
    const doorRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-door-blocked",
      request,
      design,
      snapshot: blockedSnapshot,
      plan: destructivePlan,
      policy,
      capabilities: world.capabilities(),
    });
    expect(doorRes.ok).toBe(false);
    if (!doorRes.ok) expect(doorRes.error.code).toBe("UNSUPPORTED");

    // 2. Policy version changed -> POLICY_CHANGED
    const verRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: validPlan,
      policy: { ...policy, version: "policy-v2" },
      capabilities: world.capabilities(),
    });
    expect(verRes.ok).toBe(false);
    if (!verRes.ok) expect(verRes.error.code).toBe("POLICY_CHANGED");

    // 3. Policy region shrunk -> OUT_OF_BOUNDS
    const regRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: validPlan,
      policy: { ...policy, region: { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } } },
      capabilities: world.capabilities(),
    });
    expect(regRes.ok).toBe(false);
    if (!regRes.ok) expect(regRes.error.code).toBe("OUT_OF_BOUNDS");

    // 4. Allowed blocks narrowed -> FORBIDDEN
    const blockRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: validPlan,
      policy: { ...policy, allowedBlocks: [MOCK_STONE_BLOCK] },
      capabilities: world.capabilities(),
    });
    expect(blockRes.ok).toBe(false);
    if (!blockRes.ok) expect(blockRes.error.code).toBe("FORBIDDEN");

    // 5. maxChanges shrunk -> LIMIT_EXCEEDED
    const limitRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: validPlan,
      policy: { ...policy, maxChanges: 50 },
      capabilities: world.capabilities(),
    });
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) expect(limitRes.error.code).toBe("LIMIT_EXCEEDED");

    // 6. Unsupported adapter (placementWithoutSupport=false) -> UNSUPPORTED
    const capRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: validPlan,
      policy,
      capabilities: { ...world.capabilities(), placementWithoutSupport: false },
    });
    expect(capRes.ok).toBe(false);
    if (!capRes.ok) expect(capRes.error.code).toBe("UNSUPPORTED");

    // 7. Snapshot from another world -> STALE_PLAN / FORBIDDEN
    const otherWorldSnap = buildSnapshotForRegion("other-world", region);
    const otherWorldRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: otherWorldSnap,
      plan: rehashBuildPlan({ ...validPlan, snapshotHash: otherWorldSnap.hash }),
      policy,
      capabilities: world.capabilities(),
    });
    expect(otherWorldRes.ok).toBe(false);
    if (!otherWorldRes.ok) expect(otherWorldRes.error.code).toBe("FORBIDDEN");

    // 8. Re-hashed plan diverging from original design (doorway air cell replaced with stone) -> INVALID_INPUT
    const tamperedTargetPlan = rehashBuildPlan({
      ...validPlan,
      target: validPlan.target.map((c) =>
        positionKey(c.position) === "2,1,0" ? { ...c, block: MOCK_STONE_BLOCK } : c,
      ),
    });
    const mismatchRes = validateBuildPlanForPolicy({
      expectedTaskId: "task-house-fail-1",
      request,
      design,
      snapshot: observed.value,
      plan: tamperedTargetPlan,
      policy,
      capabilities: world.capabilities(),
    });
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.error.code).toBe("INVALID_INPUT");

    expect(world.control.getIssuedCount()).toBe(0);
  });
});
