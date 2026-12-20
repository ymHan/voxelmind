import {
  err,
  errFrom,
  ok,
  validateRecoveryGuard,
  type DomainError,
  type Operation,
  type PlanKind,
  type RecoveryGuard,
  type Result,
  type TaskPhase,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  consumeSingleUseWritePermitForSend,
  disposeSingleUseWritePermit,
  forceInvalidateWritePermitAfterApply,
  verifySingleUseWritePermit,
  type SingleUseWritePermit,
} from "./write-intent.js";

/**
 * Synchronous runtime safety boundary injected into the sequential executor.
 * Every method MUST be strictly synchronous (no async/await, no Promises, no timers)
 * so WriteDispatch performs all final safety checks and invokes `send()` inside one
 * atomic synchronous turn of the JavaScript event loop.
 */
export interface ExecutionSyncGate {
  isExecutorOwner(taskId: string, executionId: string): boolean;
  getActiveExecutionId(taskId: string): string | undefined;
  isShuttingDown(): boolean;
  getCurrentPhase(): TaskPhase;
  isCancelled(): boolean;
  isBudgetExhausted(): boolean;
  checkCurrentPolicySync(): Result<true>;
  checkCapabilitiesSync(operation: Operation): Result<true>;
  verifyLockHeldSync(): Result<true>;
  isJournalHealthySync(): boolean;
  /**
   * Verifies that NO external/pre-existing/UNKNOWN quarantine cause exists, allowing ONLY the
   * exact single in-flight WRITE_INTENT permit currently owned by this executor.
   */
  checkQuarantineAllowingSingleActiveIntentSync(operationId: string): Result<true>;
}

export type DispatchObservationStatus =
  "NOT_CALLED" | "BLOCKED_BEFORE_SEND" | "SEND_INVOKED" | "SEND_THREW" | "DOUBLE_CALL_REJECTED";

export type DispatchObservationState = Readonly<{
  status: DispatchObservationStatus;
  sendCalled: boolean;
  sendCompleted: boolean;
  sendThrew: boolean;
  dispatchCallCount: number;
  blockError?: DomainError;
}>;

export type CreateOperationWriteDispatchInput = Readonly<{
  taskId: string;
  executionId: string;
  canonicalWorldId: string;
  planHash: string;
  planKind?: PlanKind;
  sourceTaskId?: string;
  recoveryGuard?: RecoveryGuard;
  operation: Operation;
  permit: SingleUseWritePermit;
  syncGate: ExecutionSyncGate;
  signal: AbortSignal;
  isCallTimedOut?: () => boolean;
  onDispatchCheck?: (operationId: string) => void;
  onBeforeSend?: (operationId: string) => void;
}>;

export type OperationWriteDispatchHandle = Readonly<{
  dispatch: WriteDispatch;
  getState(): DispatchObservationState;
  dispose(): void;
}>;

/**
 * Constructs a single-operation synchronous WriteDispatch boundary.
 *
 * Guarantees:
 * - Zero await / Promise / timer between final safety checks and `send()`
 * - Consumes the single-use write permit BEFORE invoking `send()` (blocks re-entrancy & double calls)
 * - Disposing after apply() permanently invalidates any stashed dispatch reference
 * - If `send()` throws after being called, classifies as SEND_THREW (UNKNOWN, never NOT_ISSUED)
 */
export function createOperationWriteDispatch(
  input: CreateOperationWriteDispatchInput,
): OperationWriteDispatchHandle {
  const {
    taskId,
    executionId,
    canonicalWorldId,
    planHash,
    planKind,
    sourceTaskId,
    recoveryGuard,
    operation,
    permit,
    syncGate,
    signal,
    isCallTimedOut,
    onDispatchCheck,
    onBeforeSend,
  } = input;

  let status: DispatchObservationStatus = "NOT_CALLED";
  let sendCalled = false;
  let sendCompleted = false;
  let sendThrew = false;
  let dispatchCallCount = 0;
  let blockError: DomainError | undefined;
  let disposed = false;

  const expectedBinding = {
    taskId,
    executionId,
    worldId: canonicalWorldId,
    operationId: operation.operationId,
    planHash,
  };

  const blockBeforeSend = (error: DomainError): Result<{ issued: true }> => {
    if (!sendCalled && status === "NOT_CALLED") {
      status = "BLOCKED_BEFORE_SEND";
      blockError = { ...error };
    }
    disposeSingleUseWritePermit(permit);
    return err(error);
  };

  const dispatch: WriteDispatch = (send) => {
    dispatchCallCount += 1;

    if (typeof send !== "function") {
      return blockBeforeSend(
        errFrom("INVALID_INPUT", "WriteDispatch requires a send callback").error,
      );
    }

    // Stashed dispatch invoked after apply() completed or was disposed -> block immediately!
    if (disposed) {
      if (sendCalled) {
        status = "DOUBLE_CALL_REJECTED";
      }
      return errFrom(
        "FORBIDDEN",
        "WriteDispatch handle has been disposed and cannot be reused after apply() completes",
      );
    }

    // Duplicate or re-entrant dispatch call -> block immediately (send() NEVER runs twice!)
    if (dispatchCallCount > 1 || sendCalled) {
      status = "DOUBLE_CALL_REJECTED";
      return errFrom(
        "WRITE_UNKNOWN",
        `WriteDispatch for operation "${operation.operationId}" cannot be called more than once`,
      );
    }

    // Verify authentic non-serializable permit minted by durable WRITE_INTENT
    const permitCheck = verifySingleUseWritePermit(permit, expectedBinding);
    if (!permitCheck.ok) {
      return blockBeforeSend(permitCheck.error);
    }
    if (permitCheck.value.state !== "ISSUABLE") {
      status = "DOUBLE_CALL_REJECTED";
      return errFrom(
        "WRITE_UNKNOWN",
        `Write permit for operation "${operation.operationId}" is no longer issuable (${permitCheck.value.state})`,
      );
    }

    onDispatchCheck?.(operation.operationId);

    // -------------------------------------------------------------------------
    // ALL final safety checks run SYNCHRONOUSLY right before send() (ZERO await!)
    // -------------------------------------------------------------------------
    if (syncGate.isShuttingDown()) {
      return blockBeforeSend(
        errFrom("WORLD_UNAVAILABLE", "Service is shutting down; write dispatch blocked").error,
      );
    }
    if (!syncGate.isExecutorOwner(taskId, executionId)) {
      return blockBeforeSend(
        errFrom("FORBIDDEN", "Caller no longer holds active executor ownership for this execution")
          .error,
      );
    }
    if (syncGate.getActiveExecutionId(taskId) !== executionId) {
      return blockBeforeSend(
        errFrom("FORBIDDEN", "Active executionId mismatch at WriteDispatch boundary").error,
      );
    }
    if (syncGate.isCancelled() || signal.aborted) {
      return blockBeforeSend(
        errFrom("CANCELLED", "Execution cancelled before WriteDispatch send()").error,
      );
    }
    const phase = syncGate.getCurrentPhase();
    if (phase !== "EXECUTING") {
      const code = phase === "CANCELLING" || phase === "CANCELLED" ? "CANCELLED" : "INVALID_INPUT";
      return blockBeforeSend(
        errFrom(code, `Task phase is "${phase}" (expected "EXECUTING") at WriteDispatch boundary`)
          .error,
      );
    }
    if (syncGate.isBudgetExhausted() || isCallTimedOut?.() === true) {
      return blockBeforeSend(
        errFrom(
          "TIMEOUT",
          "Execution time budget or call timeout exhausted before WriteDispatch send()",
        ).error,
      );
    }
    if (!syncGate.isJournalHealthySync()) {
      return blockBeforeSend(
        errFrom("JOURNAL_ERROR", "Journal store is not READY at WriteDispatch boundary").error,
      );
    }
    const lockRes = syncGate.verifyLockHeldSync();
    if (!lockRes.ok) {
      return blockBeforeSend(lockRes.error);
    }
    const quarantineRes = syncGate.checkQuarantineAllowingSingleActiveIntentSync(
      operation.operationId,
    );
    if (!quarantineRes.ok) {
      return blockBeforeSend(quarantineRes.error);
    }
    const policyRes = syncGate.checkCurrentPolicySync();
    if (!policyRes.ok) {
      return blockBeforeSend(policyRes.error);
    }
    const capRes = syncGate.checkCapabilitiesSync(operation);
    if (!capRes.ok) {
      return blockBeforeSend(capRes.error);
    }

    // M2 10 RecoveryGuard synchronous check: RECOVERY writes MUST carry a valid guard bound
    // to the exact sourceTaskId, sourceOperationId, and non-empty ownershipEvidence.
    if (planKind === "RECOVERY" || operation.sourceOperationId !== undefined) {
      if (recoveryGuard === undefined) {
        return blockBeforeSend(
          errFrom(
            "OWNERSHIP_UNPROVEN",
            `RECOVERY operation "${operation.operationId}" is missing RecoveryGuard at WriteDispatch boundary`,
          ).error,
        );
      }
      const guardVal = validateRecoveryGuard(recoveryGuard, "recoveryGuard");
      if (!guardVal.ok) {
        return blockBeforeSend(
          errFrom(
            "OWNERSHIP_UNPROVEN",
            `Invalid RecoveryGuard at WriteDispatch boundary: ${guardVal.error.message}`,
          ).error,
        );
      }
      if (
        sourceTaskId === undefined ||
        guardVal.value.sourceTaskId !== sourceTaskId ||
        operation.sourceOperationId === undefined ||
        guardVal.value.sourceOperationId !== operation.sourceOperationId
      ) {
        return blockBeforeSend(
          errFrom(
            "OWNERSHIP_UNPROVEN",
            `RecoveryGuard does not match sourceTaskId/sourceOperationId for operation "${operation.operationId}"`,
          ).error,
        );
      }
    }

    // Consume permit BEFORE calling send() so re-entrant calls inside send() are impossible!
    const consumeRes = consumeSingleUseWritePermitForSend(permit, expectedBinding);
    if (!consumeRes.ok) {
      return consumeRes;
    }

    sendCalled = true;
    onBeforeSend?.(operation.operationId);

    try {
      send();
      sendCompleted = true;
      status = "SEND_INVOKED";
      return ok({ issued: true });
    } catch {
      sendThrew = true;
      status = "SEND_THREW";
      return errFrom(
        "WRITE_UNKNOWN",
        `Unexpected exception thrown inside send() for operation "${operation.operationId}"; transmission outcome is unknown`,
      );
    }
  };

  return {
    dispatch,
    getState(): DispatchObservationState {
      return {
        status,
        sendCalled,
        sendCompleted,
        sendThrew,
        dispatchCallCount,
        ...(blockError !== undefined ? { blockError: { ...blockError } } : {}),
      };
    },
    dispose(): void {
      disposed = true;
      forceInvalidateWritePermitAfterApply(permit);
    },
  };
}
