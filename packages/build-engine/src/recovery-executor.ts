import {
  AIR_BLOCK_ID,
  errFrom,
  isNonEmptyId,
  isPositionInRegion,
  validateRecoveryGuard,
  verifyBuildPlanIntegrity,
  type BuildPlan,
  type DomainError,
  type JournalPort,
  type Operation,
  type RecoveryGuard,
  type Result,
  type WorldPort,
  type WriteReceipt,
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
import {
  type EvaluationHandoffPayload,
  type ExecutionBudgetView,
  type ExecutionCallScheduler,
  type ExecutionTraceEvent,
  type SequentialExecutionResult,
} from "./executor.js";
import { normalizeRecoveryExclusions } from "./recovery-planner.js";
import { persistWriteIntent, type SingleUseWritePermit } from "./write-intent.js";
import { classifyWriteOutcome, persistWriteResult } from "./write-result.js";

export type ExecuteSequentialRecoveryInput = Readonly<{
  taskId: string;
  executionId: string;
  canonicalWorldId: string;
  plan: BuildPlan;
  recoveryGuardsByOperationId: ReadonlyMap<string, RecoveryGuard>;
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

function verifyRecoveryPlanPreconditions(
  plan: BuildPlan,
  taskId: string,
  canonicalWorldId: string,
): Result<Readonly<{ sourceTaskId: string }>> {
  const integrity = verifyBuildPlanIntegrity(plan);
  if (!integrity.ok) {
    return errFrom(
      "STALE_PLAN",
      `Approved RECOVERY plan failed integrity check: ${integrity.error.message}`,
    );
  }
  if (plan.kind !== "RECOVERY") {
    return errFrom(
      "UNSUPPORTED",
      `Sequential recovery executor only supports "RECOVERY" plans (got "${plan.kind}")`,
    );
  }
  if (plan.taskId !== taskId || plan.worldId !== canonicalWorldId) {
    return errFrom(
      "STALE_PLAN",
      "Approved RECOVERY plan taskId/worldId does not match execution context",
    );
  }
  if (!isNonEmptyId(plan.sourceTaskId) || plan.sourceTaskId === plan.taskId) {
    return errFrom("INVALID_INPUT", "Approved RECOVERY plan is missing a valid sourceTaskId");
  }
  if (plan.operations.length === 0) {
    return errFrom("RECOVERY_UNAVAILABLE", "Approved RECOVERY plan contains 0 operations");
  }

  const seenOpIds = new Set<string>();
  const seenSourceOpIds = new Set<string>();

  for (let i = 0; i < plan.operations.length; i += 1) {
    const op = plan.operations[i];
    if (op === undefined) {
      return errFrom("INVALID_INPUT", `BuildPlan.operations[${i}] is missing`);
    }
    if (seenOpIds.has(op.operationId)) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY plan contains duplicate operationId "${op.operationId}"`,
      );
    }
    seenOpIds.add(op.operationId);

    if (!isNonEmptyId(op.sourceOperationId)) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operation "${op.operationId}" is missing sourceOperationId`,
      );
    }
    if (seenSourceOpIds.has(op.sourceOperationId)) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY plan duplicates sourceOperationId "${op.sourceOperationId}"`,
      );
    }
    seenSourceOpIds.add(op.sourceOperationId);

    if (op.before === AIR_BLOCK_ID || op.after !== AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        `RECOVERY operation "${op.operationId}" must restore a placed solid block to minecraft:air`,
      );
    }
    if (!isPositionInRegion(op.position, plan.region)) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `RECOVERY operation "${op.operationId}" position is outside approved region`,
      );
    }
  }

  return { ok: true, value: { sourceTaskId: plan.sourceTaskId } };
}

function makeStoppedRecoveryResult(params: {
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

function checkSyncGuardsBeforeRecoveryStep(
  syncGate: ExecutionSyncGate,
  taskId: string,
  executionId: string,
  signal: AbortSignal,
  operation?: Operation,
): Result<true> {
  if (syncGate.isShuttingDown()) {
    return errFrom("WORLD_UNAVAILABLE", "Service is shutting down; stopping sequential recovery");
  }
  if (!syncGate.isExecutorOwner(taskId, executionId)) {
    return errFrom("FORBIDDEN", "Executor lost ownership of active recovery execution");
  }
  if (syncGate.getActiveExecutionId(taskId) !== executionId) {
    return errFrom("FORBIDDEN", "Active executionId mismatch in sequential recovery executor");
  }
  if (syncGate.isCancelled() || signal.aborted) {
    return errFrom("CANCELLED", "Recovery execution cancelled");
  }
  const phase = syncGate.getCurrentPhase();
  if (phase !== "EXECUTING") {
    const code = phase === "CANCELLING" || phase === "CANCELLED" ? "CANCELLED" : "INVALID_INPUT";
    return errFrom(code, `Task phase is "${phase}" (expected "EXECUTING")`);
  }
  if (syncGate.isBudgetExhausted()) {
    return errFrom("TIMEOUT", "Execution time budget exhausted during recovery");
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
 * Sequential single-loop RECOVERY block execution engine (M2 10/12, AT-05, FR-10).
 *
 * Reuses ALL M2 07/08 safety primitives (SingleUseWritePermit, synchronous WriteDispatch,
 * WRITE_INTENT -> apply -> WRITE_RESULT durability, shared 120s/10s monotonic budget,
 * UNKNOWN world quarantine, 0 auto-reissue), with RECOVERY-specific rules:
 * - Passes validated `RecoveryGuard` (sourceTaskId, sourceOperationId, ownershipEvidence) to
 *   `WorldPort.apply()` so ownership + current before-block match + air restoration execute
 *   inside one atomic adapter boundary.
 * - On per-coordinate confirmed `NOT_APPLIED` caused by `WORLD_CONFLICT` or `OWNERSHIP_UNPROVEN`:
 *   records durable `WRITE_RESULT(NOT_APPLIED)` and appends `RecoveryExclusion`, then safely
 *   CONTINUES to process the remaining approved recovery operations.
 * - On ANY common stop condition (`UNKNOWN`, `CANCELLED`, `TIMEOUT`, `POLICY_CHANGED`,
 *   `JOURNAL_ERROR`, `WORLD_QUARANTINED`, `WORLD_UNAVAILABLE`, ownership/lock loss, shutdown):
 *   STOPS IMMEDIATELY with 0 retries and 0 subsequent writes.
 */
export async function executeSequentialRecoveryPlan(
  input: ExecuteSequentialRecoveryInput,
): Promise<SequentialExecutionResult> {
  const {
    taskId,
    executionId,
    canonicalWorldId,
    plan,
    recoveryGuardsByOperationId,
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

  const immutablePlan = structuredClone(plan);
  const ledger = createExecutionOutcomeLedger(taskId, executionId, immutablePlan);
  let currentRevision = input.initialRevision;

  // Step 0: Verify RECOVERY plan preconditions
  const planCheck = verifyRecoveryPlanPreconditions(immutablePlan, taskId, canonicalWorldId);
  if (!planCheck.ok) {
    ledger.errors.push(planCheck.error);
    return makeStoppedRecoveryResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: planCheck.error,
      storeUncertain: false,
      hasUnresolvedWrite: false,
    });
  }
  const sourceTaskId = planCheck.value.sourceTaskId;

  const initialGuard = checkSyncGuardsBeforeRecoveryStep(syncGate, taskId, executionId, signal);
  if (!initialGuard.ok) {
    const isCancel = initialGuard.error.code === "CANCELLED";
    const isStoreErr = initialGuard.error.code === "JOURNAL_ERROR";
    if (!isCancel) {
      ledger.errors.push(initialGuard.error);
    }
    return makeStoppedRecoveryResult({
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
    return makeStoppedRecoveryResult({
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
    return makeStoppedRecoveryResult({
      ledger,
      stopKind: "FAILED",
      revision: currentRevision,
      error: qErr,
      storeUncertain: false,
      hasUnresolvedWrite: true,
    });
  }

  // Main sequential recovery loop (approved reverse-applied order; concurrency = 1; 0 retries)
  const ops = immutablePlan.operations;
  for (let i = 0; i < ops.length; i += 1) {
    const operation = ops[i];
    if (operation === undefined || operation.sourceOperationId === undefined) {
      continue;
    }

    // 1. Pre-intent synchronous guards
    const preGuard = checkSyncGuardsBeforeRecoveryStep(
      syncGate,
      taskId,
      executionId,
      signal,
      operation,
    );
    if (!preGuard.ok) {
      const isCancel = preGuard.error.code === "CANCELLED";
      const isStoreErr = preGuard.error.code === "JOURNAL_ERROR";
      if (!isCancel) {
        ledger.errors.push(preGuard.error);
      }
      return makeStoppedRecoveryResult({
        ledger,
        stopKind: isCancel ? "CANCELLED" : "FAILED",
        revision: currentRevision,
        error: preGuard.error,
        storeUncertain: isStoreErr,
        hasUnresolvedWrite: false,
      });
    }

    // 2. Verify RecoveryGuard exists & matches sourceTaskId/sourceOperationId BEFORE persisting intent
    const rawGuard = recoveryGuardsByOperationId.get(operation.operationId);
    const guardVal =
      rawGuard !== undefined ? validateRecoveryGuard(rawGuard, "recoveryGuard") : undefined;
    if (
      guardVal === undefined ||
      !guardVal.ok ||
      guardVal.value.sourceTaskId !== sourceTaskId ||
      guardVal.value.sourceOperationId !== operation.sourceOperationId
    ) {
      // Missing/invalid ownership guard -> 0 world writes on this coordinate; record exclusion & continue
      ledger.processedOperationIds.add(operation.operationId);
      ledger.notIssued.push(operation.operationId);
      ledger.recoveryExcluded.push({
        sourceOperationId: operation.sourceOperationId,
        position: { ...operation.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      ledger.errors.push(
        errFrom(
          "OWNERSHIP_UNPROVEN",
          `Missing or invalid RecoveryGuard for source operation "${operation.sourceOperationId}"`,
        ).error,
      );
      onProgressUpdated?.(snapshotExecutionLedger(ledger));
      continue;
    }
    const recoveryGuard = guardVal.value;

    // 3. Ensure 0 quarantined causes exist before persisting the next WRITE_INTENT
    const preIntentQuarantine = await journal.listQuarantined(canonicalWorldId);
    if (!preIntentQuarantine.ok) {
      ledger.errors.push(preIntentQuarantine.error);
      return makeStoppedRecoveryResult({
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
        `World "${canonicalWorldId}" became quarantined before recovery operation "${operation.operationId}"`,
      ).error;
      ledger.errors.push(qErr);
      return makeStoppedRecoveryResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: qErr,
        storeUncertain: false,
        hasUnresolvedWrite: true,
      });
    }

    // 4. Persist WRITE_INTENT durably (including sourceOperationId) & mint SingleUseWritePermit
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
            `Recovery execution cancelled before WRITE_INTENT for operation "${operation.operationId}" was committed`,
          ).error;
          return makeStoppedRecoveryResult({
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
      return makeStoppedRecoveryResult({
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

    onActiveIntentChanged?.(permit);

    // 5. Post-intent quarantine & sync guards check
    let preApplyBlockError: DomainError | undefined;

    const postIntentQuarantine = await journal.listQuarantined(canonicalWorldId);
    if (!postIntentQuarantine.ok) {
      onActiveIntentChanged?.(undefined);
      ledger.hasWriteResultPersistenceFailure = true;
      ledger.errors.push(postIntentQuarantine.error);
      return makeStoppedRecoveryResult({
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
        `Unexpected quarantine state detected after WRITE_INTENT for recovery operation "${operation.operationId}"`,
      ).error;
    }

    if (preApplyBlockError === undefined) {
      const postIntentGuard = checkSyncGuardsBeforeRecoveryStep(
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
        `Execution time budget exhausted before calling WorldPort.apply for recovery operation "${operation.operationId}"`,
      ).error;
    }

    // 6. Invoke WorldPort.apply(..., RecoveryGuard) with synchronous WriteDispatch boundary
    let applyResult: Result<WriteReceipt> | undefined;
    let applyThrew = false;
    let callTimedOut = false;

    const dispatchHandle = createOperationWriteDispatch({
      taskId,
      executionId,
      canonicalWorldId,
      planHash: immutablePlan.hash,
      planKind: "RECOVERY",
      sourceTaskId,
      recoveryGuard,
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
              structuredClone(recoveryGuard),
            );
          } catch {
            applyThrew = true;
          }

          if (applyPromise !== undefined) {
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
                `WorldPort.apply cancelled while waiting for recovery operation "${operation.operationId}"`,
              );
            } else {
              applyResult = errFrom(
                "TIMEOUT",
                `WorldPort.apply exceeded per-call timeout (${callTimeoutMs}ms) for recovery operation "${operation.operationId}"`,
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
      dispatchHandle.dispose();
      onActiveIntentChanged?.(undefined);
    }

    const dispatchState: DispatchObservationState = dispatchHandle.getState();

    // 7. Strict 4-way classification (APPLIED | NOT_APPLIED | NOT_ISSUED | UNKNOWN)
    const classified = classifyWriteOutcome({
      executionId,
      operation,
      dispatchState,
      applyResult,
      applyThrew,
      callTimedOut,
      ...(preApplyBlockError !== undefined ? { preApplyBlockError } : {}),
    });

    // 8. Durably persist WRITE_RESULT BEFORE advancing or exposing confirmedApplied!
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
      ledger.hasWriteResultPersistenceFailure = true;
      ledger.errors.push(persistRes.error);
      return makeStoppedRecoveryResult({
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

    // 9. Update ledger strictly AFTER durable WRITE_RESULT
    ledger.processedOperationIds.add(operation.operationId);
    let isSkippableCoordinateExclusion = false;

    if (classified.outcome === "APPLIED") {
      ledger.confirmedApplied.push(operation.operationId);
      ledger.lastAppliedOperationId = operation.operationId;
      if (classified.ownershipEvidence !== undefined) {
        ledger.ownershipEvidenceByOp.set(operation.operationId, classified.ownershipEvidence);
      }
    } else if (classified.outcome === "NOT_APPLIED") {
      ledger.confirmedNotApplied.push(operation.operationId);
      ledger.errors.push(classified.error);
      if (
        classified.error.code === "WORLD_CONFLICT" ||
        classified.error.code === "OWNERSHIP_UNPROVEN"
      ) {
        isSkippableCoordinateExclusion = true;
        ledger.recoveryExcluded.push({
          sourceOperationId: operation.sourceOperationId,
          position: { ...operation.position },
          reason: classified.error.code,
        });
      }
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

    // 10. Common stop conditions stop IMMEDIATELY; only individual confirmed NOT_APPLIED
    //     WORLD_CONFLICT / OWNERSHIP_UNPROVEN skips to the next approved recovery coordinate!
    if (classified.outcome !== "APPLIED" && !isSkippableCoordinateExclusion) {
      const isCancelledStop =
        (classified.outcome === "NOT_ISSUED" && classified.error.code === "CANCELLED") ||
        ((syncGate.isCancelled() || signal.aborted) && classified.outcome !== "UNKNOWN");
      return makeStoppedRecoveryResult({
        ledger,
        stopKind: isCancelledStop ? "CANCELLED" : "FAILED",
        revision: currentRevision,
        error: classified.error,
        storeUncertain: false,
        hasUnresolvedWrite: classified.outcome === "UNKNOWN",
      });
    }

    // 11. Check cancellation / shutdown between operations
    if (
      syncGate.isCancelled() ||
      signal.aborted ||
      syncGate.getCurrentPhase() === "CANCELLING" ||
      syncGate.getCurrentPhase() === "CANCELLED"
    ) {
      const cancelErr = errFrom(
        "CANCELLED",
        `Recovery execution cancelled after operation "${operation.operationId}"`,
      ).error;
      ledger.errors.push(cancelErr);
      return makeStoppedRecoveryResult({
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
        `Service shutdown requested after recovery operation "${operation.operationId}"`,
      ).error;
      ledger.errors.push(shutErr);
      return makeStoppedRecoveryResult({
        ledger,
        stopKind: "FAILED",
        revision: currentRevision,
        error: shutErr,
        storeUncertain: false,
        hasUnresolvedWrite: false,
      });
    }
  }

  // Post-loop guards before handing off to EVALUATING
  const finalGuard = checkSyncGuardsBeforeRecoveryStep(syncGate, taskId, executionId, signal);
  if (!finalGuard.ok) {
    const isCancel = finalGuard.error.code === "CANCELLED";
    const isStoreErr = finalGuard.error.code === "JOURNAL_ERROR";
    ledger.errors.push(finalGuard.error);
    return makeStoppedRecoveryResult({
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
    return makeStoppedRecoveryResult({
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
      `World "${canonicalWorldId}" still has ${finalQuarantine.value.length} unresolved quarantined write(s) after recovery loop`,
    ).error;
    ledger.errors.push(qErr);
    return makeStoppedRecoveryResult({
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

  const normalizedExclusions = normalizeRecoveryExclusions(ledger.recoveryExcluded);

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
    recoveryExcluded: normalizedExclusions,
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
