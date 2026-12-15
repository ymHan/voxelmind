import {
  AIR_BLOCK_ID,
  SCHEMA_VERSION,
  type Cell,
  type Design,
  type Policy,
  type Region,
} from "@voxelmind/shared";
import { MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { describe, expect, it } from "vitest";
import {
  assembleRawBuildPlan,
  buildSnapshotForRegion,
  createDefaultCapabilities,
} from "./helpers.js";

function runScaleCase(params: {
  region: Region;
  targetCount: number;
  solidCount: number;
  policyOverrides?: Partial<Policy>;
}) {
  const worldId = "mock-world-1";
  const policy: Policy = {
    version: "policy-v1",
    worldId,
    region: { min: { x: -32, y: -32, z: -32 }, max: { x: 32, y: 32, z: 32 } },
    allowedBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
    ...params.policyOverrides,
  };
  const snapshot = buildSnapshotForRegion(worldId, params.region);
  const target: Cell[] = snapshot.cells.slice(0, params.targetCount).map((c, idx) => ({
    position: { ...c.position },
    block: idx < params.solidCount ? MOCK_STONE_BLOCK : AIR_BLOCK_ID,
  }));
  const design: Design = {
    schemaVersion: SCHEMA_VERSION,
    region: params.region,
    target,
  };
  const plan = assembleRawBuildPlan({
    taskId: "task-scale-1",
    design,
    snapshot,
    policyVersion: policy.version,
  });

  return validateBuildPlanForPolicy({
    expectedTaskId: "task-scale-1",
    request: { goal: "Scale boundary check", worldId, region: params.region },
    design,
    snapshot,
    plan,
    policy,
    capabilities: createDefaultCapabilities(),
  });
}

describe("build-engine NFR-01 scale boundaries (axis, volume, changes, and target/change separation)", () => {
  it("enforces X, Y, Z axis boundaries at 16 (allow) and 17 (reject), even if policy sets higher limit", () => {
    const loosePolicy = { maxAxis: 32, maxVolume: 10_000 };

    // X axis 16 vs 17
    expect(
      runScaleCase({
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 0, z: 0 } },
        targetCount: 1,
        solidCount: 1,
        policyOverrides: loosePolicy,
      }).ok,
    ).toBe(true);
    const x17 = runScaleCase({
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 0, z: 0 } },
      targetCount: 1,
      solidCount: 1,
      policyOverrides: loosePolicy,
    });
    expect(x17.ok).toBe(false);
    if (!x17.ok) expect(x17.error.code).toBe("LIMIT_EXCEEDED");

    // Y axis 16 vs 17
    expect(
      runScaleCase({
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 15, z: 0 } },
        targetCount: 1,
        solidCount: 1,
        policyOverrides: loosePolicy,
      }).ok,
    ).toBe(true);
    const y17 = runScaleCase({
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 16, z: 0 } },
      targetCount: 1,
      solidCount: 1,
      policyOverrides: loosePolicy,
    });
    expect(y17.ok).toBe(false);
    if (!y17.ok) expect(y17.error.code).toBe("LIMIT_EXCEEDED");

    // Z axis 16 vs 17
    expect(
      runScaleCase({
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 15 } },
        targetCount: 1,
        solidCount: 1,
        policyOverrides: loosePolicy,
      }).ok,
    ).toBe(true);
    const z17 = runScaleCase({
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 16 } },
      targetCount: 1,
      solidCount: 1,
      policyOverrides: loosePolicy,
    });
    expect(z17.ok).toBe(false);
    if (!z17.ok) expect(z17.error.code).toBe("LIMIT_EXCEEDED");
  });

  it("enforces volume 4,096 ceiling AND independent volume-only policy limit (1,000 allowed vs 999 rejected)", () => {
    // 16x16x16 = 4,096 allowed
    const vol4096 = runScaleCase({
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } },
      targetCount: 4096,
      solidCount: 512,
    });
    expect(vol4096.ok).toBe(true);
    if (vol4096.ok) {
      expect(vol4096.value.regionVolume).toBe(4096);
      expect(vol4096.value.targetCount).toBe(4096);
      expect(vol4096.value.operationCount).toBe(512);
    }

    // Independent volume check (axis 10 <= 16): volume 1,000 with maxVolume=1,000 -> PASS
    const vol1000Region: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 9, y: 9, z: 9 } };
    expect(
      runScaleCase({
        region: vol1000Region,
        targetCount: 1000,
        solidCount: 512,
        policyOverrides: { maxVolume: 1000 },
      }).ok,
    ).toBe(true);

    // Same 10x10x10 region (volume 1,000) with policy maxVolume=999 -> FAIL with LIMIT_EXCEEDED
    const vol999Fail = runScaleCase({
      region: vol1000Region,
      targetCount: 1000,
      solidCount: 10,
      policyOverrides: { maxVolume: 999 },
    });
    expect(vol999Fail.ok).toBe(false);
    if (!vol999Fail.ok) expect(vol999Fail.error.code).toBe("LIMIT_EXCEEDED");
  });

  it("enforces actual changes 0, 1, 511, 512 (allow) vs 513 (reject) and separates target count from actual changes", () => {
    const region4096: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } };

    for (const changes of [0, 1, 511, 512]) {
      const res = runScaleCase({
        region: region4096,
        targetCount: 1000,
        solidCount: changes,
        policyOverrides: { maxChanges: 1000 }, // Policy > 512 still capped at NFR-01 512
      });
      expect(res.ok, `${changes} changes must pass`).toBe(true);
      if (res.ok) {
        expect(res.value.targetCount).toBe(1000);
        expect(res.value.operationCount).toBe(changes);
      }
    }

    // 4,096 target cells with 513 actual changes -> LIMIT_EXCEEDED (even when policy sets maxChanges: 1000)
    const res513 = runScaleCase({
      region: region4096,
      targetCount: 4096,
      solidCount: 513,
      policyOverrides: { maxChanges: 1000 },
    });
    expect(res513.ok).toBe(false);
    if (!res513.ok) expect(res513.error.code).toBe("LIMIT_EXCEEDED");
  });
});
