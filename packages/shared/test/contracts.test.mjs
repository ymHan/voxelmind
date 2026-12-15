import {
  ERROR_CODES,
  SCHEMA_VERSION,
  createDomainError,
  err,
  errFrom,
  getRegionSize,
  getRegionVolume,
  isBlockId,
  isBuildPlan,
  isCell,
  isDesign,
  isDomainError,
  isErr,
  isErrorCode,
  isOk,
  isOperation,
  isPolicy,
  isPositionInRegion,
  isRegion,
  isRegionSubset,
  isSnapshot,
  isTaskRequest,
  isUtcIsoTimestamp,
  ok,
  validateBuildPlan,
  validateCell,
  validateDesign,
  validateDomainError,
  validateOperation,
  validatePolicy,
  validateRegion,
  validateResult,
  validateSnapshot,
  validateTaskRequest,
  validateVec3,
} from "@voxelmind/shared";
import { describe, expect, it } from "vitest";

const baseRegion = {
  min: { x: -2, y: -1, z: 0 },
  max: { x: -1, y: -1, z: 0 },
};

const basePolicy = {
  version: "policy-v1",
  worldId: "creative-main",
  region: {
    min: { x: -16, y: -64, z: -16 },
    max: { x: 16, y: 64, z: 16 },
  },
  allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
  maxAxis: 16,
  maxVolume: 4096,
  maxChanges: 512,
  maxExecutionMs: 120_000,
  maxCallMs: 10_000,
  maxModelCalls: 2,
  maxTokens: 8_000,
};

const baseSnapshot = {
  worldId: "creative-main",
  region: baseRegion,
  cells: [
    { position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" },
    { position: { x: -1, y: -1, z: 0 }, block: "minecraft:air" },
  ],
  hash: "snapshot-hash-placeholder",
  observedAt: "2026-12-15T01:02:03.456Z",
};

const baseBuildPlan = {
  schemaVersion: SCHEMA_VERSION,
  kind: "BUILD",
  taskId: "task-001",
  worldId: "creative-main",
  region: baseRegion,
  snapshotHash: "snapshot-hash-placeholder",
  policyVersion: "policy-v1",
  target: [
    { position: { x: -2, y: -1, z: 0 }, block: "minecraft:oak_planks" },
    { position: { x: -1, y: -1, z: 0 }, block: "minecraft:air" },
  ],
  operations: [
    {
      operationId: "task-001:op-0",
      position: { x: -2, y: -1, z: 0 },
      before: "minecraft:air",
      after: "minecraft:oak_planks",
    },
  ],
  hash: "plan-hash-placeholder",
};

describe("ErrorCode, DomainError, and Result contracts", () => {
  it("exposes all 25 error codes from INTERFACES.md", () => {
    expect(ERROR_CODES).toHaveLength(25);
    for (const code of ERROR_CODES) {
      expect(isErrorCode(code)).toBe(true);
    }
    expect(isErrorCode("UNKNOWN_CODE")).toBe(false);
    expect(isErrorCode(123)).toBe(false);
  });

  it("constructs and validates DomainError and Result values", () => {
    const domainErr = createDomainError("INVALID_INPUT", "bad payload", false);
    expect(isDomainError(domainErr)).toBe(true);
    expect(validateDomainError(domainErr)).toEqual(ok(domainErr));

    const okResult = ok({ x: 0, y: -5, z: 10 });
    const errResult = err(domainErr);
    const errFromResult = errFrom("OUT_OF_BOUNDS", "outside", false);

    expect(isOk(okResult)).toBe(true);
    expect(isErr(okResult)).toBe(false);
    expect(isErr(errResult)).toBe(true);
    expect(isErr(errFromResult)).toBe(true);

    expect(validateResult(okResult, validateVec3)).toEqual(ok(okResult));
    expect(validateResult(errResult, validateVec3)).toEqual(ok(errResult));
  });

  it.each([
    { code: "NOT_A_CODE", message: "bad", retryable: false },
    { code: "INVALID_INPUT", message: "   ", retryable: false },
    { code: "INVALID_INPUT", message: "bad", retryable: "false" },
    { code: "INVALID_INPUT", message: "bad" },
    { code: "INVALID_INPUT", message: "bad", retryable: false, extra: 1 },
  ])("rejects malformed DomainError: %o", (candidate) => {
    const result = validateDomainError(candidate);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  it.each([
    { ok: true },
    { ok: true, value: { x: 1, y: 2, z: 3 }, error: null },
    { ok: false },
    { ok: false, error: { code: "INVALID_INPUT", message: "x", retryable: false }, value: 1 },
    { ok: "true", value: { x: 1, y: 2, z: 3 } },
  ])("rejects malformed Result: %o", (candidate) => {
    const result = validateResult(candidate, validateVec3);
    expect(result.ok).toBe(false);
  });
});

describe("Vec3 and Region validation", () => {
  it("accepts normal, zero, and negative coordinates and computes inclusive bounds", () => {
    const vecResult = validateVec3({ x: -10, y: -0, z: 42 });
    expect(vecResult).toEqual(ok({ x: -10, y: 0, z: 42 }));
    if (vecResult.ok) {
      expect(Object.is(vecResult.value.y, 0)).toBe(true);
    }

    const singleCellRegion = {
      min: { x: -6, y: -3, z: -1 },
      max: { x: -6, y: -3, z: -1 },
    };
    expect(isRegion(singleCellRegion)).toBe(true);
    expect(getRegionSize(singleCellRegion)).toEqual({ x: 1, y: 1, z: 1 });
    expect(getRegionVolume(singleCellRegion)).toBe(1);
    expect(isPositionInRegion({ x: -6, y: -3, z: -1 }, singleCellRegion)).toBe(true);
    expect(isPositionInRegion({ x: -5, y: -3, z: -1 }, singleCellRegion)).toBe(false);

    const negativeRegion = {
      min: { x: -10, y: -5, z: -4 },
      max: { x: -6, y: -2, z: 0 },
    };
    expect(validateRegion(negativeRegion)).toEqual(ok(negativeRegion));
    expect(getRegionSize(negativeRegion)).toEqual({ x: 5, y: 4, z: 5 });
    expect(getRegionVolume(negativeRegion)).toBe(100);
    expect(isRegionSubset(singleCellRegion, negativeRegion)).toBe(true);
    expect(isRegionSubset(negativeRegion, singleCellRegion)).toBe(false);
    expect(
      isRegionSubset(
        { min: { x: -5, y: -3, z: -1 }, max: { x: -5, y: -3, z: -1 } },
        negativeRegion,
      ),
    ).toBe(false);
  });

  it.each([
    { label: "numeric string", value: { x: "0", y: 0, z: 0 } },
    { label: "decimal", value: { x: 0, y: -1.5, z: 0 } },
    { label: "NaN", value: { x: NaN, y: 0, z: 0 } },
    { label: "Infinity", value: { x: 0, y: Infinity, z: 0 } },
    { label: "-Infinity", value: { x: 0, y: 0, z: -Infinity } },
    { label: "unsafe integer", value: { x: Number.MAX_SAFE_INTEGER + 1, y: 0, z: 0 } },
    { label: "missing field", value: { x: 0, y: 0 } },
    { label: "unknown field", value: { x: 0, y: 0, z: 0, w: 0 } },
  ])("rejects invalid Vec3 ($label)", ({ value }) => {
    const result = validateVec3(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  it.each([
    {
      label: "inverted X",
      region: { min: { x: 2, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
    },
    {
      label: "inverted negative X",
      region: { min: { x: -2, y: 0, z: 0 }, max: { x: -5, y: 0, z: 0 } },
    },
    {
      label: "inverted Y",
      region: { min: { x: 0, y: 5, z: 0 }, max: { x: 0, y: 4, z: 0 } },
    },
    {
      label: "inverted Z",
      region: { min: { x: 0, y: 0, z: -1 }, max: { x: 0, y: 0, z: -2 } },
    },
    {
      label: "missing max",
      region: { min: { x: 0, y: 0, z: 0 } },
    },
    {
      label: "unknown field",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 }, worldId: "w" },
    },
  ])("rejects invalid Region ($label)", ({ region }) => {
    const result = validateRegion(region);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });
});

describe("BlockId and UTC ISO 8601 timestamp validation", () => {
  it("accepts normalized namespaced block IDs and rejects unnormalized ones", () => {
    expect(isBlockId("minecraft:stone")).toBe(true);
    expect(isBlockId("minecraft:oak_planks")).toBe(true);
    expect(isBlockId("minecraft:air")).toBe(true);

    expect(isBlockId("")).toBe(false);
    expect(isBlockId("stone")).toBe(false);
    expect(isBlockId("minecraft:")).toBe(false);
    expect(isBlockId(":stone")).toBe(false);
    expect(isBlockId("Minecraft:Stone")).toBe(false);
    expect(isBlockId("minecraft:oak_stairs[facing=north]")).toBe(false);
    expect(isBlockId(" minecraft:stone")).toBe(false);
  });

  it("accepts strict UTC ISO 8601 timestamps and rejects offsets or impossible dates", () => {
    expect(isUtcIsoTimestamp("2026-12-15T01:02:03Z")).toBe(true);
    expect(isUtcIsoTimestamp("2026-12-15T01:02:03.789Z")).toBe(true);
    expect(isUtcIsoTimestamp("2024-02-29T23:59:59Z")).toBe(true);

    expect(isUtcIsoTimestamp("2026-12-15T10:02:03+09:00")).toBe(false);
    expect(isUtcIsoTimestamp("2026-12-15T01:02:03+00:00")).toBe(false);
    expect(isUtcIsoTimestamp("2026-12-15")).toBe(false);
    expect(isUtcIsoTimestamp("2026-12-15 01:02:03Z")).toBe(false);
    expect(isUtcIsoTimestamp("2026-12-15T01:02:03z")).toBe(false);
    expect(isUtcIsoTimestamp("2026-02-29T00:00:00Z")).toBe(false);
    expect(isUtcIsoTimestamp("2026-04-31T00:00:00Z")).toBe(false);
    expect(isUtcIsoTimestamp("2026-12-15T24:00:00Z")).toBe(false);
    expect(isUtcIsoTimestamp("")).toBe(false);
  });
});

describe("Policy and TaskRequest contracts (structural vs policy separation)", () => {
  it("validates a trusted Policy and rejects malformed limits or unknown fields", () => {
    expect(isPolicy(basePolicy)).toBe(true);
    expect(validatePolicy(basePolicy)).toEqual(ok(basePolicy));

    const badPolicies = [
      { ...basePolicy, version: "" },
      { ...basePolicy, worldId: "  " },
      { ...basePolicy, maxAxis: 0 },
      { ...basePolicy, maxVolume: -1 },
      { ...basePolicy, maxChanges: "512" },
      { ...basePolicy, maxExecutionMs: 120.5 },
      { ...basePolicy, maxCallMs: NaN },
      { ...basePolicy, maxModelCalls: Infinity },
      { ...basePolicy, maxTokens: -Infinity },
      { ...basePolicy, allowedBlocks: ["minecraft:stone", "minecraft:stone"] },
      { ...basePolicy, allowedBlocks: ["stone"] },
      { ...basePolicy, extraField: true },
    ];

    for (const candidate of badPolicies) {
      const result = validatePolicy(candidate);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_INPUT");
      }
    }
  });

  it("separates TaskRequest structural validation from current Policy feasibility", () => {
    const oversizedRegionRequest = {
      goal: "Build a house",
      worldId: "other-world",
      region: {
        min: { x: 0, y: 0, z: 0 },
        max: { x: 19, y: 19, z: 19 },
      },
      sourceTaskId: "task-prev-01",
    };

    const result = validateTaskRequest(oversizedRegionRequest);
    expect(result).toEqual(ok(oversizedRegionRequest));
    expect(isTaskRequest(oversizedRegionRequest)).toBe(true);
  });

  it.each([
    { label: "injected maxAxis", extra: { maxAxis: 100 } },
    { label: "injected maxVolume", extra: { maxVolume: 999999 } },
    { label: "injected maxChanges", extra: { maxChanges: 9999 } },
    { label: "injected maxTokens", extra: { maxTokens: 100000 } },
    { label: "injected allowedBlocks", extra: { allowedBlocks: ["minecraft:diamond_block"] } },
    { label: "injected policy object", extra: { policy: basePolicy } },
    { label: "injected principalId", extra: { principalId: "root" } },
    { label: "injected approved flag", extra: { approved: true } },
  ])("prevents TaskRequest from overriding trusted policy ($label)", ({ extra }) => {
    const result = validateTaskRequest({
      goal: "Build a small house",
      worldId: "creative-main",
      region: baseRegion,
      ...extra,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  it.each([
    { label: "empty goal", req: { goal: "   ", worldId: "w", region: baseRegion } },
    { label: "empty worldId", req: { goal: "House", worldId: "", region: baseRegion } },
    {
      label: "padded sourceTaskId",
      req: { goal: "House", worldId: "w", region: baseRegion, sourceTaskId: " task-1 " },
    },
    {
      label: "undefined sourceTaskId",
      req: { goal: "House", worldId: "w", region: baseRegion, sourceTaskId: undefined },
    },
    { label: "missing region", req: { goal: "House", worldId: "w" } },
  ])("rejects malformed TaskRequest ($label)", ({ req }) => {
    const result = validateTaskRequest(req);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });
});

describe("Cell, Snapshot, and Design validation", () => {
  it("validates Cell and complete Snapshot and rejects gaps, duplicates, or non-UTC timestamps", () => {
    expect(isCell({ position: { x: -1, y: 0, z: 2 }, block: "minecraft:stone" })).toBe(true);
    expect(validateCell({ position: { x: 0, y: 0, z: 0 }, block: "stone" }).ok).toBe(false);

    expect(isSnapshot(baseSnapshot)).toBe(true);
    expect(validateSnapshot(baseSnapshot)).toEqual(ok(baseSnapshot));

    const missingCell = validateSnapshot({
      ...baseSnapshot,
      cells: [{ position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" }],
    });
    expect(missingCell.ok).toBe(false);
    if (!missingCell.ok) {
      expect(missingCell.error.code).toBe("INVALID_INPUT");
    }

    const duplicateCell = validateSnapshot({
      ...baseSnapshot,
      cells: [
        { position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" },
        { position: { x: -2, y: -1, z: 0 }, block: "minecraft:stone" },
      ],
    });
    expect(duplicateCell.ok).toBe(false);
    if (!duplicateCell.ok) {
      expect(duplicateCell.error.code).toBe("INVALID_INPUT");
    }

    const outOfBoundsCell = validateSnapshot({
      ...baseSnapshot,
      cells: [
        { position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" },
        { position: { x: 99, y: -1, z: 0 }, block: "minecraft:air" },
      ],
    });
    expect(outOfBoundsCell.ok).toBe(false);
    if (!outOfBoundsCell.ok) {
      expect(outOfBoundsCell.error.code).toBe("OUT_OF_BOUNDS");
    }

    const nonUtcSnapshot = validateSnapshot({
      ...baseSnapshot,
      observedAt: "2026-12-15T10:02:03+09:00",
    });
    expect(nonUtcSnapshot.ok).toBe(false);
    if (!nonUtcSnapshot.ok) {
      expect(nonUtcSnapshot.error.code).toBe("INVALID_INPUT");
    }
  });

  it("validates Design structure including explicit air cells and non-allowlisted blocks", () => {
    const design = {
      schemaVersion: SCHEMA_VERSION,
      region: baseRegion,
      target: [{ position: { x: -2, y: -1, z: 0 }, block: "minecraft:glass" }],
    };
    expect(isDesign(design)).toBe(true);
    expect(validateDesign(design)).toEqual(ok(design));

    const badVersion = validateDesign({ ...design, schemaVersion: "2" });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe("INVALID_INPUT");
    }

    const numericVersion = validateDesign({ ...design, schemaVersion: 1 });
    expect(numericVersion.ok).toBe(false);

    const outOfBounds = validateDesign({
      ...design,
      target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" }],
    });
    expect(outOfBounds.ok).toBe(false);
    if (!outOfBounds.ok) {
      expect(outOfBounds.error.code).toBe("OUT_OF_BOUNDS");
    }

    const duplicateTarget = validateDesign({
      ...design,
      target: [
        { position: { x: -2, y: -1, z: 0 }, block: "minecraft:stone" },
        { position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" },
      ],
    });
    expect(duplicateTarget.ok).toBe(false);
    if (!duplicateTarget.ok) {
      expect(duplicateTarget.error.code).toBe("INVALID_INPUT");
    }
  });
});

describe("Operation and BuildPlan BUILD/RECOVERY reference rules", () => {
  it("validates Operation and rejects no-op or self-referential operations", () => {
    const validOp = {
      operationId: "op-1",
      position: { x: -2, y: -1, z: 0 },
      before: "minecraft:air",
      after: "minecraft:stone",
    };
    expect(isOperation(validOp)).toBe(true);
    expect(validateOperation(validOp)).toEqual(ok(validOp));

    expect(
      validateOperation({ ...validOp, before: "minecraft:stone", after: "minecraft:stone" }).ok,
    ).toBe(false);
    expect(validateOperation({ ...validOp, sourceOperationId: "op-1" }).ok).toBe(false);
    expect(validateOperation({ ...validOp, sourceOperationId: "" }).ok).toBe(false);
    expect(validateOperation({ ...validOp, extra: 1 }).ok).toBe(false);
  });

  it("accepts valid BUILD and RECOVERY plans", () => {
    expect(isBuildPlan(baseBuildPlan)).toBe(true);
    expect(validateBuildPlan(baseBuildPlan)).toEqual(ok(baseBuildPlan));

    const validRecoveryPlan = {
      schemaVersion: SCHEMA_VERSION,
      kind: "RECOVERY",
      taskId: "task-rec-001",
      sourceTaskId: "task-001",
      worldId: "creative-main",
      region: baseRegion,
      snapshotHash: "snapshot-hash-after",
      policyVersion: "policy-v1",
      target: [{ position: { x: -2, y: -1, z: 0 }, block: "minecraft:air" }],
      operations: [
        {
          operationId: "task-rec-001:op-0",
          position: { x: -2, y: -1, z: 0 },
          before: "minecraft:oak_planks",
          after: "minecraft:air",
          sourceOperationId: "task-001:op-0",
        },
      ],
      hash: "recovery-plan-hash",
    };

    expect(isBuildPlan(validRecoveryPlan)).toBe(true);
    expect(validateBuildPlan(validRecoveryPlan)).toEqual(ok(validRecoveryPlan));
  });

  it.each([
    {
      label: "BUILD with sourceTaskId",
      plan: { ...baseBuildPlan, sourceTaskId: "task-000" },
    },
    {
      label: "BUILD with operation.sourceOperationId",
      plan: {
        ...baseBuildPlan,
        operations: [
          {
            ...baseBuildPlan.operations[0],
            sourceOperationId: "orig-op-0",
          },
        ],
      },
    },
    {
      label: "RECOVERY missing sourceTaskId",
      plan: {
        ...baseBuildPlan,
        kind: "RECOVERY",
        operations: [
          {
            ...baseBuildPlan.operations[0],
            sourceOperationId: "orig-op-0",
          },
        ],
      },
    },
    {
      label: "RECOVERY with empty sourceTaskId",
      plan: {
        ...baseBuildPlan,
        kind: "RECOVERY",
        sourceTaskId: "   ",
        operations: [
          {
            ...baseBuildPlan.operations[0],
            sourceOperationId: "orig-op-0",
          },
        ],
      },
    },
    {
      label: "RECOVERY with self-referential sourceTaskId",
      plan: {
        ...baseBuildPlan,
        kind: "RECOVERY",
        taskId: "task-001",
        sourceTaskId: "task-001",
        operations: [
          {
            ...baseBuildPlan.operations[0],
            sourceOperationId: "orig-op-0",
          },
        ],
      },
    },
    {
      label: "RECOVERY operation missing sourceOperationId",
      plan: {
        ...baseBuildPlan,
        kind: "RECOVERY",
        taskId: "task-rec-002",
        sourceTaskId: "task-001",
      },
    },
    {
      label: "RECOVERY duplicate sourceOperationId across operations",
      plan: {
        ...baseBuildPlan,
        kind: "RECOVERY",
        taskId: "task-rec-003",
        sourceTaskId: "task-001",
        operations: [
          {
            operationId: "rec-op-0",
            position: { x: -2, y: -1, z: 0 },
            before: "minecraft:oak_planks",
            after: "minecraft:air",
            sourceOperationId: "task-001:op-0",
          },
          {
            operationId: "rec-op-1",
            position: { x: -1, y: -1, z: 0 },
            before: "minecraft:oak_planks",
            after: "minecraft:air",
            sourceOperationId: "task-001:op-0",
          },
        ],
      },
    },
    {
      label: "unknown plan kind",
      plan: { ...baseBuildPlan, kind: "DESTROY" },
    },
    {
      label: "wrong schemaVersion",
      plan: { ...baseBuildPlan, schemaVersion: "2" },
    },
    {
      label: "duplicate operationId",
      plan: {
        ...baseBuildPlan,
        operations: [
          {
            operationId: "dup-op",
            position: { x: -2, y: -1, z: 0 },
            before: "minecraft:air",
            after: "minecraft:stone",
          },
          {
            operationId: "dup-op",
            position: { x: -1, y: -1, z: 0 },
            before: "minecraft:air",
            after: "minecraft:stone",
          },
        ],
      },
    },
    {
      label: "duplicate operation position",
      plan: {
        ...baseBuildPlan,
        operations: [
          {
            operationId: "op-a",
            position: { x: -2, y: -1, z: 0 },
            before: "minecraft:air",
            after: "minecraft:stone",
          },
          {
            operationId: "op-b",
            position: { x: -2, y: -1, z: 0 },
            before: "minecraft:air",
            after: "minecraft:oak_planks",
          },
        ],
      },
    },
    {
      label: "unknown top-level field",
      plan: { ...baseBuildPlan, approved: true },
    },
  ])("rejects invalid BuildPlan ($label)", ({ plan }) => {
    const result = validateBuildPlan(plan);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  it("rejects out-of-bounds operation position in BuildPlan", () => {
    const result = validateBuildPlan({
      ...baseBuildPlan,
      operations: [
        {
          operationId: "task-001:op-oob",
          position: { x: 10, y: 0, z: 0 },
          before: "minecraft:air",
          after: "minecraft:stone",
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("OUT_OF_BOUNDS");
    }
  });
});
