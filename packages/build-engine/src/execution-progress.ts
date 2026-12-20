import {
  validateExecutionSummary,
  type BuildPlan,
  type DomainError,
  type ExecutionSummary,
  type ExecutionSummaryStatus,
  type RecoveryExclusion,
  type Result,
} from "@voxelmind/shared";

export interface ExecutionOutcomeLedger {
  readonly taskId: string;
  readonly executionId: string;
  readonly plannedCount: number;
  readonly confirmedApplied: string[];
  readonly confirmedNotApplied: string[];
  readonly notIssued: string[];
  readonly unknown: string[];
  readonly recoveryExcluded: RecoveryExclusion[];
  readonly processedOperationIds: Set<string>;
  readonly ownershipEvidenceByOp: Map<string, string>;
  readonly errors: DomainError[];
  lastAppliedOperationId: string | undefined;
  hasWriteResultPersistenceFailure: boolean;
}

export type ExecutionOutcomeSnapshot = Readonly<{
  planned: number;
  confirmedApplied: readonly string[];
  confirmedNotApplied: readonly string[];
  notIssued: readonly string[];
  unknown: readonly string[];
  recoveryExcluded: readonly RecoveryExclusion[];
  unprocessedCount: number;
  lastAppliedOperationId?: string;
  errors: readonly DomainError[];
  hasWriteResultPersistenceFailure: boolean;
}>;

export function createExecutionOutcomeLedger(
  taskId: string,
  executionId: string,
  plan: BuildPlan,
): ExecutionOutcomeLedger {
  return {
    taskId,
    executionId,
    plannedCount: plan.operations.length,
    confirmedApplied: [],
    confirmedNotApplied: [],
    notIssued: [],
    unknown: [],
    recoveryExcluded: [],
    processedOperationIds: new Set(),
    ownershipEvidenceByOp: new Map(),
    errors: [],
    lastAppliedOperationId: undefined,
    hasWriteResultPersistenceFailure: false,
  };
}

export function snapshotExecutionLedger(ledger: ExecutionOutcomeLedger): ExecutionOutcomeSnapshot {
  const processedCount =
    ledger.confirmedApplied.length +
    ledger.confirmedNotApplied.length +
    ledger.notIssued.length +
    ledger.unknown.length;

  return {
    planned: ledger.plannedCount,
    confirmedApplied: [...ledger.confirmedApplied],
    confirmedNotApplied: [...ledger.confirmedNotApplied],
    notIssued: [...ledger.notIssued],
    unknown: [...ledger.unknown],
    recoveryExcluded: ledger.recoveryExcluded.map((e) => ({
      sourceOperationId: e.sourceOperationId,
      position: { ...e.position },
      reason: e.reason,
    })),
    unprocessedCount: Math.max(0, ledger.plannedCount - processedCount),
    ...(ledger.lastAppliedOperationId !== undefined
      ? { lastAppliedOperationId: ledger.lastAppliedOperationId }
      : {}),
    errors: ledger.errors.map((e) => ({ ...e })),
    hasWriteResultPersistenceFailure: ledger.hasWriteResultPersistenceFailure,
  };
}

/**
 * Determines exact terminal ExecutionSummaryStatus per ARCHITECTURE.md §3 & INTERFACES.md §4:
 * - Never produces COMPLETED (M2 09 full target evaluation is required for COMPLETED).
 * - If any confirmedApplied or unknown writes exist (or WRITE_RESULT persistence failed),
 *   status MUST be PARTIAL (never CANCELLED or FAILED).
 */
export function resolveStoppedTerminalStatus(
  ledger: ExecutionOutcomeLedger,
  stopKind: "CANCELLED" | "FAILED",
): Extract<ExecutionSummaryStatus, "CANCELLED" | "FAILED" | "PARTIAL"> {
  if (
    ledger.confirmedApplied.length > 0 ||
    ledger.unknown.length > 0 ||
    ledger.hasWriteResultPersistenceFailure
  ) {
    return "PARTIAL";
  }
  return stopKind;
}

export function buildStoppedExecutionSummary(
  ledger: ExecutionOutcomeLedger,
  stopKind: "CANCELLED" | "FAILED",
  extraError?: DomainError,
): Result<ExecutionSummary> {
  const status = resolveStoppedTerminalStatus(ledger, stopKind);
  const errors: DomainError[] = ledger.errors.map((e) => ({ ...e }));
  if (extraError !== undefined) {
    const alreadyPresent = errors.some(
      (e) => e.code === extraError.code && e.message === extraError.message,
    );
    if (!alreadyPresent) {
      errors.push({ ...extraError });
    }
  }

  return validateExecutionSummary({
    taskId: ledger.taskId,
    executionId: ledger.executionId,
    status,
    confirmedApplied: [...ledger.confirmedApplied],
    confirmedNotApplied: [...ledger.confirmedNotApplied],
    notIssued: [...ledger.notIssued],
    unknown: [...ledger.unknown],
    targetMismatches: [],
    targetUnverified: [],
    recoveryExcluded: ledger.recoveryExcluded.map((e) => ({
      sourceOperationId: e.sourceOperationId,
      position: { ...e.position },
      reason: e.reason,
    })),
    errors,
  });
}
