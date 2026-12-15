import {
  isPlanKind,
  validateBuildPlan,
  validateSnapshot,
  validateTaskRequest,
  type BuildPlan,
  type PlanKind,
  type Snapshot,
  type TaskRequest,
} from "./contracts.js";
import { errFrom, isErrorCode, ok, type ErrorCode, type Result } from "./errors.js";
import { validateVec3, type Vec3 } from "./geometry.js";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  hasOwn,
  isNonEmptyId,
  isPlainObject,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  validateBlockId,
  validateObjectKeys,
  type BlockId,
  type JournalEventSchemaVersion,
} from "./primitives.js";
import {
  canTransitionTaskPhase,
  isNonTerminalTaskPhase,
  isTaskPhase,
  validateApproval,
  validateExecutionSummary,
  validateReconciliation,
  validateRevision,
  validateTaskError,
  type Approval,
  type ExecutionSummary,
  type NonTerminalTaskPhase,
  type Reconciliation,
  type TaskError,
  type TaskPhase,
} from "./task.js";
import {
  validateClosedWrite,
  validateVerifiedObservation,
  type ClosedWrite,
  type VerifiedObservation,
} from "./world-port.js";

export const JOURNAL_EVENT_KINDS = [
  "TASK",
  "PLAN",
  "APPROVAL",
  "EXECUTION_STARTED",
  "WRITE_INTENT",
  "WRITE_RESULT",
  "SUMMARY",
  "RECONCILIATION",
  "CLOSURE_VERIFIED",
  "WORLD_GATE",
] as const;

export type JournalEventKind = (typeof JOURNAL_EVENT_KINDS)[number];

export const APPENDABLE_JOURNAL_EVENT_KINDS = [
  "TASK",
  "PLAN",
  "APPROVAL",
  "WRITE_INTENT",
  "WRITE_RESULT",
  "SUMMARY",
  "RECONCILIATION",
] as const;

export type AppendableJournalEventKind = (typeof APPENDABLE_JOURNAL_EVENT_KINDS)[number];

const JOURNAL_EVENT_KIND_SET: ReadonlySet<string> = new Set(JOURNAL_EVENT_KINDS);
const APPENDABLE_JOURNAL_EVENT_KIND_SET: ReadonlySet<string> = new Set(
  APPENDABLE_JOURNAL_EVENT_KINDS,
);

export type TaskRegisteredPayload = Readonly<{
  eventType: "REGISTERED";
  phase: "CREATED";
  kind: PlanKind;
  worldId: string;
  principalId: string;
  requestId: string;
  inputDigest: string;
  sourceTaskId?: string;
}>;

export type AppendableTaskPhase = Exclude<TaskPhase, "CREATED" | "REVALIDATING">;

export type TaskPhaseChangedPayload = Readonly<{
  eventType: "PHASE_CHANGED";
  fromPhase: NonTerminalTaskPhase;
  toPhase: AppendableTaskPhase;
  reason?: ErrorCode;
  error?: TaskError;
}>;

export type TaskJournalPayload = TaskRegisteredPayload | TaskPhaseChangedPayload;

export type PlanJournalPayload = Readonly<{
  plan: BuildPlan;
  snapshot?: Snapshot;
}>;

export type ApprovalJournalPayload = Readonly<{
  approvalId: string;
  approval: Approval;
}>;

export type ExecutionStartedJournalPayload = Readonly<{
  executionId: string;
  approvalId: string;
  principalId: string;
  planHash: string;
  policyVersion: string;
  startedAt: string;
  phase: "REVALIDATING";
}>;

export type WriteIntentJournalPayload = Readonly<{
  worldId: string;
  executionId: string;
  operationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  planHash: string;
  sourceOperationId?: string;
}>;

export type WriteResultJournalPayload =
  | Readonly<{
      executionId: string;
      operationId: string;
      outcome: "APPLIED";
      ownershipEvidence?: string;
    }>
  | Readonly<{
      executionId: string;
      operationId: string;
      outcome: "NOT_APPLIED";
      reason?: ErrorCode;
    }>
  | Readonly<{
      executionId: string;
      operationId: string;
      outcome: "NOT_ISSUED";
      reason: ErrorCode;
    }>
  | Readonly<{
      executionId: string;
      operationId: string;
      outcome: "UNKNOWN";
      reason: ErrorCode;
    }>;

export type SummaryJournalPayload = Readonly<{
  summary: ExecutionSummary;
}>;

export type ReconciliationJournalPayload = Readonly<{
  reconciliation: Reconciliation;
}>;

export type ClosureVerifiedJournalPayload = Readonly<{
  worldId: string;
  operationId: string;
  closureCommitSeq: number;
  closed: ClosedWrite;
}>;

export type WorldGateJournalPayload =
  | Readonly<{
      action: "QUARANTINED";
      worldId: string;
      operationId: string;
      reason: ErrorCode;
    }>
  | Readonly<{
      action: "RELEASED";
      worldId: string;
      closed: readonly ClosedWrite[];
      observations: readonly VerifiedObservation[];
    }>;

type JournalEventBase<K extends JournalEventKind, P> = Readonly<{
  schemaVersion: JournalEventSchemaVersion;
  eventId: string;
  taskId: string;
  sequence: number;
  at: string;
  kind: K;
  payload: P;
}>;

type JournalAppendBase<K extends AppendableJournalEventKind, P> = Readonly<{
  schemaVersion: JournalEventSchemaVersion;
  eventId: string;
  at: string;
  kind: K;
  payload: P;
}>;

export type JournalEvent =
  | JournalEventBase<"TASK", TaskJournalPayload>
  | JournalEventBase<"PLAN", PlanJournalPayload>
  | JournalEventBase<"APPROVAL", ApprovalJournalPayload>
  | JournalEventBase<"EXECUTION_STARTED", ExecutionStartedJournalPayload>
  | JournalEventBase<"WRITE_INTENT", WriteIntentJournalPayload>
  | JournalEventBase<"WRITE_RESULT", WriteResultJournalPayload>
  | JournalEventBase<"SUMMARY", SummaryJournalPayload>
  | JournalEventBase<"RECONCILIATION", ReconciliationJournalPayload>
  | JournalEventBase<"CLOSURE_VERIFIED", ClosureVerifiedJournalPayload>
  | JournalEventBase<"WORLD_GATE", WorldGateJournalPayload>;

export type JournalAppend =
  | JournalAppendBase<"TASK", TaskPhaseChangedPayload>
  | JournalAppendBase<"PLAN", PlanJournalPayload>
  | JournalAppendBase<"APPROVAL", ApprovalJournalPayload>
  | JournalAppendBase<"WRITE_INTENT", WriteIntentJournalPayload>
  | JournalAppendBase<"WRITE_RESULT", WriteResultJournalPayload>
  | JournalAppendBase<"SUMMARY", SummaryJournalPayload>
  | JournalAppendBase<"RECONCILIATION", ReconciliationJournalPayload>;

export type TaskRegistration =
  | Readonly<{ kind: "BUILD"; request: TaskRequest }>
  | Readonly<{ kind: "RECOVERY"; sourceTaskId: string }>;

export type RegisterTaskResult = Readonly<{ taskId: string; revision: number }>;
export type AppendEventResult = Readonly<{ revision: number; sequence: number }>;

export type StartExecutionInput = Readonly<{
  taskId: string;
  approvalId: string;
  principalId: string;
  expectedRevision: number;
}>;

export type StartExecutionResult = Readonly<{ executionId: string; revision: number }>;

export type QuarantinedWriteRef = Readonly<{ taskId: string; operationId: string }>;

export type RecordClosureVerifiedInput = Readonly<{
  worldId: string;
  closed: ClosedWrite;
}>;

export type RecordClosureVerifiedResult = Readonly<{
  closureCommitSeq: number;
  taskId: string;
  operationId: string;
  revision: number;
  sequence: number;
}>;

export type ReleaseQuarantineInput = Readonly<{
  worldId: string;
  closed: readonly ClosedWrite[];
  observations: readonly VerifiedObservation[];
}>;

export type ReleaseQuarantineResult = Readonly<{ released: true }>;

export interface JournalPort {
  register(
    input: TaskRegistration,
    principalId: string,
    requestId: string,
  ): Promise<Result<RegisterTaskResult>>;
  append(
    taskId: string,
    expectedRevision: number,
    event: JournalAppend,
  ): Promise<Result<AppendEventResult>>;
  startExecution(input: StartExecutionInput): Promise<Result<StartExecutionResult>>;
  getCommitSeq(worldId: string): Promise<Result<number>>;
  recordClosureVerified(
    input: RecordClosureVerifiedInput,
  ): Promise<Result<RecordClosureVerifiedResult>>;
  listUnfinished(worldId: string): Promise<Result<readonly string[]>>;
  listQuarantined(worldId: string): Promise<Result<readonly QuarantinedWriteRef[]>>;
  releaseQuarantine(input: ReleaseQuarantineInput): Promise<Result<ReleaseQuarantineResult>>;
  read(taskId: string): Promise<Result<readonly JournalEvent[]>>;
}

export function isJournalEventKind(value: unknown): value is JournalEventKind {
  return typeof value === "string" && JOURNAL_EVENT_KIND_SET.has(value);
}

export function isAppendableJournalEventKind(value: unknown): value is AppendableJournalEventKind {
  return typeof value === "string" && APPENDABLE_JOURNAL_EVENT_KIND_SET.has(value);
}

export function validateTaskRegistration(
  value: unknown,
  label = "taskRegistration",
): Result<TaskRegistration> {
  const kindCheck = validateObjectKeys(value, label, ["kind"], ["request", "sourceTaskId"]);
  if (!kindCheck.ok) {
    return kindCheck;
  }
  const record = kindCheck.value;

  if (record["kind"] === "BUILD") {
    const buildObj = validateObjectKeys(value, label, ["kind", "request"]);
    if (!buildObj.ok) return buildObj;
    const reqResult = validateTaskRequest(buildObj.value["request"], `${label}.request`);
    if (!reqResult.ok) return reqResult;
    return ok({ kind: "BUILD", request: reqResult.value });
  }

  if (record["kind"] === "RECOVERY") {
    const recObj = validateObjectKeys(value, label, ["kind", "sourceTaskId"]);
    if (!recObj.ok) return recObj;
    if (!isNonEmptyId(recObj.value["sourceTaskId"])) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must be a non-empty ID`);
    }
    return ok({ kind: "RECOVERY", sourceTaskId: recObj.value["sourceTaskId"] });
  }

  return errFrom("INVALID_INPUT", `${label}.kind must be "BUILD" or "RECOVERY"`);
}

export function isTaskRegistration(value: unknown): value is TaskRegistration {
  return validateTaskRegistration(value).ok;
}

export function validateStartExecutionInput(
  value: unknown,
  label = "startExecutionInput",
): Result<StartExecutionInput> {
  const objResult = validateObjectKeys(value, label, [
    "taskId",
    "approvalId",
    "principalId",
    "expectedRevision",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["approvalId"])) {
    return errFrom("INVALID_INPUT", `${label}.approvalId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["principalId"])) {
    return errFrom("INVALID_INPUT", `${label}.principalId must be a non-empty ID`);
  }
  const revResult = validateRevision(record["expectedRevision"], `${label}.expectedRevision`);
  if (!revResult.ok) {
    return revResult;
  }

  return ok({
    taskId: record["taskId"],
    approvalId: record["approvalId"],
    principalId: record["principalId"],
    expectedRevision: revResult.value,
  });
}

export function isStartExecutionInput(value: unknown): value is StartExecutionInput {
  return validateStartExecutionInput(value).ok;
}

export function validateRecordClosureVerifiedInput(
  value: unknown,
  label = "recordClosureVerifiedInput",
): Result<RecordClosureVerifiedInput> {
  const objResult = validateObjectKeys(value, label, ["worldId", "closed"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const worldId = record["worldId"];
  const closedRes = validateClosedWrite(record["closed"], `${label}.closed`);
  if (!closedRes.ok) {
    return closedRes;
  }
  if (closedRes.value.worldId !== worldId) {
    return errFrom("INVALID_INPUT", `${label}.closed.worldId must match ${label}.worldId`);
  }
  return ok({ worldId, closed: closedRes.value });
}

export function isRecordClosureVerifiedInput(value: unknown): value is RecordClosureVerifiedInput {
  return validateRecordClosureVerifiedInput(value).ok;
}

export function validateReleaseQuarantineInput(
  value: unknown,
  label = "releaseQuarantineInput",
): Result<ReleaseQuarantineInput> {
  const objResult = validateObjectKeys(value, label, ["worldId", "closed", "observations"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const worldId = record["worldId"];

  const rawClosed = record["closed"];
  if (!Array.isArray(rawClosed) || rawClosed.length === 0) {
    return errFrom("INVALID_INPUT", `${label}.closed must be a non-empty array of ClosedWrite`);
  }
  const closed: ClosedWrite[] = [];
  const seenClosedIds = new Set<string>();
  for (let i = 0; i < rawClosed.length; i += 1) {
    const itemResult = validateClosedWrite(rawClosed[i], `${label}.closed[${i}]`);
    if (!itemResult.ok) return itemResult;
    if (itemResult.value.worldId !== worldId) {
      return errFrom("INVALID_INPUT", `${label}.closed[${i}].worldId must match ${label}.worldId`);
    }
    if (seenClosedIds.has(itemResult.value.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.closed contains duplicate operationId "${itemResult.value.operationId}"`,
      );
    }
    seenClosedIds.add(itemResult.value.operationId);
    closed.push(itemResult.value);
  }

  const rawObservations = record["observations"];
  if (!Array.isArray(rawObservations) || rawObservations.length === 0) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.observations must be a non-empty array of VerifiedObservation`,
    );
  }
  const observations: VerifiedObservation[] = [];
  for (let i = 0; i < rawObservations.length; i += 1) {
    const obsResult = validateVerifiedObservation(
      rawObservations[i],
      `${label}.observations[${i}]`,
    );
    if (!obsResult.ok) return obsResult;
    if (obsResult.value.snapshot.worldId !== worldId) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.observations[${i}].snapshot.worldId must match ${label}.worldId`,
      );
    }
    observations.push(obsResult.value);
  }

  return ok({ worldId, closed, observations });
}

export function isReleaseQuarantineInput(value: unknown): value is ReleaseQuarantineInput {
  return validateReleaseQuarantineInput(value).ok;
}

function validateTaskRegisteredPayload(
  value: unknown,
  taskId: string,
  label: string,
): Result<TaskRegisteredPayload> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["eventType", "phase", "kind", "worldId", "principalId", "requestId", "inputDigest"],
    ["sourceTaskId"],
  );
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (record["eventType"] !== "REGISTERED") {
    return errFrom("INVALID_INPUT", `${label}.eventType must be "REGISTERED"`);
  }
  if (record["phase"] !== "CREATED") {
    return errFrom("INVALID_INPUT", `${label}.phase must be "CREATED"`);
  }
  if (!isPlanKind(record["kind"])) {
    return errFrom("INVALID_INPUT", `${label}.kind must be "BUILD" or "RECOVERY"`);
  }
  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["principalId"])) {
    return errFrom("INVALID_INPUT", `${label}.principalId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["requestId"])) {
    return errFrom("INVALID_INPUT", `${label}.requestId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["inputDigest"])) {
    return errFrom("INVALID_INPUT", `${label}.inputDigest must be a non-empty string`);
  }

  let sourceTaskId: string | undefined;
  if (hasOwn(record, "sourceTaskId")) {
    if (!isNonEmptyId(record["sourceTaskId"])) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must be a non-empty ID`);
    }
    if (record["sourceTaskId"] === taskId) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must differ from taskId`);
    }
    sourceTaskId = record["sourceTaskId"];
  }

  if (record["kind"] === "RECOVERY" && sourceTaskId === undefined) {
    return errFrom("INVALID_INPUT", `${label}.sourceTaskId is required for RECOVERY registration`);
  }

  return ok({
    eventType: "REGISTERED",
    phase: "CREATED",
    kind: record["kind"],
    worldId: record["worldId"],
    principalId: record["principalId"],
    requestId: record["requestId"],
    inputDigest: record["inputDigest"],
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
  });
}

function validateTaskPhaseChangedPayload(
  value: unknown,
  label: string,
): Result<TaskPhaseChangedPayload> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["eventType", "fromPhase", "toPhase"],
    ["reason", "error"],
  );
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (record["eventType"] !== "PHASE_CHANGED") {
    return errFrom("INVALID_INPUT", `${label}.eventType must be "PHASE_CHANGED"`);
  }
  if (!isNonTerminalTaskPhase(record["fromPhase"])) {
    return errFrom("INVALID_INPUT", `${label}.fromPhase must be a non-terminal TaskPhase`);
  }
  if (!isTaskPhase(record["toPhase"])) {
    return errFrom("INVALID_INPUT", `${label}.toPhase must be a valid TaskPhase`);
  }
  if (record["toPhase"] === "CREATED") {
    return errFrom("INVALID_INPUT", `${label}.toPhase cannot transition to "CREATED"`);
  }
  if (record["toPhase"] === "REVALIDATING") {
    return errFrom(
      "INVALID_INPUT",
      `${label}.toPhase cannot transition to "REVALIDATING" via TASK event; use startExecution`,
    );
  }
  if (!canTransitionTaskPhase(record["fromPhase"], record["toPhase"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label} transition "${record["fromPhase"]}" -> "${record["toPhase"]}" is not allowed`,
    );
  }

  let reason: ErrorCode | undefined;
  if (hasOwn(record, "reason")) {
    if (!isErrorCode(record["reason"])) {
      return errFrom("INVALID_INPUT", `${label}.reason must be a valid ErrorCode`);
    }
    reason = record["reason"];
  }

  let error: TaskError | undefined;
  if (hasOwn(record, "error")) {
    const errResult = validateTaskError(record["error"], `${label}.error`);
    if (!errResult.ok) return errResult;
    error = errResult.value;
  }

  return ok({
    eventType: "PHASE_CHANGED",
    fromPhase: record["fromPhase"],
    toPhase: record["toPhase"],
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

function validatePlanPayload(
  value: unknown,
  taskId: string | undefined,
  label: string,
): Result<PlanJournalPayload> {
  const objResult = validateObjectKeys(value, label, ["plan"], ["snapshot"]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  const planResult = validateBuildPlan(record["plan"], `${label}.plan`);
  if (!planResult.ok) return planResult;
  const plan = planResult.value;

  if (taskId !== undefined && plan.taskId !== taskId) {
    return errFrom("INVALID_INPUT", `${label}.plan.taskId must match event.taskId`);
  }

  if (hasOwn(record, "snapshot")) {
    const snapResult = validateSnapshot(record["snapshot"], `${label}.snapshot`);
    if (!snapResult.ok) return snapResult;
    if (snapResult.value.hash !== plan.snapshotHash) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.snapshot.hash must match ${label}.plan.snapshotHash`,
      );
    }
    if (snapResult.value.worldId !== plan.worldId) {
      return errFrom("INVALID_INPUT", `${label}.snapshot.worldId must match ${label}.plan.worldId`);
    }
    return ok({ plan, snapshot: snapResult.value });
  }

  return ok({ plan });
}

function validateApprovalPayload(
  value: unknown,
  taskId: string | undefined,
  label: string,
): Result<ApprovalJournalPayload> {
  const objResult = validateObjectKeys(value, label, ["approvalId", "approval"]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (!isNonEmptyId(record["approvalId"])) {
    return errFrom("INVALID_INPUT", `${label}.approvalId must be a non-empty ID`);
  }
  const approvalResult = validateApproval(record["approval"], `${label}.approval`);
  if (!approvalResult.ok) return approvalResult;

  if (taskId !== undefined && approvalResult.value.taskId !== taskId) {
    return errFrom("INVALID_INPUT", `${label}.approval.taskId must match event.taskId`);
  }

  return ok({
    approvalId: record["approvalId"],
    approval: approvalResult.value,
  });
}

function validateExecutionStartedPayload(
  value: unknown,
  label: string,
): Result<ExecutionStartedJournalPayload> {
  const objResult = validateObjectKeys(value, label, [
    "executionId",
    "approvalId",
    "principalId",
    "planHash",
    "policyVersion",
    "startedAt",
    "phase",
  ]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (!isNonEmptyId(record["executionId"])) {
    return errFrom("INVALID_INPUT", `${label}.executionId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["approvalId"])) {
    return errFrom("INVALID_INPUT", `${label}.approvalId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["principalId"])) {
    return errFrom("INVALID_INPUT", `${label}.principalId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a non-empty string`);
  }
  if (!isNonEmptyId(record["policyVersion"])) {
    return errFrom("INVALID_INPUT", `${label}.policyVersion must be a non-empty ID`);
  }
  if (!isUtcIsoTimestamp(record["startedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.startedAt must be a valid UTC ISO 8601 timestamp`);
  }
  if (record["phase"] !== "REVALIDATING") {
    return errFrom("INVALID_INPUT", `${label}.phase must be "REVALIDATING"`);
  }

  return ok({
    executionId: record["executionId"],
    approvalId: record["approvalId"],
    principalId: record["principalId"],
    planHash: record["planHash"],
    policyVersion: record["policyVersion"],
    startedAt: record["startedAt"],
    phase: "REVALIDATING",
  });
}

function validateWriteIntentPayload(
  value: unknown,
  label: string,
): Result<WriteIntentJournalPayload> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["worldId", "executionId", "operationId", "position", "before", "after", "planHash"],
    ["sourceOperationId"],
  );
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["executionId"])) {
    return errFrom("INVALID_INPUT", `${label}.executionId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  const posResult = validateVec3(record["position"], `${label}.position`);
  if (!posResult.ok) return posResult;
  const beforeResult = validateBlockId(record["before"], `${label}.before`);
  if (!beforeResult.ok) return beforeResult;
  const afterResult = validateBlockId(record["after"], `${label}.after`);
  if (!afterResult.ok) return afterResult;
  if (beforeResult.value === afterResult.value) {
    return errFrom("INVALID_INPUT", `${label}.before and ${label}.after must differ`);
  }
  if (!isNonEmptyId(record["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a non-empty string`);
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
      worldId: record["worldId"],
      executionId: record["executionId"],
      operationId: record["operationId"],
      position: posResult.value,
      before: beforeResult.value,
      after: afterResult.value,
      planHash: record["planHash"],
      sourceOperationId: record["sourceOperationId"],
    });
  }

  return ok({
    worldId: record["worldId"],
    executionId: record["executionId"],
    operationId: record["operationId"],
    position: posResult.value,
    before: beforeResult.value,
    after: afterResult.value,
    planHash: record["planHash"],
  });
}

function validateWriteResultPayload(
  value: unknown,
  label: string,
): Result<WriteResultJournalPayload> {
  const objResult = validateObjectKeys(
    value,
    label,
    ["executionId", "operationId", "outcome"],
    ["ownershipEvidence", "reason"],
  );
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (!isNonEmptyId(record["executionId"])) {
    return errFrom("INVALID_INPUT", `${label}.executionId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  const executionId = record["executionId"];
  const operationId = record["operationId"];
  const outcome = record["outcome"];

  if (outcome === "APPLIED") {
    if (hasOwn(record, "reason")) {
      return errFrom("INVALID_INPUT", `${label}.reason is forbidden when outcome is "APPLIED"`);
    }
    if (hasOwn(record, "ownershipEvidence")) {
      if (!isNonEmptyId(record["ownershipEvidence"])) {
        return errFrom("INVALID_INPUT", `${label}.ownershipEvidence must be a non-empty ID`);
      }
      return ok({
        executionId,
        operationId,
        outcome: "APPLIED",
        ownershipEvidence: record["ownershipEvidence"],
      });
    }
    return ok({ executionId, operationId, outcome: "APPLIED" });
  }

  if (outcome === "NOT_APPLIED") {
    if (hasOwn(record, "ownershipEvidence")) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.ownershipEvidence is forbidden when outcome is "NOT_APPLIED"`,
      );
    }
    if (hasOwn(record, "reason")) {
      if (!isErrorCode(record["reason"])) {
        return errFrom("INVALID_INPUT", `${label}.reason must be a valid ErrorCode`);
      }
      return ok({ executionId, operationId, outcome: "NOT_APPLIED", reason: record["reason"] });
    }
    return ok({ executionId, operationId, outcome: "NOT_APPLIED" });
  }

  if (outcome === "NOT_ISSUED" || outcome === "UNKNOWN") {
    if (hasOwn(record, "ownershipEvidence")) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.ownershipEvidence is forbidden when outcome is "${outcome}"`,
      );
    }
    if (!hasOwn(record, "reason") || !isErrorCode(record["reason"])) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.reason is required and must be a valid ErrorCode when outcome is "${outcome}"`,
      );
    }
    const reason = record["reason"];
    if (outcome === "NOT_ISSUED") {
      return ok({ executionId, operationId, outcome: "NOT_ISSUED", reason });
    }
    return ok({ executionId, operationId, outcome: "UNKNOWN", reason });
  }

  return errFrom(
    "INVALID_INPUT",
    `${label}.outcome must be "APPLIED", "NOT_APPLIED", "NOT_ISSUED", or "UNKNOWN"`,
  );
}

function validateSummaryPayload(
  value: unknown,
  taskId: string | undefined,
  label: string,
): Result<SummaryJournalPayload> {
  const objResult = validateObjectKeys(value, label, ["summary"]);
  if (!objResult.ok) return objResult;
  const summaryResult = validateExecutionSummary(objResult.value["summary"], `${label}.summary`);
  if (!summaryResult.ok) return summaryResult;
  if (taskId !== undefined && summaryResult.value.taskId !== taskId) {
    return errFrom("INVALID_INPUT", `${label}.summary.taskId must match event.taskId`);
  }
  return ok({ summary: summaryResult.value });
}

function validateReconciliationPayload(
  value: unknown,
  label: string,
): Result<ReconciliationJournalPayload> {
  const objResult = validateObjectKeys(value, label, ["reconciliation"]);
  if (!objResult.ok) return objResult;
  const reconResult = validateReconciliation(
    objResult.value["reconciliation"],
    `${label}.reconciliation`,
  );
  if (!reconResult.ok) return reconResult;
  return ok({ reconciliation: reconResult.value });
}

function validateClosureVerifiedPayload(
  value: unknown,
  label: string,
): Result<ClosureVerifiedJournalPayload> {
  const objResult = validateObjectKeys(value, label, [
    "worldId",
    "operationId",
    "closureCommitSeq",
    "closed",
  ]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["operationId"])) {
    return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
  }
  if (!isPositiveSafeInteger(record["closureCommitSeq"])) {
    return errFrom("INVALID_INPUT", `${label}.closureCommitSeq must be a positive safe integer`);
  }
  const closedRes = validateClosedWrite(record["closed"], `${label}.closed`);
  if (!closedRes.ok) return closedRes;

  if (closedRes.value.worldId !== record["worldId"]) {
    return errFrom("INVALID_INPUT", `${label}.closed.worldId must match ${label}.worldId`);
  }
  if (closedRes.value.operationId !== record["operationId"]) {
    return errFrom("INVALID_INPUT", `${label}.closed.operationId must match ${label}.operationId`);
  }

  return ok({
    worldId: record["worldId"],
    operationId: record["operationId"],
    closureCommitSeq: record["closureCommitSeq"],
    closed: closedRes.value,
  });
}

function validateWorldGatePayload(value: unknown, label: string): Result<WorldGateJournalPayload> {
  const probe = validateObjectKeys(
    value,
    label,
    ["action", "worldId"],
    ["operationId", "reason", "closed", "observations"],
  );
  if (!probe.ok) return probe;
  const record = probe.value;

  if (record["action"] === "QUARANTINED") {
    const qObj = validateObjectKeys(value, label, ["action", "worldId", "operationId", "reason"]);
    if (!qObj.ok) return qObj;
    if (!isNonEmptyId(qObj.value["worldId"])) {
      return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
    }
    if (!isNonEmptyId(qObj.value["operationId"])) {
      return errFrom("INVALID_INPUT", `${label}.operationId must be a non-empty ID`);
    }
    if (!isErrorCode(qObj.value["reason"])) {
      return errFrom("INVALID_INPUT", `${label}.reason must be a valid ErrorCode`);
    }
    return ok({
      action: "QUARANTINED",
      worldId: qObj.value["worldId"],
      operationId: qObj.value["operationId"],
      reason: qObj.value["reason"],
    });
  }

  if (record["action"] === "RELEASED") {
    const rObj = validateObjectKeys(value, label, ["action", "worldId", "closed", "observations"]);
    if (!rObj.ok) return rObj;
    const releaseInputResult = validateReleaseQuarantineInput(
      {
        worldId: rObj.value["worldId"],
        closed: rObj.value["closed"],
        observations: rObj.value["observations"],
      },
      label,
    );
    if (!releaseInputResult.ok) return releaseInputResult;
    return ok({
      action: "RELEASED",
      worldId: releaseInputResult.value.worldId,
      closed: releaseInputResult.value.closed,
      observations: releaseInputResult.value.observations,
    });
  }

  return errFrom("INVALID_INPUT", `${label}.action must be "QUARANTINED" or "RELEASED"`);
}

export function validateJournalAppend(
  value: unknown,
  label = "journalAppend",
): Result<JournalAppend> {
  const objResult = validateObjectKeys(value, label, [
    "schemaVersion",
    "eventId",
    "at",
    "kind",
    "payload",
  ]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (record["schemaVersion"] !== JOURNAL_EVENT_SCHEMA_VERSION) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.schemaVersion must be "${JOURNAL_EVENT_SCHEMA_VERSION}"`,
    );
  }
  if (!isNonEmptyId(record["eventId"])) {
    return errFrom("INVALID_INPUT", `${label}.eventId must be a non-empty ID`);
  }
  if (!isUtcIsoTimestamp(record["at"])) {
    return errFrom("INVALID_INPUT", `${label}.at must be a valid UTC ISO 8601 timestamp`);
  }

  const kind = record["kind"];
  if (kind === "EXECUTION_STARTED" || kind === "WORLD_GATE" || kind === "CLOSURE_VERIFIED") {
    return errFrom(
      "INVALID_INPUT",
      `${label}.kind "${kind}" cannot be submitted via append; use dedicated atomic JournalPort method`,
    );
  }
  if (!isAppendableJournalEventKind(kind)) {
    return errFrom("INVALID_INPUT", `${label}.kind must be a valid appendable JournalEventKind`);
  }

  const eventId = record["eventId"];
  const at = record["at"];
  const payload = record["payload"];

  switch (kind) {
    case "TASK": {
      const p = validateTaskPhaseChangedPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "PLAN": {
      const p = validatePlanPayload(payload, undefined, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "APPROVAL": {
      const p = validateApprovalPayload(payload, undefined, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "WRITE_INTENT": {
      const p = validateWriteIntentPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "WRITE_RESULT": {
      const p = validateWriteResultPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "SUMMARY": {
      const p = validateSummaryPayload(payload, undefined, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
    case "RECONCILIATION": {
      const p = validateReconciliationPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        at,
        kind,
        payload: p.value,
      });
    }
  }
}

export function isJournalAppend(value: unknown): value is JournalAppend {
  return validateJournalAppend(value).ok;
}

export function validateJournalEvent(value: unknown, label = "journalEvent"): Result<JournalEvent> {
  const objResult = validateObjectKeys(value, label, [
    "schemaVersion",
    "eventId",
    "taskId",
    "sequence",
    "at",
    "kind",
    "payload",
  ]);
  if (!objResult.ok) return objResult;
  const record = objResult.value;

  if (record["schemaVersion"] !== JOURNAL_EVENT_SCHEMA_VERSION) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.schemaVersion must be "${JOURNAL_EVENT_SCHEMA_VERSION}"`,
    );
  }
  if (!isNonEmptyId(record["eventId"])) {
    return errFrom("INVALID_INPUT", `${label}.eventId must be a non-empty ID`);
  }
  if (!isNonEmptyId(record["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  if (!isPositiveSafeInteger(record["sequence"])) {
    return errFrom("INVALID_INPUT", `${label}.sequence must be a positive finite integer`);
  }
  if (!isUtcIsoTimestamp(record["at"])) {
    return errFrom("INVALID_INPUT", `${label}.at must be a valid UTC ISO 8601 timestamp`);
  }
  if (!isJournalEventKind(record["kind"])) {
    return errFrom("INVALID_INPUT", `${label}.kind must be a valid JournalEventKind`);
  }

  const eventId = record["eventId"];
  const taskId = record["taskId"];
  const sequence = record["sequence"];
  const at = record["at"];
  const kind = record["kind"];
  const payload = record["payload"];

  switch (kind) {
    case "TASK": {
      if (isPlainObject(payload) && payload["eventType"] === "REGISTERED") {
        const p = validateTaskRegisteredPayload(payload, taskId, `${label}.payload`);
        if (!p.ok) return p;
        return ok({
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId,
          taskId,
          sequence,
          at,
          kind,
          payload: p.value,
        });
      }
      const p = validateTaskPhaseChangedPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "PLAN": {
      const p = validatePlanPayload(payload, taskId, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "APPROVAL": {
      const p = validateApprovalPayload(payload, taskId, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "EXECUTION_STARTED": {
      const p = validateExecutionStartedPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "WRITE_INTENT": {
      const p = validateWriteIntentPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "WRITE_RESULT": {
      const p = validateWriteResultPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "SUMMARY": {
      const p = validateSummaryPayload(payload, taskId, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "RECONCILIATION": {
      const p = validateReconciliationPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "CLOSURE_VERIFIED": {
      const p = validateClosureVerifiedPayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
    case "WORLD_GATE": {
      const p = validateWorldGatePayload(payload, `${label}.payload`);
      if (!p.ok) return p;
      return ok({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence,
        at,
        kind,
        payload: p.value,
      });
    }
  }
}

export function isJournalEvent(value: unknown): value is JournalEvent {
  return validateJournalEvent(value).ok;
}
