import {
  canTransitionTaskPhase,
  computeSnapshotHash,
  doesApprovalMatchPlan,
  errFrom,
  isNonTerminalTaskPhase,
  isPositionInRegion,
  ok,
  positionKey,
  verifyBuildPlanIntegrity,
  type Approval,
  type BuildPlan,
  type ClosedWrite,
  type JournalAppend,
  type JournalEvent,
  type Operation,
  type PlanKind,
  type QuarantinedWriteRef,
  type Result,
  type TaskPhase,
  type Vec3,
  type VerifiedObservation,
} from "@voxelmind/shared";
import {
  computeAppendContentDigest,
  computeCanonicalSha256,
  computeEventContentDigestFromStored,
  type AppendCommitRecord,
  type ClosureVerifiedCommitRecord,
  type RegisterCommitRecord,
  type ReleaseQuarantineCommitRecord,
  type StartExecutionCommitRecord,
  type SupportedCommitRecord,
} from "./codec.js";
import { RECORD_TYPE_CODES } from "./framing.js";

export interface IndexedApproval {
  readonly approvalId: string;
  readonly approval: Approval;
  consumed: boolean;
}

export interface IndexedIntent {
  readonly worldId: string;
  readonly executionId: string;
  readonly operationId: string;
  readonly position: Vec3;
  hasResult: boolean;
}

export interface IndexedEventEntry {
  readonly digest: string;
  readonly revision: number;
  readonly sequence: number;
}

export interface IndexedTask {
  readonly taskId: string;
  readonly kind: PlanKind;
  readonly worldId: string;
  readonly principalId: string;
  readonly sourceTaskId?: string;
  phase: TaskPhase;
  revision: number;
  sequence: number;
  executionId?: string;
  plan?: BuildPlan;
  readonly approvals: Map<string, IndexedApproval>;
  readonly intents: Map<string, IndexedIntent>;
  readonly eventIdIndex: Map<string, IndexedEventEntry>;
  readonly events: JournalEvent[];
}

export interface IndexedRegistration {
  readonly taskId: string;
  readonly revision: number;
  readonly kind: PlanKind;
  readonly inputDigest: string;
}

export interface IndexedVerifiedClosure {
  readonly closureCommitSeq: number;
  readonly closed: ClosedWrite;
  readonly closedDigest: string;
  readonly revision: number;
  readonly sequence: number;
}

export interface IndexedQuarantineCause {
  readonly worldId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly position: Vec3;
  state: "MISSING_RESULT" | "UNKNOWN";
  verifiedClosure?: IndexedVerifiedClosure;
}

export interface WorldJournalIndex {
  readonly canonicalWorldId: string;
  commitSeq: number;
  readonly tasks: Map<string, IndexedTask>;
  readonly registrations: Map<string, IndexedRegistration>;
  readonly issuedWorldOperationIds: Set<string>;
  readonly quarantinedCauses: Map<string, IndexedQuarantineCause>;
}

export function createEmptyWorldIndex(canonicalWorldId: string): WorldJournalIndex {
  return {
    canonicalWorldId,
    commitSeq: 0,
    tasks: new Map(),
    registrations: new Map(),
    issuedWorldOperationIds: new Set(),
    quarantinedCauses: new Map(),
  };
}

export function makeRegistrationKey(principalId: string, requestId: string): string {
  return `${principalId}\u0000${requestId}`;
}

export function hasUnfinishedTasks(index: WorldJournalIndex): boolean {
  for (const task of index.tasks.values()) {
    if (isNonTerminalTaskPhase(task.phase)) {
      return true;
    }
  }
  return false;
}

export function listUnfinishedTaskIds(index: WorldJournalIndex): readonly string[] {
  const result: string[] = [];
  for (const task of index.tasks.values()) {
    if (isNonTerminalTaskPhase(task.phase)) {
      result.push(task.taskId);
    }
  }
  return result;
}

export function hasQuarantinedCauses(index: WorldJournalIndex): boolean {
  return index.quarantinedCauses.size > 0;
}

export function listQuarantinedRefs(index: WorldJournalIndex): readonly QuarantinedWriteRef[] {
  const refs: QuarantinedWriteRef[] = [];
  for (const cause of index.quarantinedCauses.values()) {
    refs.push({ taskId: cause.taskId, operationId: cause.operationId });
  }
  return refs;
}

export function observationCoversPosition(obs: VerifiedObservation, position: Vec3): boolean {
  if (!isPositionInRegion(position, obs.snapshot.region)) {
    return false;
  }
  const targetKey = positionKey(position);
  return obs.snapshot.cells.some((cell) => positionKey(cell.position) === targetKey);
}

function sameVec3(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function findMatchingPlanOperation(
  plan: BuildPlan,
  operationId: string,
  position: Vec3,
  before: string,
  after: string,
  sourceOperationId: string | undefined,
): Operation | undefined {
  for (const op of plan.operations) {
    if (
      op.operationId === operationId &&
      sameVec3(op.position, position) &&
      op.before === before &&
      op.after === after &&
      op.sourceOperationId === sourceOperationId
    ) {
      return op;
    }
  }
  return undefined;
}

export function validateAppendAgainstIndex(
  index: WorldJournalIndex,
  task: IndexedTask,
  event: JournalAppend,
  options?: Readonly<{ isReplay?: boolean }>,
): Result<true> {
  const isReplay = options?.isReplay === true;

  switch (event.kind) {
    case "TASK": {
      if (event.payload.fromPhase !== task.phase) {
        return errFrom(
          "INVALID_INPUT",
          `TASK transition fromPhase "${event.payload.fromPhase}" does not match current phase "${task.phase}"`,
        );
      }
      if (!canTransitionTaskPhase(task.phase, event.payload.toPhase)) {
        return errFrom(
          "INVALID_INPUT",
          `Transition "${task.phase}" -> "${event.payload.toPhase}" is not allowed`,
        );
      }
      return ok(true);
    }
    case "PLAN": {
      if (event.payload.plan.taskId !== task.taskId) {
        return errFrom("INVALID_INPUT", `PLAN taskId does not match "${task.taskId}"`);
      }
      if (event.payload.plan.worldId !== index.canonicalWorldId) {
        return errFrom("INVALID_INPUT", `PLAN worldId does not match "${index.canonicalWorldId}"`);
      }
      const integrity = verifyBuildPlanIntegrity(event.payload.plan);
      if (!integrity.ok) {
        return errFrom("INVALID_INPUT", `PLAN failed integrity check: ${integrity.error.message}`);
      }
      return ok(true);
    }
    case "APPROVAL": {
      if (event.payload.approval.taskId !== task.taskId) {
        return errFrom("INVALID_INPUT", `APPROVAL taskId does not match "${task.taskId}"`);
      }
      if (event.payload.approval.worldId !== index.canonicalWorldId) {
        return errFrom(
          "INVALID_INPUT",
          `APPROVAL worldId does not match "${index.canonicalWorldId}"`,
        );
      }
      if (task.approvals.has(event.payload.approvalId)) {
        return errFrom(
          "JOURNAL_ERROR",
          `approvalId "${event.payload.approvalId}" already exists on task "${task.taskId}"`,
        );
      }
      return ok(true);
    }
    case "WRITE_INTENT": {
      if (event.payload.worldId !== index.canonicalWorldId) {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_INTENT worldId does not match "${index.canonicalWorldId}"`,
        );
      }
      if (
        index.issuedWorldOperationIds.has(event.payload.operationId) ||
        task.intents.has(event.payload.operationId)
      ) {
        return errFrom(
          "WRITE_UNKNOWN",
          `operationId "${event.payload.operationId}" already has a WRITE_INTENT and cannot be reused`,
        );
      }
      if (task.phase !== "EXECUTING") {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_INTENT requires task "${task.taskId}" to be in "EXECUTING" phase (current: "${task.phase}")`,
        );
      }
      if (task.executionId === undefined || event.payload.executionId !== task.executionId) {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_INTENT executionId must match active executionId on task "${task.taskId}"`,
        );
      }
      // On live append, ANY active quarantine cause blocks all new WRITE_INTENTs.
      // During replay of existing committed logs, multiple distinct valid WRITE_INTENTs
      // are all retained in quarantinedCauses so every cause must be closed before release.
      if (!isReplay && hasQuarantinedCauses(index)) {
        return errFrom(
          "WORLD_QUARANTINED",
          `World "${index.canonicalWorldId}" has unresolved write causes and cannot accept new WRITE_INTENT`,
        );
      }
      if (task.plan === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_INTENT requires a stored BuildPlan on task "${task.taskId}"`,
        );
      }
      if (event.payload.planHash !== task.plan.hash) {
        return errFrom(
          "STALE_PLAN",
          `WRITE_INTENT planHash does not match stored plan on task "${task.taskId}"`,
        );
      }
      const matchingOp = findMatchingPlanOperation(
        task.plan,
        event.payload.operationId,
        event.payload.position,
        event.payload.before,
        event.payload.after,
        event.payload.sourceOperationId,
      );
      if (matchingOp === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_INTENT operation "${event.payload.operationId}" does not match any operation in stored BuildPlan`,
        );
      }
      return ok(true);
    }
    case "WRITE_RESULT": {
      const intent = task.intents.get(event.payload.operationId);
      if (intent === undefined || intent.executionId !== event.payload.executionId) {
        return errFrom(
          "INVALID_INPUT",
          `WRITE_RESULT for operation "${event.payload.operationId}" requires a matching prior WRITE_INTENT`,
        );
      }
      if (intent.hasResult) {
        return errFrom(
          "JOURNAL_ERROR",
          `WRITE_RESULT already recorded for operation "${event.payload.operationId}"`,
        );
      }
      return ok(true);
    }
    case "SUMMARY": {
      if (event.payload.summary.taskId !== task.taskId) {
        return errFrom("INVALID_INPUT", `SUMMARY taskId does not match "${task.taskId}"`);
      }
      if (
        event.payload.summary.executionId !== undefined &&
        task.executionId !== undefined &&
        event.payload.summary.executionId !== task.executionId
      ) {
        return errFrom(
          "INVALID_INPUT",
          `SUMMARY executionId does not match active executionId on task "${task.taskId}"`,
        );
      }
      return ok(true);
    }
    case "RECONCILIATION": {
      return ok(true);
    }
  }
}

export function validateStartExecutionAgainstIndex(
  index: WorldJournalIndex,
  params: Readonly<{
    taskId: string;
    approvalId: string;
    principalId: string;
    expectedRevision: number;
    nowMs: number;
  }>,
): Result<Readonly<{ task: IndexedTask; plan: BuildPlan; approval: IndexedApproval }>> {
  const task = index.tasks.get(params.taskId);
  if (task === undefined) {
    return errFrom("INVALID_INPUT", `Task "${params.taskId}" does not exist`);
  }
  if (task.principalId !== params.principalId) {
    return errFrom(
      "FORBIDDEN",
      `Principal "${params.principalId}" is not authorized to start task "${task.taskId}"`,
    );
  }
  if (task.revision !== params.expectedRevision) {
    return errFrom(
      "REVISION_CONFLICT",
      `Expected revision ${params.expectedRevision} for task "${task.taskId}" but current revision is ${task.revision}`,
    );
  }
  if (task.phase !== "AWAITING_APPROVAL") {
    return errFrom(
      "INVALID_INPUT",
      `Task "${task.taskId}" must be in "AWAITING_APPROVAL" phase to start execution (current: "${task.phase}")`,
    );
  }
  if (hasQuarantinedCauses(index)) {
    return errFrom(
      "WORLD_QUARANTINED",
      `World "${index.canonicalWorldId}" is currently quarantined`,
    );
  }
  if (task.plan === undefined) {
    return errFrom("INVALID_INPUT", `Task "${task.taskId}" has no stored BuildPlan`);
  }
  const planIntegrity = verifyBuildPlanIntegrity(task.plan);
  if (!planIntegrity.ok) {
    return errFrom("STALE_PLAN", `Stored BuildPlan failed integrity verification`);
  }

  const storedApproval = task.approvals.get(params.approvalId);
  if (storedApproval === undefined) {
    return errFrom(
      "APPROVAL_REQUIRED",
      `Approval "${params.approvalId}" not found for task "${task.taskId}"`,
    );
  }
  if (storedApproval.consumed) {
    return errFrom(
      "APPROVAL_REQUIRED",
      `Approval "${params.approvalId}" has already been consumed`,
    );
  }
  if (storedApproval.approval.principalId !== params.principalId) {
    return errFrom("FORBIDDEN", `Approval "${params.approvalId}" belongs to a different principal`);
  }
  if (!doesApprovalMatchPlan(storedApproval.approval, task.plan)) {
    return errFrom(
      "STALE_PLAN",
      `Approval "${params.approvalId}" does not match the stored plan for task "${task.taskId}"`,
    );
  }
  if (Date.parse(storedApproval.approval.expiresAt) <= params.nowMs) {
    return errFrom("APPROVAL_EXPIRED", `Approval "${params.approvalId}" has expired`);
  }

  return ok({ task, plan: task.plan, approval: storedApproval });
}

export function applyRegisterRecordToIndex(
  index: WorldJournalIndex,
  record: RegisterCommitRecord,
  isReplay: boolean,
): Result<true> {
  if (record.worldId !== index.canonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      `REGISTER record worldId "${record.worldId}" does not match "${index.canonicalWorldId}"`,
    );
  }
  if (record.commitSeq !== index.commitSeq + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Non-contiguous commitSeq ${record.commitSeq} (expected ${index.commitSeq + 1})`,
    );
  }
  const event = record.events[0];
  if (event.payload.eventType !== "REGISTERED") {
    return errFrom("JOURNAL_ERROR", "REGISTER record payload must be REGISTERED");
  }
  if (index.tasks.has(record.taskId)) {
    return errFrom("JOURNAL_ERROR", `Duplicate taskId "${record.taskId}" during replay/apply`);
  }
  const regKey = makeRegistrationKey(event.payload.principalId, event.payload.requestId);
  if (index.registrations.has(regKey)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Duplicate registration key for requestId "${event.payload.requestId}"`,
    );
  }
  if (isReplay) {
    if (event.payload.kind === "RECOVERY") {
      if (event.payload.sourceTaskId === undefined) {
        return errFrom("JOURNAL_ERROR", "RECOVERY registration missing sourceTaskId");
      }
      const src = index.tasks.get(event.payload.sourceTaskId);
      if (
        src === undefined ||
        src.principalId !== event.payload.principalId ||
        isNonTerminalTaskPhase(src.phase)
      ) {
        return errFrom(
          "JOURNAL_ERROR",
          `Invalid RECOVERY sourceTaskId "${event.payload.sourceTaskId}" in journal replay`,
        );
      }
    }
    if (hasQuarantinedCauses(index)) {
      return errFrom(
        "JOURNAL_ERROR",
        "REGISTER record found while world was quarantined in replay",
      );
    }
    if (hasUnfinishedTasks(index)) {
      return errFrom(
        "JOURNAL_ERROR",
        "REGISTER record found while another task was unfinished in replay",
      );
    }
  }

  const storedEvent = structuredClone(event);
  const storedTask: IndexedTask = {
    taskId: record.taskId,
    kind: event.payload.kind,
    worldId: index.canonicalWorldId,
    principalId: event.payload.principalId,
    ...(event.payload.sourceTaskId !== undefined
      ? { sourceTaskId: event.payload.sourceTaskId }
      : {}),
    phase: "CREATED",
    revision: 1,
    sequence: 1,
    approvals: new Map(),
    intents: new Map(),
    eventIdIndex: new Map([
      [
        event.eventId,
        { digest: computeEventContentDigestFromStored(event), revision: 1, sequence: 1 },
      ],
    ]),
    events: [storedEvent],
  };

  index.tasks.set(record.taskId, storedTask);
  index.registrations.set(regKey, {
    taskId: record.taskId,
    revision: 1,
    kind: event.payload.kind,
    inputDigest: event.payload.inputDigest,
  });
  index.commitSeq = record.commitSeq;
  return ok(true);
}

function toJournalAppend(
  event: Exclude<JournalEvent, { kind: "EXECUTION_STARTED" | "WORLD_GATE" | "CLOSURE_VERIFIED" }>,
): Result<JournalAppend> {
  switch (event.kind) {
    case "TASK":
      if (event.payload.eventType !== "PHASE_CHANGED") {
        return errFrom("JOURNAL_ERROR", "APPEND TASK event must have eventType PHASE_CHANGED");
      }
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "TASK",
        payload: event.payload,
      });
    case "PLAN":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "PLAN",
        payload: event.payload,
      });
    case "APPROVAL":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "APPROVAL",
        payload: event.payload,
      });
    case "WRITE_INTENT":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "WRITE_INTENT",
        payload: event.payload,
      });
    case "WRITE_RESULT":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "WRITE_RESULT",
        payload: event.payload,
      });
    case "SUMMARY":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "SUMMARY",
        payload: event.payload,
      });
    case "RECONCILIATION":
      return ok({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        at: event.at,
        kind: "RECONCILIATION",
        payload: event.payload,
      });
  }
}

export function applyAppendRecordToIndex(
  index: WorldJournalIndex,
  record: AppendCommitRecord,
  isReplay: boolean,
): Result<true> {
  if (record.worldId !== index.canonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      `APPEND record worldId "${record.worldId}" does not match "${index.canonicalWorldId}"`,
    );
  }
  if (record.commitSeq !== index.commitSeq + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Non-contiguous commitSeq ${record.commitSeq} (expected ${index.commitSeq + 1})`,
    );
  }
  const task = index.tasks.get(record.taskId);
  if (task === undefined) {
    return errFrom("JOURNAL_ERROR", `APPEND references unknown taskId "${record.taskId}"`);
  }
  if (record.expectedRevision !== task.revision || record.resultingRevision !== task.revision + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Revision discontinuity on task "${record.taskId}": record ${record.expectedRevision}->${record.resultingRevision}, current ${task.revision}`,
    );
  }
  const event = record.events[0];
  if (event.sequence !== task.sequence + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Sequence discontinuity on task "${record.taskId}": got ${event.sequence}, expected ${task.sequence + 1}`,
    );
  }
  if (task.eventIdIndex.has(event.eventId)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Duplicate eventId "${event.eventId}" on task "${record.taskId}" in journal`,
    );
  }

  const appendViewRes = toJournalAppend(event);
  if (!appendViewRes.ok) {
    return appendViewRes;
  }
  const appendView = appendViewRes.value;

  if (isReplay) {
    const domainCheck = validateAppendAgainstIndex(index, task, appendView, { isReplay: true });
    if (!domainCheck.ok) {
      return errFrom(
        "JOURNAL_ERROR",
        `Logical log corruption at commitSeq ${record.commitSeq}: ${domainCheck.error.message}`,
      );
    }
  }

  // Apply mutation to derived index
  switch (appendView.kind) {
    case "TASK": {
      task.phase = appendView.payload.toPhase;
      break;
    }
    case "PLAN": {
      task.plan = structuredClone(appendView.payload.plan);
      break;
    }
    case "APPROVAL": {
      task.approvals.set(appendView.payload.approvalId, {
        approvalId: appendView.payload.approvalId,
        approval: structuredClone(appendView.payload.approval),
        consumed: false,
      });
      break;
    }
    case "WRITE_INTENT": {
      const pos: Vec3 = {
        x: appendView.payload.position.x,
        y: appendView.payload.position.y,
        z: appendView.payload.position.z,
      };
      index.issuedWorldOperationIds.add(appendView.payload.operationId);
      task.intents.set(appendView.payload.operationId, {
        worldId: index.canonicalWorldId,
        executionId: appendView.payload.executionId,
        operationId: appendView.payload.operationId,
        position: pos,
        hasResult: false,
      });
      index.quarantinedCauses.set(appendView.payload.operationId, {
        worldId: index.canonicalWorldId,
        taskId: task.taskId,
        operationId: appendView.payload.operationId,
        position: pos,
        state: "MISSING_RESULT",
      });
      break;
    }
    case "WRITE_RESULT": {
      const intent = task.intents.get(appendView.payload.operationId);
      if (intent !== undefined) {
        intent.hasResult = true;
        if (appendView.payload.outcome === "UNKNOWN") {
          const existing = index.quarantinedCauses.get(intent.operationId);
          if (existing !== undefined) {
            existing.state = "UNKNOWN";
          } else {
            index.quarantinedCauses.set(intent.operationId, {
              worldId: index.canonicalWorldId,
              taskId: task.taskId,
              operationId: intent.operationId,
              position: { ...intent.position },
              state: "UNKNOWN",
            });
          }
        } else {
          index.quarantinedCauses.delete(intent.operationId);
        }
      }
      break;
    }
    case "SUMMARY":
    case "RECONCILIATION": {
      break;
    }
  }

  const contentDigest = computeAppendContentDigest(appendView);
  task.sequence = event.sequence;
  task.revision = record.resultingRevision;
  task.events.push(structuredClone(event));
  task.eventIdIndex.set(event.eventId, {
    digest: contentDigest,
    revision: record.resultingRevision,
    sequence: event.sequence,
  });
  index.commitSeq = record.commitSeq;
  return ok(true);
}

export function applyStartExecutionRecordToIndex(
  index: WorldJournalIndex,
  record: StartExecutionCommitRecord,
  isReplay: boolean,
): Result<true> {
  if (record.worldId !== index.canonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      `START_EXECUTION record worldId "${record.worldId}" does not match "${index.canonicalWorldId}"`,
    );
  }
  if (record.commitSeq !== index.commitSeq + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Non-contiguous commitSeq ${record.commitSeq} (expected ${index.commitSeq + 1})`,
    );
  }
  const event = record.events[0];
  const payload = event.payload;

  const task = index.tasks.get(record.taskId);
  if (task === undefined) {
    return errFrom("JOURNAL_ERROR", `START_EXECUTION references unknown taskId "${record.taskId}"`);
  }
  if (record.expectedRevision !== task.revision || record.resultingRevision !== task.revision + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `START_EXECUTION revision discontinuity on task "${record.taskId}"`,
    );
  }
  if (event.sequence !== task.sequence + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `START_EXECUTION sequence discontinuity on task "${record.taskId}"`,
    );
  }
  if (task.eventIdIndex.has(event.eventId)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Duplicate eventId "${event.eventId}" in START_EXECUTION replay`,
    );
  }

  const validation = validateStartExecutionAgainstIndex(index, {
    taskId: record.taskId,
    approvalId: payload.approvalId,
    principalId: payload.principalId,
    expectedRevision: record.expectedRevision,
    nowMs: Date.parse(payload.startedAt),
  });
  if (!validation.ok) {
    return errFrom(
      "JOURNAL_ERROR",
      `${isReplay ? "Logical log corruption in START_EXECUTION replay" : "START_EXECUTION invariant failed"}: ${validation.error.message}`,
    );
  }
  if (
    payload.planHash !== validation.value.plan.hash ||
    payload.policyVersion !== validation.value.plan.policyVersion
  ) {
    return errFrom(
      "JOURNAL_ERROR",
      "START_EXECUTION payload planHash/policyVersion does not match stored BuildPlan",
    );
  }

  validation.value.approval.consumed = true;
  task.executionId = record.executionId;
  task.phase = "REVALIDATING";
  task.sequence = event.sequence;
  task.revision = record.resultingRevision;
  task.events.push(structuredClone(event));
  task.eventIdIndex.set(event.eventId, {
    digest: computeEventContentDigestFromStored(event),
    revision: record.resultingRevision,
    sequence: event.sequence,
  });
  index.commitSeq = record.commitSeq;
  return ok(true);
}

export function applyClosureVerifiedRecordToIndex(
  index: WorldJournalIndex,
  record: ClosureVerifiedCommitRecord,
  isReplay: boolean,
): Result<true> {
  if (record.worldId !== index.canonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      `CLOSURE_VERIFIED record worldId "${record.worldId}" does not match "${index.canonicalWorldId}"`,
    );
  }
  if (record.commitSeq !== index.commitSeq + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Non-contiguous commitSeq ${record.commitSeq} (expected ${index.commitSeq + 1})`,
    );
  }
  const task = index.tasks.get(record.taskId);
  if (task === undefined) {
    return errFrom(
      "JOURNAL_ERROR",
      `CLOSURE_VERIFIED references unknown taskId "${record.taskId}"`,
    );
  }
  if (record.expectedRevision !== task.revision || record.resultingRevision !== task.revision + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `CLOSURE_VERIFIED revision discontinuity on task "${record.taskId}"`,
    );
  }
  const event = record.events[0];
  if (event.sequence !== task.sequence + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `CLOSURE_VERIFIED sequence discontinuity on task "${record.taskId}"`,
    );
  }
  if (task.eventIdIndex.has(event.eventId)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Duplicate eventId "${event.eventId}" in CLOSURE_VERIFIED ${isReplay ? "replay" : "apply"}`,
    );
  }

  const cause = index.quarantinedCauses.get(record.operationId);
  if (cause === undefined || cause.taskId !== record.taskId) {
    return errFrom(
      "JOURNAL_ERROR",
      `CLOSURE_VERIFIED references non-quarantined operation "${record.operationId}" on task "${record.taskId}"`,
    );
  }
  if (cause.verifiedClosure !== undefined) {
    return errFrom(
      "JOURNAL_ERROR",
      `Duplicate CLOSURE_VERIFIED record for operation "${record.operationId}"`,
    );
  }

  const clonedClosed = structuredClone(event.payload.closed);
  cause.verifiedClosure = {
    closureCommitSeq: record.commitSeq,
    closed: clonedClosed,
    closedDigest: computeCanonicalSha256(clonedClosed),
    revision: record.resultingRevision,
    sequence: event.sequence,
  };
  task.sequence = event.sequence;
  task.revision = record.resultingRevision;
  task.events.push(structuredClone(event));
  task.eventIdIndex.set(event.eventId, {
    digest: computeEventContentDigestFromStored(event),
    revision: record.resultingRevision,
    sequence: event.sequence,
  });
  index.commitSeq = record.commitSeq;
  return ok(true);
}

export function applyReleaseQuarantineRecordToIndex(
  index: WorldJournalIndex,
  record: ReleaseQuarantineCommitRecord,
  isReplay: boolean,
): Result<true> {
  if (record.worldId !== index.canonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      `RELEASE_QUARANTINE record worldId "${record.worldId}" does not match "${index.canonicalWorldId}"`,
    );
  }
  if (record.commitSeq !== index.commitSeq + 1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Non-contiguous commitSeq ${record.commitSeq} (expected ${index.commitSeq + 1})`,
    );
  }
  if (index.quarantinedCauses.size === 0) {
    return errFrom("JOURNAL_ERROR", "RELEASE_QUARANTINE record found with no active quarantine");
  }

  const expectedAffectedTasks = new Set<string>();
  for (const cause of index.quarantinedCauses.values()) {
    expectedAffectedTasks.add(cause.taskId);
  }
  if (record.taskRevisions.length !== expectedAffectedTasks.size) {
    return errFrom(
      "JOURNAL_ERROR",
      "RELEASE_QUARANTINE taskRevisions set does not match active quarantined tasks",
    );
  }

  for (let i = 0; i < record.taskRevisions.length; i += 1) {
    const tr = record.taskRevisions[i];
    const ev = record.events[i];
    if (tr === undefined || ev === undefined) {
      return errFrom("JOURNAL_ERROR", "RELEASE_QUARANTINE missing task revision or event entry");
    }
    if (!expectedAffectedTasks.has(tr.taskId)) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE references unaffected taskId "${tr.taskId}"`,
      );
    }
    const task = index.tasks.get(tr.taskId);
    if (task === undefined) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE references unknown taskId "${tr.taskId}"`,
      );
    }
    if (tr.expectedRevision !== task.revision || tr.resultingRevision !== task.revision + 1) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE revision discontinuity on task "${tr.taskId}"`,
      );
    }
    if (ev.sequence !== task.sequence + 1) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE sequence discontinuity on task "${tr.taskId}"`,
      );
    }
    if (task.eventIdIndex.has(ev.eventId)) {
      return errFrom("JOURNAL_ERROR", `Duplicate eventId "${ev.eventId}" in RELEASE_QUARANTINE`);
    }
  }

  const firstEvent = record.events[0];
  if (firstEvent === undefined || firstEvent.payload.action !== "RELEASED") {
    return errFrom("JOURNAL_ERROR", "RELEASE_QUARANTINE missing WORLD_GATE(RELEASED) payload");
  }

  if (isReplay) {
    const { closed, observations } = firstEvent.payload;
    const closedByOp = new Map<string, ClosedWrite>();
    for (const cw of closed) {
      if (cw.worldId !== index.canonicalWorldId) {
        return errFrom(
          "JOURNAL_ERROR",
          `Logical corruption in RELEASE_QUARANTINE replay: ClosedWrite worldId mismatch`,
        );
      }
      closedByOp.set(cw.operationId, cw);
    }

    for (const obs of observations) {
      if (
        obs.snapshot.worldId !== index.canonicalWorldId ||
        obs.receipt.worldId !== index.canonicalWorldId
      ) {
        return errFrom(
          "JOURNAL_ERROR",
          "Logical corruption in RELEASE_QUARANTINE replay: observation worldId mismatch",
        );
      }
      const recomputedHash = computeSnapshotHash(obs.snapshot);
      if (recomputedHash !== obs.snapshot.hash || recomputedHash !== obs.receipt.snapshotHash) {
        return errFrom(
          "JOURNAL_ERROR",
          "Logical corruption in RELEASE_QUARANTINE replay: observation SHA-256 hash mismatch",
        );
      }
      if (obs.receipt.startedAfterCommitSeq >= record.commitSeq) {
        return errFrom(
          "JOURNAL_ERROR",
          "Logical corruption in RELEASE_QUARANTINE replay: observation startedAfterCommitSeq exceeds prior commitSeq",
        );
      }
    }

    for (const cause of index.quarantinedCauses.values()) {
      if (cause.verifiedClosure === undefined) {
        return errFrom(
          "JOURNAL_ERROR",
          `Logical corruption in RELEASE_QUARANTINE replay: missing prior CLOSURE_VERIFIED for "${cause.operationId}"`,
        );
      }
      const submitted = closedByOp.get(cause.operationId);
      if (
        submitted === undefined ||
        computeCanonicalSha256(submitted) !== cause.verifiedClosure.closedDigest
      ) {
        return errFrom(
          "JOURNAL_ERROR",
          `Logical corruption in RELEASE_QUARANTINE replay: ClosedWrite mismatch for "${cause.operationId}"`,
        );
      }
      const closureSeq = cause.verifiedClosure.closureCommitSeq;
      const closureCausal = cause.verifiedClosure.closed.causalSeq;
      const covered = observations.some((obs) => {
        if (!observationCoversPosition(obs, cause.position)) {
          return false;
        }
        if (obs.receipt.startedAfterCommitSeq < closureSeq) {
          return false;
        }
        if (closureCausal !== undefined && obs.receipt.causalSeq !== undefined) {
          if (obs.receipt.causalSeq <= closureCausal) {
            return false;
          }
        }
        return true;
      });
      if (!covered) {
        return errFrom(
          "JOURNAL_ERROR",
          `Logical corruption in RELEASE_QUARANTINE replay: cause "${cause.operationId}" lacks valid post-closure observation`,
        );
      }
    }
  }

  // Apply atomic world-level release to index
  index.quarantinedCauses.clear();
  for (let i = 0; i < record.taskRevisions.length; i += 1) {
    const tr = record.taskRevisions[i];
    const ev = record.events[i];
    if (tr === undefined || ev === undefined) {
      continue;
    }
    const task = index.tasks.get(tr.taskId);
    if (task === undefined) {
      continue;
    }
    task.sequence = ev.sequence;
    task.revision = tr.resultingRevision;
    task.events.push(structuredClone(ev));
    task.eventIdIndex.set(ev.eventId, {
      digest: computeEventContentDigestFromStored(ev),
      revision: tr.resultingRevision,
      sequence: ev.sequence,
    });
  }
  index.commitSeq = record.commitSeq;
  return ok(true);
}

export function applyCommitRecordToIndex(
  index: WorldJournalIndex,
  record: SupportedCommitRecord,
  isReplay: boolean,
): Result<true> {
  switch (record.recordType) {
    case RECORD_TYPE_CODES.REGISTER:
      return applyRegisterRecordToIndex(index, record, isReplay);
    case RECORD_TYPE_CODES.APPEND:
      return applyAppendRecordToIndex(index, record, isReplay);
    case RECORD_TYPE_CODES.START_EXECUTION:
      return applyStartExecutionRecordToIndex(index, record, isReplay);
    case RECORD_TYPE_CODES.CLOSURE_VERIFIED:
      return applyClosureVerifiedRecordToIndex(index, record, isReplay);
    case RECORD_TYPE_CODES.RELEASE_QUARANTINE:
      return applyReleaseQuarantineRecordToIndex(index, record, isReplay);
  }
}
