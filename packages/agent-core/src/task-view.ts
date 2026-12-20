import {
  doesApprovalMatchPlan,
  errFrom,
  ok,
  type Approval,
  type BuildPlan,
  type ClosureVerifiedJournalPayload,
  type ExecutionSummary,
  type JournalEvent,
  type PlanKind,
  type Reconciliation,
  type RecoveryExclusion,
  type Result,
  type Snapshot,
  type TaskError,
  type TaskPhase,
  type TaskProgress,
  type TaskView,
  type WorldGate,
  type WriteIntentJournalPayload,
} from "@voxelmind/shared";

export type StoredApprovalSummary = Readonly<{
  approvalId: string;
  approval: Approval;
  eventId: string;
  revision: number;
  consumed: boolean;
}>;

export type TaskJournalSummary = Readonly<{
  taskId: string;
  worldId: string;
  principalId: string;
  kind: PlanKind;
  phase: TaskPhase;
  revision: number;
  sourceTaskId?: string;
  executionId?: string;
  consumedApprovalId?: string;
  executionPrincipalId?: string;
  executionStartedAt?: string;
  awaitingApprovalAt?: string;
  plan?: BuildPlan;
  storedSnapshot?: Snapshot;
  planHash?: string;
  approvals: ReadonlyMap<string, StoredApprovalSummary>;
  hasValidTargetApproval: boolean;
  latestError?: TaskError;
  progress: TaskProgress;
  confirmedAppliedIds: readonly string[];
  confirmedNotAppliedIds: readonly string[];
  notIssuedIds: readonly string[];
  unknownIds: readonly string[];
  unprocessedCount: number;
  ownershipEvidenceByOperationId: ReadonlyMap<string, string>;
  writeIntentsByOperationId: ReadonlyMap<string, WriteIntentJournalPayload>;
  closureVerifiedByOperationId: ReadonlyMap<string, ClosureVerifiedJournalPayload>;
  recoveryExcluded?: readonly RecoveryExclusion[];
  result?: ExecutionSummary;
  reconciliation?: Reconciliation;
}>;

/**
 * Extracts authoritative task metadata and state strictly from committed JournalEvents.
 * Never trusts transient in-memory state ahead of durable journal records.
 */
export function extractTaskSummaryFromEvents(
  events: readonly JournalEvent[],
): Result<TaskJournalSummary> {
  if (events.length === 0) {
    return errFrom("JOURNAL_ERROR", "Task journal contains 0 events");
  }

  const first = events[0];
  if (first === undefined || first.kind !== "TASK" || first.payload.eventType !== "REGISTERED") {
    return errFrom("JOURNAL_ERROR", "Task journal does not start with a REGISTERED event");
  }

  const taskId = first.taskId;
  const worldId = first.payload.worldId;
  const principalId = first.payload.principalId;
  const kind = first.payload.kind;
  const sourceTaskId = first.payload.sourceTaskId;

  let phase: TaskPhase = "CREATED";
  let executionId: string | undefined;
  let consumedApprovalId: string | undefined;
  let executionPrincipalId: string | undefined;
  let executionStartedAt: string | undefined;
  let awaitingApprovalAt: string | undefined;
  let plan: BuildPlan | undefined;
  let storedSnapshot: Snapshot | undefined;
  let latestError: TaskError | undefined;
  let result: ExecutionSummary | undefined;
  let reconciliation: Reconciliation | undefined;

  const approvals = new Map<
    string,
    {
      approvalId: string;
      approval: Approval;
      eventId: string;
      revision: number;
      consumed: boolean;
    }
  >();

  const appliedOps = new Set<string>();
  const notAppliedOps = new Set<string>();
  const notIssuedOps = new Set<string>();
  const resolvedOps = new Set<string>();
  const intentOps = new Set<string>();
  const unknownOps = new Set<string>();
  const ownershipEvidenceByOperationId = new Map<string, string>();
  const writeIntentsByOperationId = new Map<string, WriteIntentJournalPayload>();
  const closureVerifiedByOperationId = new Map<string, ClosureVerifiedJournalPayload>();

  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    if (event === undefined) {
      continue;
    }
    const eventRevision = idx + 1;

    switch (event.kind) {
      case "TASK": {
        if (event.payload.eventType === "REGISTERED") {
          phase = event.payload.phase;
        } else {
          phase = event.payload.toPhase;
          if (event.payload.toPhase === "AWAITING_APPROVAL") {
            awaitingApprovalAt = event.at;
          }
          if (event.payload.error !== undefined) {
            latestError = event.payload.error;
          } else if (event.payload.reason !== undefined) {
            latestError = {
              phase: event.payload.fromPhase,
              code: event.payload.reason,
              message: `Task transitioned ${event.payload.fromPhase} -> ${event.payload.toPhase} (${event.payload.reason})`,
            };
          }
        }
        break;
      }
      case "PLAN": {
        plan = event.payload.plan;
        storedSnapshot = event.payload.snapshot;
        break;
      }
      case "APPROVAL": {
        approvals.set(event.payload.approvalId, {
          approvalId: event.payload.approvalId,
          approval: event.payload.approval,
          eventId: event.eventId,
          revision: eventRevision,
          consumed: false,
        });
        break;
      }
      case "EXECUTION_STARTED": {
        executionId = event.payload.executionId;
        consumedApprovalId = event.payload.approvalId;
        executionPrincipalId = event.payload.principalId;
        executionStartedAt = event.payload.startedAt;
        phase = event.payload.phase;
        const matched = approvals.get(event.payload.approvalId);
        if (matched !== undefined) {
          matched.consumed = true;
        }
        break;
      }
      case "WRITE_INTENT": {
        intentOps.add(event.payload.operationId);
        writeIntentsByOperationId.set(event.payload.operationId, event.payload);
        break;
      }
      case "WRITE_RESULT": {
        const opId = event.payload.operationId;
        resolvedOps.add(opId);
        if (event.payload.outcome === "APPLIED") {
          appliedOps.add(opId);
          notAppliedOps.delete(opId);
          notIssuedOps.delete(opId);
          unknownOps.delete(opId);
          if (event.payload.ownershipEvidence !== undefined) {
            ownershipEvidenceByOperationId.set(opId, event.payload.ownershipEvidence);
          }
        } else if (event.payload.outcome === "NOT_APPLIED") {
          notAppliedOps.add(opId);
          unknownOps.delete(opId);
        } else if (event.payload.outcome === "NOT_ISSUED") {
          notIssuedOps.add(opId);
          unknownOps.delete(opId);
        } else {
          unknownOps.add(opId);
        }
        break;
      }
      case "CLOSURE_VERIFIED": {
        closureVerifiedByOperationId.set(event.payload.operationId, event.payload);
        if (
          event.payload.closed.outcome === "APPLIED" &&
          event.payload.closed.ownershipEvidence !== undefined
        ) {
          ownershipEvidenceByOperationId.set(
            event.payload.operationId,
            event.payload.closed.ownershipEvidence,
          );
        }
        break;
      }
      case "SUMMARY": {
        result = event.payload.summary;
        break;
      }
      case "RECONCILIATION": {
        reconciliation = event.payload.reconciliation;
        break;
      }
      default:
        break;
    }
  }

  for (const opId of intentOps) {
    if (!resolvedOps.has(opId)) {
      unknownOps.add(opId);
    }
  }

  let hasValidTargetApproval = false;
  if (plan !== undefined) {
    for (const stored of approvals.values()) {
      if (
        stored.approval.principalId === principalId &&
        doesApprovalMatchPlan(stored.approval, plan)
      ) {
        hasValidTargetApproval = true;
        break;
      }
    }
  }

  const plannedCount = plan !== undefined ? plan.operations.length : 0;
  const processedCount = appliedOps.size + notAppliedOps.size + notIssuedOps.size + unknownOps.size;
  const progress: TaskProgress = {
    planned: plannedCount,
    confirmedApplied: appliedOps.size,
    unknown: unknownOps.size,
  };

  const effectiveResult =
    phase === "INTERRUPTED" && result !== undefined && result.status === "COMPLETED"
      ? undefined
      : result;

  const mergedRecoveryExcluded: RecoveryExclusion[] = [];
  const seenExclusions = new Set<string>();
  const addExclusions = (list: readonly RecoveryExclusion[] | undefined): void => {
    if (list === undefined) return;
    for (const item of list) {
      const key = `${item.sourceOperationId}\u0000${item.position.x},${item.position.y},${item.position.z}\u0000${item.reason}`;
      if (!seenExclusions.has(key)) {
        seenExclusions.add(key);
        mergedRecoveryExcluded.push({
          sourceOperationId: item.sourceOperationId,
          position: { ...item.position },
          reason: item.reason,
        });
      }
    }
  };
  addExclusions(effectiveResult?.recoveryExcluded);
  addExclusions(reconciliation?.recoveryExcluded);

  const recoveryExcluded: readonly RecoveryExclusion[] | undefined =
    mergedRecoveryExcluded.length > 0 ? mergedRecoveryExcluded : undefined;

  return ok({
    taskId,
    worldId,
    principalId,
    kind,
    phase,
    revision: events.length,
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(consumedApprovalId !== undefined ? { consumedApprovalId } : {}),
    ...(executionPrincipalId !== undefined ? { executionPrincipalId } : {}),
    ...(executionStartedAt !== undefined ? { executionStartedAt } : {}),
    ...(awaitingApprovalAt !== undefined ? { awaitingApprovalAt } : {}),
    ...(plan !== undefined ? { plan, planHash: plan.hash } : {}),
    ...(storedSnapshot !== undefined ? { storedSnapshot } : {}),
    approvals,
    hasValidTargetApproval,
    ...(latestError !== undefined ? { latestError } : {}),
    progress,
    confirmedAppliedIds: [...appliedOps],
    confirmedNotAppliedIds: [...notAppliedOps],
    notIssuedIds: [...notIssuedOps],
    unknownIds: [...unknownOps],
    unprocessedCount: Math.max(0, plannedCount - processedCount),
    ownershipEvidenceByOperationId,
    writeIntentsByOperationId,
    closureVerifiedByOperationId,
    ...(recoveryExcluded !== undefined ? { recoveryExcluded } : {}),
    ...(effectiveResult !== undefined ? { result: effectiveResult } : {}),
    ...(reconciliation !== undefined ? { reconciliation } : {}),
  });
}

/**
 * Builds a defensively cloned TaskView from committed JournalEvents and live WorldGate.
 * External mutation of the returned TaskView cannot mutate any stored plan or state.
 */
export function buildTaskViewFromEvents(
  events: readonly JournalEvent[],
  worldGate: WorldGate,
): Result<TaskView> {
  const summaryRes = extractTaskSummaryFromEvents(events);
  if (!summaryRes.ok) {
    return summaryRes;
  }
  const s = summaryRes.value;

  const view: TaskView = {
    taskId: s.taskId,
    phase: s.phase,
    revision: s.revision,
    ...(s.executionId !== undefined ? { executionId: s.executionId } : {}),
    ...(s.planHash !== undefined ? { planHash: s.planHash } : {}),
    ...(s.plan !== undefined ? { plan: structuredClone(s.plan) } : {}),
    progress: { ...s.progress },
    ...(s.latestError !== undefined ? { latestError: structuredClone(s.latestError) } : {}),
    worldGate: structuredClone(worldGate),
    ...(s.recoveryExcluded !== undefined
      ? { recoveryExcluded: structuredClone(s.recoveryExcluded) }
      : {}),
    ...(s.result !== undefined ? { result: structuredClone(s.result) } : {}),
    ...(s.reconciliation !== undefined
      ? { reconciliation: structuredClone(s.reconciliation) }
      : {}),
  };

  return ok(view);
}
