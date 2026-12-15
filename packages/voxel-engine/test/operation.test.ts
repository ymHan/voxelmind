import {
  SCHEMA_VERSION,
  computeBuildPlanHash,
  serializeCanonicalBuildPlan,
  verifyBuildPlanIntegrity,
  type BuildPlan,
  type BuildPlanHashInput,
} from "@voxelmind/shared";
import { MOCK_AIR_BLOCK, MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import {
  OPERATION_ID_VERSION,
  computeOperationId,
  serializeCanonicalOperationIdInput,
} from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

// Independently calculated via system `sha256sum`
const EXPECTED_OP_ID = "op-v1-e95c03fb4515bb5bae8ffd354d7a17d7";
const EXPECTED_SNAP_HASH = "a94692b6eb31f44b56cd91f10159a6a230fd2cb04b925a1e3f618b10a2ae1645";
const EXPECTED_PLAN_JSON =
  '{"schemaVersion":"1","kind":"BUILD","taskId":"task-fixed-1","worldId":"creative-main","region":{"min":{"x":0,"y":0,"z":0},"max":{"x":1,"y":0,"z":0}},"snapshotHash":"a94692b6eb31f44b56cd91f10159a6a230fd2cb04b925a1e3f618b10a2ae1645","policyVersion":"policy-v1","target":[{"position":{"x":0,"y":0,"z":0},"block":"minecraft:stone"},{"position":{"x":1,"y":0,"z":0},"block":"minecraft:air"}],"operations":[{"operationId":"op-v1-e95c03fb4515bb5bae8ffd354d7a17d7","position":{"x":0,"y":0,"z":0},"before":"minecraft:air","after":"minecraft:stone"}]}';
const EXPECTED_PLAN_HASH = "e20a01cd900efb26fc7660aede6542157d6c6646f5a51b34a49387613aa68bc8";

const basePlanInput: BuildPlanHashInput = {
  schemaVersion: SCHEMA_VERSION,
  kind: "BUILD",
  taskId: "task-fixed-1",
  worldId: "creative-main",
  region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
  snapshotHash: EXPECTED_SNAP_HASH,
  policyVersion: "policy-v1",
  target: [
    { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
    { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
  ],
  operations: [
    {
      operationId: EXPECTED_OP_ID,
      position: { x: 0, y: 0, z: 0 },
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    },
  ],
};

describe("Deterministic operationId generation", () => {
  it("matches independently computed SHA-256 operationId and avoids delimiter ambiguity", () => {
    expect(OPERATION_ID_VERSION).toBe("1");

    const opInput = {
      kind: "BUILD" as const,
      worldId: "creative-main",
      taskId: "task-fixed-1",
      position: { x: 0, y: 0, z: 0 },
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    };
    expect(serializeCanonicalOperationIdInput(opInput)).toBe(
      '{"version":"1","kind":"BUILD","worldId":"creative-main","taskId":"task-fixed-1","position":{"x":0,"y":0,"z":0},"before":"minecraft:air","after":"minecraft:stone"}',
    );
    expect(computeOperationId(opInput)).toBe(EXPECTED_OP_ID);

    // No delimiter collision: ("a:b", "c") vs ("a", "b:c")
    const id1 = computeOperationId({ ...opInput, worldId: "a:b", taskId: "c" });
    const id2 = computeOperationId({ ...opInput, worldId: "a", taskId: "b:c" });
    expect(id1).not.toBe(id2);

    // Different taskId produces distinct operationId
    const idOtherTask = computeOperationId({ ...opInput, taskId: "task-fixed-2" });
    expect(idOtherTask).not.toBe(EXPECTED_OP_ID);
  });
});

describe("Canonical BuildPlan JSON and SHA-256 hash", () => {
  it("matches independently computed fixed canonical JSON and SHA-256 expected digest", () => {
    expect(serializeCanonicalBuildPlan(basePlanInput)).toBe(EXPECTED_PLAN_JSON);
    expect(computeBuildPlanHash(basePlanInput)).toBe(EXPECTED_PLAN_HASH);

    // Reordered object fields & reversed target array yield identical hash
    const reordered: BuildPlanHashInput = {
      operations: [
        {
          after: MOCK_STONE_BLOCK,
          before: MOCK_AIR_BLOCK,
          position: { z: 0, y: 0, x: 0 },
          operationId: EXPECTED_OP_ID,
        },
      ],
      target: [
        { block: MOCK_AIR_BLOCK, position: { z: 0, x: 1, y: 0 } },
        { block: MOCK_STONE_BLOCK, position: { z: 0, y: 0, x: 0 } },
      ],
      policyVersion: "policy-v1",
      snapshotHash: EXPECTED_SNAP_HASH,
      region: { max: { z: 0, y: 0, x: 1 }, min: { z: 0, x: 0, y: 0 } },
      worldId: "creative-main",
      taskId: "task-fixed-1",
      kind: "BUILD",
      schemaVersion: SCHEMA_VERSION,
    };
    expect(computeBuildPlanHash(reordered)).toBe(EXPECTED_PLAN_HASH);

    // Own hash field is excluded when passing a complete BuildPlan
    const fullPlan: BuildPlan = { ...basePlanInput, hash: "0".repeat(64) };
    expect(computeBuildPlanHash(fullPlan)).toBe(EXPECTED_PLAN_HASH);
    expect(verifyBuildPlanIntegrity(fullPlan).ok).toBe(false);
    expect(verifyBuildPlanIntegrity({ ...basePlanInput, hash: EXPECTED_PLAN_HASH }).ok).toBe(true);
  });

  it("changes hash on operations reorder, target/air/matched cell change, metadata change, or RECOVERY reference change", () => {
    const twoOpPlan: BuildPlanHashInput = {
      ...basePlanInput,
      target: [
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      ],
      operations: [
        {
          operationId: "op-a",
          position: { x: 0, y: 0, z: 0 },
          before: MOCK_AIR_BLOCK,
          after: MOCK_STONE_BLOCK,
        },
        {
          operationId: "op-b",
          position: { x: 1, y: 0, z: 0 },
          before: MOCK_AIR_BLOCK,
          after: MOCK_OAK_PLANKS_BLOCK,
        },
      ],
    };
    const twoOpHash = computeBuildPlanHash(twoOpPlan);

    // Reordering operations MUST change hash (operations are never re-sorted during hashing)
    const reorderedOpsHash = computeBuildPlanHash({
      ...twoOpPlan,
      operations: [...twoOpPlan.operations].reverse(),
    });
    expect(reorderedOpsHash).not.toBe(twoOpHash);

    // Target variations
    expect(
      computeBuildPlanHash({
        ...basePlanInput,
        target: [
          { position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
          { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
        ],
      }),
    ).not.toBe(EXPECTED_PLAN_HASH);

    // Removing explicit air target MUST change hash
    expect(
      computeBuildPlanHash({
        ...basePlanInput,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      }),
    ).not.toBe(EXPECTED_PLAN_HASH);

    // Removing already-matched solid target MUST change hash
    const withMatchedSolid: BuildPlanHashInput = {
      ...basePlanInput,
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } },
      target: [
        ...basePlanInput.target,
        { position: { x: 2, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      ],
    };
    expect(computeBuildPlanHash(withMatchedSolid)).not.toBe(
      computeBuildPlanHash({
        ...withMatchedSolid,
        target: basePlanInput.target,
      }),
    );

    // Metadata & operation field changes
    expect(computeBuildPlanHash({ ...basePlanInput, taskId: "task-fixed-2" })).not.toBe(
      EXPECTED_PLAN_HASH,
    );
    expect(computeBuildPlanHash({ ...basePlanInput, worldId: "other-world" })).not.toBe(
      EXPECTED_PLAN_HASH,
    );
    expect(computeBuildPlanHash({ ...basePlanInput, snapshotHash: "1".repeat(64) })).not.toBe(
      EXPECTED_PLAN_HASH,
    );
    expect(computeBuildPlanHash({ ...basePlanInput, policyVersion: "policy-v2" })).not.toBe(
      EXPECTED_PLAN_HASH,
    );
    const baseOp = {
      operationId: EXPECTED_OP_ID,
      position: { x: 0, y: 0, z: 0 },
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    };
    expect(
      computeBuildPlanHash({
        ...basePlanInput,
        operations: [{ ...baseOp, operationId: "op-different" }],
      }),
    ).not.toBe(EXPECTED_PLAN_HASH);
    expect(
      computeBuildPlanHash({
        ...basePlanInput,
        operations: [{ ...baseOp, before: MOCK_OAK_PLANKS_BLOCK }],
      }),
    ).not.toBe(EXPECTED_PLAN_HASH);
    expect(
      computeBuildPlanHash({
        ...basePlanInput,
        operations: [{ ...baseOp, after: MOCK_OAK_PLANKS_BLOCK }],
      }),
    ).not.toBe(EXPECTED_PLAN_HASH);

    // RECOVERY sourceTaskId and sourceOperationId sensitivity
    const recOp = {
      operationId: "rec-op-1",
      position: { x: 0, y: 0, z: 0 },
      before: MOCK_STONE_BLOCK,
      after: MOCK_AIR_BLOCK,
      sourceOperationId: "orig-op-1",
    };
    const recBase: BuildPlanHashInput = {
      schemaVersion: SCHEMA_VERSION,
      kind: "RECOVERY",
      taskId: "rec-task-1",
      sourceTaskId: "orig-task-1",
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      snapshotHash: EXPECTED_SNAP_HASH,
      policyVersion: "policy-v1",
      target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }],
      operations: [recOp],
    };
    const recBaseHash = computeBuildPlanHash(recBase);
    expect(computeBuildPlanHash({ ...recBase, sourceTaskId: "orig-task-2" })).not.toBe(recBaseHash);
    expect(
      computeBuildPlanHash({
        ...recBase,
        operations: [{ ...recOp, sourceOperationId: "orig-op-2" }],
      }),
    ).not.toBe(recBaseHash);
  });
});
