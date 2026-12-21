import { randomUUID } from "node:crypto";
import {
  checkAdapterPreconditions,
  evaluateBuildPlanAfterExecution,
  executeSequentialBuildPlan,
  executeSequentialRecoveryPlan,
  extractRecoverySourceRecords,
  type EvaluationHandoffPayload,
  type EvaluationTraceEvent,
  type ExecutionTraceEvent,
  type SequentialExecutionResult,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  doesApprovalMatchPlan,
  err,
  errFrom,
  isTerminalTaskPhase,
  ok,
  validateExecutionSummary,
  validateWorldCapabilities,
  verifyBuildPlanIntegrity,
  type DomainError,
  type ExecutionSummary,
  type ObservationProvenanceVerifier,
  type Policy,
  type RecoveryGuard,
  type Result,
  type TaskView,
  type WorldGate,
  type WorldPort,
} from "@voxelmind/shared";
import { type MonotonicWallClock, type TimerScheduler } from "./clock.js";
import {
  consumeExecutionOwnershipGrant,
  type ExecutionOwnershipGrant,
  type ExecutionRuntimeContext,
} from "./execution-context.js";
import { checkPlanAgainstCurrentPolicySync, createExecutionSyncGate } from "./execution-gate.js";
import { type TaskAuditLogger } from "./observability.js";
import { type ValidatedExecutionHandoff } from "./revalidation.js";
import { type ActiveExecutionScope, type ManagedWorldJournal } from "./service-bootstrap.js";
import { buildTaskViewFromEvents, extractTaskSummaryFromEvents } from "./task-view.js";
import { type WorldRegistry } from "./world-registry.js";

export type EvaluationHandoffHook = (
  handoff: EvaluationHandoffPayload,
) => Promise<Result<ExecutionSummary | TaskView>>;

export interface ExecutionRunnerHost {
  readonly registry: WorldRegistry;
  readonly clock: MonotonicWallClock;
  readonly scheduler: TimerScheduler;
  readonly auditLogger?: TaskAuditLogger;
  readonly enableFinalEvaluation?: boolean;
  readonly observationProvenanceVerifier?: ObservationProvenanceVerifier;
  readonly onExecutionReadyForEvaluation?: EvaluationHandoffHook;
  readonly onExecutionTrace?: (event: ExecutionTraceEvent) => void;
  readonly onEvaluationTrace?: (event: EvaluationTraceEvent) => void;
  readonly onExecutionScopeChanged?: (scope: ActiveExecutionScope | undefined) => void;
  getActiveExecutionId(taskId: string): string | undefined;
  isShuttingDown(): boolean;
  getWorldPort(canonicalWorldId: string): Result<WorldPort>;
  getPolicy(canonicalWorldId: string): Result<Policy>;
  inspectWorldGate(canonicalWorldId: string): Promise<Result<WorldGate>>;
}

export type RunValidatedExecutionInput = Readonly<{
  handoff: ValidatedExecutionHandoff;
  grant: ExecutionOwnershipGrant;
  runtimeContext: ExecutionRuntimeContext;
  journal: ManagedWorldJournal;
  verifyLockHeld: () => Result<true>;
}>;

/**
 * Coordinates M2 07/12 execution lifecycle from a verified M2 06 ValidatedExecutionHandoff:
 * REVALIDATING -> EXECUTING -> sequential BuildPlan execution -> EVALUATING (or terminal stop).
 *
 * Safety guarantees:
 * - Requires a single-use non-serializable ExecutionOwnershipGrant minted by ExecutionStartCoordinator
 * - Persists REVALIDATING -> EXECUTING durably BEFORE calling WorldPort.apply() (0 writes on commit failure)
 * - Hands off to EVALUATING on completion — NEVER fabricates COMPLETED without M2 09 target evaluation
 * - Preserves PARTIAL semantics whenever confirmedApplied > 0 or unknown > 0
 * - Cleans up active permit and runner ownership unconditionally in finally
 */
export class ExecutionRunner {
  private readonly host: ExecutionRunnerHost;
  private readonly evaluationHandoffByTaskId = new Map<string, EvaluationHandoffPayload>();
  private readonly evaluatedExecutionIds = new Set<string>();

  constructor(host: ExecutionRunnerHost) {
    this.host = host;
  }

  getEvaluationHandoff(taskId: string): EvaluationHandoffPayload | undefined {
    const h = this.evaluationHandoffByTaskId.get(taskId);
    return h !== undefined ? structuredClone(h) : undefined;
  }

  clearTaskState(taskId: string): void {
    this.evaluationHandoffByTaskId.delete(taskId);
  }

  clearAll(): void {
    this.evaluationHandoffByTaskId.clear();
    this.evaluatedExecutionIds.clear();
  }

  async runFromValidatedHandoff(
    input: RunValidatedExecutionInput,
  ): Promise<Result<ExecutionSummary | TaskView>> {
    const { handoff, grant, runtimeContext, journal, verifyLockHeld } = input;
    const { taskId, executionId, principalId, canonicalWorldId } = handoff;

    // 1. Consume single-use non-serializable ownership grant BEFORE touching anything!
    const grantRes = consumeExecutionOwnershipGrant(grant, {
      taskId,
      executionId,
      principalId,
      canonicalWorldId,
      planHash: handoff.plan.hash,
    });
    if (!grantRes.ok) {
      return grantRes;
    }

    try {
      // 2. Verify all Section 6 pre-EXECUTING conditions against authoritative durable journal
      const preCheck = await this.verifyPreExecutingConditions({
        handoff,
        runtimeContext,
        journal,
        verifyLockHeld,
      });

      if (!preCheck.ok) {
        const error = this.host.auditLogger?.sanitizeError(preCheck.error) ?? preCheck.error;
        if (error.code === "CANCELLED" || runtimeContext.cancelRequested) {
          const cancelErr = errFrom("CANCELLED", error.message).error;
          const summaryRes = await this.persistTerminalOutcome({
            journal,
            taskId,
            executionId,
            desiredStatus: "CANCELLED",
            summary: {
              taskId,
              executionId,
              status: "CANCELLED",
              confirmedApplied: [],
              confirmedNotApplied: [],
              notIssued: [],
              unknown: [],
              targetMismatches: [],
              targetUnverified: [],
              recoveryExcluded: [],
              errors: [cancelErr],
            },
            error: cancelErr,
          });
          if (!summaryRes.ok) {
            return summaryRes;
          }
          return err(cancelErr);
        }

        if (error.code === "JOURNAL_ERROR" || journal.getHealth().status !== "READY") {
          return err(error);
        }

        await this.persistTerminalOutcome({
          journal,
          taskId,
          executionId,
          desiredStatus: "FAILED",
          summary: {
            taskId,
            executionId,
            status: "FAILED",
            confirmedApplied: [],
            confirmedNotApplied: [],
            notIssued: [],
            unknown: [],
            targetMismatches: [],
            targetUnverified: [],
            recoveryExcluded: [],
            errors: [error],
          },
          error,
        });
        return err(error);
      }

      const { revision: revalRevision, worldPort } = preCheck.value;
      const immutablePlan = structuredClone(handoff.plan);

      // 3. Persist REVALIDATING -> EXECUTING durably BEFORE any WorldPort.apply() call!
      const toExecutingRes = await journal.append(taskId, revalRevision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `ev-executing-${executionId}`,
        at: this.host.clock.nowIso(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "REVALIDATING",
          toPhase: "EXECUTING",
        },
      });

      if (!toExecutingRes.ok) {
        if (toExecutingRes.error.code === "REVISION_CONFLICT") {
          // Concurrent cancel() committed CANCELLING right before EXECUTING!
          const reread = await journal.read(taskId);
          if (reread.ok) {
            const rereadSum = extractTaskSummaryFromEvents(reread.value);
            if (
              rereadSum.ok &&
              (rereadSum.value.phase === "CANCELLING" || rereadSum.value.phase === "CANCELLED")
            ) {
              const cancelErr = errFrom(
                "CANCELLED",
                "Task was cancelled immediately before entering EXECUTING (0 writes)",
              ).error;
              await this.persistTerminalOutcome({
                journal,
                taskId,
                executionId,
                desiredStatus: "CANCELLED",
                summary: {
                  taskId,
                  executionId,
                  status: "CANCELLED",
                  confirmedApplied: [],
                  confirmedNotApplied: [],
                  notIssued: [],
                  unknown: [],
                  targetMismatches: [],
                  targetUnverified: [],
                  recoveryExcluded: [],
                  errors: [cancelErr],
                },
                error: cancelErr,
              });
              return err(cancelErr);
            }
          }
        }
        // Store error or conflict -> 0 WorldPort.apply() calls!
        return toExecutingRes;
      }

      runtimeContext.currentPhase = "EXECUTING";
      const executingRevision = toExecutingRes.value.revision;
      this.host.auditLogger?.emit({
        event: "PHASE_CHANGED",
        taskId,
        worldId: canonicalWorldId,
        executionId,
        planHash: immutablePlan.hash,
        fromPhase: "REVALIDATING",
        toPhase: "EXECUTING",
        phase: "EXECUTING",
        budgetKind: "EXECUTION",
        elapsedMs: runtimeContext.budget.elapsedMs(),
        remainingBudgetMs: runtimeContext.budget.remainingMs(),
      });

      // 4. Construct synchronous WriteDispatch gate and execute BuildPlan operations sequentially
      const syncGate = createExecutionSyncGate({
        runtimeContext,
        plan: immutablePlan,
        registry: this.host.registry,
        worldPort,
        journal,
        getPolicy: (w) => this.host.getPolicy(w),
        verifyLockHeld,
        getActiveExecutionId: (t) => this.host.getActiveExecutionId(t),
        isHostShuttingDown: () => this.host.isShuttingDown(),
      });

      const commonTrace = (event: ExecutionTraceEvent): void => {
        if (event.kind === "WRITE_INTENT_DURABLE") {
          this.host.auditLogger?.emit({
            event: "WRITE_INTENT_PERSISTED",
            taskId,
            ...(immutablePlan.sourceTaskId !== undefined
              ? { sourceTaskId: immutablePlan.sourceTaskId }
              : {}),
            planKind: immutablePlan.kind,
            worldId: canonicalWorldId,
            executionId,
            planHash: immutablePlan.hash,
            operationId: event.operationId,
            phase: "EXECUTING",
            budgetKind: "EXECUTION",
            elapsedMs: runtimeContext.budget.elapsedMs(),
            remainingBudgetMs: runtimeContext.budget.remainingMs(),
          });
        } else if (event.kind === "WRITE_RESULT_DURABLE") {
          this.host.auditLogger?.emit({
            event: "WRITE_RESULT_PERSISTED",
            taskId,
            ...(immutablePlan.sourceTaskId !== undefined
              ? { sourceTaskId: immutablePlan.sourceTaskId }
              : {}),
            planKind: immutablePlan.kind,
            worldId: canonicalWorldId,
            executionId,
            planHash: immutablePlan.hash,
            operationId: event.operationId,
            phase: "EXECUTING",
            budgetKind: "EXECUTION",
            elapsedMs: runtimeContext.budget.elapsedMs(),
            remainingBudgetMs: runtimeContext.budget.remainingMs(),
            ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
          });
        }
        this.host.onExecutionTrace?.(event);
      };

      let execResult: SequentialExecutionResult;
      const activeScope: ActiveExecutionScope = {
        principalId,
        taskId,
        executionId,
        canonicalWorldId,
        planHash: immutablePlan.hash,
        planKind: immutablePlan.kind,
        policyVersion: immutablePlan.policyVersion,
        approvalId: runtimeContext.approvalId,
        ...(immutablePlan.sourceTaskId !== undefined
          ? { sourceTaskId: immutablePlan.sourceTaskId }
          : {}),
        allowedOperationIds: new Set(immutablePlan.operations.map((op) => op.operationId)),
      };

      if (immutablePlan.kind === "RECOVERY") {
        // Reconstruct RecoveryGuards strictly from durable source task journal (never from client input!)
        const guardsRes = await this.buildDurableRecoveryGuards({
          journal,
          canonicalWorldId,
          plan: immutablePlan,
        });
        if (!guardsRes.ok) {
          const safeGuardErr =
            this.host.auditLogger?.sanitizeError(guardsRes.error) ?? guardsRes.error;
          if (safeGuardErr.code === "JOURNAL_ERROR" || journal.getHealth().status !== "READY") {
            return err(safeGuardErr);
          }
          await this.persistTerminalOutcome({
            journal,
            taskId,
            executionId,
            desiredStatus: "FAILED",
            summary: {
              taskId,
              executionId,
              status: "FAILED",
              confirmedApplied: [],
              confirmedNotApplied: [],
              notIssued: [],
              unknown: [],
              targetMismatches: [],
              targetUnverified: [],
              recoveryExcluded: [],
              errors: [safeGuardErr],
            },
            error: safeGuardErr,
          });
          return err(safeGuardErr);
        }

        this.host.onExecutionScopeChanged?.(activeScope);
        try {
          execResult = await executeSequentialRecoveryPlan({
            taskId,
            executionId,
            canonicalWorldId,
            plan: immutablePlan,
            recoveryGuardsByOperationId: guardsRes.value,
            initialRevision: executingRevision,
            worldPort,
            journal,
            syncGate,
            budget: runtimeContext.budget,
            scheduler: {
              setTimeout: (callback, delayMs) => this.host.scheduler.schedule(delayMs, callback),
            },
            signal: runtimeContext.abortController.signal,
            nowIso: () => this.host.clock.nowIso(),
            onActiveIntentChanged: (permit) => {
              runtimeContext.activePermit = permit;
            },
            onTrace: commonTrace,
          });
        } finally {
          this.host.onExecutionScopeChanged?.(undefined);
        }
      } else {
        this.host.onExecutionScopeChanged?.(activeScope);
        try {
          execResult = await executeSequentialBuildPlan({
            taskId,
            executionId,
            canonicalWorldId,
            plan: immutablePlan,
            initialRevision: executingRevision,
            worldPort,
            journal,
            syncGate,
            budget: runtimeContext.budget,
            scheduler: {
              setTimeout: (callback, delayMs) => this.host.scheduler.schedule(delayMs, callback),
            },
            signal: runtimeContext.abortController.signal,
            nowIso: () => this.host.clock.nowIso(),
            onActiveIntentChanged: (permit) => {
              runtimeContext.activePermit = permit;
            },
            onTrace: commonTrace,
          });
        } finally {
          this.host.onExecutionScopeChanged?.(undefined);
        }
      }

      // 5. Handle READY_FOR_EVALUATION -> commit EXECUTING -> EVALUATING (NEVER COMPLETED!)
      if (execResult.status === "READY_FOR_EVALUATION") {
        const evalTransition = await this.transitionExecutingToEvaluating({
          journal,
          taskId,
          executionId,
          expectedRevision: execResult.revision,
          runtimeContext,
          handoff: execResult.handoff,
        });
        if (!evalTransition.ok) {
          return evalTransition;
        }
        if (evalTransition.value.kind === "CANCELLED_LATE") {
          this.host.auditLogger?.emit({
            event: "EXECUTION_STOPPED",
            taskId,
            worldId: canonicalWorldId,
            executionId,
            planHash: immutablePlan.hash,
            phase: evalTransition.value.summary.status,
            budgetKind: "EXECUTION",
            elapsedMs: runtimeContext.budget.elapsedMs(),
            remainingBudgetMs: runtimeContext.budget.remainingMs(),
            outcome: evalTransition.value.summary.status === "PARTIAL" ? "PARTIAL" : "CANCELLED",
            errorCode: "CANCELLED",
            confirmedAppliedCount: evalTransition.value.summary.confirmedApplied.length,
            confirmedNotAppliedCount: evalTransition.value.summary.confirmedNotApplied.length,
            notIssuedCount: evalTransition.value.summary.notIssued.length,
            unknownCount: evalTransition.value.summary.unknown.length,
          });
          return ok(evalTransition.value.summary);
        }

        if (evalTransition.value.kind === "BUDGET_EXHAUSTED") {
          this.host.auditLogger?.emit({
            event: "EXECUTION_STOPPED",
            taskId,
            worldId: canonicalWorldId,
            executionId,
            planHash: immutablePlan.hash,
            phase: evalTransition.value.summary.status,
            budgetKind: "EXECUTION",
            elapsedMs: runtimeContext.budget.elapsedMs(),
            remainingBudgetMs: runtimeContext.budget.remainingMs(),
            outcome: evalTransition.value.summary.status === "PARTIAL" ? "PARTIAL" : "FAILED",
            errorCode: "TIMEOUT",
            reason: "Execution time budget exhausted before EVALUATING handoff",
            confirmedAppliedCount: evalTransition.value.summary.confirmedApplied.length,
            confirmedNotAppliedCount: evalTransition.value.summary.confirmedNotApplied.length,
            notIssuedCount: evalTransition.value.summary.notIssued.length,
            unknownCount: evalTransition.value.summary.unknown.length,
          });
          return ok(evalTransition.value.summary);
        }

        runtimeContext.currentPhase = "EVALUATING";
        const finalHandoff: EvaluationHandoffPayload = {
          ...execResult.handoff,
          revision: evalTransition.value.revision,
          remainingExecutionMs: runtimeContext.budget.remainingMs(),
          handedOffAt: this.host.clock.nowIso(),
        };
        this.evaluationHandoffByTaskId.set(taskId, structuredClone(finalHandoff));
        this.host.auditLogger?.emit({
          event: "EVALUATION_HANDOFF",
          taskId,
          worldId: canonicalWorldId,
          executionId,
          planHash: immutablePlan.hash,
          fromPhase: "EXECUTING",
          toPhase: "EVALUATING",
          phase: "EVALUATING",
          budgetKind: "EXECUTION",
          elapsedMs: runtimeContext.budget.elapsedMs(),
          remainingBudgetMs: runtimeContext.budget.remainingMs(),
          outcome: "SUCCESS",
          confirmedAppliedCount: finalHandoff.confirmedApplied.length,
          confirmedNotAppliedCount: finalHandoff.confirmedNotApplied.length,
          notIssuedCount: finalHandoff.notIssued.length,
          unknownCount: finalHandoff.unknown.length,
        });

        if (this.host.onExecutionReadyForEvaluation !== undefined) {
          return await this.host.onExecutionReadyForEvaluation(structuredClone(finalHandoff));
        }

        // M2 09 Product Full-Target Post-Execution Final Evaluation (EVALUATING -> COMPLETED | PARTIAL | FAILED | CANCELLED)
        if (this.host.enableFinalEvaluation === true) {
          if (this.evaluatedExecutionIds.has(executionId)) {
            return errFrom(
              "FORBIDDEN",
              `Execution "${executionId}" has already been evaluated; duplicate evaluation is forbidden`,
            );
          }
          this.evaluatedExecutionIds.add(executionId);

          const evalRes = await evaluateBuildPlanAfterExecution({
            handoff: finalHandoff,
            worldPort,
            journal,
            syncGate,
            // Share the EXACT live ExecutionBudgetContext started at REVALIDATING entry!
            budget: runtimeContext.budget,
            scheduler: {
              setTimeout: (callback, delayMs) => this.host.scheduler.schedule(delayMs, callback),
            },
            signal: runtimeContext.abortController.signal,
            nowIso: () => this.host.clock.nowIso(),
            ...(this.host.observationProvenanceVerifier !== undefined
              ? { observationProvenanceVerifier: this.host.observationProvenanceVerifier }
              : {}),
            ...(this.host.onEvaluationTrace !== undefined
              ? { onTrace: this.host.onEvaluationTrace }
              : {}),
          });

          if (!evalRes.ok) {
            const safeErr = this.host.auditLogger?.sanitizeError(evalRes.error) ?? evalRes.error;
            return err(safeErr);
          }

          const evalOutcome = evalRes.value;
          const sanitizedSummary: ExecutionSummary = {
            ...evalOutcome.summary,
            errors: evalOutcome.summary.errors.map(
              (e) => this.host.auditLogger?.sanitizeError(e) ?? e,
            ),
          };
          const safeEvalError =
            evalOutcome.error !== undefined
              ? (this.host.auditLogger?.sanitizeError(evalOutcome.error) ?? evalOutcome.error)
              : undefined;

          if (evalOutcome.storeUncertain) {
            this.host.auditLogger?.emit({
              event: "EVALUATION_COMPLETED",
              taskId,
              worldId: canonicalWorldId,
              executionId,
              planHash: immutablePlan.hash,
              phase: runtimeContext.currentPhase,
              budgetKind: "EXECUTION",
              elapsedMs: runtimeContext.budget.elapsedMs(),
              remainingBudgetMs: runtimeContext.budget.remainingMs(),
              outcome: "FAILED",
              ...(safeEvalError !== undefined
                ? { errorCode: safeEvalError.code, reason: safeEvalError.message }
                : {}),
              confirmedAppliedCount: sanitizedSummary.confirmedApplied.length,
              confirmedNotAppliedCount: sanitizedSummary.confirmedNotApplied.length,
              notIssuedCount: sanitizedSummary.notIssued.length,
              unknownCount: sanitizedSummary.unknown.length,
              targetMismatchCount: sanitizedSummary.targetMismatches.length,
              targetUnverifiedCount: sanitizedSummary.targetUnverified.length,
            });
            return err(
              safeEvalError ??
                errFrom("JOURNAL_ERROR", "Journal store uncertain during final evaluation").error,
            );
          }

          const persistedEval = await this.persistFinalEvaluationOutcome({
            journal,
            taskId,
            executionId,
            runtimeContext,
            desiredStatus: evalOutcome.terminalStatus,
            summary: sanitizedSummary,
            ...(safeEvalError !== undefined ? { error: safeEvalError } : {}),
          });
          if (!persistedEval.ok) {
            // Result persistence failed -> NEVER return false COMPLETED!
            return persistedEval;
          }

          runtimeContext.currentPhase = persistedEval.value.status;
          this.host.auditLogger?.emit({
            event: "EVALUATION_COMPLETED",
            taskId,
            worldId: canonicalWorldId,
            executionId,
            planHash: immutablePlan.hash,
            fromPhase: "EVALUATING",
            toPhase: persistedEval.value.status,
            phase: persistedEval.value.status,
            budgetKind: "EXECUTION",
            elapsedMs: runtimeContext.budget.elapsedMs(),
            remainingBudgetMs: runtimeContext.budget.remainingMs(),
            outcome:
              persistedEval.value.status === "COMPLETED"
                ? "SUCCESS"
                : persistedEval.value.status === "PARTIAL"
                  ? "PARTIAL"
                  : persistedEval.value.status === "CANCELLED"
                    ? "CANCELLED"
                    : "FAILED",
            ...(persistedEval.value.errors[0] !== undefined
              ? {
                  errorCode: persistedEval.value.errors[0].code,
                  reason: persistedEval.value.errors[0].message,
                }
              : {}),
            confirmedAppliedCount: persistedEval.value.confirmedApplied.length,
            confirmedNotAppliedCount: persistedEval.value.confirmedNotApplied.length,
            notIssuedCount: persistedEval.value.notIssued.length,
            unknownCount: persistedEval.value.unknown.length,
            recoveryExcludedCount: persistedEval.value.recoveryExcluded.length,
            targetMismatchCount: persistedEval.value.targetMismatches.length,
            targetUnverifiedCount: persistedEval.value.targetUnverified.length,
          });
          return ok(persistedEval.value);
        }

        const latestEvents = await journal.read(taskId);
        if (!latestEvents.ok) {
          return latestEvents;
        }
        const gateRes = await this.host.inspectWorldGate(canonicalWorldId);
        if (!gateRes.ok) {
          return gateRes;
        }
        return buildTaskViewFromEvents(latestEvents.value, gateRes.value);
      }

      // 6. Handle STOPPED outcome (sanitize any untrusted adapter error messages!)
      const safeStopError =
        this.host.auditLogger?.sanitizeError(execResult.error) ?? execResult.error;
      if (execResult.storeUncertain) {
        this.host.auditLogger?.emit({
          event: "EXECUTION_STOPPED",
          taskId,
          worldId: canonicalWorldId,
          executionId,
          planHash: immutablePlan.hash,
          phase: runtimeContext.currentPhase,
          budgetKind: "EXECUTION",
          elapsedMs: runtimeContext.budget.elapsedMs(),
          remainingBudgetMs: runtimeContext.budget.remainingMs(),
          outcome: "FAILED",
          errorCode: safeStopError.code,
          reason: safeStopError.message,
          confirmedAppliedCount: execResult.ledger.confirmedApplied.length,
          confirmedNotAppliedCount: execResult.ledger.confirmedNotApplied.length,
          notIssuedCount: execResult.ledger.notIssued.length,
          unknownCount: execResult.ledger.unknown.length,
        });
        // Store failed / STORE_UNCERTAIN: NEVER claim durable terminal summary or success!
        return err(safeStopError);
      }

      const rawSummaryCandidate: ExecutionSummary =
        execResult.summary ??
        ({
          taskId,
          executionId,
          status: execResult.terminalStatus,
          confirmedApplied: [...execResult.ledger.confirmedApplied],
          confirmedNotApplied: [...execResult.ledger.confirmedNotApplied],
          notIssued: [...execResult.ledger.notIssued],
          unknown: [...execResult.ledger.unknown],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [...execResult.ledger.recoveryExcluded],
          errors: [...execResult.ledger.errors],
        } satisfies ExecutionSummary);

      const summaryCandidate: ExecutionSummary = {
        ...rawSummaryCandidate,
        errors: rawSummaryCandidate.errors.map((e) => this.host.auditLogger?.sanitizeError(e) ?? e),
      };

      const persisted = await this.persistTerminalOutcome({
        journal,
        taskId,
        executionId,
        desiredStatus: execResult.terminalStatus,
        summary: summaryCandidate,
        error: safeStopError,
      });
      if (!persisted.ok) {
        return persisted;
      }

      runtimeContext.currentPhase = persisted.value.status;
      this.host.auditLogger?.emit({
        event: "EXECUTION_STOPPED",
        taskId,
        worldId: canonicalWorldId,
        executionId,
        planHash: immutablePlan.hash,
        phase: persisted.value.status,
        budgetKind: "EXECUTION",
        elapsedMs: runtimeContext.budget.elapsedMs(),
        remainingBudgetMs: runtimeContext.budget.remainingMs(),
        outcome:
          persisted.value.status === "PARTIAL"
            ? "PARTIAL"
            : persisted.value.status === "CANCELLED"
              ? "CANCELLED"
              : "FAILED",
        errorCode: safeStopError.code,
        reason: safeStopError.message,
        confirmedAppliedCount: persisted.value.confirmedApplied.length,
        confirmedNotAppliedCount: persisted.value.confirmedNotApplied.length,
        notIssuedCount: persisted.value.notIssued.length,
        unknownCount: persisted.value.unknown.length,
      });
      return ok(persisted.value);
    } finally {
      runtimeContext.dispose();
    }
  }

  private async buildDurableRecoveryGuards(params: {
    journal: ManagedWorldJournal;
    canonicalWorldId: string;
    plan: Readonly<{
      kind: "BUILD" | "RECOVERY";
      sourceTaskId?: string;
      operations: readonly Readonly<{
        operationId: string;
        sourceOperationId?: string;
      }>[];
    }>;
  }): Promise<Result<ReadonlyMap<string, RecoveryGuard>>> {
    const { journal, canonicalWorldId, plan } = params;
    if (plan.kind !== "RECOVERY" || plan.sourceTaskId === undefined) {
      return errFrom("INVALID_INPUT", "RECOVERY execution requires sourceTaskId");
    }
    const srcRead = await journal.read(plan.sourceTaskId);
    if (!srcRead.ok) {
      return srcRead;
    }
    const extractedRes = extractRecoverySourceRecords(srcRead.value);
    if (!extractedRes.ok) {
      return extractedRes;
    }
    const source = extractedRes.value;
    if (source.worldId !== canonicalWorldId || source.kind !== "BUILD") {
      return errFrom(
        "FORBIDDEN",
        `Source task "${plan.sourceTaskId}" is not a valid BUILD task on world "${canonicalWorldId}"`,
      );
    }
    if (!isTerminalTaskPhase(source.phase)) {
      return errFrom(
        "INVALID_INPUT",
        `Source task "${plan.sourceTaskId}" is not in a terminal phase`,
      );
    }

    const guards = new Map<string, RecoveryGuard>();
    for (const op of plan.operations) {
      if (op.sourceOperationId === undefined) {
        continue;
      }
      const record = source.appliedBySourceOpId.get(op.sourceOperationId);
      if (record !== undefined) {
        guards.set(op.operationId, {
          sourceTaskId: source.sourceTaskId,
          sourceOperationId: record.sourceOperationId,
          ownershipEvidence: record.ownershipEvidence,
        });
      }
    }
    return ok(guards);
  }

  private async verifyPreExecutingConditions(params: {
    handoff: ValidatedExecutionHandoff;
    runtimeContext: ExecutionRuntimeContext;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
  }): Promise<Result<Readonly<{ revision: number; worldPort: WorldPort }>>> {
    const { handoff, runtimeContext, journal, verifyLockHeld } = params;
    const { taskId, executionId, principalId, canonicalWorldId } = handoff;

    if (runtimeContext.shuttingDown || this.host.isShuttingDown()) {
      return errFrom("WORLD_UNAVAILABLE", "Service is shutting down before EXECUTING");
    }
    if (runtimeContext.cancelRequested || runtimeContext.abortController.signal.aborted) {
      return errFrom("CANCELLED", "Execution cancelled before entering EXECUTING");
    }
    if (runtimeContext.budget.isExhausted()) {
      return errFrom("TIMEOUT", "Execution time budget exhausted before entering EXECUTING");
    }
    if (journal.getHealth().status !== "READY") {
      return errFrom("JOURNAL_ERROR", `World journal is in "${journal.getHealth().status}" state`);
    }
    const lockRes = verifyLockHeld();
    if (!lockRes.ok) {
      return lockRes;
    }

    const eventsRes = await journal.read(taskId);
    if (!eventsRes.ok) {
      return eventsRes;
    }
    const summaryRes = extractTaskSummaryFromEvents(eventsRes.value);
    if (!summaryRes.ok) {
      return summaryRes;
    }
    const s = summaryRes.value;

    if (s.phase === "CANCELLING" || s.phase === "CANCELLED") {
      return errFrom("CANCELLED", "Task is cancelling or cancelled before EXECUTING");
    }
    if (s.phase !== "REVALIDATING") {
      return errFrom(
        "INVALID_INPUT",
        `Task "${taskId}" must be in "REVALIDATING" phase to enter EXECUTING (current: "${s.phase}")`,
      );
    }
    if (s.worldId !== canonicalWorldId) {
      return errFrom("FORBIDDEN", "Durable task worldId does not match canonicalWorldId");
    }
    if (s.executionId !== executionId || s.executionPrincipalId !== principalId) {
      return errFrom("FORBIDDEN", "Durable executionId/principalId does not match handoff");
    }
    if (s.consumedApprovalId === undefined) {
      return errFrom("APPROVAL_REQUIRED", "No consumed approval recorded for execution");
    }
    const storedApproval = s.approvals.get(s.consumedApprovalId);
    if (storedApproval === undefined || !storedApproval.consumed) {
      return errFrom("APPROVAL_REQUIRED", "Consumed approval record is missing or unconsumed");
    }
    if (s.plan === undefined || s.plan.hash !== handoff.plan.hash) {
      return errFrom("STALE_PLAN", "Durable BuildPlan is missing or planHash changed");
    }
    const integrity = verifyBuildPlanIntegrity(s.plan);
    if (!integrity.ok) {
      return errFrom("STALE_PLAN", "Durable BuildPlan failed integrity verification");
    }
    if (!doesApprovalMatchPlan(storedApproval.approval, s.plan)) {
      return errFrom("STALE_PLAN", "Consumed approval does not match durable BuildPlan");
    }

    const quarantinedRes = await journal.listQuarantined(canonicalWorldId);
    if (!quarantinedRes.ok) {
      return quarantinedRes;
    }
    if (quarantinedRes.value.length > 0) {
      return errFrom(
        "WORLD_QUARANTINED",
        `World "${canonicalWorldId}" is quarantined before entering EXECUTING`,
      );
    }

    const policyCheck = checkPlanAgainstCurrentPolicySync(
      s.plan,
      canonicalWorldId,
      this.host.registry,
      (w) => this.host.getPolicy(w),
    );
    if (!policyCheck.ok) {
      return policyCheck;
    }

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }
    const capsVal = validateWorldCapabilities(worldPortRes.value.capabilities(), "capabilities");
    if (!capsVal.ok) {
      return capsVal;
    }
    const capPre = checkAdapterPreconditions(capsVal.value);
    if (!capPre.ok) {
      return capPre;
    }

    return ok({ revision: s.revision, worldPort: worldPortRes.value });
  }

  private async transitionExecutingToEvaluating(params: {
    journal: ManagedWorldJournal;
    taskId: string;
    executionId: string;
    expectedRevision: number;
    runtimeContext: ExecutionRuntimeContext;
    handoff: EvaluationHandoffPayload;
  }): Promise<
    Result<
      | Readonly<{ kind: "EVALUATING"; revision: number }>
      | Readonly<{ kind: "CANCELLED_LATE"; summary: ExecutionSummary }>
      | Readonly<{ kind: "BUDGET_EXHAUSTED"; summary: ExecutionSummary }>
    >
  > {
    const { journal, taskId, executionId, expectedRevision, runtimeContext, handoff } = params;

    if (runtimeContext.cancelRequested || runtimeContext.abortController.signal.aborted) {
      const cancelErr = errFrom(
        "CANCELLED",
        "Execution cancelled immediately before EVALUATING transition",
      ).error;
      const desiredStatus = handoff.confirmedApplied.length > 0 ? "PARTIAL" : "CANCELLED";
      const persisted = await this.persistTerminalOutcome({
        journal,
        taskId,
        executionId,
        desiredStatus,
        summary: {
          taskId,
          executionId,
          status: desiredStatus,
          confirmedApplied: [...handoff.confirmedApplied],
          confirmedNotApplied: [...handoff.confirmedNotApplied],
          notIssued: [...handoff.notIssued],
          unknown: [...handoff.unknown],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [...(handoff.recoveryExcluded ?? [])],
          errors: [cancelErr],
        },
        error: cancelErr,
      });
      if (!persisted.ok) {
        return persisted;
      }
      return ok({ kind: "CANCELLED_LATE", summary: persisted.value });
    }

    if (runtimeContext.budget.isExhausted()) {
      const timeoutErr = errFrom(
        "TIMEOUT",
        "Execution time budget exhausted immediately before EVALUATING transition",
      ).error;
      const desiredStatus =
        handoff.confirmedApplied.length > 0 || handoff.unknown.length > 0 ? "PARTIAL" : "FAILED";
      const persisted = await this.persistTerminalOutcome({
        journal,
        taskId,
        executionId,
        desiredStatus,
        summary: {
          taskId,
          executionId,
          status: desiredStatus,
          confirmedApplied: [...handoff.confirmedApplied],
          confirmedNotApplied: [...handoff.confirmedNotApplied],
          notIssued: [...handoff.notIssued],
          unknown: [...handoff.unknown],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [...(handoff.recoveryExcluded ?? [])],
          errors: [timeoutErr],
        },
        error: timeoutErr,
      });
      if (!persisted.ok) {
        return persisted;
      }
      return ok({ kind: "BUDGET_EXHAUSTED", summary: persisted.value });
    }

    const appendRes = await journal.append(taskId, expectedRevision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-evaluating-${executionId}`,
      at: this.host.clock.nowIso(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "EVALUATING",
      },
    });

    if (appendRes.ok) {
      return ok({ kind: "EVALUATING", revision: appendRes.value.revision });
    }

    if (appendRes.error.code === "REVISION_CONFLICT") {
      const reread = await journal.read(taskId);
      if (!reread.ok) {
        return reread;
      }
      const sRes = extractTaskSummaryFromEvents(reread.value);
      if (!sRes.ok) {
        return sRes;
      }
      if (sRes.value.phase === "CANCELLING" || sRes.value.phase === "CANCELLED") {
        const cancelErr = errFrom(
          "CANCELLED",
          "Execution cancelled concurrently before EVALUATING transition",
        ).error;
        const desiredStatus = handoff.confirmedApplied.length > 0 ? "PARTIAL" : "CANCELLED";
        const persisted = await this.persistTerminalOutcome({
          journal,
          taskId,
          executionId,
          desiredStatus,
          summary: {
            taskId,
            executionId,
            status: desiredStatus,
            confirmedApplied: [...handoff.confirmedApplied],
            confirmedNotApplied: [...handoff.confirmedNotApplied],
            notIssued: [...handoff.notIssued],
            unknown: [...handoff.unknown],
            targetMismatches: [],
            targetUnverified: [],
            recoveryExcluded: [],
            errors: [cancelErr],
          },
          error: cancelErr,
        });
        if (!persisted.ok) {
          return persisted;
        }
        return ok({ kind: "CANCELLED_LATE", summary: persisted.value });
      }
    }

    return appendRes;
  }

  private async persistFinalEvaluationOutcome(params: {
    journal: ManagedWorldJournal;
    taskId: string;
    executionId: string;
    runtimeContext: ExecutionRuntimeContext;
    desiredStatus: "COMPLETED" | "CANCELLED" | "FAILED" | "PARTIAL";
    summary: ExecutionSummary;
    error?: DomainError;
  }): Promise<Result<ExecutionSummary>> {
    const { journal, taskId, executionId, runtimeContext, desiredStatus, summary, error } = params;
    const MAX_RETRIES = 12;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const readRes = await journal.read(taskId);
      if (!readRes.ok) {
        return readRes;
      }
      const sumRes = extractTaskSummaryFromEvents(readRes.value);
      if (!sumRes.ok) {
        return sumRes;
      }
      const s = sumRes.value;

      if (isTerminalTaskPhase(s.phase)) {
        if (s.result !== undefined) {
          return ok(structuredClone(s.result));
        }
        return ok(structuredClone(summary));
      }

      const hasAppliedOrUnknown =
        summary.confirmedApplied.length > 0 ||
        summary.unknown.length > 0 ||
        s.progress.confirmedApplied > 0 ||
        s.progress.unknown > 0;

      // Enforce cancellation & deadline right before durable final commit!
      let effectiveStatus: "COMPLETED" | "CANCELLED" | "FAILED" | "PARTIAL" = desiredStatus;
      let effectiveErrors: readonly DomainError[] = summary.errors;
      let effectiveError: DomainError | undefined = error;

      if (
        s.phase === "CANCELLING" ||
        runtimeContext.cancelRequested ||
        runtimeContext.abortController.signal.aborted
      ) {
        const cancelErr = errFrom(
          "CANCELLED",
          "Execution cancelled while committing final evaluation outcome",
        ).error;
        effectiveStatus = hasAppliedOrUnknown ? "PARTIAL" : "CANCELLED";
        effectiveErrors = summary.errors.some((e) => e.code === "CANCELLED")
          ? summary.errors
          : [...summary.errors, cancelErr];
        effectiveError = cancelErr;
      } else if (effectiveStatus === "COMPLETED" && runtimeContext.budget.isExhausted()) {
        const timeoutErr = errFrom(
          "TIMEOUT",
          "Execution time budget expired before durable COMPLETED commit",
        ).error;
        effectiveStatus = hasAppliedOrUnknown ? "PARTIAL" : "FAILED";
        effectiveErrors = [...summary.errors, timeoutErr];
        effectiveError = timeoutErr;
      } else if (effectiveStatus !== "COMPLETED" && hasAppliedOrUnknown) {
        effectiveStatus = "PARTIAL";
      }

      const effectiveSummaryVal = validateExecutionSummary({
        ...summary,
        status: effectiveStatus,
        errors: effectiveErrors,
      });
      if (!effectiveSummaryVal.ok) {
        return effectiveSummaryVal;
      }
      const effectiveSummary = effectiveSummaryVal.value;

      // Step A: Persist SUMMARY first (only if not yet saved or if status was downgraded by concurrent cancel/timeout)
      if (s.result === undefined || s.result.status !== effectiveSummary.status) {
        const sumEventId =
          s.result === undefined
            ? `ev-eval-summary-${executionId}`
            : `ev-eval-summary-${executionId}-${effectiveStatus.toLowerCase()}-${randomUUID()}`;
        const sumAppend = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: sumEventId,
          at: this.host.clock.nowIso(),
          kind: "SUMMARY",
          payload: { summary: effectiveSummary },
        });
        if (!sumAppend.ok) {
          if (sumAppend.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return sumAppend;
        }
        continue;
      }

      // Step B: If transitioning to CANCELLED from EVALUATING, transition to CANCELLING first per TASK_PHASE_TRANSITIONS
      if (effectiveStatus === "CANCELLED" && s.phase !== "CANCELLING") {
        const toCancelling = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-eval-cancelling-${randomUUID()}`,
          at: this.host.clock.nowIso(),
          kind: "TASK",
          payload: {
            eventType: "PHASE_CHANGED",
            fromPhase: s.phase,
            toPhase: "CANCELLING",
            reason: "CANCELLED",
            error: {
              phase: s.phase,
              code: "CANCELLED",
              message: effectiveError?.message ?? "Execution cancelled during final evaluation",
            },
          },
        });
        if (!toCancelling.ok) {
          if (toCancelling.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return toCancelling;
        }
        continue;
      }

      // Step C: Commit terminal PHASE_CHANGED (EVALUATING -> COMPLETED | PARTIAL | FAILED, or CANCELLING -> CANCELLED | PARTIAL)
      const toTerminal = await journal.append(taskId, s.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId:
          effectiveStatus === "COMPLETED"
            ? `ev-eval-completed-${executionId}`
            : `ev-eval-${effectiveStatus.toLowerCase()}-${randomUUID()}`,
        at: this.host.clock.nowIso(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: s.phase,
          toPhase: effectiveStatus,
          ...(effectiveError !== undefined
            ? {
                reason: effectiveError.code,
                error: {
                  phase: s.phase,
                  code: effectiveError.code,
                  message: effectiveError.message,
                },
              }
            : {}),
        },
      });
      if (toTerminal.ok) {
        return ok(structuredClone(effectiveSummary));
      }
      if (toTerminal.error.code !== "REVISION_CONFLICT") {
        return toTerminal;
      }
    }

    return errFrom(
      "REVISION_CONFLICT",
      `Unable to persist final evaluation outcome for task "${taskId}" after retries`,
    );
  }

  private async persistTerminalOutcome(params: {
    journal: ManagedWorldJournal;
    taskId: string;
    executionId: string;
    desiredStatus: "CANCELLED" | "FAILED" | "PARTIAL";
    summary: ExecutionSummary;
    error: DomainError;
  }): Promise<Result<ExecutionSummary>> {
    const { journal, taskId, executionId, desiredStatus, summary, error } = params;
    const MAX_RETRIES = 12;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const readRes = await journal.read(taskId);
      if (!readRes.ok) {
        return readRes;
      }
      const sumRes = extractTaskSummaryFromEvents(readRes.value);
      if (!sumRes.ok) {
        return sumRes;
      }
      const s = sumRes.value;

      if (isTerminalTaskPhase(s.phase)) {
        if (s.result !== undefined) {
          return ok(structuredClone(s.result));
        }
        return ok(structuredClone(summary));
      }

      const hasAppliedOrUnknown =
        summary.confirmedApplied.length > 0 ||
        summary.unknown.length > 0 ||
        s.progress.confirmedApplied > 0 ||
        s.progress.unknown > 0;

      // Respect TASK_PHASE_TRANSITIONS: CANCELLING can only move to CANCELLED or PARTIAL!
      const effectiveStatus: "CANCELLED" | "FAILED" | "PARTIAL" = hasAppliedOrUnknown
        ? "PARTIAL"
        : s.phase === "CANCELLING"
          ? "CANCELLED"
          : desiredStatus;

      const effectiveSummaryVal = validateExecutionSummary({
        ...summary,
        status: effectiveStatus,
      });
      if (!effectiveSummaryVal.ok) {
        return effectiveSummaryVal;
      }
      const effectiveSummary = effectiveSummaryVal.value;

      // Step A: Persist SUMMARY first if not yet saved
      if (s.result === undefined) {
        const sumAppend = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-exec-summary-${executionId}`,
          at: this.host.clock.nowIso(),
          kind: "SUMMARY",
          payload: { summary: effectiveSummary },
        });
        if (!sumAppend.ok) {
          if (sumAppend.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return sumAppend;
        }
        continue;
      }

      // Step B: If transitioning to CANCELLED from a non-CANCELLING phase, transition to CANCELLING first
      if (effectiveStatus === "CANCELLED" && s.phase !== "CANCELLING") {
        const toCancelling = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-exec-cancelling-${randomUUID()}`,
          at: this.host.clock.nowIso(),
          kind: "TASK",
          payload: {
            eventType: "PHASE_CHANGED",
            fromPhase: s.phase,
            toPhase: "CANCELLING",
            reason: "CANCELLED",
            error: {
              phase: s.phase,
              code: "CANCELLED",
              message: error.message,
            },
          },
        });
        if (!toCancelling.ok) {
          if (toCancelling.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return toCancelling;
        }
        continue;
      }

      // Step C: Commit terminal PHASE_CHANGED
      const toTerminal = await journal.append(taskId, s.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `ev-exec-${effectiveStatus.toLowerCase()}-${randomUUID()}`,
        at: this.host.clock.nowIso(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: s.phase,
          toPhase: effectiveStatus,
          reason: error.code,
          error: {
            phase: s.phase,
            code: error.code,
            message: error.message,
          },
        },
      });
      if (toTerminal.ok) {
        return ok(structuredClone(effectiveSummary));
      }
      if (toTerminal.error.code !== "REVISION_CONFLICT") {
        return toTerminal;
      }
    }

    return errFrom(
      "REVISION_CONFLICT",
      `Unable to persist terminal execution outcome for task "${taskId}" after retries`,
    );
  }
}
