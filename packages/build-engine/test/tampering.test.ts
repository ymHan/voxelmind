import {
  AIR_BLOCK_ID,
  SCHEMA_VERSION,
  computeBuildPlanHash,
  computeOperationId,
  type BuildPlan,
  type Operation,
} from "@voxelmind/shared";
import { MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import {
  validateBuildPlanForPolicy,
  validateBuildPlanForPolicyBoundary,
} from "@voxelmind/build-engine";
import { describe, expect, it } from "vitest";
import {
  assembleRawBuildPlan,
  buildSnapshotForRegion,
  createSmallHouseValidationBundle,
  rehashBuildPlan,
} from "./helpers.js";

describe("build-engine tampering suite (Case A: old hash kept vs Case B: valid SHA-256 re-hashed)", () => {
  const base = createSmallHouseValidationBundle("task-tamper-1");
  const firstOp = base.plan.operations[0];
  const secondOp = base.plan.operations[1];
  if (firstOp === undefined || secondOp === undefined) {
    throw new Error("Expected at least two operations in reference small house plan");
  }

  function assertBothRejected(
    name: string,
    tamperedPlan: BuildPlan,
    expectedCodeA: string,
    expectedCodeB: string,
  ): void {
    // Case A: tampered content with original hash kept
    const resA = validateBuildPlanForPolicy({ ...base, plan: tamperedPlan });
    expect(resA.ok, `[Case A: ${name}] must fail`).toBe(false);
    if (!resA.ok) {
      expect(resA.error.code, `[Case A: ${name}] code`).toBe(expectedCodeA);
    }

    // Case B: tampered content with valid SHA-256 re-computed
    const rehashed = rehashBuildPlan(tamperedPlan);
    const resB = validateBuildPlanForPolicy({ ...base, plan: rehashed });
    expect(resB.ok, `[Case B re-hashed: ${name}] must fail`).toBe(false);
    if (!resB.ok) {
      expect(resB.error.code, `[Case B re-hashed: ${name}] code`).toBe(expectedCodeB);
    }
  }

  it("rejects operation deletion, addition, duplication, reorder, ID change, and cross-task ID reuse (Case A & B)", () => {
    // 1. Delete one operation
    assertBothRejected(
      "delete 1 operation",
      { ...base.plan, operations: base.plan.operations.slice(1) },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 2. Add one extra operation at interior air cell (2, 1, 2)
    const extraOp: Operation = {
      operationId: computeOperationId({
        kind: "BUILD",
        worldId: base.plan.worldId,
        taskId: base.plan.taskId,
        position: { x: 2, y: 1, z: 2 },
        before: AIR_BLOCK_ID,
        after: MOCK_STONE_BLOCK,
      }),
      position: { x: 2, y: 1, z: 2 },
      before: AIR_BLOCK_ID,
      after: MOCK_STONE_BLOCK,
    };
    assertBothRejected(
      "add extra operation at air target",
      { ...base.plan, operations: [...base.plan.operations, extraOp] },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 3. Duplicate an operation
    assertBothRejected(
      "duplicate operation",
      { ...base.plan, operations: [firstOp, firstOp, ...base.plan.operations.slice(1)] },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 4. Swap operation order (0 and 1 swapped)
    assertBothRejected(
      "swap operation order",
      { ...base.plan, operations: [secondOp, firstOp, ...base.plan.operations.slice(2)] },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 5. Modify operationId
    assertBothRejected(
      "modify operationId",
      {
        ...base.plan,
        operations: [
          { ...firstOp, operationId: "op-v1-tampered-id" },
          ...base.plan.operations.slice(1),
        ],
      },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 6. Reuse operationId generated for another taskId
    const otherTaskOpId = computeOperationId({
      kind: "BUILD",
      worldId: base.plan.worldId,
      taskId: "task-different-999",
      position: firstOp.position,
      before: firstOp.before,
      after: firstOp.after,
    });
    assertBothRejected(
      "reuse operationId from another task",
      {
        ...base.plan,
        operations: [{ ...firstOp, operationId: otherTaskOpId }, ...base.plan.operations.slice(1)],
      },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );
  });

  it("rejects forged before, changed after, out-of-target/OOB placement, redundant matched op, and unallowed block (Case A & B)", () => {
    // 7. Forge before value (with recomputed operationId so semantic check catches it!)
    const forgedBeforeOp: Operation = {
      ...firstOp,
      before: MOCK_OAK_PLANKS_BLOCK,
      operationId: computeOperationId({
        kind: "BUILD",
        worldId: base.plan.worldId,
        taskId: base.plan.taskId,
        position: firstOp.position,
        before: MOCK_OAK_PLANKS_BLOCK,
        after: firstOp.after,
      }),
    };
    assertBothRejected(
      "forge before value",
      { ...base.plan, operations: [forgedBeforeOp, ...base.plan.operations.slice(1)] },
      "INVALID_INPUT",
      "WORLD_CONFLICT",
    );

    // 8. Change after value (stone -> oak_planks with recomputed operationId)
    const changedAfterOp: Operation = {
      ...firstOp,
      after: MOCK_OAK_PLANKS_BLOCK,
      operationId: computeOperationId({
        kind: "BUILD",
        worldId: base.plan.worldId,
        taskId: base.plan.taskId,
        position: firstOp.position,
        before: firstOp.before,
        after: MOCK_OAK_PLANKS_BLOCK,
      }),
    };
    assertBothRejected(
      "change after value",
      { ...base.plan, operations: [changedAfterOp, ...base.plan.operations.slice(1)] },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 9. Place at coordinate NOT in design.target (using partial-target design)
    const partialDesign = { ...base.design, target: base.design.target.slice(1) };
    const partialPlan = assembleRawBuildPlan({
      taskId: base.expectedTaskId,
      design: partialDesign,
      snapshot: base.snapshot,
      policyVersion: base.policy.version,
    });
    const extraUntargetedOpPlan: BuildPlan = {
      ...partialPlan,
      operations: [firstOp, ...partialPlan.operations],
    };
    expect(
      validateBuildPlanForPolicy({ ...base, design: partialDesign, plan: extraUntargetedOpPlan })
        .ok,
    ).toBe(false);
    const rehashedUntargeted = validateBuildPlanForPolicy({
      ...base,
      design: partialDesign,
      plan: rehashBuildPlan(extraUntargetedOpPlan),
    });
    expect(rehashedUntargeted.ok).toBe(false);
    if (!rehashedUntargeted.ok) expect(rehashedUntargeted.error.code).toBe("INVALID_INPUT");

    // 10. Place at out-of-bounds coordinate
    const oobOp: Operation = {
      ...firstOp,
      position: { x: 99, y: 0, z: 0 },
      operationId: computeOperationId({
        kind: "BUILD",
        worldId: base.plan.worldId,
        taskId: base.plan.taskId,
        position: { x: 99, y: 0, z: 0 },
        before: AIR_BLOCK_ID,
        after: MOCK_STONE_BLOCK,
      }),
    };
    assertBothRejected(
      "out-of-bounds operation position",
      { ...base.plan, operations: [oobOp, ...base.plan.operations.slice(1)] },
      "OUT_OF_BOUNDS",
      "OUT_OF_BOUNDS",
    );

    // 11. Unnecessary operation on an already-matching block
    const snapWithOneMatched = buildSnapshotForRegion(base.plan.worldId, base.plan.region, [
      { position: firstOp.position, block: firstOp.after },
    ]);
    const redundantOpPlan = rehashBuildPlan({
      ...base.plan,
      snapshotHash: snapWithOneMatched.hash,
    });
    const redundantRes = validateBuildPlanForPolicy({
      ...base,
      snapshot: snapWithOneMatched,
      plan: redundantOpPlan,
    });
    expect(redundantRes.ok).toBe(false);
    if (!redundantRes.ok) expect(redundantRes.error.code).toBe("WORLD_CONFLICT");

    // 12. Change block to unallowed block (minecraft:diamond_block) in both design & plan
    const diamondDesign = {
      ...base.design,
      target: base.design.target.map((c, idx) =>
        idx === 0 ? { ...c, block: "minecraft:diamond_block" } : c,
      ),
    };
    const diamondPlan = assembleRawBuildPlan({
      taskId: base.expectedTaskId,
      design: diamondDesign,
      snapshot: base.snapshot,
      policyVersion: base.policy.version,
    });
    const diamondRes = validateBuildPlanForPolicy({
      ...base,
      design: diamondDesign,
      plan: diamondPlan,
    });
    expect(diamondRes.ok).toBe(false);
    if (!diamondRes.ok) expect(diamondRes.error.code).toBe("FORBIDDEN");
  });

  it("rejects deleting doorway air, interior air, or matched target cells even when re-hashed (Case A & B)", () => {
    // 13. Delete doorway air target (x=2, y=1, z=0)
    assertBothRejected(
      "delete doorway air target",
      {
        ...base.plan,
        target: base.plan.target.filter(
          (c) => !(c.position.x === 2 && c.position.y === 1 && c.position.z === 0),
        ),
      },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 14. Delete interior air target (x=2, y=1, z=2)
    assertBothRejected(
      "delete interior air target",
      {
        ...base.plan,
        target: base.plan.target.filter(
          (c) => !(c.position.x === 2 && c.position.y === 1 && c.position.z === 2),
        ),
      },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 15. Delete already-matching target cell
    const snapMatched = buildSnapshotForRegion(base.plan.worldId, base.plan.region, [
      { position: firstOp.position, block: firstOp.after },
    ]);
    const validMatchedPlan = assembleRawBuildPlan({
      taskId: base.expectedTaskId,
      design: base.design,
      snapshot: snapMatched,
      policyVersion: base.policy.version,
    });
    const missingMatchedTargetPlan: BuildPlan = {
      ...validMatchedPlan,
      target: validMatchedPlan.target.filter(
        (c) =>
          !(
            c.position.x === firstOp.position.x &&
            c.position.y === firstOp.position.y &&
            c.position.z === firstOp.position.z
          ),
      ),
    };
    const resMatchedB = validateBuildPlanForPolicy({
      ...base,
      snapshot: snapMatched,
      plan: rehashBuildPlan(missingMatchedTargetPlan),
    });
    expect(resMatchedB.ok).toBe(false);
    if (!resMatchedB.ok) expect(resMatchedB.error.code).toBe("INVALID_INPUT");
  });

  it("rejects tampered taskId, worldId, policyVersion, snapshotHash, recovery refs, kind switch, and unknown fields (Case A & B)", () => {
    // 16. taskId changed
    assertBothRejected(
      "tampered taskId",
      { ...base.plan, taskId: "task-tampered-99" },
      "INVALID_INPUT",
      "INVALID_INPUT",
    );

    // 17. worldId changed
    assertBothRejected(
      "tampered worldId",
      { ...base.plan, worldId: "other-world" },
      "INVALID_INPUT",
      "FORBIDDEN",
    );

    // 18. policyVersion changed
    assertBothRejected(
      "tampered policyVersion",
      { ...base.plan, policyVersion: "policy-v999" },
      "INVALID_INPUT",
      "POLICY_CHANGED",
    );

    // 19. snapshotHash changed
    assertBothRejected(
      "tampered snapshotHash",
      { ...base.plan, snapshotHash: "a".repeat(64) },
      "INVALID_INPUT",
      "STALE_PLAN",
    );

    // 20. Arbitrary sourceTaskId on BUILD
    const withSourceTask = { ...base.plan, sourceTaskId: "orig-task" };
    expect(validateBuildPlanForPolicyBoundary({ ...base, plan: withSourceTask }).ok).toBe(false);
    expect(
      validateBuildPlanForPolicyBoundary({ ...base, plan: rehashBuildPlan(withSourceTask) }).ok,
    ).toBe(false);

    // 21. Arbitrary sourceOperationId on BUILD op
    const withSourceOp = {
      ...base.plan,
      operations: [
        { ...firstOp, sourceOperationId: "orig-op-0" },
        ...base.plan.operations.slice(1),
      ],
    };
    expect(validateBuildPlanForPolicyBoundary({ ...base, plan: withSourceOp }).ok).toBe(false);
    expect(
      validateBuildPlanForPolicyBoundary({ ...base, plan: rehashBuildPlan(withSourceOp) }).ok,
    ).toBe(false);

    // 22. BUILD changed to RECOVERY
    const recoveryWithoutHash = {
      schemaVersion: SCHEMA_VERSION,
      kind: "RECOVERY" as const,
      taskId: base.plan.taskId,
      sourceTaskId: "orig-task-0",
      worldId: base.plan.worldId,
      region: base.plan.region,
      snapshotHash: base.plan.snapshotHash,
      policyVersion: base.plan.policyVersion,
      target: base.plan.target,
      operations: base.plan.operations.map((op, i) => ({
        ...op,
        sourceOperationId: `orig-op-${i}`,
      })),
    };
    const asRecoveryOldHash: BuildPlan = { ...recoveryWithoutHash, hash: base.plan.hash };
    const asRecoveryRehashed: BuildPlan = {
      ...recoveryWithoutHash,
      hash: computeBuildPlanHash(recoveryWithoutHash),
    };
    const recA = validateBuildPlanForPolicy({ ...base, plan: asRecoveryOldHash });
    const recB = validateBuildPlanForPolicy({ ...base, plan: asRecoveryRehashed });
    expect(recA.ok).toBe(false);
    expect(recB.ok).toBe(false);
    if (!recA.ok) expect(recA.error.code).toBe("UNSUPPORTED");
    if (!recB.ok) expect(recB.error.code).toBe("UNSUPPORTED");

    // 23. Unknown field & arbitrary command injected on Operation / Plan
    const withInjectedCommand = {
      ...base.plan,
      operations: [
        { ...firstOp, command: "/setblock 0 0 0 minecraft:command_block" },
        ...base.plan.operations.slice(1),
      ],
    };
    const cmdRes = validateBuildPlanForPolicyBoundary({ ...base, plan: withInjectedCommand });
    expect(cmdRes.ok).toBe(false);
    if (!cmdRes.ok) expect(cmdRes.error.code).toBe("INVALID_INPUT");
  });
});
