import { SCHEMA_VERSION, computeBuildPlanHash, type BuildPlan } from "@voxelmind/shared";
import {
  VALIDATION_STAGE_PRIORITY,
  validateBuildPlanForPolicy,
  validateBuildPlanForPolicyBoundary,
} from "@voxelmind/build-engine";
import { describe, expect, it } from "vitest";
import { createSmallHouseValidationBundle } from "./helpers.js";

describe("build-engine structural validation, stage priority, and authority isolation", () => {
  it("validates a sound small house plan, returns authorized: false, and never mutates inputs", () => {
    const bundle = createSmallHouseValidationBundle("task-val-ok");
    const copy = structuredClone(bundle);

    const res1 = validateBuildPlanForPolicy(bundle);
    const res2 = validateBuildPlanForPolicy(bundle);

    expect(res1).toEqual(res2);
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;

    expect(res1.value).toEqual({
      valid: true,
      taskId: "task-val-ok",
      worldId: "mock-world-1",
      policyVersion: "policy-v1",
      snapshotHash: bundle.snapshot.hash,
      planHash: bundle.plan.hash,
      targetCount: 100,
      operationCount: 80,
      regionVolume: 100,
      authorized: false,
    });
    expect(bundle).toEqual(copy);
  });

  it("rejects RECOVERY plans in the BUILD validation path", () => {
    const bundle = createSmallHouseValidationBundle("task-rec-1");
    const firstOp = bundle.plan.operations[0];
    if (firstOp === undefined) throw new Error("expected operation");

    const recoveryWithoutHash = {
      schemaVersion: SCHEMA_VERSION,
      kind: "RECOVERY" as const,
      taskId: "task-rec-1",
      sourceTaskId: "task-orig-0",
      worldId: bundle.plan.worldId,
      region: bundle.plan.region,
      snapshotHash: bundle.plan.snapshotHash,
      policyVersion: bundle.plan.policyVersion,
      target: bundle.plan.target,
      operations: [
        {
          ...firstOp,
          sourceOperationId: "orig-op-0",
        },
      ],
    };
    const recoveryPlan: BuildPlan = {
      ...recoveryWithoutHash,
      hash: computeBuildPlanHash(recoveryWithoutHash),
    };

    const res = validateBuildPlanForPolicy({ ...bundle, plan: recoveryPlan });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("UNSUPPORTED");
    }
  });

  it("rejects unknown fields, injected authority flags, missing fields, and mismatched expectedTaskId", () => {
    const bundle = createSmallHouseValidationBundle("task-auth-1");

    const invalidBoundaries: readonly Readonly<{ name: string; raw: unknown }>[] = [
      { name: "unknown top-level admin flag", raw: { ...bundle, admin: true } },
      { name: "unknown top-level approved flag", raw: { ...bundle, approved: true } },
      {
        name: "injected permissions on request",
        raw: { ...bundle, request: { ...bundle.request, permissions: ["ADMIN"] } },
      },
      {
        name: "injected limit override on request",
        raw: { ...bundle, request: { ...bundle.request, maxChanges: 9999 } },
      },
      {
        name: "injected command string on plan",
        raw: { ...bundle, plan: { ...bundle.plan, command: "/fill 0 0 0 4 3 4 stone" } },
      },
      { name: "empty expectedTaskId", raw: { ...bundle, expectedTaskId: "   " } },
      { name: "mismatched expectedTaskId", raw: { ...bundle, expectedTaskId: "task-other" } },
      { name: "missing capabilities", raw: { ...bundle, capabilities: undefined } },
    ];

    for (const c of invalidBoundaries) {
      const res = validateBuildPlanForPolicyBoundary(c.raw);
      expect(res.ok, c.name).toBe(false);
      if (!res.ok) {
        expect(res.error.code, c.name).toBe("INVALID_INPUT");
      }
    }
  });

  it("applies deterministic validation stage priority when multiple violations exist simultaneously", () => {
    expect(VALIDATION_STAGE_PRIORITY).toEqual([
      "STRUCTURAL",
      "HASH_INTEGRITY",
      "POLICY_AND_LIMITS",
      "ADAPTER_CAPABILITIES",
      "SEMANTIC_CONSISTENCY",
    ]);

    const bundle = createSmallHouseValidationBundle("task-priority-1");

    // Simultaneous: bad plan hash (Stage 2) + policy version change (Stage 3) + unsupported capabilities (Stage 4)
    // -> Stage 2 HASH_INTEGRITY wins deterministically with INVALID_INPUT
    const resStage2 = validateBuildPlanForPolicy({
      ...bundle,
      plan: { ...bundle.plan, hash: "0".repeat(64) },
      policy: { ...bundle.policy, version: "policy-v2" },
      capabilities: { ...bundle.capabilities, placementWithoutSupport: false },
    });
    expect(resStage2.ok).toBe(false);
    if (!resStage2.ok) expect(resStage2.error.code).toBe("INVALID_INPUT");

    // Valid hash, simultaneous: policy version change (Stage 3) + unsupported capabilities (Stage 4)
    // -> Stage 3 POLICY_AND_LIMITS wins deterministically with POLICY_CHANGED
    const resStage3 = validateBuildPlanForPolicy({
      ...bundle,
      policy: { ...bundle.policy, version: "policy-v2" },
      capabilities: { ...bundle.capabilities, placementWithoutSupport: false },
    });
    expect(resStage3.ok).toBe(false);
    if (!resStage3.ok) expect(resStage3.error.code).toBe("POLICY_CHANGED");
  });
});
