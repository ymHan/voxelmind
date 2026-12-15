import { errFrom, ok, type Result } from "./errors.js";
import {
  getRegionVolumeBigInt,
  isPositionInRegion,
  positionKey,
  validateRegion,
  validateVec3,
  type Region,
  type Vec3,
} from "./geometry.js";
import {
  hasOwn,
  isNonEmptyId,
  isNonEmptyString,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  SCHEMA_VERSION,
  validateBlockId,
  validateObjectKeys,
  type BlockId,
  type SchemaVersion,
} from "./primitives.js";

export type Policy = Readonly<{
  version: string;
  worldId: string;
  region: Region;
  allowedBlocks: readonly BlockId[];
  maxAxis: number;
  maxVolume: number;
  maxChanges: number;
  maxExecutionMs: number;
  maxCallMs: number;
  maxModelCalls: number;
  maxTokens: number;
}>;

export type TaskRequest = Readonly<{
  goal: string;
  worldId: string;
  region: Region;
  sourceTaskId?: string;
}>;

export type Cell = Readonly<{
  position: Vec3;
  block: BlockId;
}>;

export type Snapshot = Readonly<{
  worldId: string;
  region: Region;
  cells: readonly Cell[];
  hash: string;
  observedAt: string;
}>;

export type Design = Readonly<{
  schemaVersion: SchemaVersion;
  region: Region;
  target: readonly Cell[];
}>;

export type Operation = Readonly<{
  operationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  sourceOperationId?: string;
}>;

export const PLAN_KINDS = ["BUILD", "RECOVERY"] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

export type BuildPlan = Readonly<{
  schemaVersion: SchemaVersion;
  kind: PlanKind;
  taskId: string;
  sourceTaskId?: string;
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  target: readonly Cell[];
  operations: readonly Operation[];
  hash: string;
}>;

export function validatePolicy(value: unknown, label = "policy"): Result<Policy> {
  const objResult = validateObjectKeys(value, label, [
    "version",
    "worldId",
    "region",
    "allowedBlocks",
    "maxAxis",
    "maxVolume",
    "maxChanges",
    "maxExecutionMs",
    "maxCallMs",
    "maxModelCalls",
    "maxTokens",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["version"])) {
    return errFrom("INVALID_INPUT", `${label}.version must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }

  const rawAllowedBlocks = record["allowedBlocks"];
  if (!Array.isArray(rawAllowedBlocks)) {
    return errFrom("INVALID_INPUT", `${label}.allowedBlocks must be an array`);
  }
  const allowedBlocks: BlockId[] = [];
  const seenBlocks = new Set<string>();
  for (let i = 0; i < rawAllowedBlocks.length; i += 1) {
    const blockResult = validateBlockId(rawAllowedBlocks[i], `${label}.allowedBlocks[${i}]`);
    if (!blockResult.ok) {
      return blockResult;
    }
    if (seenBlocks.has(blockResult.value)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.allowedBlocks contains duplicate block "${blockResult.value}"`,
      );
    }
    seenBlocks.add(blockResult.value);
    allowedBlocks.push(blockResult.value);
  }

  const maxAxis = readPositiveLimit(record, "maxAxis", label);
  if (!maxAxis.ok) return maxAxis;
  const maxVolume = readPositiveLimit(record, "maxVolume", label);
  if (!maxVolume.ok) return maxVolume;
  const maxChanges = readPositiveLimit(record, "maxChanges", label);
  if (!maxChanges.ok) return maxChanges;
  const maxExecutionMs = readPositiveLimit(record, "maxExecutionMs", label);
  if (!maxExecutionMs.ok) return maxExecutionMs;
  const maxCallMs = readPositiveLimit(record, "maxCallMs", label);
  if (!maxCallMs.ok) return maxCallMs;
  const maxModelCalls = readPositiveLimit(record, "maxModelCalls", label);
  if (!maxModelCalls.ok) return maxModelCalls;
  const maxTokens = readPositiveLimit(record, "maxTokens", label);
  if (!maxTokens.ok) return maxTokens;

  return ok({
    version: record["version"],
    worldId: record["worldId"],
    region: regionResult.value,
    allowedBlocks,
    maxAxis: maxAxis.value,
    maxVolume: maxVolume.value,
    maxChanges: maxChanges.value,
    maxExecutionMs: maxExecutionMs.value,
    maxCallMs: maxCallMs.value,
    maxModelCalls: maxModelCalls.value,
    maxTokens: maxTokens.value,
  });
}

function readPositiveLimit(
  record: Record<string, unknown>,
  field: string,
  label: string,
): Result<number> {
  const candidate = record[field];
  if (!isPositiveSafeInteger(candidate)) {
    return errFrom("INVALID_INPUT", `${label}.${field} must be a positive finite integer`);
  }
  return ok(candidate);
}

export function isPolicy(value: unknown): value is Policy {
  return validatePolicy(value).ok;
}

export function validateTaskRequest(value: unknown, label = "taskRequest"): Result<TaskRequest> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["goal", "worldId", "region"],
    ["sourceTaskId"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyString(record["goal"])) {
    return errFrom("INVALID_INPUT", `${label}.goal must be a non-empty string`);
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }

  if (hasOwn(record, "sourceTaskId")) {
    if (!isNonEmptyId(record["sourceTaskId"])) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must be a non-empty ID`);
    }
    return ok({
      goal: record["goal"],
      worldId: record["worldId"],
      region: regionResult.value,
      sourceTaskId: record["sourceTaskId"],
    });
  }

  return ok({
    goal: record["goal"],
    worldId: record["worldId"],
    region: regionResult.value,
  });
}

export function isTaskRequest(value: unknown): value is TaskRequest {
  return validateTaskRequest(value).ok;
}

export function validateCell(value: unknown, label = "cell"): Result<Cell> {
  const objResult = validateObjectKeys(value, label, ["position", "block"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  const positionResult = validateVec3(record["position"], `${label}.position`);
  if (!positionResult.ok) {
    return positionResult;
  }
  const blockResult = validateBlockId(record["block"], `${label}.block`);
  if (!blockResult.ok) {
    return blockResult;
  }

  return ok({
    position: positionResult.value,
    block: blockResult.value,
  });
}

export function isCell(value: unknown): value is Cell {
  return validateCell(value).ok;
}

function validateCellListInRegion(
  rawCells: unknown,
  region: Region,
  label: string,
): Result<readonly Cell[]> {
  if (!Array.isArray(rawCells)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }

  const cells: Cell[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawCells.length; i += 1) {
    const cellResult = validateCell(rawCells[i], `${label}[${i}]`);
    if (!cellResult.ok) {
      return cellResult;
    }
    const cell = cellResult.value;
    if (!isPositionInRegion(cell.position, region)) {
      return errFrom("OUT_OF_BOUNDS", `${label}[${i}].position is outside the declared region`);
    }
    const key = positionKey(cell.position);
    if (seen.has(key)) {
      return errFrom("INVALID_INPUT", `${label}[${i}] duplicates position (${key})`);
    }
    seen.add(key);
    cells.push(cell);
  }

  return ok(cells);
}

export function validateSnapshot(value: unknown, label = "snapshot"): Result<Snapshot> {
  const objResult = validateObjectKeys(value, label, [
    "worldId",
    "region",
    "cells",
    "hash",
    "observedAt",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }
  const region = regionResult.value;

  if (!isNonEmptyId(record["hash"])) {
    return errFrom("INVALID_INPUT", `${label}.hash must be a non-empty string`);
  }

  if (!isUtcIsoTimestamp(record["observedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.observedAt must be a valid UTC ISO 8601 timestamp`);
  }

  const cellsResult = validateCellListInRegion(record["cells"], region, `${label}.cells`);
  if (!cellsResult.ok) {
    return cellsResult;
  }

  const expectedVolume = getRegionVolumeBigInt(region);
  if (BigInt(cellsResult.value.length) !== expectedVolume) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.cells must cover every coordinate in region exactly once (expected ${expectedVolume.toString()}, got ${cellsResult.value.length})`,
    );
  }

  return ok({
    worldId: record["worldId"],
    region,
    cells: cellsResult.value,
    hash: record["hash"],
    observedAt: record["observedAt"],
  });
}

export function isSnapshot(value: unknown): value is Snapshot {
  return validateSnapshot(value).ok;
}

export function validateDesign(value: unknown, label = "design"): Result<Design> {
  const objResult = validateObjectKeys(value, label, ["schemaVersion", "region", "target"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (record["schemaVersion"] !== SCHEMA_VERSION) {
    return errFrom("INVALID_INPUT", `${label}.schemaVersion must be "${SCHEMA_VERSION}"`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }

  const targetResult = validateCellListInRegion(
    record["target"],
    regionResult.value,
    `${label}.target`,
  );
  if (!targetResult.ok) {
    return targetResult;
  }

  return ok({
    schemaVersion: SCHEMA_VERSION,
    region: regionResult.value,
    target: targetResult.value,
  });
}

export function isDesign(value: unknown): value is Design {
  return validateDesign(value).ok;
}

export function validateOperation(value: unknown, label = "operation"): Result<Operation> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["operationId", "position", "before", "after"],
    ["sourceOperationId"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }

  const positionResult = validateVec3(record["position"], `${label}.position`);
  if (!positionResult.ok) {
    return positionResult;
  }

  const beforeResult = validateBlockId(record["before"], `${label}.before`);
  if (!beforeResult.ok) {
    return beforeResult;
  }

  const afterResult = validateBlockId(record["after"], `${label}.after`);
  if (!afterResult.ok) {
    return afterResult;
  }

  if (beforeResult.value === afterResult.value) {
    return errFrom("INVALID_INPUT", `${label}.before and ${label}.after must differ`);
  }

  if (hasOwn(record, "sourceOperationId")) {
    if (!isNonEmptyId(record["sourceOperationId"])) {
      return errFrom("INVALID_INPUT", `${label}.sourceOperationId must be a non-empty ID`);
    }
    if (record["sourceOperationId"] === record["operationId"]) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.sourceOperationId must differ from ${label}.operationId`,
      );
    }
    return ok({
      operationId: record["operationId"],
      position: positionResult.value,
      before: beforeResult.value,
      after: afterResult.value,
      sourceOperationId: record["sourceOperationId"],
    });
  }

  return ok({
    operationId: record["operationId"],
    position: positionResult.value,
    before: beforeResult.value,
    after: afterResult.value,
  });
}

export function isOperation(value: unknown): value is Operation {
  return validateOperation(value).ok;
}

export function isPlanKind(value: unknown): value is PlanKind {
  return value === "BUILD" || value === "RECOVERY";
}

export function validateBuildPlan(value: unknown, label = "buildPlan"): Result<BuildPlan> {
  const objResult = validateObjectKeys(
    value,
    label,
    [
      "schemaVersion",
      "kind",
      "taskId",
      "worldId",
      "region",
      "snapshotHash",
      "policyVersion",
      "target",
      "operations",
      "hash",
    ],
    ["sourceTaskId"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (record["schemaVersion"] !== SCHEMA_VERSION) {
    return errFrom("INVALID_INPUT", `${label}.schemaVersion must be "${SCHEMA_VERSION}"`);
  }

  if (!isPlanKind(record["kind"])) {
    return errFrom("INVALID_INPUT", `${label}.kind must be "BUILD" or "RECOVERY"`);
  }
  const kind = record["kind"];

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  const taskId = record["taskId"];

  let sourceTaskId: string | undefined;
  if (kind === "BUILD") {
    if (hasOwn(record, "sourceTaskId")) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId is forbidden when kind is "BUILD"`);
    }
  } else {
    if (!hasOwn(record, "sourceTaskId") || !isNonEmptyId(record["sourceTaskId"])) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.sourceTaskId is required and must be a non-empty ID when kind is "RECOVERY"`,
      );
    }
    if (record["sourceTaskId"] === taskId) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must differ from ${label}.taskId`);
    }
    sourceTaskId = record["sourceTaskId"];
  }

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }
  const region = regionResult.value;

  if (!isNonEmptyId(record["snapshotHash"])) {
    return errFrom("INVALID_INPUT", `${label}.snapshotHash must be a non-empty string`);
  }
  if (!isNonEmptyId(record["policyVersion"])) {
    return errFrom("INVALID_INPUT", `${label}.policyVersion must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["hash"])) {
    return errFrom("INVALID_INPUT", `${label}.hash must be a non-empty string`);
  }

  const targetResult = validateCellListInRegion(record["target"], region, `${label}.target`);
  if (!targetResult.ok) {
    return targetResult;
  }

  const rawOperations = record["operations"];
  if (!Array.isArray(rawOperations)) {
    return errFrom("INVALID_INPUT", `${label}.operations must be an array`);
  }

  const operations: Operation[] = [];
  const seenOperationIds = new Set<string>();
  const seenPositions = new Set<string>();
  const seenSourceOperationIds = new Set<string>();

  for (let i = 0; i < rawOperations.length; i += 1) {
    const opResult = validateOperation(rawOperations[i], `${label}.operations[${i}]`);
    if (!opResult.ok) {
      return opResult;
    }
    const op = opResult.value;

    if (!isPositionInRegion(op.position, region)) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `${label}.operations[${i}].position is outside the declared region`,
      );
    }

    if (seenOperationIds.has(op.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.operations[${i}] duplicates operationId "${op.operationId}"`,
      );
    }
    seenOperationIds.add(op.operationId);

    const posKey = positionKey(op.position);
    if (seenPositions.has(posKey)) {
      return errFrom("INVALID_INPUT", `${label}.operations[${i}] duplicates position (${posKey})`);
    }
    seenPositions.add(posKey);

    if (kind === "BUILD") {
      if (op.sourceOperationId !== undefined) {
        return errFrom(
          "INVALID_INPUT",
          `${label}.operations[${i}].sourceOperationId is forbidden when kind is "BUILD"`,
        );
      }
    } else {
      if (op.sourceOperationId === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `${label}.operations[${i}].sourceOperationId is required when kind is "RECOVERY"`,
        );
      }
      if (seenSourceOperationIds.has(op.sourceOperationId)) {
        return errFrom(
          "INVALID_INPUT",
          `${label}.operations[${i}] duplicates sourceOperationId "${op.sourceOperationId}"`,
        );
      }
      seenSourceOperationIds.add(op.sourceOperationId);
    }

    operations.push(op);
  }

  const basePlan = {
    schemaVersion: SCHEMA_VERSION,
    kind,
    taskId,
    worldId: record["worldId"],
    region,
    snapshotHash: record["snapshotHash"],
    policyVersion: record["policyVersion"],
    target: targetResult.value,
    operations,
    hash: record["hash"],
  };

  if (sourceTaskId !== undefined) {
    return ok({ ...basePlan, sourceTaskId });
  }

  return ok(basePlan);
}

export function isBuildPlan(value: unknown): value is BuildPlan {
  return validateBuildPlan(value).ok;
}
