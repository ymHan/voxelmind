import { randomBytes } from "node:crypto";
import {
  AIR_BLOCK_ID,
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  isNonEmptyId,
  ok,
  type BuildPlan,
  type JournalPort,
  type Operation,
  type Result,
} from "@voxelmind/shared";

export type WritePermitState = "ISSUABLE" | "CONSUMED_FOR_SEND" | "DISPOSED";

interface PermitInternalRecord {
  readonly permitId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly worldId: string;
  readonly operationId: string;
  readonly planHash: string;
  readonly intentRevision: number;
  readonly intentSequence: number;
  state: WritePermitState;
}

/**
 * Non-serializable, process-local, single-use authorization token minted ONLY after a brand-new
 * durable WRITE_INTENT append succeeds (`resultingRevision === expectedRevision + 1`).
 *
 * - Cannot be forged by plain objects (validated via private WeakMap brand).
 * - Cannot survive process restart or JSON serialization.
 * - Cannot be obtained from reading an existing WRITE_INTENT or from an idempotent append replay.
 */
export interface SingleUseWritePermit {
  readonly permitId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly worldId: string;
  readonly operationId: string;
  readonly planHash: string;
  readonly intentRevision: number;
  readonly intentSequence: number;
  getState(): WritePermitState;
}

const PERMIT_REGISTRY = new WeakMap<object, PermitInternalRecord>();

function mintSingleUseWritePermit(
  input: Omit<PermitInternalRecord, "permitId" | "state">,
): SingleUseWritePermit {
  const permitId = `wperm_${randomBytes(16).toString("base64url")}`;
  const record: PermitInternalRecord = {
    ...input,
    permitId,
    state: "ISSUABLE",
  };
  const handle: SingleUseWritePermit = Object.freeze({
    permitId,
    taskId: record.taskId,
    executionId: record.executionId,
    worldId: record.worldId,
    operationId: record.operationId,
    planHash: record.planHash,
    intentRevision: record.intentRevision,
    intentSequence: record.intentSequence,
    getState: () => record.state,
  });
  PERMIT_REGISTRY.set(handle, record);
  return handle;
}

export function verifySingleUseWritePermit(
  permit: SingleUseWritePermit,
  expected: Readonly<{
    taskId: string;
    executionId: string;
    worldId: string;
    operationId: string;
    planHash: string;
  }>,
): Result<Readonly<{ state: WritePermitState }>> {
  const record = PERMIT_REGISTRY.get(permit);
  if (record === undefined) {
    return errFrom(
      "FORBIDDEN",
      "Write permit is forged or not minted by trusted WRITE_INTENT commit",
    );
  }
  if (
    record.taskId !== expected.taskId ||
    record.executionId !== expected.executionId ||
    record.worldId !== expected.worldId ||
    record.operationId !== expected.operationId ||
    record.planHash !== expected.planHash
  ) {
    return errFrom(
      "FORBIDDEN",
      "Write permit does not match target task/execution/world/operation/plan",
    );
  }
  return ok({ state: record.state });
}

/**
 * Atomically transitions an ISSUABLE permit to CONSUMED_FOR_SEND BEFORE send() is invoked.
 * Prevents re-entrancy and duplicate dispatch calls.
 */
export function consumeSingleUseWritePermitForSend(
  permit: SingleUseWritePermit,
  expected: Readonly<{
    taskId: string;
    executionId: string;
    worldId: string;
    operationId: string;
    planHash: string;
  }>,
): Result<true> {
  const record = PERMIT_REGISTRY.get(permit);
  if (record === undefined) {
    return errFrom("FORBIDDEN", "Write permit is forged or invalid");
  }
  if (
    record.taskId !== expected.taskId ||
    record.executionId !== expected.executionId ||
    record.worldId !== expected.worldId ||
    record.operationId !== expected.operationId ||
    record.planHash !== expected.planHash
  ) {
    return errFrom("FORBIDDEN", "Write permit binding mismatch");
  }
  if (record.state === "CONSUMED_FOR_SEND") {
    return errFrom(
      "WRITE_UNKNOWN",
      "Single-use write permit has already been consumed; duplicate dispatch is forbidden",
    );
  }
  if (record.state === "DISPOSED") {
    return errFrom("FORBIDDEN", "Single-use write permit has been disposed and cannot be reused");
  }
  record.state = "CONSUMED_FOR_SEND";
  return ok(true);
}

/**
 * Permanently invalidates a write permit once apply() finishes or is blocked before send.
 */
export function disposeSingleUseWritePermit(permit: SingleUseWritePermit): void {
  const record = PERMIT_REGISTRY.get(permit);
  if (record !== undefined && record.state !== "CONSUMED_FOR_SEND") {
    record.state = "DISPOSED";
  }
}

export function forceInvalidateWritePermitAfterApply(permit: SingleUseWritePermit): void {
  const record = PERMIT_REGISTRY.get(permit);
  if (record !== undefined) {
    record.state = "DISPOSED";
  }
}

export type PersistWriteIntentInput = Readonly<{
  journal: JournalPort;
  taskId: string;
  executionId: string;
  canonicalWorldId: string;
  plan: BuildPlan;
  operation: Operation;
  operationIndex: number;
  expectedRevision: number;
  processedOperationIds: ReadonlySet<string>;
  nowIso: () => string;
}>;

export type PersistWriteIntentResult = Readonly<{
  permit: SingleUseWritePermit;
  eventId: string;
  revision: number;
  sequence: number;
}>;

export function makeWriteIntentEventId(
  executionId: string,
  operationIndex: number,
  operationId: string,
): string {
  return `ev-intent-${executionId}-${operationIndex}-${operationId.slice(0, 24)}`;
}

/**
 * Durably persists a WRITE_INTENT event bound to the approved BuildPlan and active execution,
 * and mints a non-serializable SingleUseWritePermit ONLY when a brand-new commit succeeds.
 */
export async function persistWriteIntent(
  input: PersistWriteIntentInput,
): Promise<Result<PersistWriteIntentResult>> {
  const {
    journal,
    taskId,
    executionId,
    canonicalWorldId,
    plan,
    operation,
    operationIndex,
    expectedRevision,
    processedOperationIds,
    nowIso,
  } = input;

  if (!isNonEmptyId(taskId) || !isNonEmptyId(executionId) || !isNonEmptyId(canonicalWorldId)) {
    return errFrom("INVALID_INPUT", "taskId, executionId, and canonicalWorldId are required");
  }
  if (plan.taskId !== taskId || plan.worldId !== canonicalWorldId) {
    return errFrom("STALE_PLAN", "Plan taskId/worldId does not match execution context");
  }
  const plannedOp = plan.operations[operationIndex];
  if (
    plannedOp === undefined ||
    plannedOp.operationId !== operation.operationId ||
    plannedOp.position.x !== operation.position.x ||
    plannedOp.position.y !== operation.position.y ||
    plannedOp.position.z !== operation.position.z ||
    plannedOp.before !== operation.before ||
    plannedOp.after !== operation.after ||
    plannedOp.sourceOperationId !== operation.sourceOperationId
  ) {
    return errFrom(
      "STALE_PLAN",
      "Operation does not match approved BuildPlan operation at expected index",
    );
  }
  if (plan.kind === "BUILD") {
    if (operation.before !== AIR_BLOCK_ID || operation.after === AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        "Initial BUILD WRITE_INTENT only permits placing an allowed solid block into air",
      );
    }
    if (operation.sourceOperationId !== undefined) {
      return errFrom("INVALID_INPUT", "BUILD WRITE_INTENT must not include sourceOperationId");
    }
  } else {
    if (operation.before === AIR_BLOCK_ID || operation.after !== AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        "RECOVERY WRITE_INTENT only permits restoring a placed solid block back to minecraft:air",
      );
    }
    if (!isNonEmptyId(operation.sourceOperationId)) {
      return errFrom("INVALID_INPUT", "RECOVERY WRITE_INTENT requires sourceOperationId");
    }
  }
  if (processedOperationIds.has(operation.operationId)) {
    return errFrom(
      "WRITE_UNKNOWN",
      `operationId "${operation.operationId}" was already processed in this execution`,
    );
  }

  const eventId = makeWriteIntentEventId(executionId, operationIndex, operation.operationId);
  const appendRes = await journal.append(taskId, expectedRevision, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId,
    at: nowIso(),
    kind: "WRITE_INTENT",
    payload: {
      worldId: canonicalWorldId,
      executionId,
      operationId: operation.operationId,
      ...(operation.sourceOperationId !== undefined
        ? { sourceOperationId: operation.sourceOperationId }
        : {}),
      position: { ...operation.position },
      before: operation.before,
      after: operation.after,
      planHash: plan.hash,
    },
  });

  if (!appendRes.ok) {
    return appendRes;
  }

  // Strictly distinguish a brand-new durable commit from an idempotent replay of a prior intent!
  // Idempotent journal lookup MUST NEVER mint a fresh write dispatch permit.
  if (appendRes.value.revision !== expectedRevision + 1) {
    return errFrom(
      "WRITE_UNKNOWN",
      `WRITE_INTENT append returned revision ${appendRes.value.revision} instead of new revision ${expectedRevision + 1}; refusing to mint write permit from existing intent`,
    );
  }

  const permit = mintSingleUseWritePermit({
    taskId,
    executionId,
    worldId: canonicalWorldId,
    operationId: operation.operationId,
    planHash: plan.hash,
    intentRevision: appendRes.value.revision,
    intentSequence: appendRes.value.sequence,
  });

  return ok({
    permit,
    eventId,
    revision: appendRes.value.revision,
    sequence: appendRes.value.sequence,
  });
}
