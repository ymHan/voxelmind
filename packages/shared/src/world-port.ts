import { validateSnapshot, type Operation, type Snapshot } from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import { isSameRegion, validateRegion, type Region } from "./geometry.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  hasOwn,
  isNonEmptyId,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  validateBlockId,
  validateObjectKeys,
  type BlockId,
  type EvidenceContractVersion,
} from "./primitives.js";
import { computeSnapshotHash, isSha256Hex } from "./snapshot-hash.js";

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

/**
 * ADR-0008 v2 ClosedWrite contract:
 * Binds server processing closure to normalized worldId, operationId, UTC closedAt,
 * adapter-verifiable closureEvidence, and optional adapter causalSeq.
 */
export type ClosedWrite =
  | Readonly<{
      evidenceVersion: EvidenceContractVersion;
      worldId: string;
      operationId: string;
      processing: "CLOSED";
      outcome: "APPLIED" | "UNKNOWN";
      closureEvidence: string;
      closedAt: string;
      causalSeq?: number;
      ownershipEvidence?: string;
    }>
  | Readonly<{
      evidenceVersion: EvidenceContractVersion;
      worldId: string;
      operationId: string;
      processing: "CLOSED";
      outcome: "NOT_APPLIED";
      closureEvidence: string;
      closedAt: string;
      causalSeq?: number;
    }>;

export type UnclosedWriteResolution = Readonly<{
  operationId: string;
  processing: "PENDING" | "UNKNOWN";
  outcome: "UNKNOWN";
}>;

export type WriteResolution = ClosedWrite | UnclosedWriteResolution;

/**
 * ADR-0008 v2 value-based observation provenance receipt.
 * Survives defensive cloning, JSON serialization, and process restarts without WeakMap references.
 * Note: SHA-256 hash match alone does NOT prove provenance; adapterProvenance must be verified
 * by a trusted ObservationProvenanceVerifier.
 */
export type ObservationReceipt = Readonly<{
  evidenceVersion: EvidenceContractVersion;
  observationId: string;
  worldId: string;
  region: Region;
  snapshotHash: string;
  startedAt: string;
  observedAt: string;
  startedAfterCommitSeq: number;
  adapterProvenance: string;
  causalSeq?: number;
}>;

export type VerifiedObservation = Readonly<{
  snapshot: Snapshot;
  receipt: ObservationReceipt;
}>;

export type WorldReadWithEvidenceResult = Readonly<{
  snapshot: Snapshot;
  observationId: string;
  startedAt: string;
  adapterProvenance: string;
  causalSeq?: number;
}>;

export type ClosureProofVerification =
  | Readonly<{
      valid: true;
      worldId: string;
      operationId: string;
      closedAt: string;
      causalSeq?: number;
    }>
  | Readonly<{
      valid: false;
      reason: string;
    }>;

export type ClosureProofVerifier = (closed: ClosedWrite) => ClosureProofVerification;

export type ObservationProvenanceVerification =
  | Readonly<{
      valid: true;
      worldId: string;
      observationId: string;
      causalSeq?: number;
    }>
  | Readonly<{
      valid: false;
      reason: string;
    }>;

export type ObservationProvenanceVerifier = (
  receipt: ObservationReceipt,
) => ObservationProvenanceVerification;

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
  readWithEvidence?(
    worldId: string,
    region: Region,
    signal: AbortSignal,
  ): Promise<Result<WorldReadWithEvidenceResult>>;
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
    [
      "evidenceVersion",
      "worldId",
      "operationId",
      "processing",
      "outcome",
      "closureEvidence",
      "closedAt",
    ],
    ["causalSeq", "ownershipEvidence"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (record["evidenceVersion"] !== EVIDENCE_CONTRACT_VERSION) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.evidenceVersion must be "${EVIDENCE_CONTRACT_VERSION}"`,
    );
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const worldId = record["worldId"];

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

  if (!isUtcIsoTimestamp(record["closedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.closedAt must be a valid UTC ISO 8601 timestamp`);
  }
  const closedAt = record["closedAt"];

  let causalSeq: number | undefined;
  if (hasOwn(record, "causalSeq")) {
    if (!isPositiveSafeInteger(record["causalSeq"])) {
      return errFrom("INVALID_INPUT", `${label}.causalSeq must be a positive safe integer`);
    }
    causalSeq = record["causalSeq"];
  }

  if (outcome === "NOT_APPLIED") {
    if (hasOwn(record, "ownershipEvidence")) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.ownershipEvidence is forbidden when outcome is "NOT_APPLIED"`,
      );
    }
    return ok({
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId,
      operationId,
      processing: "CLOSED",
      outcome,
      closureEvidence,
      closedAt,
      ...(causalSeq !== undefined ? { causalSeq } : {}),
    });
  }

  if (hasOwn(record, "ownershipEvidence")) {
    if (!isNonEmptyId(record["ownershipEvidence"])) {
      return errFrom("INVALID_INPUT", `${label}.ownershipEvidence must be a non-empty ID`);
    }
    return ok({
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId,
      operationId,
      processing: "CLOSED",
      outcome,
      closureEvidence,
      closedAt,
      ...(causalSeq !== undefined ? { causalSeq } : {}),
      ownershipEvidence: record["ownershipEvidence"],
    });
  }

  return ok({
    evidenceVersion: EVIDENCE_CONTRACT_VERSION,
    worldId,
    operationId,
    processing: "CLOSED",
    outcome,
    closureEvidence,
    closedAt,
    ...(causalSeq !== undefined ? { causalSeq } : {}),
  });
}

export function isClosedWrite(value: unknown): value is ClosedWrite {
  return validateClosedWrite(value).ok;
}

export function validateWriteResolution(
  value: unknown,
  label = "writeResolution",
): Result<WriteResolution> {
  const probeResult = validateObjectKeys(
    value,
    label,
    ["operationId", "processing", "outcome"],
    ["evidenceVersion", "worldId", "closureEvidence", "closedAt", "causalSeq", "ownershipEvidence"],
  );
  if (!probeResult.ok) {
    return probeResult;
  }
  const record = probeResult.value;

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

  const strictUnclosed = validateObjectKeys(value, label, ["operationId", "processing", "outcome"]);
  if (!strictUnclosed.ok) {
    return strictUnclosed;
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

  return ok({
    operationId: record["operationId"],
    processing,
    outcome: "UNKNOWN",
  });
}

export function isWriteResolution(value: unknown): value is WriteResolution {
  return validateWriteResolution(value).ok;
}

export function validateObservationReceipt(
  value: unknown,
  label = "observationReceipt",
): Result<ObservationReceipt> {
  const objResult = validateObjectKeys(
    value,
    label,
    [
      "evidenceVersion",
      "observationId",
      "worldId",
      "region",
      "snapshotHash",
      "startedAt",
      "observedAt",
      "startedAfterCommitSeq",
      "adapterProvenance",
    ],
    ["causalSeq"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (record["evidenceVersion"] !== EVIDENCE_CONTRACT_VERSION) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.evidenceVersion must be "${EVIDENCE_CONTRACT_VERSION}"`,
    );
  }
  if (!isNonEmptyId(record["observationId"])) {
    return errFrom("INVALID_INPUT", `${label}.observationId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }
  if (!isSha256Hex(record["snapshotHash"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.snapshotHash must be a 64-character lowercase SHA-256 hex digest`,
    );
  }
  if (!isUtcIsoTimestamp(record["startedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.startedAt must be a valid UTC ISO 8601 timestamp`);
  }
  if (!isUtcIsoTimestamp(record["observedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.observedAt must be a valid UTC ISO 8601 timestamp`);
  }
  if (Date.parse(record["observedAt"]) < Date.parse(record["startedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.observedAt must not precede ${label}.startedAt`);
  }
  if (!isNonNegativeSafeInteger(record["startedAfterCommitSeq"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.startedAfterCommitSeq must be a non-negative safe integer`,
    );
  }
  if (!isNonEmptyId(record["adapterProvenance"])) {
    return errFrom("INVALID_INPUT", `${label}.adapterProvenance must be a non-empty ID`);
  }

  let causalSeq: number | undefined;
  if (hasOwn(record, "causalSeq")) {
    if (!isPositiveSafeInteger(record["causalSeq"])) {
      return errFrom("INVALID_INPUT", `${label}.causalSeq must be a positive safe integer`);
    }
    causalSeq = record["causalSeq"];
  }

  return ok({
    evidenceVersion: EVIDENCE_CONTRACT_VERSION,
    observationId: record["observationId"],
    worldId: record["worldId"],
    region: regionResult.value,
    snapshotHash: record["snapshotHash"],
    startedAt: record["startedAt"],
    observedAt: record["observedAt"],
    startedAfterCommitSeq: record["startedAfterCommitSeq"],
    adapterProvenance: record["adapterProvenance"],
    ...(causalSeq !== undefined ? { causalSeq } : {}),
  });
}

export function isObservationReceipt(value: unknown): value is ObservationReceipt {
  return validateObservationReceipt(value).ok;
}

/**
 * Validates structural and cryptographic hash consistency between Snapshot and ObservationReceipt.
 * Does NOT by itself trust adapterProvenance authenticity: callers MUST additionally verify
 * receipt.adapterProvenance via a trusted ObservationProvenanceVerifier.
 */
export function validateVerifiedObservation(
  value: unknown,
  label = "verifiedObservation",
): Result<VerifiedObservation> {
  const objResult = validateObjectKeys(value, label, ["snapshot", "receipt"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  const snapResult = validateSnapshot(record["snapshot"], `${label}.snapshot`);
  if (!snapResult.ok) {
    return snapResult;
  }
  const receiptResult = validateObservationReceipt(record["receipt"], `${label}.receipt`);
  if (!receiptResult.ok) {
    return receiptResult;
  }

  const snapshot = snapResult.value;
  const receipt = receiptResult.value;

  if (!isSha256Hex(snapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.snapshot.hash must be a 64-character lowercase SHA-256 hex digest`,
    );
  }

  const recomputedHash = computeSnapshotHash({
    worldId: snapshot.worldId,
    region: snapshot.region,
    cells: snapshot.cells,
  });
  if (snapshot.hash !== recomputedHash) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.snapshot.hash does not match recomputed canonical SHA-256 digest`,
    );
  }
  if (snapshot.hash !== receipt.snapshotHash) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.receipt.snapshotHash does not match ${label}.snapshot.hash`,
    );
  }
  if (snapshot.worldId !== receipt.worldId) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.receipt.worldId does not match ${label}.snapshot.worldId`,
    );
  }
  if (!isSameRegion(snapshot.region, receipt.region)) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.receipt.region does not match ${label}.snapshot.region`,
    );
  }
  if (snapshot.observedAt !== receipt.observedAt) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.receipt.observedAt does not match ${label}.snapshot.observedAt`,
    );
  }

  return ok({ snapshot, receipt });
}

export function isVerifiedObservation(value: unknown): value is VerifiedObservation {
  return validateVerifiedObservation(value).ok;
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
