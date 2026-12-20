import {
  reconcileAndReleaseWorldQuarantine,
  reconcileTaskState,
  type ReconciliationTraceEvent,
  type TaskReconciliationResult,
  type WorldQuarantineReconciliationResult,
} from "@voxelmind/build-engine";
import {
  errFrom,
  isNonEmptyId,
  ok,
  validatePolicy,
  type ClosureProofVerifier,
  type JournalEvent,
  type ObservationProvenanceVerifier,
  type Policy,
  type Result,
  type WorldPort,
} from "@voxelmind/shared";
import { type MonotonicWallClock, type TimerScheduler } from "./clock.js";
import {
  createReconciliationBudgetContext,
  type ReconciliationBudgetContext,
  type ReconciliationBudgetReason,
} from "./deadline.js";
import { type TaskAuditLogger } from "./observability.js";
import { type ManagedWorldJournal } from "./service-bootstrap.js";
import { extractTaskSummaryFromEvents } from "./task-view.js";
import { type WorldRegistry } from "./world-registry.js";

export type ReconcileTaskOptions = Readonly<{
  reason?: ReconciliationBudgetReason;
  signal?: AbortSignal;
  budget?: ReconciliationBudgetContext;
  persistReconciliation?: boolean;
  onTrace?: (event: ReconciliationTraceEvent) => void;
}>;

export type ReconcileWorldQuarantineOptions = Readonly<{
  reason?: ReconciliationBudgetReason;
  signal?: AbortSignal;
  budget?: ReconciliationBudgetContext;
  persistTaskReconciliations?: boolean;
  onTrace?: (event: ReconciliationTraceEvent) => void;
}>;

export interface ReconciliationHostContext {
  readonly registry: WorldRegistry;
  readonly clock: MonotonicWallClock;
  readonly scheduler: TimerScheduler;
  readonly auditLogger: TaskAuditLogger;
  readonly closureProofVerifier?: ClosureProofVerifier;
  readonly observationProvenanceVerifier?: ObservationProvenanceVerifier;
  readonly onReconciliationTrace?: (event: ReconciliationTraceEvent) => void;
  isAvailable(): boolean;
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
  getWorldRuntime(canonicalWorldId: string): Result<
    Readonly<{
      canonicalWorldId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>
  >;
  getWorldPort(canonicalWorldId: string): Result<WorldPort>;
  getPolicy(canonicalWorldId: string): Result<Policy>;
}

/**
 * Coordinates product read-only task reconciliation and ADR-0008 world quarantine release
 * on `AgentCoreService` using strictly isolated 30s/10s `ReconciliationBudgetContext`s.
 */
export class ReconciliationCoordinator {
  private readonly host: ReconciliationHostContext;

  constructor(host: ReconciliationHostContext) {
    this.host = host;
  }

  async reconcileTask(
    principalId: string,
    taskId: string,
    options?: ReconcileTaskOptions,
  ): Promise<Result<TaskReconciliationResult>> {
    if (!this.host.isAvailable()) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not available for reconciliation");
    }
    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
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
    if (summaryRes.value.principalId !== principalId) {
      return errFrom(
        "FORBIDDEN",
        `Principal "${principalId}" is not authorized to reconcile task "${taskId}"`,
      );
    }

    if (journal.getHealth().status !== "READY") {
      return errFrom("JOURNAL_ERROR", `World journal is in "${journal.getHealth().status}" state`);
    }

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }

    const rawPolicyRes = this.host.getPolicy(canonicalWorldId);
    if (!rawPolicyRes.ok) {
      return rawPolicyRes;
    }
    const policyRes = validatePolicy(rawPolicyRes.value, "policy");
    if (!policyRes.ok) {
      return policyRes;
    }

    const reason: ReconciliationBudgetReason = options?.reason ?? "MANUAL_INSPECTION";
    let budget: ReconciliationBudgetContext;
    if (options?.budget !== undefined) {
      budget = options.budget;
    } else {
      const budgetRes = createReconciliationBudgetContext({
        taskId,
        worldId: canonicalWorldId,
        reason,
        clock: this.host.clock,
        scheduler: this.host.scheduler,
      });
      if (!budgetRes.ok) {
        return budgetRes;
      }
      budget = budgetRes.value;
      this.host.auditLogger.emit({
        event: "RECONCILIATION_BUDGET_CREATED",
        taskId,
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        reason,
      });
    }

    const combinedTrace = (ev: ReconciliationTraceEvent): void => {
      this.host.onReconciliationTrace?.(ev);
      options?.onTrace?.(ev);
    };

    const result = await reconcileTaskState({
      taskId,
      canonicalWorldId,
      journal,
      worldPort: worldPortRes.value,
      policy: policyRes.value,
      budget,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      nowIso: () => this.host.clock.nowIso(),
      ...(this.host.closureProofVerifier !== undefined
        ? { closureProofVerifier: this.host.closureProofVerifier }
        : {}),
      ...(this.host.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: this.host.observationProvenanceVerifier }
        : {}),
      ...(options?.persistReconciliation !== undefined
        ? { persistReconciliation: options.persistReconciliation }
        : {}),
      onTrace: combinedTrace,
    });

    if (!result.ok) {
      const safeErr = this.host.auditLogger.sanitizeError(result.error);
      this.host.auditLogger.emit({
        event: "RECONCILIATION_COMPLETED",
        taskId,
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        outcome: "FAILED",
        errorCode: safeErr.code,
        reason: safeErr.message,
      });
      return { ok: false, error: safeErr };
    }

    const sanitizedRec = {
      ...result.value.reconciliation,
      errors: result.value.reconciliation.errors.map((e) => this.host.auditLogger.sanitizeError(e)),
    };

    this.host.auditLogger.emit({
      event: "RECONCILIATION_COMPLETED",
      taskId,
      worldId: canonicalWorldId,
      ...(summaryRes.value.executionId !== undefined
        ? { executionId: summaryRes.value.executionId }
        : {}),
      ...(summaryRes.value.planHash !== undefined ? { planHash: summaryRes.value.planHash } : {}),
      phase: summaryRes.value.phase,
      budgetKind: "RECONCILIATION",
      elapsedMs: budget.elapsedMs(),
      remainingBudgetMs: budget.remainingMs(),
      outcome: sanitizedRec.errors.length === 0 ? "SUCCESS" : "FAILED",
      ...(sanitizedRec.errors[0] !== undefined
        ? { errorCode: sanitizedRec.errors[0].code, reason: sanitizedRec.errors[0].message }
        : {}),
      targetMismatchCount: sanitizedRec.targetMismatches.length,
      targetUnverifiedCount: sanitizedRec.targetUnverified.length,
    });

    return ok({
      ...result.value,
      reconciliation: sanitizedRec,
    });
  }

  async reconcileWorldQuarantine(
    rawWorldId: string,
    options?: ReconcileWorldQuarantineOptions,
  ): Promise<Result<WorldQuarantineReconciliationResult>> {
    if (!this.host.isAvailable()) {
      return errFrom(
        "WORLD_UNAVAILABLE",
        "Local task service is not available for quarantine reconciliation",
      );
    }

    const resolved = this.host.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }
    const canonicalWorldId = resolved.value.canonicalWorldId;

    const rtRes = this.host.getWorldRuntime(canonicalWorldId);
    if (!rtRes.ok) {
      return rtRes;
    }
    const { journal, verifyLockHeld } = rtRes.value;

    const lockCheck = verifyLockHeld();
    if (!lockCheck.ok) {
      return lockCheck;
    }

    if (journal.getHealth().status !== "READY") {
      return errFrom("JOURNAL_ERROR", `World journal is in "${journal.getHealth().status}" state`);
    }

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }

    const rawPolicyRes = this.host.getPolicy(canonicalWorldId);
    if (!rawPolicyRes.ok) {
      return rawPolicyRes;
    }
    const policyRes = validatePolicy(rawPolicyRes.value, "policy");
    if (!policyRes.ok) {
      return policyRes;
    }

    const reason: ReconciliationBudgetReason = options?.reason ?? "RESTART_RECOVERY";
    let budget: ReconciliationBudgetContext;
    if (options?.budget !== undefined) {
      budget = options.budget;
    } else {
      const budgetRes = createReconciliationBudgetContext({
        taskId: `quarantine-${canonicalWorldId}`,
        worldId: canonicalWorldId,
        reason,
        clock: this.host.clock,
        scheduler: this.host.scheduler,
      });
      if (!budgetRes.ok) {
        return budgetRes;
      }
      budget = budgetRes.value;
      this.host.auditLogger.emit({
        event: "RECONCILIATION_BUDGET_CREATED",
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        reason,
      });
    }

    const combinedTrace = (ev: ReconciliationTraceEvent): void => {
      this.host.onReconciliationTrace?.(ev);
      options?.onTrace?.(ev);
    };

    const res = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId,
      journal,
      worldPort: worldPortRes.value,
      policy: policyRes.value,
      budget,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      nowIso: () => this.host.clock.nowIso(),
      ...(this.host.closureProofVerifier !== undefined
        ? { closureProofVerifier: this.host.closureProofVerifier }
        : {}),
      ...(this.host.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: this.host.observationProvenanceVerifier }
        : {}),
      ...(options?.persistTaskReconciliations !== undefined
        ? { persistTaskReconciliations: options.persistTaskReconciliations }
        : {}),
      onTrace: combinedTrace,
    });

    if (!res.ok) {
      const safeErr = this.host.auditLogger.sanitizeError(res.error);
      this.host.auditLogger.emit({
        event: "QUARANTINE_RELEASE_BLOCKED",
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        outcome: "FAILED",
        errorCode: safeErr.code,
        reason: safeErr.message,
        quarantineReleased: false,
      });
      return { ok: false, error: safeErr };
    }

    const safeErrors = res.value.errors.map((e) => this.host.auditLogger.sanitizeError(e));
    if (res.value.released) {
      this.host.auditLogger.emit({
        event: "QUARANTINE_RELEASED",
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        outcome: "SUCCESS",
        quarantineReleased: true,
        unknownCount: 0,
      });
    } else if (!res.value.alreadyAvailable) {
      this.host.auditLogger.emit({
        event: "QUARANTINE_RELEASE_BLOCKED",
        worldId: canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budget.elapsedMs(),
        remainingBudgetMs: budget.remainingMs(),
        outcome: "FAILED",
        ...(safeErrors[0] !== undefined
          ? { errorCode: safeErrors[0].code, reason: safeErrors[0].message }
          : {}),
        quarantineReleased: false,
        unknownCount: res.value.remainingQuarantined.length,
      });
    }

    return ok({
      ...res.value,
      errors: safeErrors,
    });
  }
}
