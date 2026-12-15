import { type Operation, type Snapshot } from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import { type Region } from "./geometry.js";
import {
  hasOwn,
  isNonEmptyId,
  validateBlockId,
  validateObjectKeys,
  type BlockId,
} from "./primitives.js";

export const WRITE_RECEIPT_OUTCOMES = ["APPLIED", "NOT_APPLIED", "UNKNOWN"] as const;
export type WriteReceiptOutcome = (typeof WRITE_RECEIPT_OUTCOMES)[number];

export const WRITE_RESULT_OUTCOMES = ["APPLIED", "NOT_APPLIED", "NOT_ISSUED", "UNKNOWN"] as const;
export type WriteResultOutcome = (typeof WRITE_RESULT_OUTCOMES)[number];

export const WRITE_PROCESSING_STATES = ["CLOSED", "PENDING", "UNKNOWN"] as const;
export type WriteProcessingState = (typeof WRITE_PROCESSING_STATES)[number];

export type WorldCapabilities = Readonly<{
  conditionalWrite: boolean;
  exclusiveEditing: boolean;
  placementWithoutSupport: boolean;
  readableBlocks: readonly BlockId[];
  writableBlocks: readonly BlockId[];
}>;

export type AppliedWriteReceipt = Readonly<{
  operationId: string;
  outcome: "APPLIED";
  ownershipEvidence?: string;
}>;

export type NotAppliedWriteReceipt = Readonly<{
  operationId: string;
  outcome: "NOT_APPLIED";
}>;

export type UnknownWriteReceipt = Readonly<{
  operationId: string;
  outcome: "UNKNOWN";
  ownershipEvidence?: string;
}>;

export type WriteReceipt = AppliedWriteReceipt | NotAppliedWriteReceipt | UnknownWriteReceipt;

export type ClosedWrite =
  | Readonly<{
      operationId: string;
      processing: "CLOSED";
      outcome: "APPLIED" | "UNKNOWN";
      closureEvidence: string;
      ownershipEvidence?: string;
    }>
  | Readonly<{
      operationId: string;
      processing: "CLOSED";
      outcome: "NOT_APPLIED";
      closureEvidence: string;
    }>;

export type UnclosedWriteResolution = Readonly<{
  operationId: string;
  processing: "PENDING" | "UNKNOWN";
  outcome: "UNKNOWN";
}>;

export type WriteResolution = ClosedWrite | UnclosedWriteResolution;

export type WriteDispatchResult = Readonly<{ issued: true }>;
export type WriteDispatch = (send: () => undefined) => Result<WriteDispatchResult>;

export type RecoveryGuard = Readonly<{
  sourceTaskId: string;
  sourceOperationId: string;
  ownershipEvidence: string;
}>;

export type OwnershipVerificationResult = Readonly<{ owned: boolean }>;

export interface WorldPort {
  capabilities(): WorldCapabilities;
  read(worldId: string, region: Region, signal: AbortSignal): Promise<Result<Snapshot>>;
  apply(
    worldId: string,
    operation: Operation,
    dispatch: WriteDispatch,
    signal: AbortSignal,
    recovery?: RecoveryGuard,
  ): Promise<Result<WriteReceipt>>;
  resolve(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Result<WriteResolution>>;
  verifyOwnership(
    worldId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<OwnershipVerificationResult>>;
}

export function isWriteReceiptOutcome(value: unknown): value is WriteReceiptOutcome {
  return value === "APPLIED" || value === "NOT_APPLIED" || value === "UNKNOWN";
}

export function isWriteResultOutcome(value: unknown): value is WriteResultOutcome {
  return (
    value === "APPLIED" || value === "NOT_APPLIED" || value === "NOT_ISSUED" || value === "UNKNOWN"
  );
}

function validateUniqueBlockIdList(raw: unknown, label: string): Result<readonly BlockId[]> {
  if (!Array.isArray(raw)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }

  const blocks: BlockId[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const blockResult = validateBlockId(raw[i], `${label}[${i}]`);
    if (!blockResult.ok) {
      return blockResult;
    }
    if (seen.has(blockResult.value)) {
      return errFrom("INVALID_INPUT", `${label} contains duplicate block "${blockResult.value}"`);
    }
    seen.add(blockResult.value);
    blocks.push(blockResult.value);
  }

  return ok(blocks);
}

export function validateWorldCapabilities(
  value: unknown,
  label = "worldCapabilities",
): Result<WorldCapabilities> {
  const objResult = validateObjectKeys(value, label, [
    "conditionalWrite",
    "exclusiveEditing",
    "placementWithoutSupport",
    "readableBlocks",
    "writableBlocks",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (typeof record["conditionalWrite"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.conditionalWrite must be a boolean`);
  }
  if (typeof record["exclusiveEditing"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.exclusiveEditing must be a boolean`);
  }
  if (typeof record["placementWithoutSupport"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.placementWithoutSupport must be a boolean`);
  }

  const readable = validateUniqueBlockIdList(record["readableBlocks"], `${label}.readableBlocks`);
  if (!readable.ok) {
    return readable;
  }
  const writable = validateUniqueBlockIdList(record["writableBlocks"], `${label}.writableBlocks`);
  if (!writable.ok) {
    return writable;
  }

  return ok({
    conditionalWrite: record["conditionalWrite"],
    exclusiveEditing: record["exclusiveEditing"],
    placementWithoutSupport: record["placementWithoutSupport"],
    readableBlocks: readable.value,
    writableBlocks: writable.value,
  });
}

export function isWorldCapabilities(value: unknown): value is WorldCapabilities {
  return validateWorldCapabilities(value).ok;
}

export function validateWriteReceipt(value: unknown, label = "writeReceipt"): Result<WriteReceipt> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["operationId", "outcome"],
    ["ownershipEvidence"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  const operationId = record["operationId"];

  const outcome = record["outcome"];
  if (!isWriteReceiptOutcome(outcome)) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.outcome must be "APPLIED", "NOT_APPLIED", or "UNKNOWN"`,
    );
  }

  if (outcome === "NOT_APPLIED") {
    if (hasOwn(record, "ownershipEvidence")) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.ownershipEvidence is forbidden when outcome is "NOT_APPLIED"`,
      );
    }
    return ok({ operationId, outcome });
  }

  if (hasOwn(record, "ownershipEvidence")) {
    if (!isNonEmptyId(record["ownershipEvidence"])) {
      return errFrom("INVALID_INPUT", `${label}.ownershipEvidence must be a non-empty ID`);
    }
    return ok({
      operationId,
      outcome,
      ownershipEvidence: record["ownershipEvidence"],
    });
  }

  return ok({ operationId, outcome });
}

export function isWriteReceipt(value: unknown): value is WriteReceipt {
  return validateWriteReceipt(value).ok;
}

export function validateClosedWrite(value: unknown, label = "closedWrite"): Result<ClosedWrite> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["operationId", "processing", "outcome", "closureEvidence"],
    ["ownershipEvidence"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  const operationId = record["operationId"];

  if (record["processing"] !== "CLOSED") {
    return errFrom("INVALID_INPUT", `${label}.processing must be "CLOSED"`);
  }

  const outcome = record["outcome"];
  if (!isWriteReceiptOutcome(outcome)) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.outcome must be "APPLIED", "NOT_APPLIED", or "UNKNOWN"`,
    );
  }

  if (!isNonEmptyId(record["closureEvidence"])) {
    return errFrom("INVALID_INPUT", `${label}.closureEvidence must be a non-empty ID`);
  }
  const closureEvidence = record["closureEvidence"];

  if (outcome === "NOT_APPLIED") {
    if (hasOwn(record, "ownershipEvidence")) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.ownershipEvidence is forbidden when outcome is "NOT_APPLIED"`,
      );
    }
    return ok({
      operationId,
      processing: "CLOSED",
      outcome,
      closureEvidence,
    });
  }

  if (hasOwn(record, "ownershipEvidence")) {
    if (!isNonEmptyId(record["ownershipEvidence"])) {
      return errFrom("INVALID_INPUT", `${label}.ownershipEvidence must be a non-empty ID`);
    }
    return ok({
      operationId,
      processing: "CLOSED",
      outcome,
      closureEvidence,
      ownershipEvidence: record["ownershipEvidence"],
    });
  }

  return ok({
    operationId,
    processing: "CLOSED",
    outcome,
    closureEvidence,
  });
}

export function isClosedWrite(value: unknown): value is ClosedWrite {
  return validateClosedWrite(value).ok;
}

export function validateWriteResolution(
  value: unknown,
  label = "writeResolution",
): Result<WriteResolution> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["operationId", "processing", "outcome"],
    ["closureEvidence", "ownershipEvidence"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  const processing = record["processing"];
  if (processing === "CLOSED") {
    return validateClosedWrite(value, label);
  }

  if (processing !== "PENDING" && processing !== "UNKNOWN") {
    return errFrom(
      "INVALID_INPUT",
      `${label}.processing must be "CLOSED", "PENDING", or "UNKNOWN"`,
    );
  }

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }

  if (record["outcome"] !== "UNKNOWN") {
    return errFrom(
      "INVALID_INPUT",
      `${label}.outcome must be "UNKNOWN" when processing is "${processing}"`,
    );
  }

  if (hasOwn(record, "closureEvidence")) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.closureEvidence is forbidden when processing is "${processing}"`,
    );
  }
  if (hasOwn(record, "ownershipEvidence")) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.ownershipEvidence is forbidden when processing is "${processing}"`,
    );
  }

  return ok({
    operationId: record["operationId"],
    processing,
    outcome: "UNKNOWN",
  });
}

export function isWriteResolution(value: unknown): value is WriteResolution {
  return validateWriteResolution(value).ok;
}

export function validateRecoveryGuard(
  value: unknown,
  label = "recoveryGuard",
): Result<RecoveryGuard> {
  const objResult = validateObjectKeys(value, label, [
    "sourceTaskId",
    "sourceOperationId",
    "ownershipEvidence",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["sourceTaskId"])) {
    return errFrom("INVALID_INPUT", `${label}.sourceTaskId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["sourceOperationId"])) {
    return errFrom("INVALID_INPUT", `${label}.sourceOperationId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["ownershipEvidence"])) {
    return errFrom("INVALID_INPUT", `${label}.ownershipEvidence must be a non-empty ID`);
  }

  return ok({
    sourceTaskId: record["sourceTaskId"],
    sourceOperationId: record["sourceOperationId"],
    ownershipEvidence: record["ownershipEvidence"],
  });
}

export function isRecoveryGuard(value: unknown): value is RecoveryGuard {
  return validateRecoveryGuard(value).ok;
}

export function validateWriteDispatchResult(
  value: unknown,
  label = "writeDispatchResult",
): Result<WriteDispatchResult> {
  const objResult = validateObjectKeys(value, label, ["issued"]);
  if (!objResult.ok) {
    return objResult;
  }
  if (objResult.value["issued"] !== true) {
    return errFrom("INVALID_INPUT", `${label}.issued must be true`);
  }
  return ok({ issued: true });
}

export function validateOwnershipVerificationResult(
  value: unknown,
  label = "ownershipVerificationResult",
): Result<OwnershipVerificationResult> {
  const objResult = validateObjectKeys(value, label, ["owned"]);
  if (!objResult.ok) {
    return objResult;
  }
  if (typeof objResult.value["owned"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.owned must be a boolean`);
  }
  return ok({ owned: objResult.value["owned"] });
}
