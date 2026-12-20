import {
  AIR_BLOCK_ID,
  errFrom,
  isPositionInRegion,
  verifyBuildPlanIntegrity,
  type BuildPlan,
  type Cell,
  type DomainError,
  type ExecutionSummary,
  type JournalPort,
  type Operation,
  type RecoveryExclusion,
  type Result,
  type Vec3,
  type WorldPort,
  type WriteReceipt,
  type WriteResultOutcome,
} from "@voxelmind/shared";
import {
  createOperationWriteDispatch,
  type DispatchObservationState,
  type ExecutionSyncGate,
} from "./dispatch-gate.js";
import {
  buildStoppedExecutionSummary,
  createExecutionOutcomeLedger,
  resolveStoppedTerminalStatus,
  snapshotExecutionLedger,
  type ExecutionOutcomeLedger,
  type ExecutionOutcomeSnapshot,
} from "./execution-progress.js";
import { persistWriteIntent, type SingleUseWritePermit } from "./write-intent.js";
import { classifyWriteOutcome, persistWriteResult } from "./write-result.js";

export type ExecutionTraceEventKind =
  | "WRITE_INTENT_START"
  | "WRITE_INTENT_DURABLE"
  | "APPLY_START"
  | "DISPATCH_CHECK"
  | "SEND_INVOKED"
  | "RECEIPT_RECEIVED"
  | "WRITE_RESULT_START"
  | "WRITE_RESULT_DURABLE"
  | "OPERATION_COMPLETED";

export type ExecutionTraceEvent = Readonly<{
  kind: ExecutionTraceEventKind;
  taskId: string;
  executionId: string;
  operationIndex: number;
  operationId: string;
  revision?: number;
  sequence?: number;
  outcome?: WriteResultOutcome;
}>;

/**
 * Explicit M2 07 -> M2 09 evaluation handoff payload.
 * Sequential execution NEVER marks a task COMPLETED; it hands off the full target,
 * confirmed outcomes, ownership evidence, and remaining execution budget to EVALUATING.
 */
export type EvaluationHandoffPayload = Readonly<{
  taskId: string;
  executionId: string;
  canonicalWorldId: string;
  revision: number;
  plan: BuildPlan;
  target: readonly Cell[];
  confirmedApplied: readonly string[];
  confirmedNotApplied: readonly string[];
  notIssued: readonly string[];
  unknown: readonly string[];
  recoveryExcluded?: readonly RecoveryExclusion[];
  ownershipEvidenceByOperationId: Readonly<Record<string, string>>;
  remainingExecutionMs: number;
  handedOffAt: string;
}>;

export interface ExecutionCallTimerHandle {
  cancel(): void;
}

export interface ExecutionCallScheduler {
  setTimeout(callback: () => void, delayMs: number): ExecutionCallTimerHandle;
}

export interface ExecutionBudgetView {
  remainingMs(): number;
  nextCallTimeoutMs(): number;
  isExhausted(): boolean;
}

export type ExecuteSequentialPlanInput = Readonly<{
  taskId: string;
  executionId: string;
  canonicalWorldId: string;
  plan: BuildPlan;
  initialRevision: number;
  worldPort: WorldPort;
  journal: JournalPort;
  syncGate: ExecutionSyncGate;
  budget: ExecutionBudgetView;
  scheduler?: ExecutionCallScheduler;
  signal: AbortSignal;
  nowIso: () => string;
  onActiveIntentChanged?: (permit: SingleUseWritePermit | undefined) => void;
  onProgressUpdated?: (snapshot: ExecutionOutcomeSnapshot) => void;
  onTrace?: (event: ExecutionTraceEvent) => void;
}>;

export type SequentialExecutionResult =
  | Readonly<{
      status: "READY_FOR_EVALUATION";
      revision: number;
      ledger: ExecutionOutcomeSnapshot;
      handoff: EvaluationHandoffPayload;
    }>
  | Readonly<{
      status: "STOPPED";
      stopKind: "CANCELLED" | "FAILED";
      terminalStatus: "CANCELLED" | "FAILED" | "PARTIAL";
      revision: number;
      ledger: ExecutionOutcomeSnapshot;
      summary?: ExecutionSummary;
      error: DomainError;
      storeUncertain: boolean;
      hasUnresolvedWrite: boolean;
    }>;

const DEFAULT_SCHEDULER: ExecutionCallScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, Math.max(0, Math.floor(delayMs)));
    timer.unref?.();
    return {
      cancel() {
        clearTimeout(timer);
      },
    };
  },
};

function compareYxz(a: Vec3, b: Vec3): number {
  if (a.y !== b.y) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  return a.z - b.z;
}

function verifyPlanExecutionPreconditions(
  plan: BuildPlan,
  taskId: string,
  canonicalWorldId: string,
): Result<true> {
  const integrity = verifyBuildPlanIntegrity(plan);
  if (!integrity.ok) {
    return errFrom(
      "STALE_PLAN",
      `Approved BuildPlan failed integrity check: ${integrity.error.message}`,
    );
  }
  if (plan.kind !== "BUILD") {
    return errFrom(
      "UNSUPPORTED",
      `Sequential build executor only supports "BUILD" plans (got "${plan.kind}")`,
    );
  }
  if (plan.taskId !== taskId || plan.worldId !== canonicalWorldId) {
    return errFrom(
      "STALE_PLAN",
      "Approved BuildPlan taskId/worldId does not match execution context",
    );
  }

  const seenOpIds = new Set<string>();
  let prevOp: Operation | undefined;
  for (let i = 0; i < plan.operations.length; i += 1) {
    const op = plan.operations[i];
    if (op === undefined) {
      return errFrom("INVALID_INPUT", `BuildPlan.operations[${i}] is missing`);
    }
    if (seenOpIds.has(op.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `BuildPlan contains duplicate operationId "${op.operationId}"`,
      );
    }
    seenOpIds.add(op.operationId);

    if (op.before !== AIR_BLOCK_ID || op.after === AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        `Operation "${op.operationId}" violates initial BUILD rule (air -> allowed solid block)`,
      );
    }
    if (!isPositionInRegion(op.position, plan.region)) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `Operation "${op.operationId}" position is outside approved BuildPlan region`,
      );
    }
    if (prevOp !== undefined && compareYxz(prevOp.position, op.position) >= 0) {
      return errFrom(
        "INVALID_INPUT",
        `BuildPlan.operations is not in canonical (y, x, z) ascending order at index ${i}`,
      );
    }
    prevOp = op;
  }

  return { ok: true, value: true };
}

function makeStoppedResult(params: {
  ledger: ExecutionOutcomeLedger;
  stopKind: "CANCELLED" | "FAILED";
  revision: number;
  error: DomainError;
  storeUncertain: boolean;
  hasUnresolvedWrite: boolean;
}): Extract<SequentialExecutionResult, { status: "STOPPED" }> {
  const { ledger, stopKind, revision, error, storeUncertain, hasUnresolvedWrite } = params;
  const terminalStatus = resolveStoppedTerminalStatus(ledger, stopKind);
  const ledgerSnapshot = snapshotExecutionLedger(ledger);

  if (storeUncertain) {
    return {
      status: "STOPPED",
      stopKind,
      terminalStatus,
      revision,
      ledger: ledgerSnapshot,
      error: { ...error },
      storeUncertain: true,
      hasUnresolvedWrite,
    };
  }

  const summaryRes = buildStoppedExecutionSummary(ledger, stopKind, error);
  return {
    status: "STOPPED",
    stopKind,
    terminalStatus,
    revision,
    ledger: ledgerSnapshot,
    ...(summaryRes.ok ? { summary: summaryRes.value } : {}),
    error: { ...error },
    storeUncertain: false,
    hasUnresolvedWrite,
  };
}

function checkSyncGuardsBeforeStep(
  syncGate: ExecutionSyncGate,
  taskId: string,
  executionId: string,
  signal: AbortSignal,
  operation?: Operation,
): Result<true> {
  if (syncGate.isShuttingDown()) {
    return errFrom("WORLD_UNAVAILABLE", "Service is shutting down; stopping sequential execution");
  }
  if (!syncGate.isExecutorOwner(taskId, executionId)) {
    return errFrom("FORBIDDEN", "Executor lost ownership of active execution");
  }
  if (syncGate.getActiveExecutionId(taskId) !== executionId) {
    return errFrom("FORBIDDEN", "Active executionId mismatch in sequential executor");
  }
  if (syncGate.isCancelled() || signal.aborted) {
    return errFrom("CANCELLED", "Execution cancelled");
  }
  const phase = syncGate.getCurrentPhase();
  if (phase !== "EXECUTING") {
    const code = phase === "CANCELLING" || phase === "CANCELLED" ? "CANCELLED" : "INVALID_INPUT";
    return errFrom(code, `Task phase is "${phase}" (expected "EXECUTING")`);
  }
  if (syncGate.isBudgetExhausted()) {
    return errFrom("TIMEOUT", "Execution time budget exhausted");
  }
  if (!syncGate.isJournalHealthySync()) {
    return errFrom("JOURNAL_ERROR", "Journal store is not in READY state");
  }
  const lockRes = syncGate.verifyLockHeldSync();
  if (!lockRes.ok) {
    return lockRes;
  }
  const policyRes = syncGate.checkCurrentPolicySync();
  if (!policyRes.ok) {
    return policyRes;
  }
  if (operation !== undefined) {
    const capRes = syncGate.checkCapabilitiesSync(operation);
    if (!capRes.ok) {
      return capRes;
    }
  }
  return { ok: true, value: true };
}

/**
 * Sequential single-loop block execution engine (M2 07/12).
 *
 * Guarantees:
 * - Strict sequential execution in approved BuildPlan (y, x, z) order (concurrency = 1, 0 retries)
 * - Durable WRITE_INTENT + SingleUseWritePermit minted BEFORE WorldPort.apply()
 * - All final checks and send() run synchronously inside WriteDispatch (0 await between check & send)
 * - Durable WRITE_RESULT recorded BEFORE advancing to next operation or updating confirmedApplied
 * - Immediate stop on any NOT_APPLIED, NOT_ISSUED, UNKNOWN, cancellation, timeout, policy change,
 *   lock loss, or journal error
 * - Hands off to EVALUATING upon completing all operations — NEVER produces COMPLETED
 */
export async function executeSequentialBuildPlan(
  input: ExecuteSequentialPlanInput,
): Promise<SequentialExecutionResult> {
  const {
    taskId,
    executionId,
    canonicalWorldId,
    plan,
    worldPort,
    journal,
    syncGate,
    budget,
    signal,
    nowIso,
    onActiveIntentChanged,
    onProgressUpdated,
    onTrace,
  } = input;
  const scheduler = input.scheduler ?? DEFAULT_SCHEDULER;

  // Snapshot an immutable deep clone of the approved plan so external mutation cannot affect execution
  const immutablePlan = structuredClone(plan);
  const ledger = createExecutionOutcomeLedger(taskId, executionId, immutablePlan);
  let currentRevision = input.initialRevision;

  // Step 0: Verify plan integrity & canonical ordering without mutating or re-sorting
  const planCheck = verifyPlanExecutionPreconditions(immutablePlan, taskId, canonicalWorldId);
  if (!planCheck.ok) {
    ledger.errors.push(planCheck.error);
    return makeStoppedResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: planCheck.error,
      storeUncertain: false,
      hasUnresolvedWrite: false,
    });
  }

  // Verify initial runtime guards and 0 pre-existing quarantine causes
  const initialGuard = checkSyncGuardsBeforeStep(syncGate, taskId, executionId, signal);
  if (!initialGuard.ok) {
    const isCancel = initialGuard.error.code === "CANCELLED";
    const isStoreErr = initialGuard.error.code === "JOURNAL_ERROR";
    if (!isCancel) {
      ledger.errors.push(initialGuard.error);
    }
    return makeStoppedResult({
      ledger,
      stopKind: isCancel ? "CANCELLED" : "FAILED",
      revision: currentRevision,
      error: initialGuard.error,
      storeUncertain: isStoreErr,
      hasUnresolvedWrite: false,
    });
  }

  const initialQuarantine = await journal.listQuarantined(canonicalWorldId);
  if (!initialQuarantine.ok) {
    ledger.errors.push(initialQuarantine.error);
    return makeStoppedResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: initialQuarantine.error,
      storeUncertain: initialQuarantine.error.code === "JOURNAL_ERROR",
      hasUnresolvedWrite: false,
    });
  }
  if (initialQuarantine.value.length > 0) {
    const qErr = errFrom(
      "WORLD_QUARANTINED",
      `World "${canonicalWorldId}" has ${initialQuarantine.value.length} pre-existing quarantined write(s)`,
    ).error;
    ledger.errors.push(qErr);
    return makeStoppedResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: qErr,
      storeUncertain: false,
      hasUnresolvedWrite: true,
    });
  }

  // Main sequential execution loop (strictly 1 operation at a time; NO Promise.all; NO retries)
  const ops = immutablePlan.operations;
  for (let i = 0; i < ops.length; i += 1) {
    const operation = ops[i];
    if (operation === undefined) {
      continue;
    }

    // 1. Pre-intent synchronous guards (ownership, cancel, budget, lock, policy, capabilities)
    const preGuard = checkSyncGuardsBeforeStep(syncGate, taskId, executionId, signal, operation);
    if (!preGuard.ok) {
      const isCancel = preGuard.error.code === "CANCELLED";
      const isStoreErr = preGuard.error.code === "JOURNAL_ERROR";
      if (!isCancel) {
        ledger.errors.push(preGuard.error);
      }
      return makeStoppedResult({
        ledger,
        stopKind: isCancel ? "CANCELLED" : "FAILED",
        revision: currentRevision,
        error: preGuard.error,
        storeUncertain: isStoreErr,
        hasUnresolvedWrite: false,
      });
    }

    // 2. Ensure 0 quarantined causes exist before persisting the next WRITE_INTENT
    const preIntentQuarantine = await journal.listQuarantined(canonicalWorldId);
    if (!preIntentQuarantine.ok) {
      ledger.errors.push(preIntentQuarantine.error);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: preIntentQuarantine.error,
        storeUncertain: preIntentQuarantine.error.code === "JOURNAL_ERROR",
        hasUnresolvedWrite: false,
      });
    }
    if (preIntentQuarantine.value.length > 0) {
      const qErr = errFrom(
        "WORLD_QUARANTINED",
        `World "${canonicalWorldId}" became quarantined before operation "${operation.operationId}"`,
      ).error;
      ledger.errors.push(qErr);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: qErr,
        storeUncertain: false,
        hasUnresolvedWrite: true,
      });
    }

    // 3. Persist WRITE_INTENT durably & mint non-serializable SingleUseWritePermit
    onTrace?.({
      kind: "WRITE_INTENT_START",
      taskId,
      executionId,
      operationIndex: i,
      operationId: operation.operationId,
    });

    const intentRes = await persistWriteIntent({
      journal,
      taskId,
      executionId,
      canonicalWorldId,
      plan: immutablePlan,
      operation,
      operationIndex: i,
      expectedRevision: currentRevision,
      processedOperationIds: ledger.processedOperationIds,
      nowIso,
    });

    if (!intentRes.ok) {
      // Check if concurrent cancel() won the revision race before WRITE_INTENT was committed
      if (intentRes.error.code === "REVISION_CONFLICT") {
        const reread = await journal.read(taskId);
        if (reread.ok) {
          currentRevision = reread.value.length;
        }
        if (
          syncGate.isCancelled() ||
          signal.aborted ||
          syncGate.getCurrentPhase() === "CANCELLING" ||
          syncGate.getCurrentPhase() === "CANCELLED"
        ) {
          const cancelErr = errFrom(
            "CANCELLED",
            `Execution cancelled before WRITE_INTENT for operation "${operation.operationId}" was committed`,
          ).error;
          return makeStoppedResult({
            ledger,
            stopKind: "CANCELLED",
            revision: currentRevision,
            error: cancelErr,
            storeUncertain: false,
            hasUnresolvedWrite: false,
          });
        }
      }

      const isStoreUncertain =
        intentRes.error.code === "JOURNAL_ERROR" || !syncGate.isJournalHealthySync();
      ledger.errors.push(intentRes.error);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: intentRes.error,
        storeUncertain: isStoreUncertain,
        hasUnresolvedWrite: isStoreUncertain,
      });
    }

    const { permit, revision: intentRevision, sequence: intentSequence } = intentRes.value;
    currentRevision = intentRevision;

    onTrace?.({
      kind: "WRITE_INTENT_DURABLE",
      taskId,
      executionId,
      operationIndex: i,
      operationId: operation.operationId,
      revision: intentRevision,
      sequence: intentSequence,
    });

    // Register this EXACT single in-flight permit on the syncGate so WriteDispatch allows ONLY
    // this newly committed intent and still blocks any external/pre-existing/UNKNOWN quarantine!
    onActiveIntentChanged?.(permit);

    // 4. Verify post-intent quarantine list contains strictly ONLY this single active intent
    let preApplyBlockError: DomainError | undefined;

    const postIntentQuarantine = await journal.listQuarantined(canonicalWorldId);
    if (!postIntentQuarantine.ok) {
      onActiveIntentChanged?.(undefined);
      ledger.hasWriteResultPersistenceFailure = true;
      ledger.errors.push(postIntentQuarantine.error);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: postIntentQuarantine.error,
        storeUncertain: true,
        hasUnresolvedWrite: true,
      });
    }
    const onlyOwnIntent =
      postIntentQuarantine.value.length === 1 &&
      postIntentQuarantine.value[0]?.taskId === taskId &&
      postIntentQuarantine.value[0]?.operationId === operation.operationId;
    if (!onlyOwnIntent) {
      preApplyBlockError = errFrom(
        "WORLD_QUARANTINED",
        `Unexpected quarantine state detected after WRITE_INTENT for operation "${operation.operationId}"`,
      ).error;
    }

    // Re-check sync guards & remaining call timeout right after WRITE_INTENT fsync (catches cancel/timeout during intent append!)
    if (preApplyBlockError === undefined) {
      const postIntentGuard = checkSyncGuardsBeforeStep(
        syncGate,
        taskId,
        executionId,
        signal,
        operation,
      );
      if (!postIntentGuard.ok) {
        preApplyBlockError = postIntentGuard.error;
      }
    }

    const callTimeoutMs = budget.nextCallTimeoutMs();
    if (preApplyBlockError === undefined && callTimeoutMs <= 0) {
      preApplyBlockError = errFrom(
        "TIMEOUT",
        `Execution time budget exhausted before calling WorldPort.apply for operation "${operation.operationId}"`,
      ).error;
    }

    // 5. Invoke WorldPort.apply() with synchronous WriteDispatch boundary (unless blocked pre-apply)
    let applyResult: Result<WriteReceipt> | undefined;
    let applyThrew = false;
    let callTimedOut = false;

    const dispatchHandle = createOperationWriteDispatch({
      taskId,
      executionId,
      canonicalWorldId,
      planHash: immutablePlan.hash,
      operation,
      permit,
      syncGate,
      signal,
      isCallTimedOut: () => callTimedOut,
      onDispatchCheck: (opId) => {
        onTrace?.({
          kind: "DISPATCH_CHECK",
          taskId,
          executionId,
          operationIndex: i,
          operationId: opId,
        });
      },
      onBeforeSend: (opId) => {
        onTrace?.({
          kind: "SEND_INVOKED",
          taskId,
          executionId,
          operationIndex: i,
          operationId: opId,
        });
      },
    });

    try {
      if (preApplyBlockError === undefined) {
        onTrace?.({
          kind: "APPLY_START",
          taskId,
          executionId,
          operationIndex: i,
          operationId: operation.operationId,
        });

        let resolveAbortFallback: ((kind: "TIMED_OUT" | "CANCELLED") => void) | undefined;
        const abortFallbackPromise = new Promise<"TIMED_OUT" | "CANCELLED">((resolve) => {
          resolveAbortFallback = resolve;
        });

        const callAbortController = new AbortController();
        const onParentAbort = (): void => {
          if (!callAbortController.signal.aborted) {
            callAbortController.abort(signal.reason);
          }
          queueMicrotask(() => {
            if (!dispatchHandle.getState().sendCalled) {
              dispatchHandle.dispose();
            }
            resolveAbortFallback?.("CANCELLED");
          });
        };
        if (signal.aborted) {
          onParentAbort();
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }

        const timerHandle = scheduler.setTimeout(() => {
          callTimedOut = true;
          if (!callAbortController.signal.aborted) {
            callAbortController.abort(new Error("CALL_TIMEOUT"));
          }
          // If adapter ignores AbortSignal and hasn't called send(), dispose dispatch immediately
          // after giving a microtask turn for well-behaved abort handlers to settle.
          queueMicrotask(() => {
            if (!dispatchHandle.getState().sendCalled) {
              dispatchHandle.dispose();
            }
            resolveAbortFallback?.("TIMED_OUT");
          });
        }, callTimeoutMs);

        try {
          let applyPromise: Promise<Result<WriteReceipt>> | undefined;
          try {
            applyPromise = worldPort.apply(
              canonicalWorldId,
              structuredClone(operation),
              dispatchHandle.dispatch,
              callAbortController.signal,
            );
          } catch {
            applyThrew = true;
          }

          if (applyPromise !== undefined) {
            // Prevent unhandled rejection if timeout/cancel settles before a misbehaving adapter rejects
            applyPromise.catch(() => undefined);

            const raced = await Promise.race([
              applyPromise.then(
                (res) => ({ kind: "SETTLED" as const, res }),
                () => ({ kind: "THREW" as const }),
              ),
              abortFallbackPromise.then((fb) => ({ kind: fb })),
            ]);

            if (raced.kind === "SETTLED") {
              applyResult = raced.res;
            } else if (raced.kind === "THREW") {
              applyThrew = true;
            } else if (raced.kind === "CANCELLED") {
              applyResult = errFrom(
                "CANCELLED",
                `WorldPort.apply cancelled while waiting for operation "${operation.operationId}"`,
              );
            } else {
              applyResult = errFrom(
                "TIMEOUT",
                `WorldPort.apply exceeded per-call timeout (${callTimeoutMs}ms) for operation "${operation.operationId}"`,
              );
            }
          }
        } finally {
          timerHandle.cancel();
          signal.removeEventListener("abort", onParentAbort);
        }

        onTrace?.({
          kind: "RECEIPT_RECEIVED",
          taskId,
          executionId,
          operationIndex: i,
          operationId: operation.operationId,
        });
      }
    } finally {
      // Permanently invalidate dispatch & permit so stashed adapter references can NEVER fire later!
      dispatchHandle.dispose();
      onActiveIntentChanged?.(undefined);
    }

    const dispatchState: DispatchObservationState = dispatchHandle.getState();

    // 6. Classify into strict 4-way WriteResultOutcome (APPLIED | NOT_APPLIED | NOT_ISSUED | UNKNOWN)
    const classified = classifyWriteOutcome({
      executionId,
      operation,
      dispatchState,
      applyResult,
      applyThrew,
      callTimedOut,
      ...(preApplyBlockError !== undefined ? { preApplyBlockError } : {}),
    });

    // 7. Durably persist WRITE_RESULT BEFORE advancing or exposing confirmedApplied!
    onTrace?.({
      kind: "WRITE_RESULT_START",
      taskId,
      executionId,
      operationIndex: i,
      operationId: operation.operationId,
      outcome: classified.outcome,
    });

    const persistRes = await persistWriteResult({
      journal,
      taskId,
      executionId,
      operationId: operation.operationId,
      operationIndex: i,
      expectedRevision: currentRevision,
      classified,
      nowIso,
    });

    if (!persistRes.ok) {
      // WRITE_RESULT failed to commit durably!
      // NEVER count as confirmedApplied, NEVER advance to next operation, leave WRITE_INTENT quarantine intact!
      ledger.hasWriteResultPersistenceFailure = true;
      ledger.errors.push(persistRes.error);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: persistRes.error,
        storeUncertain: true,
        hasUnresolvedWrite: true,
      });
    }

    currentRevision = persistRes.value.revision;

    onTrace?.({
      kind: "WRITE_RESULT_DURABLE",
      taskId,
      executionId,
      operationIndex: i,
      operationId: operation.operationId,
      revision: persistRes.value.revision,
      sequence: persistRes.value.sequence,
      outcome: classified.outcome,
    });

    // 8. Update confirmed ledger ONLY AFTER durable WRITE_RESULT fsync succeeded
    ledger.processedOperationIds.add(operation.operationId);
    if (classified.outcome === "APPLIED") {
      ledger.confirmedApplied.push(operation.operationId);
      ledger.lastAppliedOperationId = operation.operationId;
      if (classified.ownershipEvidence !== undefined) {
        ledger.ownershipEvidenceByOp.set(operation.operationId, classified.ownershipEvidence);
      }
    } else if (classified.outcome === "NOT_APPLIED") {
      ledger.confirmedNotApplied.push(operation.operationId);
      ledger.errors.push(classified.error);
    } else if (classified.outcome === "NOT_ISSUED") {
      ledger.notIssued.push(operation.operationId);
      ledger.errors.push(classified.error);
    } else {
      ledger.unknown.push(operation.operationId);
      ledger.errors.push(classified.error);
    }

    onTrace?.({
      kind: "OPERATION_COMPLETED",
      taskId,
      executionId,
      operationIndex: i,
      operationId: operation.operationId,
      revision: currentRevision,
      outcome: classified.outcome,
    });
    onProgressUpdated?.(snapshotExecutionLedger(ledger));

    // 9. Immediate stop on ANY non-APPLIED outcome (0 automatic retries, 0 subsequent issues!)
    if (classified.outcome !== "APPLIED") {
      const isCancelledStop =
        (classified.outcome === "NOT_ISSUED" && classified.error.code === "CANCELLED") ||
        ((syncGate.isCancelled() || signal.aborted) && classified.outcome !== "UNKNOWN");
      return makeStoppedResult({
        ledger,
        stopKind: isCancelledStop ? "CANCELLED" : "FAILED",
        revision: currentRevision,
        error: classified.error,
        storeUncertain: false,
        hasUnresolvedWrite: classified.outcome === "UNKNOWN",
      });
    }

    // 10. If explicit cancellation arrived while this APPLIED write was in flight, stop before next op!
    if (
      syncGate.isCancelled() ||
      signal.aborted ||
      syncGate.getCurrentPhase() === "CANCELLING" ||
      syncGate.getCurrentPhase() === "CANCELLED"
    ) {
      const cancelErr = errFrom(
        "CANCELLED",
        `Execution cancelled after operation "${operation.operationId}" was durably applied`,
      ).error;
      ledger.errors.push(cancelErr);
      return makeStoppedResult({
        ledger,
        stopKind: "CANCELLED",
        revision: currentRevision,
        error: cancelErr,
        storeUncertain: false,
        hasUnresolvedWrite: false,
      });
    }

    if (syncGate.isShuttingDown()) {
      const shutErr = errFrom(
        "WORLD_UNAVAILABLE",
        `Service shutdown requested after operation "${operation.operationId}" was applied`,
      ).error;
      ledger.errors.push(shutErr);
      return makeStoppedResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: shutErr,
        storeUncertain: false,
        hasUnresolvedWrite: false,
      });
    }
  }

  // Post-loop final checks before handing off to EVALUATING (NEVER COMPLETED!)
  const finalGuard = checkSyncGuardsBeforeStep(syncGate, taskId, executionId, signal);
  if (!finalGuard.ok) {
    const isCancel = finalGuard.error.code === "CANCELLED";
    const isStoreErr = finalGuard.error.code === "JOURNAL_ERROR";
    ledger.errors.push(finalGuard.error);
    return makeStoppedResult({
      ledger,
      stopKind: isCancel ? "CANCELLED" : "FAILED",
      revision: currentRevision,
      error: finalGuard.error,
      storeUncertain: isStoreErr,
      hasUnresolvedWrite: false,
    });
  }

  const finalQuarantine = await journal.listQuarantined(canonicalWorldId);
  if (!finalQuarantine.ok) {
    ledger.errors.push(finalQuarantine.error);
    return makeStoppedResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: finalQuarantine.error,
      storeUncertain: true,
      hasUnresolvedWrite: true,
    });
  }
  if (finalQuarantine.value.length > 0) {
    const qErr = errFrom(
      "WORLD_QUARANTINED",
      `World "${canonicalWorldId}" still has ${finalQuarantine.value.length} unresolved quarantined write(s) after execution loop`,
    ).error;
    ledger.errors.push(qErr);
    return makeStoppedResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: qErr,
      storeUncertain: false,
      hasUnresolvedWrite: true,
    });
  }

  const ownershipEvidenceByOperationId: Record<string, string> = {};
  for (const [opId, evidence] of ledger.ownershipEvidenceByOp.entries()) {
    ownershipEvidenceByOperationId[opId] = evidence;
  }

  const handoff: EvaluationHandoffPayload = {
    taskId,
    executionId,
    canonicalWorldId,
    revision: currentRevision,
    plan: structuredClone(immutablePlan),
    target: structuredClone(immutablePlan.target),
    confirmedApplied: [...ledger.confirmedApplied],
    confirmedNotApplied: [...ledger.confirmedNotApplied],
    notIssued: [...ledger.notIssued],
    unknown: [...ledger.unknown],
    ownershipEvidenceByOperationId,
    remainingExecutionMs: budget.remainingMs(),
    handedOffAt: nowIso(),
  };

  return {
    status: "READY_FOR_EVALUATION",
    revision: currentRevision,
    ledger: snapshotExecutionLedger(ledger),
    handoff,
  };
}
