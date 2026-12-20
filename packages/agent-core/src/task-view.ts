import {
  errFrom,
  ok,
  type BuildPlan,
  type ExecutionSummary,
  type JournalEvent,
  type PlanKind,
  type Reconciliation,
  type Result,
  type TaskError,
  type TaskPhase,
  type TaskProgress,
  type TaskView,
  type WorldGate,
} from "@voxelmind/shared";

export type TaskJournalSummary = Readonly<{
  taskId: string;
  worldId: string;
  principalId: string;
  kind: PlanKind;
  phase: TaskPhase;
  revision: number;
  sourceTaskId?: string;
  executionId?: string;
  plan?: BuildPlan;
  planHash?: string;
  latestError?: TaskError;
  progress: TaskProgress;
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
  let plan: BuildPlan | undefined;
  let latestError: TaskError | undefined;
  let result: ExecutionSummary | undefined;
  let reconciliation: Reconciliation | undefined;

  const appliedOps = new Set<string>();
  const resolvedOps = new Set<string>();
  const intentOps = new Set<string>();
  const unknownOps = new Set<string>();

  for (const event of events) {
    switch (event.kind) {
      case "TASK": {
        if (event.payload.eventType === "REGISTERED") {
          phase = event.payload.phase;
        } else {
          phase = event.payload.toPhase;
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
        break;
      }
      case "EXECUTION_STARTED": {
        executionId = event.payload.executionId;
        phase = event.payload.phase;
        break;
      }
      case "WRITE_INTENT": {
        intentOps.add(event.payload.operationId);
        break;
      }
      case "WRITE_RESULT": {
        const opId = event.payload.operationId;
        resolvedOps.add(opId);
        if (event.payload.outcome === "APPLIED") {
          appliedOps.add(opId);
          unknownOps.delete(opId);
        } else if (event.payload.outcome === "UNKNOWN") {
          unknownOps.add(opId);
        } else {
          unknownOps.delete(opId);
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

  const progress: TaskProgress = {
    planned: plan !== undefined ? plan.operations.length : 0,
    confirmedApplied: appliedOps.size,
    unknown: unknownOps.size,
  };

  return ok({
    taskId,
    worldId,
    principalId,
    kind,
    phase,
    revision: events.length,
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(plan !== undefined ? { plan, planHash: plan.hash } : {}),
    ...(latestError !== undefined ? { latestError } : {}),
    progress,
    ...(result !== undefined ? { result } : {}),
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
    ...(s.result !== undefined ? { result: structuredClone(s.result) } : {}),
    ...(s.reconciliation !== undefined
      ? { reconciliation: structuredClone(s.reconciliation) }
      : {}),
  };

  return ok(view);
}
