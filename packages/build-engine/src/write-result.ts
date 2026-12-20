import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  validateWriteReceipt,
  type DomainError,
  type ErrorCode,
  type JournalPort,
  type Operation,
  type Result,
  type WriteReceipt,
  type WriteResultJournalPayload,
  type WriteResultOutcome,
} from "@voxelmind/shared";
import { type DispatchObservationState } from "./dispatch-gate.js";

export type ClassifiedWriteOutcome =
  | Readonly<{
      outcome: "APPLIED";
      payload: Extract<WriteResultJournalPayload, { outcome: "APPLIED" }>;
      ownershipEvidence?: string;
    }>
  | Readonly<{
      outcome: "NOT_APPLIED";
      payload: Extract<WriteResultJournalPayload, { outcome: "NOT_APPLIED" }>;
      error: DomainError;
    }>
  | Readonly<{
      outcome: "NOT_ISSUED";
      payload: Extract<WriteResultJournalPayload, { outcome: "NOT_ISSUED" }>;
      error: DomainError;
    }>
  | Readonly<{
      outcome: "UNKNOWN";
      payload: Extract<WriteResultJournalPayload, { outcome: "UNKNOWN" }>;
      error: DomainError;
    }>;

export type ClassifyWriteOutcomeInput = Readonly<{
  executionId: string;
  operation: Operation;
  dispatchState: DispatchObservationState;
  applyResult: Result<WriteReceipt> | undefined;
  applyThrew: boolean;
  callTimedOut: boolean;
  preApplyBlockError?: DomainError;
}>;

const DEFINITE_PRE_SEND_ERROR_CODES: ReadonlySet<ErrorCode> = new Set([
  "CANCELLED",
  "TIMEOUT",
  "POLICY_CHANGED",
  "WORLD_UNAVAILABLE",
  "UNSUPPORTED",
  "FORBIDDEN",
  "INVALID_INPUT",
  "OUT_OF_BOUNDS",
  "LIMIT_EXCEEDED",
  "WORLD_QUARANTINED",
  "JOURNAL_ERROR",
]);

/**
 * Classifies an operation's write attempt strictly into one of the 4 contract outcomes:
 * APPLIED | NOT_APPLIED | NOT_ISSUED | UNKNOWN.
 *
 * Critical safety invariants:
 * - Once `dispatchState.sendCalled === true`, outcome can NEVER be retroactively downgraded to NOT_ISSUED.
 * - If adapter returns ok(...) WITHOUT calling dispatch (bypass attempt), classified as UNKNOWN.
 * - Malformed WriteReceipt or mismatched operationId after send() is classified as UNKNOWN.
 * - Unhandled adapter exceptions are conservatively classified as UNKNOWN.
 */
export function classifyWriteOutcome(input: ClassifyWriteOutcomeInput): ClassifiedWriteOutcome {
  const {
    executionId,
    operation,
    dispatchState,
    applyResult,
    applyThrew,
    callTimedOut,
    preApplyBlockError,
  } = input;
  const opId = operation.operationId;

  // Case 0: Blocked by executor BEFORE even calling WorldPort.apply() (e.g. cancelled/timeout right after WRITE_INTENT)
  if (preApplyBlockError !== undefined && !dispatchState.sendCalled) {
    return {
      outcome: "NOT_ISSUED",
      payload: {
        executionId,
        operationId: opId,
        outcome: "NOT_ISSUED",
        reason: preApplyBlockError.code,
      },
      error: { ...preApplyBlockError },
    };
  }

  // Case 1: Trusted WriteDispatch proves send() was NEVER invoked
  if (!dispatchState.sendCalled) {
    // 1a. Dispatch itself explicitly blocked before send()
    if (dispatchState.status === "BLOCKED_BEFORE_SEND" && dispatchState.blockError !== undefined) {
      return {
        outcome: "NOT_ISSUED",
        payload: {
          executionId,
          operationId: opId,
          outcome: "NOT_ISSUED",
          reason: dispatchState.blockError.code,
        },
        error: { ...dispatchState.blockError },
      };
    }

    // 1b. Unhandled adapter exception -> conservatively UNKNOWN (never blindly assume NOT_ISSUED)
    if (applyThrew || applyResult === undefined) {
      const error = errFrom(
        "WRITE_UNKNOWN",
        `WorldPort.apply threw an unexpected exception for operation "${opId}"`,
      ).error;
      return {
        outcome: "UNKNOWN",
        payload: {
          executionId,
          operationId: opId,
          outcome: "UNKNOWN",
          reason: "WRITE_UNKNOWN",
        },
        error,
      };
    }

    // 1c. Rogue adapter returned ok(receipt) WITHOUT invoking WriteDispatch!
    if (applyResult.ok) {
      const error = errFrom(
        "WRITE_UNKNOWN",
        `WorldPort.apply returned a WriteReceipt for operation "${opId}" without invoking WriteDispatch`,
      ).error;
      return {
        outcome: "UNKNOWN",
        payload: {
          executionId,
          operationId: opId,
          outcome: "UNKNOWN",
          reason: "WRITE_UNKNOWN",
        },
        error,
      };
    }

    // 1d. Structured error returned BEFORE WriteDispatch invoked send()
    if (callTimedOut && applyResult.error.code === "CANCELLED") {
      const error = errFrom(
        "TIMEOUT",
        `WorldPort.apply timed out during async preparation before dispatch for operation "${opId}"`,
      ).error;
      return {
        outcome: "NOT_ISSUED",
        payload: {
          executionId,
          operationId: opId,
          outcome: "NOT_ISSUED",
          reason: "TIMEOUT",
        },
        error,
      };
    }

    if (DEFINITE_PRE_SEND_ERROR_CODES.has(applyResult.error.code)) {
      return {
        outcome: "NOT_ISSUED",
        payload: {
          executionId,
          operationId: opId,
          outcome: "NOT_ISSUED",
          reason: applyResult.error.code,
        },
        error: { ...applyResult.error },
      };
    }

    // Any ambiguous error code (such as WRITE_UNKNOWN) stays UNKNOWN
    const error = errFrom(
      "WRITE_UNKNOWN",
      `Ambiguous pre-dispatch error "${applyResult.error.code}" for operation "${opId}"`,
    ).error;
    return {
      outcome: "UNKNOWN",
      payload: {
        executionId,
        operationId: opId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
      error,
    };
  }

  // Case 2: send() WAS invoked -> NEVER downgrade to NOT_ISSUED!
  if (dispatchState.sendThrew || applyThrew || applyResult === undefined) {
    const code: ErrorCode = callTimedOut ? "TIMEOUT" : "WRITE_UNKNOWN";
    const error = errFrom(code, `Write outcome unknown after send() for operation "${opId}"`).error;
    return {
      outcome: "UNKNOWN",
      payload: {
        executionId,
        operationId: opId,
        outcome: "UNKNOWN",
        reason: code,
      },
      error,
    };
  }

  if (!applyResult.ok) {
    // Definite non-application confirmed by conditional check (WORLD_CONFLICT / OWNERSHIP_UNPROVEN)
    if (
      applyResult.error.code === "WORLD_CONFLICT" ||
      applyResult.error.code === "OWNERSHIP_UNPROVEN"
    ) {
      return {
        outcome: "NOT_APPLIED",
        payload: {
          executionId,
          operationId: opId,
          outcome: "NOT_APPLIED",
          reason: applyResult.error.code,
        },
        error: { ...applyResult.error },
      };
    }

    // Any transport/timeout/cancellation/internal error AFTER send() -> UNKNOWN!
    const reasonCode: ErrorCode = callTimedOut ? "TIMEOUT" : applyResult.error.code;
    const error = errFrom(
      reasonCode,
      `Write outcome uncertain after send() (${applyResult.error.code}) for operation "${opId}": ${applyResult.error.message}`,
    ).error;
    return {
      outcome: "UNKNOWN",
      payload: {
        executionId,
        operationId: opId,
        outcome: "UNKNOWN",
        reason: reasonCode,
      },
      error,
    };
  }

  // Validate WriteReceipt runtime contract and exact operationId match
  const receiptVal = validateWriteReceipt(applyResult.value, "writeReceipt");
  if (!receiptVal.ok) {
    const error = errFrom(
      "WRITE_UNKNOWN",
      `Invalid WriteReceipt returned after send() for operation "${opId}": ${receiptVal.error.message}`,
    ).error;
    return {
      outcome: "UNKNOWN",
      payload: {
        executionId,
        operationId: opId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
      error,
    };
  }
  const receipt = receiptVal.value;
  if (receipt.operationId !== opId) {
    const error = errFrom(
      "WRITE_UNKNOWN",
      `WriteReceipt operationId "${receipt.operationId}" does not match dispatched operation "${opId}"`,
    ).error;
    return {
      outcome: "UNKNOWN",
      payload: {
        executionId,
        operationId: opId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
      error,
    };
  }

  if (receipt.outcome === "APPLIED") {
    return {
      outcome: "APPLIED",
      payload: {
        executionId,
        operationId: opId,
        outcome: "APPLIED",
        ...(receipt.ownershipEvidence !== undefined
          ? { ownershipEvidence: receipt.ownershipEvidence }
          : {}),
      },
      ...(receipt.ownershipEvidence !== undefined
        ? { ownershipEvidence: receipt.ownershipEvidence }
        : {}),
    };
  }

  if (receipt.outcome === "NOT_APPLIED") {
    const error = errFrom(
      "WORLD_CONFLICT",
      `Adapter confirmed operation "${opId}" was NOT_APPLIED`,
    ).error;
    return {
      outcome: "NOT_APPLIED",
      payload: {
        executionId,
        operationId: opId,
        outcome: "NOT_APPLIED",
        reason: "WORLD_CONFLICT",
      },
      error,
    };
  }

  const unknownError = errFrom(
    "WRITE_UNKNOWN",
    `Adapter reported UNKNOWN outcome for dispatched operation "${opId}"`,
  ).error;
  return {
    outcome: "UNKNOWN",
    payload: {
      executionId,
      operationId: opId,
      outcome: "UNKNOWN",
      reason: "WRITE_UNKNOWN",
    },
    error: unknownError,
  };
}

export function makeWriteResultEventId(
  executionId: string,
  operationIndex: number,
  operationId: string,
): string {
  return `ev-result-${executionId}-${operationIndex}-${operationId.slice(0, 24)}`;
}

export type PersistWriteResultInput = Readonly<{
  journal: JournalPort;
  taskId: string;
  executionId: string;
  operationId: string;
  operationIndex: number;
  expectedRevision: number;
  classified: ClassifiedWriteOutcome;
  nowIso: () => string;
}>;

export type PersistWriteResultOutput = Readonly<{
  eventId: string;
  outcome: WriteResultOutcome;
  revision: number;
  sequence: number;
}>;

/**
 * Durably appends WRITE_RESULT for a previously persisted WRITE_INTENT.
 *
 * Handles concurrent CANCELLING revision bumps safely: if `cancel()` committed CANCELLING
 * while `WorldPort.apply()` was running, retries with the latest task revision (using the
 * exact same deterministic eventId) so the result of the already-persisted WRITE_INTENT is
 * never lost and never triggers an unnecessary quarantine on APPLIED/NOT_APPLIED/NOT_ISSUED.
 */
export async function persistWriteResult(
  input: PersistWriteResultInput,
): Promise<Result<PersistWriteResultOutput>> {
  const { journal, taskId, executionId, operationId, operationIndex, classified, nowIso } = input;

  const eventId = makeWriteResultEventId(executionId, operationIndex, operationId);
  const at = nowIso();
  let targetRevision = input.expectedRevision;
  const MAX_REVISION_RETRIES = 8;

  for (let attempt = 0; attempt < MAX_REVISION_RETRIES; attempt += 1) {
    const appendRes = await journal.append(taskId, targetRevision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      at,
      kind: "WRITE_RESULT",
      payload: classified.payload,
    });

    if (appendRes.ok) {
      return ok({
        eventId,
        outcome: classified.outcome,
        revision: appendRes.value.revision,
        sequence: appendRes.value.sequence,
      });
    }

    if (appendRes.error.code === "REVISION_CONFLICT") {
      // Re-read authoritative events to pick up revision bump (e.g. concurrent CANCELLING)
      const reread = await journal.read(taskId);
      if (!reread.ok) {
        return reread;
      }
      targetRevision = reread.value.length;
      continue;
    }

    // JOURNAL_ERROR / STORE_UNCERTAIN / invalid -> fail immediately without touching WorldPort!
    return appendRes;
  }

  return errFrom(
    "REVISION_CONFLICT",
    `Unable to persist WRITE_RESULT for operation "${operationId}" after revision retries`,
  );
}
