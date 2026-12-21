import { randomUUID } from "node:crypto";
import {
  revalidateStoredBuildPlan,
  type EvaluationHandoffPayload,
  type EvaluationTraceEvent,
  type ExecutionTraceEvent,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  doesApprovalMatchPlan,
  err,
  errFrom,
  isNonEmptyId,
  isTerminalTaskPhase,
  ok,
  validatePolicy,
  verifyBuildPlanIntegrity,
  type DomainError,
  type ExecutionSummary,
  type JournalEvent,
  type ObservationProvenanceVerifier,
  type Policy,
  type Result,
  type TaskView,
  type WorldGate,
  type WorldPort,
} from "@voxelmind/shared";
import { type ApprovalExpirationManager } from "./approval-expiration.js";
import { type MonotonicWallClock, type TimerScheduler } from "./clock.js";
import {
  createExecutionRuntimeContext,
  disposeExecutionOwnershipGrant,
  mintExecutionOwnershipGrant,
  type ExecutionRuntimeContext,
} from "./execution-context.js";
import { ExecutionRunner, type EvaluationHandoffHook } from "./execution-runner.js";
import { type TaskAuditLogger } from "./observability.js";
import {
  createExecutionBudgetContext,
  runExecutionRevalidation,
  type ExecutionBudgetContext,
  type ValidatedExecutionHandoff,
} from "./revalidation.js";
import { type ActiveExecutionScope, type ManagedWorldJournal } from "./service-bootstrap.js";
import {
  buildTaskViewFromEvents,
  extractTaskSummaryFromEvents,
  type TaskJournalSummary,
} from "./task-view.js";
import { type WorldRegistry } from "./world-registry.js";

export type ExecutionHandoffHook = (
  handoff: ValidatedExecutionHandoff,
) => Promise<Result<ExecutionSummary | TaskView>>;

export interface ExecutionStartHostContext {
  readonly registry: WorldRegistry;
  readonly clock: MonotonicWallClock;
  readonly scheduler: TimerScheduler;
  readonly expiration: ApprovalExpirationManager;
  readonly auditLogger?: TaskAuditLogger;
  readonly enableSequentialExecution?: boolean;
  readonly enableFinalEvaluation?: boolean;
  readonly observationProvenanceVerifier?: ObservationProvenanceVerifier;
  readonly onRevalidationSucceeded?: ExecutionHandoffHook;
  readonly onExecutionReadyForEvaluation?: EvaluationHandoffHook;
  readonly onExecutionTrace?: (event: ExecutionTraceEvent) => void;
  readonly onEvaluationTrace?: (event: EvaluationTraceEvent) => void;
  readonly onExecutionScopeChanged?: (scope: ActiveExecutionScope | undefined) => void;
  isAcceptingWork(): boolean;
  locateTaskAcrossWorlds(taskId: string): Promise<
    Result<
      Readonly<{
        canonicalWorldId: string;
        journal: ManagedWorldJournal;
        verifyLockHeld: () => Result<true>;
        events: readonly JournalEvent[];
      }>
    >
  >;
  getWorldPort(canonicalWorldId: string): Result<WorldPort>;
  getPolicy(canonicalWorldId: string): Result<Policy>;
  inspectWorldGate(canonicalWorldId: string): Promise<Result<WorldGate>>;
}

interface ActiveExecutionRunner {
  readonly runtimeContext: ExecutionRuntimeContext;
  donePromise: Promise<void>;
}

/**
 * Coordinates TaskService.execute(), atomic JournalPort.startExecution() commit,
 * concurrent/idempotent execution re-queries, execution time budget start,
 * full-region REVALIDATING, and single-ownership handoff to M2 07 ExecutionRunner.
 *
 * Guarantees:
 * - Single atomic startExecution commit per task (1 executionId, 1 approval consumption, 1 EXECUTION_STARTED)
 * - Idempotent re-queries with matching (principalId, consumedApprovalId) return existing status/result
 *   even after original approval expiry or restart INTERRUPTED, without creating new executions or resetting budget
 * - Never retries startExecution with a newly fabricated executionId on uncertain store errors
 * - Single-use ExecutionOwnershipGrant minted strictly for the sole startExecution winner
 */
export class ExecutionStartCoordinator {
  private readonly host: ExecutionStartHostContext;
  private readonly runner: ExecutionRunner;
  private readonly activeByTaskId = new Map<string, ActiveExecutionRunner>();
  private readonly budgetByTaskId = new Map<string, ExecutionBudgetContext>();
  private readonly handoffByTaskId = new Map<string, ValidatedExecutionHandoff>();
  private shuttingDown = false;

  constructor(host: ExecutionStartHostContext) {
    this.host = host;
    this.runner = new ExecutionRunner({
      registry: host.registry,
      clock: host.clock,
      scheduler: host.scheduler,
      ...(host.auditLogger !== undefined ? { auditLogger: host.auditLogger } : {}),
      ...(host.enableFinalEvaluation !== undefined
        ? { enableFinalEvaluation: host.enableFinalEvaluation }
        : {}),
      ...(host.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: host.observationProvenanceVerifier }
        : {}),
      ...(host.onExecutionReadyForEvaluation !== undefined
        ? { onExecutionReadyForEvaluation: host.onExecutionReadyForEvaluation }
        : {}),
      ...(host.onExecutionTrace !== undefined ? { onExecutionTrace: host.onExecutionTrace } : {}),
      ...(host.onEvaluationTrace !== undefined
        ? { onEvaluationTrace: host.onEvaluationTrace }
        : {}),
      ...(host.onExecutionScopeChanged !== undefined
        ? { onExecutionScopeChanged: host.onExecutionScopeChanged }
        : {}),
      getActiveExecutionId: (taskId) => this.activeByTaskId.get(taskId)?.runtimeContext.executionId,
      isShuttingDown: () => this.shuttingDown || !this.host.isAcceptingWork(),
      getWorldPort: (canonicalWorldId) => this.host.getWorldPort(canonicalWorldId),
      getPolicy: (canonicalWorldId) => this.host.getPolicy(canonicalWorldId),
      inspectWorldGate: (canonicalWorldId) => this.host.inspectWorldGate(canonicalWorldId),
    });
  }

  getActiveExecutionCount(): number {
    return this.activeByTaskId.size;
  }

  getExecutionBudget(taskId: string): ExecutionBudgetContext | undefined {
    return this.budgetByTaskId.get(taskId);
  }

  getValidatedHandoff(taskId: string): ValidatedExecutionHandoff | undefined {
    const h = this.handoffByTaskId.get(taskId);
    if (h === undefined) {
      return undefined;
    }
    // Return defensive copy of data fields (never exposes ownership grant or AbortController)
    return {
      taskId: h.taskId,
      executionId: h.executionId,
      principalId: h.principalId,
      canonicalWorldId: h.canonicalWorldId,
      revision: h.revision,
      plan: structuredClone(h.plan),
      approval: structuredClone(h.approval),
      reobservedSnapshot: structuredClone(h.reobservedSnapshot),
      policy: structuredClone(h.policy),
      capabilities: structuredClone(h.capabilities),
      report: structuredClone(h.report),
      budget: h.budget,
      revalidatedAt: h.revalidatedAt,
    };
  }

  getEvaluationHandoff(taskId: string): EvaluationHandoffPayload | undefined {
    return this.runner.getEvaluationHandoff(taskId);
  }

  abortActiveExecution(taskId: string): boolean {
    const active = this.activeByTaskId.get(taskId);
    if (active === undefined) {
      return false;
    }
    active.runtimeContext.currentPhase = "CANCELLING";
    active.runtimeContext.markCancelled();
    return true;
  }

  /**
   * Synchronously propagates a trusted policy update to every active execution runner on the
   * target canonical world inside the same event-loop turn as policy mutation.
   */
  notifyPolicyUpdatedSync(canonicalWorldId: string, nextVersion: string): number {
    let notified = 0;
    for (const active of this.activeByTaskId.values()) {
      if (active.runtimeContext.canonicalWorldId === canonicalWorldId) {
        active.runtimeContext.markPolicyUpdatedSync(nextVersion);
        notified += 1;
      }
    }
    return notified;
  }

  async waitForExecutionIdle(taskId: string): Promise<void> {
    const active = this.activeByTaskId.get(taskId);
    if (active !== undefined) {
      await active.donePromise;
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const promises: Promise<void>[] = [];
    for (const active of this.activeByTaskId.values()) {
      active.runtimeContext.markShuttingDown();
      promises.push(active.donePromise);
    }
    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
    this.activeByTaskId.clear();
    this.budgetByTaskId.clear();
    this.handoffByTaskId.clear();
    this.runner.clearAll();
  }

  async execute(
    principalId: string,
    taskId: string,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<Result<ExecutionSummary | TaskView>> {
    if (this.shuttingDown || !this.host.isAcceptingWork()) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not accepting execution requests");
    }

    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }
    if (!isNonEmptyId(approvalId)) {
      return errFrom("APPROVAL_REQUIRED", "A valid approvalId is required to start execution");
    }
    if (!(signal instanceof AbortSignal)) {
      return errFrom("INVALID_INPUT", "signal must be an AbortSignal");
    }

    const located = await this.host.locateTaskAcrossWorlds(taskId);
    if (!located.ok) {
      return located;
    }
    const { canonicalWorldId, journal, verifyLockHeld, events } = located.value;

    const lockCheck = verifyLockHeld();
    if (!lockCheck.ok) {
      return lockCheck;
    }

    const summaryRes = extractTaskSummaryFromEvents(events);
    if (!summaryRes.ok) {
      return summaryRes;
    }
    const summary = summaryRes.value;

    // Step 2: Task ownership verification (always before inspecting/returning execution state)
    if (summary.principalId !== principalId) {
      return errFrom("FORBIDDEN", "Caller is not authorized to execute or query this task");
    }

    // Step 3-4: Existing execution / consumed approval re-query (takes precedence over expiry checks!)
    if (summary.executionId !== undefined) {
      return this.handleExistingExecutionQuery({
        principalId,
        approvalId,
        canonicalWorldId,
        events,
        summary,
      });
    }

    // Journal must be READY for new execution starts
    const health = journal.getHealth();
    if (health.status !== "READY") {
      return errFrom("JOURNAL_ERROR", `World journal is in "${health.status}" state`);
    }

    // Step 5-8: Check live expiration at processing boundary (monotonic + wall clock)
    const candidateApproval = summary.approvals.get(approvalId);
    const expCheck = await this.host.expiration.expireIfOverdue({
      taskId,
      journal,
      verifyLockHeld,
      ...(candidateApproval !== undefined
        ? { specificApprovalExpiresAt: candidateApproval.approval.expiresAt }
        : {}),
    });
    if (!expCheck.ok) {
      return expCheck;
    }

    let latestSummary = expCheck.value.summary;
    // Re-check if another concurrent execute won while expireIfOverdue ran
    if (latestSummary.executionId !== undefined) {
      const latestEventsRes = await journal.read(taskId);
      if (!latestEventsRes.ok) {
        return latestEventsRes;
      }
      return this.handleExistingExecutionQuery({
        principalId,
        approvalId,
        canonicalWorldId,
        events: latestEventsRes.value,
        summary: latestSummary,
      });
    }

    if (expCheck.value.expired || latestSummary.phase === "EXPIRED") {
      const code = expCheck.value.code ?? "APPROVAL_EXPIRED";
      return errFrom(
        code,
        code === "APPROVAL_EXPIRED"
          ? "Approval has expired and cannot start execution"
          : "Approval waiting window expired without user approval",
      );
    }

    if (latestSummary.phase === "CANCELLING" || latestSummary.phase === "CANCELLED") {
      return errFrom("CANCELLED", "Task has been cancelled and cannot start execution");
    }

    if (latestSummary.phase !== "AWAITING_APPROVAL") {
      return errFrom(
        "INVALID_INPUT",
        `Task "${taskId}" must be in "AWAITING_APPROVAL" phase to execute (current: "${latestSummary.phase}")`,
      );
    }

    // Verify stored plan integrity & snapshot integrity
    const storedPlan = latestSummary.plan;
    if (storedPlan === undefined) {
      return errFrom("INVALID_INPUT", `Task "${taskId}" has no stored BuildPlan`);
    }
    const planIntegrity = verifyBuildPlanIntegrity(storedPlan);
    if (!planIntegrity.ok) {
      return errFrom("STALE_PLAN", "Stored BuildPlan failed cryptographic integrity verification");
    }

    // Verify stored approval binding on THIS task
    const storedApproval = latestSummary.approvals.get(approvalId);
    if (storedApproval === undefined) {
      return errFrom("APPROVAL_REQUIRED", "No matching approval was found for this task");
    }
    if (storedApproval.consumed) {
      return errFrom("APPROVAL_REQUIRED", "Approval has already been consumed");
    }
    if (storedApproval.approval.principalId !== principalId) {
      return errFrom("FORBIDDEN", "Approval belongs to a different principal");
    }
    if (!doesApprovalMatchPlan(storedApproval.approval, storedPlan)) {
      return errFrom("STALE_PLAN", "Stored approval does not match the stored BuildPlan");
    }

    // Explicit approval expiration re-check
    if (
      this.host.expiration.isOverdueNow(taskId, latestSummary, storedApproval.approval.expiresAt)
    ) {
      await this.host.expiration.expireIfOverdue({
        taskId,
        journal,
        verifyLockHeld,
        specificApprovalExpiresAt: storedApproval.approval.expiresAt,
      });
      return errFrom("APPROVAL_EXPIRED", "Approval has expired");
    }

    // Step 9: Current world authorization, policy, and capabilities check BEFORE start commit
    if (this.host.registry.getByCanonicalId(canonicalWorldId) === undefined) {
      return errFrom("FORBIDDEN", "World is not permitted by trusted WorldRegistry");
    }

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }
    const worldPort = worldPortRes.value;

    const rawPolicyRes = this.host.getPolicy(canonicalWorldId);
    if (!rawPolicyRes.ok) {
      return rawPolicyRes;
    }
    const validPolicyRes = validatePolicy(rawPolicyRes.value, "policy");
    if (!validPolicyRes.ok) {
      return validPolicyRes;
    }
    const preStartPolicy = validPolicyRes.value;

    if (latestSummary.storedSnapshot === undefined) {
      return errFrom("STALE_PLAN", "Stored BuildPlan is missing authoritative Snapshot binding");
    }

    let preStartSourceEvents: readonly JournalEvent[] | undefined;
    if (storedPlan.kind === "RECOVERY") {
      if (storedPlan.sourceTaskId === undefined) {
        return errFrom("INVALID_INPUT", "Stored RECOVERY plan is missing sourceTaskId");
      }
      const srcRead = await journal.read(storedPlan.sourceTaskId);
      if (!srcRead.ok) {
        return srcRead;
      }
      preStartSourceEvents = srcRead.value;
    }

    const preStartCheck = revalidateStoredBuildPlan({
      expectedTaskId: taskId,
      expectedWorldId: canonicalWorldId,
      expectedPrincipalId: principalId,
      plan: storedPlan,
      storedSnapshot: latestSummary.storedSnapshot,
      approval: storedApproval.approval,
      currentSnapshot: latestSummary.storedSnapshot,
      policy: preStartPolicy,
      capabilities: worldPort.capabilities(),
      ...(preStartSourceEvents !== undefined
        ? {
            sourceEvents: preStartSourceEvents,
            requireExactSnapshotMatchForRecovery: true,
          }
        : {}),
    });
    if (!preStartCheck.ok) {
      return preStartCheck;
    }

    // Step 10: World quarantine & OS lock check
    const quarantinedRes = await journal.listQuarantined(canonicalWorldId);
    if (!quarantinedRes.ok) {
      return quarantinedRes;
    }
    if (quarantinedRes.value.length > 0) {
      return errFrom("WORLD_QUARANTINED", `World "${canonicalWorldId}" is currently quarantined`);
    }

    // Step 11: Pre-commit signal cancellation check (aborts cleanly with 0 start commits)
    if (signal.aborted) {
      return errFrom("CANCELLED", "Execution request cancelled before start commit");
    }

    const lockBeforeStart = verifyLockHeld();
    if (!lockBeforeStart.ok) {
      return lockBeforeStart;
    }

    // Final monotonic expiration guard immediately before startExecution
    if (
      this.host.expiration.isOverdueNow(taskId, latestSummary, storedApproval.approval.expiresAt)
    ) {
      await this.host.expiration.expireIfOverdue({
        taskId,
        journal,
        verifyLockHeld,
        specificApprovalExpiresAt: storedApproval.approval.expiresAt,
      });
      return errFrom("APPROVAL_EXPIRED", "Approval expired immediately before start commit");
    }

    // Step 12-13: Single atomic durable START_EXECUTION commit via JournalPort.startExecution()
    const startRes = await journal.startExecution({
      taskId,
      approvalId,
      principalId,
      expectedRevision: latestSummary.revision,
    });

    if (!startRes.ok) {
      if (startRes.error.code === "REVISION_CONFLICT") {
        // Re-read authoritative state: concurrent execute with same approval, cancel, or expiration!
        const rereadRes = await journal.read(taskId);
        if (!rereadRes.ok) {
          return rereadRes;
        }
        const rereadSumRes = extractTaskSummaryFromEvents(rereadRes.value);
        if (!rereadSumRes.ok) {
          return rereadSumRes;
        }
        const rereadSum = rereadSumRes.value;
        if (rereadSum.executionId !== undefined) {
          return this.handleExistingExecutionQuery({
            principalId,
            approvalId,
            canonicalWorldId,
            events: rereadRes.value,
            summary: rereadSum,
          });
        }
        if (rereadSum.phase === "CANCELLING" || rereadSum.phase === "CANCELLED") {
          return errFrom("CANCELLED", "Task was cancelled before execution started");
        }
        if (rereadSum.phase === "EXPIRED") {
          const code =
            rereadSum.latestError?.code === "APPROVAL_TIMEOUT"
              ? "APPROVAL_TIMEOUT"
              : "APPROVAL_EXPIRED";
          return errFrom(code, "Approval expired before execution started");
        }
        return startRes;
      }

      if (startRes.error.code === "APPROVAL_EXPIRED") {
        // Journal clock crossed expiresAt inside serialized coordinator -> durably mark EXPIRED
        await this.host.expiration.expireIfOverdue({
          taskId,
          journal,
          verifyLockHeld,
          specificApprovalExpiresAt: storedApproval.approval.expiresAt,
        });
        return startRes;
      }

      // On JOURNAL_ERROR / STORE_UNCERTAIN / response loss: NEVER fabricate a new executionId!
      return startRes;
    }

    // -------------------------------------------------------------------------
    // Sole winner of atomic START_EXECUTION commit!
    // Approval consumption is now durable; cancel approval expiration timer immediately.
    // -------------------------------------------------------------------------
    this.host.expiration.cancelTaskTimer(taskId);
    const { executionId, revision: startRevision } = startRes.value;

    // Fetch committed startedAt from authoritative journal
    const postStartRead = await journal.read(taskId);
    let startedAtUtc = this.host.clock.nowIso();
    if (postStartRead.ok) {
      const postSum = extractTaskSummaryFromEvents(postStartRead.value);
      if (postSum.ok && postSum.value.executionStartedAt !== undefined) {
        startedAtUtc = postSum.value.executionStartedAt;
        latestSummary = postSum.value;
      }
    }

    // Step 14: Initialize monotonic execution time budget starting from REVALIDATING entry
    const budget = createExecutionBudgetContext({
      taskId,
      executionId,
      startedAtUtc,
      policy: preStartPolicy,
      clock: this.host.clock,
    });
    this.budgetByTaskId.set(taskId, budget);
    this.host.auditLogger?.emit({
      event: "EXECUTION_STARTED",
      taskId,
      worldId: canonicalWorldId,
      executionId,
      planHash: storedPlan.hash,
      fromPhase: "AWAITING_APPROVAL",
      toPhase: "REVALIDATING",
      phase: "REVALIDATING",
      policyVersion: preStartPolicy.version,
      budgetKind: "EXECUTION",
      elapsedMs: budget.elapsedMs(),
      remainingBudgetMs: budget.remainingMs(),
    });

    // Service-owned AbortController & shared ExecutionRuntimeContext across REVALIDATING -> EXECUTING
    const execAbortController = new AbortController();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const runtimeContext = createExecutionRuntimeContext({
      taskId,
      executionId,
      principalId,
      canonicalWorldId,
      approvalId,
      abortController: execAbortController,
      budget,
      initialPhase: "REVALIDATING",
    });

    const activeRunner: ActiveExecutionRunner = {
      runtimeContext,
      donePromise,
    };
    this.activeByTaskId.set(taskId, activeRunner);

    try {
      // Step 15: Full-region REVALIDATING observation & policy/capability/plan revalidation
      const revalRes = await runExecutionRevalidation({
        taskId,
        executionId,
        principalId,
        canonicalWorldId,
        plan: storedPlan,
        ...(latestSummary.storedSnapshot !== undefined
          ? { storedSnapshot: latestSummary.storedSnapshot }
          : {}),
        approval: storedApproval.approval,
        journal,
        registry: this.host.registry,
        worldPort,
        getPolicy: (w) => this.host.getPolicy(w),
        verifyLockHeld,
        budget,
        scheduler: this.host.scheduler,
        signal: execAbortController.signal,
      });

      if (!revalRes.ok) {
        const safeRevalErr = this.host.auditLogger?.sanitizeError(revalRes.error) ?? revalRes.error;
        if (safeRevalErr.code === "CANCELLED" || runtimeContext.cancelRequested) {
          const cancelledError = errFrom(
            "CANCELLED",
            "Execution cancelled during REVALIDATING with 0 world writes",
          ).error;
          this.host.auditLogger?.emit({
            event: "REVALIDATION_COMPLETED",
            taskId,
            worldId: canonicalWorldId,
            executionId,
            planHash: storedPlan.hash,
            phase: "CANCELLED",
            budgetKind: "EXECUTION",
            elapsedMs: budget.elapsedMs(),
            remainingBudgetMs: budget.remainingMs(),
            outcome: "CANCELLED",
            errorCode: "CANCELLED",
            reason: cancelledError.message,
          });
          await this.persistRevalidationTerminal({
            journal,
            taskId,
            executionId,
            terminalPhase: "CANCELLED",
            error: cancelledError,
          });
          return err(cancelledError);
        }

        if (safeRevalErr.code === "JOURNAL_ERROR") {
          return err(safeRevalErr);
        }

        this.host.auditLogger?.emit({
          event: "REVALIDATION_COMPLETED",
          taskId,
          worldId: canonicalWorldId,
          executionId,
          planHash: storedPlan.hash,
          phase: "FAILED",
          budgetKind: "EXECUTION",
          elapsedMs: budget.elapsedMs(),
          remainingBudgetMs: budget.remainingMs(),
          outcome: "FAILED",
          errorCode: safeRevalErr.code,
          reason: safeRevalErr.message,
        });
        await this.persistRevalidationTerminal({
          journal,
          taskId,
          executionId,
          terminalPhase: "FAILED",
          error: safeRevalErr,
        });
        return err(safeRevalErr);
      }

      // Check if explicit cancel() arrived right as revalidation completed
      if (runtimeContext.cancelRequested || execAbortController.signal.aborted) {
        const cancelledError = errFrom(
          "CANCELLED",
          "Execution cancelled after REVALIDATING with 0 world writes",
        ).error;
        await this.persistRevalidationTerminal({
          journal,
          taskId,
          executionId,
          terminalPhase: "CANCELLED",
          error: cancelledError,
        });
        return err(cancelledError);
      }

      // Verify task is still durably in REVALIDATING (e.g. cancel() may have committed CANCELLING)
      const checkAfterReval = await journal.read(taskId);
      if (!checkAfterReval.ok) {
        return checkAfterReval;
      }
      const afterSumRes = extractTaskSummaryFromEvents(checkAfterReval.value);
      if (!afterSumRes.ok) {
        return afterSumRes;
      }
      if (afterSumRes.value.phase === "CANCELLING" || afterSumRes.value.phase === "CANCELLED") {
        const cancelledError = errFrom(
          "CANCELLED",
          "Execution cancelled during REVALIDATING with 0 world writes",
        ).error;
        await this.persistRevalidationTerminal({
          journal,
          taskId,
          executionId,
          terminalPhase: "CANCELLED",
          error: cancelledError,
        });
        return err(cancelledError);
      }

      // Build explicit M2 07 handoff object
      const handoff: ValidatedExecutionHandoff = {
        taskId,
        executionId,
        principalId,
        canonicalWorldId,
        revision: afterSumRes.value.revision || startRevision,
        plan: structuredClone(storedPlan),
        approval: structuredClone(storedApproval.approval),
        reobservedSnapshot: revalRes.value.reobservedSnapshot,
        policy: revalRes.value.policy,
        capabilities: revalRes.value.capabilities,
        report: revalRes.value.report,
        budget,
        revalidatedAt: this.host.clock.nowIso(),
      };
      this.handoffByTaskId.set(taskId, handoff);
      this.host.auditLogger?.emit({
        event: "REVALIDATION_COMPLETED",
        taskId,
        worldId: canonicalWorldId,
        executionId,
        planHash: storedPlan.hash,
        phase: "REVALIDATING",
        policyVersion: revalRes.value.policy.version,
        budgetKind: "EXECUTION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        outcome: "SUCCESS",
      });

      if (this.host.onRevalidationSucceeded !== undefined) {
        return await this.host.onRevalidationSucceeded(handoff);
      }

      // M2 07/09 Sequential Block Execution Engine (+ M2 09 Final Evaluation when enabled)
      const shouldRunSequential =
        this.host.enableSequentialExecution === true ||
        (this.host.enableSequentialExecution === undefined &&
          this.host.enableFinalEvaluation === true);
      if (shouldRunSequential) {
        const grant = mintExecutionOwnershipGrant({
          taskId,
          executionId,
          principalId,
          canonicalWorldId,
          approvalId,
          planHash: storedPlan.hash,
        });
        try {
          const execRes = await this.runner.runFromValidatedHandoff({
            handoff,
            grant,
            runtimeContext,
            journal,
            verifyLockHeld,
          });
          // Release transient REVALIDATING handoff reference once sequential runner completes
          this.handoffByTaskId.delete(taskId);
          return execRes;
        } finally {
          disposeExecutionOwnershipGrant(grant);
        }
      }

      // M2 06 compatible boundary: stay durably in REVALIDATING (0 writes, cancellable,
      // recoverable to INTERRUPTED on restart, approval remains consumed).
      const gateRes = await this.host.inspectWorldGate(canonicalWorldId);
      if (!gateRes.ok) {
        return gateRes;
      }
      return buildTaskViewFromEvents(checkAfterReval.value, gateRes.value);
    } finally {
      runtimeContext.dispose();
      if (this.activeByTaskId.get(taskId) === activeRunner) {
        this.activeByTaskId.delete(taskId);
      }
      resolveDone();
    }
  }

  private async handleExistingExecutionQuery(params: {
    principalId: string;
    approvalId: string;
    canonicalWorldId: string;
    events: readonly JournalEvent[];
    summary: TaskJournalSummary;
  }): Promise<Result<ExecutionSummary | TaskView>> {
    const { principalId, approvalId, canonicalWorldId, events, summary } = params;

    if (summary.executionPrincipalId !== principalId) {
      return errFrom("FORBIDDEN", "Caller is not authorized to access this execution");
    }
    if (summary.consumedApprovalId !== approvalId) {
      return errFrom(
        "APPROVAL_REQUIRED",
        "Approval does not match the consumed approval for this execution",
      );
    }

    if (
      summary.result !== undefined &&
      !(summary.phase === "INTERRUPTED" && summary.result.status === "COMPLETED")
    ) {
      return ok(structuredClone(summary.result));
    }

    const gateRes = await this.host.inspectWorldGate(canonicalWorldId);
    if (!gateRes.ok) {
      return gateRes;
    }
    return buildTaskViewFromEvents(events, gateRes.value);
  }

  private async persistRevalidationTerminal(params: {
    journal: ManagedWorldJournal;
    taskId: string;
    executionId: string;
    terminalPhase: "FAILED" | "CANCELLED";
    error: DomainError;
  }): Promise<void> {
    const { journal, taskId, executionId, terminalPhase, error } = params;
    const MAX_RETRIES = 12;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const readRes = await journal.read(taskId);
      if (!readRes.ok) {
        return;
      }
      const sumRes = extractTaskSummaryFromEvents(readRes.value);
      if (!sumRes.ok) {
        return;
      }
      const s = sumRes.value;
      if (isTerminalTaskPhase(s.phase)) {
        return;
      }

      const effectivePhase: "FAILED" | "CANCELLED" =
        s.phase === "CANCELLING" ? "CANCELLED" : terminalPhase;
      const effectiveError: DomainError =
        effectivePhase === "CANCELLED" ? errFrom("CANCELLED", error.message).error : error;

      // Persist ExecutionSummary first (with 0 writes, never PARTIAL or COMPLETED)
      if (s.result === undefined) {
        const summaryPayload: ExecutionSummary = {
          taskId,
          executionId,
          status: effectivePhase,
          confirmedApplied: [],
          confirmedNotApplied: [],
          notIssued: [],
          unknown: [],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [],
          errors: [{ ...effectiveError }],
        };
        const sumAppend = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-reval-summary-${executionId}`,
          at: this.host.clock.nowIso(),
          kind: "SUMMARY",
          payload: { summary: summaryPayload },
        });
        if (!sumAppend.ok) {
          if (sumAppend.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return;
        }
        continue;
      }

      // If cancelling from REVALIDATING, first move to CANCELLING (required by TASK_PHASE_TRANSITIONS)
      if (effectivePhase === "CANCELLED" && s.phase !== "CANCELLING") {
        const toCancelling = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-reval-cancelling-${randomUUID()}`,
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
              message: effectiveError.message,
            },
          },
        });
        if (!toCancelling.ok) {
          if (toCancelling.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return;
        }
        continue;
      }

      const toTerminal = await journal.append(taskId, s.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `ev-reval-${effectivePhase.toLowerCase()}-${randomUUID()}`,
        at: this.host.clock.nowIso(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: s.phase,
          toPhase: effectivePhase,
          reason: effectiveError.code,
          error: {
            phase: s.phase,
            code: effectiveError.code,
            message: effectiveError.message,
          },
        },
      });
      if (toTerminal.ok || toTerminal.error.code !== "REVISION_CONFLICT") {
        return;
      }
    }
  }
}
