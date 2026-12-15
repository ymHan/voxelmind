import { validateBuildPlan, type BuildPlan } from "./contracts.js";
import {
  errFrom,
  isErrorCode,
  ok,
  type DomainError,
  type ErrorCode,
  type Result,
} from "./errors.js";
import { positionKey, validateRegion, validateVec3, type Region, type Vec3 } from "./geometry.js";
import {
  hasOwn,
  isNonEmptyId,
  isNonEmptyString,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  validateDomainError,
  validateObjectKeys,
} from "./primitives.js";
import { isWriteReceiptOutcome, type WriteReceiptOutcome } from "./world-port.js";

export const NON_TERMINAL_TASK_PHASES = [
  "CREATED",
  "OBSERVING",
  "PLANNING",
  "VALIDATING",
  "AWAITING_APPROVAL",
  "REVALIDATING",
  "EXECUTING",
  "EVALUATING",
  "CANCELLING",
] as const;

export const TERMINAL_TASK_PHASES = [
  "NEEDS_INPUT",
  "REJECTED",
  "EXPIRED",
  "COMPLETED",
  "CANCELLED",
  "PARTIAL",
  "FAILED",
  "INTERRUPTED",
] as const;

export const TASK_PHASES = [...NON_TERMINAL_TASK_PHASES, ...TERMINAL_TASK_PHASES] as const;

export type NonTerminalTaskPhase = (typeof NON_TERMINAL_TASK_PHASES)[number];
export type TerminalTaskPhase = (typeof TERMINAL_TASK_PHASES)[number];
export type TaskPhase = (typeof TASK_PHASES)[number];

const NON_TERMINAL_PHASE_SET: ReadonlySet<string> = new Set(NON_TERMINAL_TASK_PHASES);
const TERMINAL_PHASE_SET: ReadonlySet<string> = new Set(TERMINAL_TASK_PHASES);
const TASK_PHASE_SET: ReadonlySet<string> = new Set(TASK_PHASES);

export const TASK_PHASE_TRANSITIONS: Readonly<Record<TaskPhase, readonly TaskPhase[]>> = {
  CREATED: ["OBSERVING", "CANCELLING", "FAILED", "INTERRUPTED"],
  OBSERVING: ["PLANNING", "CANCELLING", "FAILED", "INTERRUPTED"],
  PLANNING: ["VALIDATING", "NEEDS_INPUT", "CANCELLING", "FAILED", "INTERRUPTED"],
  VALIDATING: ["AWAITING_APPROVAL", "REJECTED", "CANCELLING", "FAILED", "INTERRUPTED"],
  AWAITING_APPROVAL: ["REVALIDATING", "EXPIRED", "CANCELLING", "INTERRUPTED"],
  REVALIDATING: ["EXECUTING", "CANCELLING", "FAILED", "INTERRUPTED"],
  EXECUTING: ["EVALUATING", "CANCELLING", "FAILED", "PARTIAL", "INTERRUPTED"],
  EVALUATING: ["COMPLETED", "CANCELLING", "FAILED", "PARTIAL", "INTERRUPTED"],
  CANCELLING: ["CANCELLED", "PARTIAL", "INTERRUPTED"],
  NEEDS_INPUT: [],
  REJECTED: [],
  EXPIRED: [],
  COMPLETED: [],
  CANCELLED: [],
  PARTIAL: [],
  FAILED: [],
  INTERRUPTED: [],
};

export function isTaskPhase(value: unknown): value is TaskPhase {
  return typeof value === "string" && TASK_PHASE_SET.has(value);
}

export function isTerminalTaskPhase(value: unknown): value is TerminalTaskPhase {
  return typeof value === "string" && TERMINAL_PHASE_SET.has(value);
}

export function isNonTerminalTaskPhase(value: unknown): value is NonTerminalTaskPhase {
  return typeof value === "string" && NON_TERMINAL_PHASE_SET.has(value);
}

export function canTransitionTaskPhase(from: TaskPhase, to: TaskPhase): boolean {
  return TASK_PHASE_TRANSITIONS[from].includes(to);
}

export function validateTaskPhaseTransition(
  from: unknown,
  to: unknown,
): Result<Readonly<{ from: NonTerminalTaskPhase; to: TaskPhase }>> {
  if (!isTaskPhase(from)) {
    return errFrom("INVALID_INPUT", "from phase must be a valid TaskPhase");
  }
  if (!isTaskPhase(to)) {
    return errFrom("INVALID_INPUT", "to phase must be a valid TaskPhase");
  }
  if (!isNonTerminalTaskPhase(from)) {
    return errFrom("INVALID_INPUT", `Terminal phase "${from}" cannot transition to "${to}"`);
  }
  if (!canTransitionTaskPhase(from, to)) {
    return errFrom("INVALID_INPUT", `Task phase transition "${from}" -> "${to}" is not allowed`);
  }
  return ok({ from, to });
}

export function isRevision(value: unknown): value is number {
  return isPositiveSafeInteger(value);
}

export function validateRevision(value: unknown, label = "revision"): Result<number> {
  if (!isRevision(value)) {
    return errFrom("INVALID_INPUT", `${label} must be a positive finite integer`);
  }
  return ok(value);
}

export type Approval = Readonly<{
  taskId: string;
  planHash: string;
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  principalId: string;
  expiresAt: string;
}>;

export const RECOVERY_EXCLUSION_REASONS = [
  "UNRESOLVED_WRITE",
  "OWNERSHIP_UNPROVEN",
  "WORLD_CONFLICT",
  "WORLD_UNAVAILABLE",
] as const;

export type RecoveryExclusionReason = (typeof RECOVERY_EXCLUSION_REASONS)[number];

const RECOVERY_EXCLUSION_REASON_SET: ReadonlySet<string> = new Set(RECOVERY_EXCLUSION_REASONS);

export type RecoveryExclusion = Readonly<{
  sourceOperationId: string;
  position: Vec3;
  reason: RecoveryExclusionReason;
}>;

export const EXECUTION_SUMMARY_STATUSES = [
  "COMPLETED",
  "CANCELLED",
  "PARTIAL",
  "FAILED",
  "INTERRUPTED",
] as const;

export type ExecutionSummaryStatus = (typeof EXECUTION_SUMMARY_STATUSES)[number];

const EXECUTION_SUMMARY_STATUS_SET: ReadonlySet<string> = new Set(EXECUTION_SUMMARY_STATUSES);

export type ExecutionSummary = Readonly<{
  taskId: string;
  executionId?: string;
  status: ExecutionSummaryStatus;
  confirmedApplied: readonly string[];
  confirmedNotApplied: readonly string[];
  notIssued: readonly string[];
  unknown: readonly string[];
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  recoveryExcluded: readonly RecoveryExclusion[];
  errors: readonly DomainError[];
}>;

export type ReconciliationWrite =
  | Readonly<{
      operationId: string;
      processing: "CLOSED";
      outcome: WriteReceiptOutcome;
    }>
  | Readonly<{
      operationId: string;
      processing: "PENDING" | "UNKNOWN";
      outcome: "UNKNOWN";
    }>;

export type Reconciliation = Readonly<{
  checkedAt: string;
  writes: readonly ReconciliationWrite[];
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  recoveryExcluded: readonly RecoveryExclusion[];
  errors: readonly DomainError[];
}>;

export type TaskError = Readonly<{
  phase: TaskPhase;
  code: ErrorCode;
  message: string;
  operationId?: string;
}>;

export const WORLD_GATE_STATUSES = ["AVAILABLE", "BUSY", "QUARANTINED"] as const;
export type WorldGateStatus = (typeof WORLD_GATE_STATUSES)[number];

export type ClosureEvidenceRef = Readonly<{
  operationId: string;
  reference: string;
}>;

export type WorldGate = Readonly<{
  status: WorldGateStatus;
  unresolvedOperationIds: readonly string[];
  closureEvidence: readonly ClosureEvidenceRef[];
}>;

export type TaskReceipt = Readonly<{
  taskId: string;
  phase: "CREATED";
}>;

export type TaskProgress = Readonly<{
  planned: number;
  confirmedApplied: number;
  unknown: number;
}>;

export type TaskView = Readonly<{
  taskId: string;
  phase: TaskPhase;
  revision: number;
  executionId?: string;
  planHash?: string;
  plan?: BuildPlan;
  progress: TaskProgress;
  latestError?: TaskError;
  worldGate: WorldGate;
  recoveryExcluded?: readonly RecoveryExclusion[];
  result?: ExecutionSummary;
  reconciliation?: Reconciliation;
}>;

function isSameRegion(a: Region, b: Region): boolean {
  return (
    a.min.x === b.min.x &&
    a.min.y === b.min.y &&
    a.min.z === b.min.z &&
    a.max.x === b.max.x &&
    a.max.y === b.max.y &&
    a.max.z === b.max.z
  );
}

export function doesApprovalMatchPlan(approval: Approval, plan: BuildPlan): boolean {
  return (
    approval.taskId === plan.taskId &&
    approval.planHash === plan.hash &&
    approval.worldId === plan.worldId &&
    isSameRegion(approval.region, plan.region) &&
    approval.snapshotHash === plan.snapshotHash &&
    approval.policyVersion === plan.policyVersion
  );
}

export function validateApproval(value: unknown, label = "approval"): Result<Approval> {
  const objResult = validateObjectKeys(value, label, [
    "taskId",
    "planHash",
    "worldId",
    "region",
    "snapshotHash",
    "policyVersion",
    "principalId",
    "expiresAt",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a non-empty string`);
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }
  if (!isNonEmptyId(record["snapshotHash"])) {
    return errFrom("INVALID_INPUT", `${label}.snapshotHash must be a non-empty string`);
  }
  if (!isNonEmptyId(record["policyVersion"])) {
    return errFrom("INVALID_INPUT", `${label}.policyVersion must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["principalId"])) {
    return errFrom("INVALID_INPUT", `${label}.principalId must be a non-empty ID`);
  }
  if (!isUtcIsoTimestamp(record["expiresAt"])) {
    return errFrom("INVALID_INPUT", `${label}.expiresAt must be a valid UTC ISO 8601 timestamp`);
  }

  return ok({
    taskId: record["taskId"],
    planHash: record["planHash"],
    worldId: record["worldId"],
    region: regionResult.value,
    snapshotHash: record["snapshotHash"],
    policyVersion: record["policyVersion"],
    principalId: record["principalId"],
    expiresAt: record["expiresAt"],
  });
}

export function isApproval(value: unknown): value is Approval {
  return validateApproval(value).ok;
}

export function isRecoveryExclusionReason(value: unknown): value is RecoveryExclusionReason {
  return typeof value === "string" && RECOVERY_EXCLUSION_REASON_SET.has(value);
}

export function validateRecoveryExclusion(
  value: unknown,
  label = "recoveryExclusion",
): Result<RecoveryExclusion> {
  const objResult = validateObjectKeys(value, label, ["sourceOperationId", "position", "reason"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["sourceOperationId"])) {
    return errFrom("INVALID_INPUT", `${label}.sourceOperationId must be a non-empty ID`);
  }
  const posResult = validateVec3(record["position"], `${label}.position`);
  if (!posResult.ok) {
    return posResult;
  }
  if (!isRecoveryExclusionReason(record["reason"])) {
    return errFrom("INVALID_INPUT", `${label}.reason must be a valid RecoveryExclusionReason`);
  }

  return ok({
    sourceOperationId: record["sourceOperationId"],
    position: posResult.value,
    reason: record["reason"],
  });
}

export function isRecoveryExclusion(value: unknown): value is RecoveryExclusion {
  return validateRecoveryExclusion(value).ok;
}

function validateUniqueIdList(raw: unknown, label: string): Result<readonly string[]> {
  if (!Array.isArray(raw)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isNonEmptyId(item)) {
      return errFrom("INVALID_INPUT", `${label}[${i}] must be a non-empty ID`);
    }
    if (seen.has(item)) {
      return errFrom("INVALID_INPUT", `${label} contains duplicate ID "${item}"`);
    }
    seen.add(item);
    ids.push(item);
  }
  return ok(ids);
}

function validateUniquePositionList(raw: unknown, label: string): Result<readonly Vec3[]> {
  if (!Array.isArray(raw)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }
  const positions: Vec3[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const posResult = validateVec3(raw[i], `${label}[${i}]`);
    if (!posResult.ok) {
      return posResult;
    }
    const key = positionKey(posResult.value);
    if (seen.has(key)) {
      return errFrom("INVALID_INPUT", `${label}[${i}] duplicates position (${key})`);
    }
    seen.add(key);
    positions.push(posResult.value);
  }
  return ok(positions);
}

function validateRecoveryExclusionList(
  raw: unknown,
  label: string,
): Result<readonly RecoveryExclusion[]> {
  if (!Array.isArray(raw)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }
  const items: RecoveryExclusion[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const itemResult = validateRecoveryExclusion(raw[i], `${label}[${i}]`);
    if (!itemResult.ok) {
      return itemResult;
    }
    items.push(itemResult.value);
  }
  return ok(items);
}

function validateDomainErrorList(raw: unknown, label: string): Result<readonly DomainError[]> {
  if (!Array.isArray(raw)) {
    return errFrom("INVALID_INPUT", `${label} must be an array`);
  }
  const errors: DomainError[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const errResult = validateDomainError(raw[i], `${label}[${i}]`);
    if (!errResult.ok) {
      return errResult;
    }
    errors.push(errResult.value);
  }
  return ok(errors);
}

export function isExecutionSummaryStatus(value: unknown): value is ExecutionSummaryStatus {
  return typeof value === "string" && EXECUTION_SUMMARY_STATUS_SET.has(value);
}

export function validateExecutionSummary(
  value: unknown,
  label = "executionSummary",
): Result<ExecutionSummary> {
  const objResult = validateObjectKeys(
    value,
    label,
    [
      "taskId",
      "status",
      "confirmedApplied",
      "confirmedNotApplied",
      "notIssued",
      "unknown",
      "targetMismatches",
      "targetUnverified",
      "recoveryExcluded",
      "errors",
    ],
    ["executionId"],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  const taskId = record["taskId"];

  let executionId: string | undefined;
  if (hasOwn(record, "executionId")) {
    if (!isNonEmptyId(record["executionId"])) {
      return errFrom("INVALID_INPUT", `${label}.executionId must be a non-empty ID`);
    }
    executionId = record["executionId"];
  }

  if (!isExecutionSummaryStatus(record["status"])) {
    return errFrom("INVALID_INPUT", `${label}.status must be a valid ExecutionSummaryStatus`);
  }
  const status = record["status"];

  const confirmedApplied = validateUniqueIdList(
    record["confirmedApplied"],
    `${label}.confirmedApplied`,
  );
  if (!confirmedApplied.ok) return confirmedApplied;

  const confirmedNotApplied = validateUniqueIdList(
    record["confirmedNotApplied"],
    `${label}.confirmedNotApplied`,
  );
  if (!confirmedNotApplied.ok) return confirmedNotApplied;

  const notIssued = validateUniqueIdList(record["notIssued"], `${label}.notIssued`);
  if (!notIssued.ok) return notIssued;

  const unknown = validateUniqueIdList(record["unknown"], `${label}.unknown`);
  if (!unknown.ok) return unknown;

  const seenOperations = new Set<string>();
  for (const list of [
    confirmedApplied.value,
    confirmedNotApplied.value,
    notIssued.value,
    unknown.value,
  ]) {
    for (const opId of list) {
      if (seenOperations.has(opId)) {
        return errFrom(
          "INVALID_INPUT",
          `${label} includes operationId "${opId}" in more than one outcome list`,
        );
      }
      seenOperations.add(opId);
    }
  }

  const targetMismatches = validateUniquePositionList(
    record["targetMismatches"],
    `${label}.targetMismatches`,
  );
  if (!targetMismatches.ok) return targetMismatches;

  const targetUnverified = validateUniquePositionList(
    record["targetUnverified"],
    `${label}.targetUnverified`,
  );
  if (!targetUnverified.ok) return targetUnverified;

  const mismatchKeys = new Set(targetMismatches.value.map(positionKey));
  for (const pos of targetUnverified.value) {
    if (mismatchKeys.has(positionKey(pos))) {
      return errFrom(
        "INVALID_INPUT",
        `${label} lists position (${positionKey(pos)}) in both targetMismatches and targetUnverified`,
      );
    }
  }

  const recoveryExcluded = validateRecoveryExclusionList(
    record["recoveryExcluded"],
    `${label}.recoveryExcluded`,
  );
  if (!recoveryExcluded.ok) return recoveryExcluded;

  const errors = validateDomainErrorList(record["errors"], `${label}.errors`);
  if (!errors.ok) return errors;

  if (status === "COMPLETED") {
    if (executionId === undefined) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.executionId is required when status is "COMPLETED"`,
      );
    }
    if (unknown.value.length > 0) {
      return errFrom("INVALID_INPUT", `${label} cannot be "COMPLETED" with unknown writes`);
    }
    if (targetMismatches.value.length > 0 || targetUnverified.value.length > 0) {
      return errFrom(
        "INVALID_INPUT",
        `${label} cannot be "COMPLETED" with target mismatches or unverified cells`,
      );
    }
    if (recoveryExcluded.value.length > 0) {
      return errFrom("INVALID_INPUT", `${label} cannot be "COMPLETED" with recovery exclusions`);
    }
    if (errors.value.length > 0) {
      return errFrom("INVALID_INPUT", `${label} cannot be "COMPLETED" when errors are present`);
    }
  }

  if (
    (status === "CANCELLED" || status === "FAILED") &&
    (confirmedApplied.value.length > 0 || unknown.value.length > 0)
  ) {
    return errFrom(
      "INVALID_INPUT",
      `${label} cannot be "${status}" when confirmedApplied or unknown writes exist (must be "PARTIAL")`,
    );
  }

  const baseSummary = {
    taskId,
    status,
    confirmedApplied: confirmedApplied.value,
    confirmedNotApplied: confirmedNotApplied.value,
    notIssued: notIssued.value,
    unknown: unknown.value,
    targetMismatches: targetMismatches.value,
    targetUnverified: targetUnverified.value,
    recoveryExcluded: recoveryExcluded.value,
    errors: errors.value,
  };

  if (executionId !== undefined) {
    return ok({ ...baseSummary, executionId });
  }
  return ok(baseSummary);
}

export function isExecutionSummary(value: unknown): value is ExecutionSummary {
  return validateExecutionSummary(value).ok;
}

export function validateReconciliationWrite(
  value: unknown,
  label = "reconciliationWrite",
): Result<ReconciliationWrite> {
  const objResult = validateObjectKeys(value, label, ["operationId", "processing", "outcome"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  const operationId = record["operationId"];

  const processing = record["processing"];
  if (processing === "CLOSED") {
    if (!isWriteReceiptOutcome(record["outcome"])) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.outcome must be "APPLIED", "NOT_APPLIED", or "UNKNOWN"`,
      );
    }
    return ok({
      operationId,
      processing: "CLOSED",
      outcome: record["outcome"],
    });
  }

  if (processing === "PENDING" || processing === "UNKNOWN") {
    if (record["outcome"] !== "UNKNOWN") {
      return errFrom(
        "INVALID_INPUT",
        `${label}.outcome must be "UNKNOWN" when processing is "${processing}"`,
      );
    }
    return ok({
      operationId,
      processing,
      outcome: "UNKNOWN",
    });
  }

  return errFrom("INVALID_INPUT", `${label}.processing must be "CLOSED", "PENDING", or "UNKNOWN"`);
}

export function validateReconciliation(
  value: unknown,
  label = "reconciliation",
): Result<Reconciliation> {
  const objResult = validateObjectKeys(value, label, [
    "checkedAt",
    "writes",
    "targetMismatches",
    "targetUnverified",
    "recoveryExcluded",
    "errors",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isUtcIsoTimestamp(record["checkedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.checkedAt must be a valid UTC ISO 8601 timestamp`);
  }

  const rawWrites = record["writes"];
  if (!Array.isArray(rawWrites)) {
    return errFrom("INVALID_INPUT", `${label}.writes must be an array`);
  }
  const writes: ReconciliationWrite[] = [];
  const seenWrites = new Set<string>();
  for (let i = 0; i < rawWrites.length; i += 1) {
    const writeResult = validateReconciliationWrite(rawWrites[i], `${label}.writes[${i}]`);
    if (!writeResult.ok) {
      return writeResult;
    }
    if (seenWrites.has(writeResult.value.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.writes contains duplicate operationId "${writeResult.value.operationId}"`,
      );
    }
    seenWrites.add(writeResult.value.operationId);
    writes.push(writeResult.value);
  }

  const targetMismatches = validateUniquePositionList(
    record["targetMismatches"],
    `${label}.targetMismatches`,
  );
  if (!targetMismatches.ok) return targetMismatches;

  const targetUnverified = validateUniquePositionList(
    record["targetUnverified"],
    `${label}.targetUnverified`,
  );
  if (!targetUnverified.ok) return targetUnverified;

  const mismatchKeys = new Set(targetMismatches.value.map(positionKey));
  for (const pos of targetUnverified.value) {
    if (mismatchKeys.has(positionKey(pos))) {
      return errFrom(
        "INVALID_INPUT",
        `${label} lists position (${positionKey(pos)}) in both targetMismatches and targetUnverified`,
      );
    }
  }

  const recoveryExcluded = validateRecoveryExclusionList(
    record["recoveryExcluded"],
    `${label}.recoveryExcluded`,
  );
  if (!recoveryExcluded.ok) return recoveryExcluded;

  const errors = validateDomainErrorList(record["errors"], `${label}.errors`);
  if (!errors.ok) return errors;

  return ok({
    checkedAt: record["checkedAt"],
    writes,
    targetMismatches: targetMismatches.value,
    targetUnverified: targetUnverified.value,
    recoveryExcluded: recoveryExcluded.value,
    errors: errors.value,
  });
}

export function isReconciliation(value: unknown): value is Reconciliation {
  return validateReconciliation(value).ok;
}

export function validateTaskError(value: unknown, label = "taskError"): Result<TaskError> {
  const objResult = validateObjectKeys(value, label, ["phase", "code", "message"], ["operationId"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isTaskPhase(record["phase"])) {
    return errFrom("INVALID_INPUT", `${label}.phase must be a valid TaskPhase`);
  }
  if (!isErrorCode(record["code"])) {
    return errFrom("INVALID_INPUT", `${label}.code must be a valid ErrorCode`);
  }
  if (!isNonEmptyString(record["message"])) {
    return errFrom("INVALID_INPUT", `${label}.message must be a non-empty string`);
  }

  if (hasOwn(record, "operationId")) {
    if (!isNonEmptyId(record["operationId"])) {
      return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
    }
    return ok({
      phase: record["phase"],
      code: record["code"],
      message: record["message"],
      operationId: record["operationId"],
    });
  }

  return ok({
    phase: record["phase"],
    code: record["code"],
    message: record["message"],
  });
}

export function isTaskError(value: unknown): value is TaskError {
  return validateTaskError(value).ok;
}

export function isWorldGateStatus(value: unknown): value is WorldGateStatus {
  return value === "AVAILABLE" || value === "BUSY" || value === "QUARANTINED";
}

export function validateClosureEvidenceRef(
  value: unknown,
  label = "closureEvidenceRef",
): Result<ClosureEvidenceRef> {
  const objResult = validateObjectKeys(value, label, ["operationId", "reference"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["reference"])) {
    return errFrom("INVALID_INPUT", `${label}.reference must be a non-empty ID`);
  }

  return ok({
    operationId: record["operationId"],
    reference: record["reference"],
  });
}

export function validateWorldGate(value: unknown, label = "worldGate"): Result<WorldGate> {
  const objResult = validateObjectKeys(value, label, [
    "status",
    "unresolvedOperationIds",
    "closureEvidence",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isWorldGateStatus(record["status"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.status must be "AVAILABLE", "BUSY", or "QUARANTINED"`,
    );
  }
  const status = record["status"];

  const unresolved = validateUniqueIdList(
    record["unresolvedOperationIds"],
    `${label}.unresolvedOperationIds`,
  );
  if (!unresolved.ok) {
    return unresolved;
  }

  const rawEvidence = record["closureEvidence"];
  if (!Array.isArray(rawEvidence)) {
    return errFrom("INVALID_INPUT", `${label}.closureEvidence must be an array`);
  }
  const closureEvidence: ClosureEvidenceRef[] = [];
  const seenEvidence = new Set<string>();
  for (let i = 0; i < rawEvidence.length; i += 1) {
    const refResult = validateClosureEvidenceRef(rawEvidence[i], `${label}.closureEvidence[${i}]`);
    if (!refResult.ok) {
      return refResult;
    }
    if (seenEvidence.has(refResult.value.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.closureEvidence duplicates operationId "${refResult.value.operationId}"`,
      );
    }
    seenEvidence.add(refResult.value.operationId);
    closureEvidence.push(refResult.value);
  }

  if (status === "QUARANTINED" && unresolved.value.length === 0) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.unresolvedOperationIds must be non-empty when status is "QUARANTINED"`,
    );
  }
  if (status !== "QUARANTINED" && unresolved.value.length > 0) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.status must be "QUARANTINED" when unresolvedOperationIds is non-empty`,
    );
  }

  return ok({
    status,
    unresolvedOperationIds: unresolved.value,
    closureEvidence,
  });
}

export function isWorldGate(value: unknown): value is WorldGate {
  return validateWorldGate(value).ok;
}

export function validateTaskReceipt(value: unknown, label = "taskReceipt"): Result<TaskReceipt> {
  const objResult = validateObjectKeys(value, label, ["taskId", "phase"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  if (record["phase"] !== "CREATED") {
    return errFrom("INVALID_INPUT", `${label}.phase must be "CREATED"`);
  }

  return ok({
    taskId: record["taskId"],
    phase: "CREATED",
  });
}

export function isTaskReceipt(value: unknown): value is TaskReceipt {
  return validateTaskReceipt(value).ok;
}

export function validateTaskProgress(value: unknown, label = "progress"): Result<TaskProgress> {
  const objResult = validateObjectKeys(value, label, ["planned", "confirmedApplied", "unknown"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonNegativeSafeInteger(record["planned"])) {
    return errFrom("INVALID_INPUT", `${label}.planned must be a non-negative finite integer`);
  }
  if (!isNonNegativeSafeInteger(record["confirmedApplied"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.confirmedApplied must be a non-negative finite integer`,
    );
  }
  if (!isNonNegativeSafeInteger(record["unknown"])) {
    return errFrom("INVALID_INPUT", `${label}.unknown must be a non-negative finite integer`);
  }

  if (record["confirmedApplied"] + record["unknown"] > record["planned"]) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.confirmedApplied + ${label}.unknown cannot exceed ${label}.planned`,
    );
  }

  return ok({
    planned: record["planned"],
    confirmedApplied: record["confirmedApplied"],
    unknown: record["unknown"],
  });
}

const PHASES_REQUIRING_EXECUTION_ID: ReadonlySet<TaskPhase> = new Set([
  "REVALIDATING",
  "EXECUTING",
  "EVALUATING",
  "COMPLETED",
]);

export function validateTaskView(value: unknown, label = "taskView"): Result<TaskView> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["taskId", "phase", "revision", "progress", "worldGate"],
    [
      "executionId",
      "planHash",
      "plan",
      "latestError",
      "recoveryExcluded",
      "result",
      "reconciliation",
    ],
  );
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  const taskId = record["taskId"];

  if (!isTaskPhase(record["phase"])) {
    return errFrom("INVALID_INPUT", `${label}.phase must be a valid TaskPhase`);
  }
  const phase = record["phase"];

  const revisionResult = validateRevision(record["revision"], `${label}.revision`);
  if (!revisionResult.ok) return revisionResult;

  const progressResult = validateTaskProgress(record["progress"], `${label}.progress`);
  if (!progressResult.ok) return progressResult;

  const worldGateResult = validateWorldGate(record["worldGate"], `${label}.worldGate`);
  if (!worldGateResult.ok) return worldGateResult;

  let executionId: string | undefined;
  if (hasOwn(record, "executionId")) {
    if (!isNonEmptyId(record["executionId"])) {
      return errFrom("INVALID_INPUT", `${label}.executionId must be a non-empty ID`);
    }
    executionId = record["executionId"];
  }

  if (PHASES_REQUIRING_EXECUTION_ID.has(phase) && executionId === undefined) {
    return errFrom("INVALID_INPUT", `${label}.executionId is required when phase is "${phase}"`);
  }

  if (phase === "COMPLETED" && progressResult.value.unknown > 0) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.progress.unknown must be 0 when phase is "COMPLETED"`,
    );
  }

  let planHash: string | undefined;
  if (hasOwn(record, "planHash")) {
    if (!isNonEmptyId(record["planHash"])) {
      return errFrom("INVALID_INPUT", `${label}.planHash must be a non-empty string`);
    }
    planHash = record["planHash"];
  }

  let plan: BuildPlan | undefined;
  if (hasOwn(record, "plan")) {
    const planResult = validateBuildPlan(record["plan"], `${label}.plan`);
    if (!planResult.ok) return planResult;
    plan = planResult.value;

    if (plan.taskId !== taskId) {
      return errFrom("INVALID_INPUT", `${label}.plan.taskId must match ${label}.taskId`);
    }
    if (planHash !== undefined && plan.hash !== planHash) {
      return errFrom("INVALID_INPUT", `${label}.planHash must match ${label}.plan.hash`);
    }
    if (progressResult.value.planned !== plan.operations.length) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.progress.planned must match ${label}.plan.operations.length`,
      );
    }
  }

  let latestError: TaskError | undefined;
  if (hasOwn(record, "latestError")) {
    const errResult = validateTaskError(record["latestError"], `${label}.latestError`);
    if (!errResult.ok) return errResult;
    latestError = errResult.value;
  }

  let recoveryExcluded: readonly RecoveryExclusion[] | undefined;
  if (hasOwn(record, "recoveryExcluded")) {
    const recResult = validateRecoveryExclusionList(
      record["recoveryExcluded"],
      `${label}.recoveryExcluded`,
    );
    if (!recResult.ok) return recResult;
    recoveryExcluded = recResult.value;
  }

  let resultSummary: ExecutionSummary | undefined;
  if (hasOwn(record, "result")) {
    const summaryResult = validateExecutionSummary(record["result"], `${label}.result`);
    if (!summaryResult.ok) return summaryResult;
    resultSummary = summaryResult.value;

    if (resultSummary.taskId !== taskId) {
      return errFrom("INVALID_INPUT", `${label}.result.taskId must match ${label}.taskId`);
    }
    if (
      executionId !== undefined &&
      resultSummary.executionId !== undefined &&
      resultSummary.executionId !== executionId
    ) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.result.executionId must match ${label}.executionId`,
      );
    }
    if (isExecutionSummaryStatus(phase) && resultSummary.status !== phase) {
      return errFrom("INVALID_INPUT", `${label}.result.status must match ${label}.phase`);
    }
  }

  let reconciliation: Reconciliation | undefined;
  if (hasOwn(record, "reconciliation")) {
    const reconResult = validateReconciliation(record["reconciliation"], `${label}.reconciliation`);
    if (!reconResult.ok) return reconResult;
    reconciliation = reconResult.value;
  }

  return ok({
    taskId,
    phase,
    revision: revisionResult.value,
    progress: progressResult.value,
    worldGate: worldGateResult.value,
    ...(executionId !== undefined ? { executionId } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(latestError !== undefined ? { latestError } : {}),
    ...(recoveryExcluded !== undefined ? { recoveryExcluded } : {}),
    ...(resultSummary !== undefined ? { result: resultSummary } : {}),
    ...(reconciliation !== undefined ? { reconciliation } : {}),
  });
}

export function isTaskView(value: unknown): value is TaskView {
  return validateTaskView(value).ok;
}
