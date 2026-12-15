import { isNonTerminalTaskPhase, type JournalEvent, type TaskPhase } from "@voxelmind/shared";

export const DEFAULT_NORMAL_RETENTION_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const RETENTION_EXCLUSION_REASONS = [
  "UNFINISHED_TASK",
  "UNCONFIRMED_WRITE_INTENT",
  "UNKNOWN_WRITE_RESULT",
  "ACTIVE_QUARANTINE",
  "CLOSURE_VERIFIED_EVIDENCE",
  "QUARANTINE_RELEASE_EVIDENCE",
  "RECONCILIATION_EVIDENCE",
  "OWNERSHIP_EVIDENCE",
  "WITHIN_RETENTION_WINDOW",
] as const;

export type RetentionExclusionReason = (typeof RETENTION_EXCLUSION_REASONS)[number];

export type EvaluateTaskRetentionInput = Readonly<{
  taskId: string;
  events: readonly JournalEvent[];
  activeQuarantinedOperationIds?: ReadonlySet<string>;
  nowMs: number;
  retentionDays?: number;
}>;

export type TaskRetentionDecision = Readonly<{
  taskId: string;
  eligibleForFutureCleanup: boolean;
  excluded: boolean;
  reasons: readonly RetentionExclusionReason[];
  lastEventAt?: string;
  ageMs?: number;
}>;

/**
 * Pure read-only retention classification predicate per ADR-0006 §5.
 * Does NOT delete, truncate, or compact any files.
 *
 * Guarantees that unfinished tasks, unconfirmed WRITE_INTENTs, UNKNOWN writes, active quarantine
 * causes, closure/release/reconciliation evidence, and ownershipEvidence records are ALWAYS
 * excluded from future cleanup eligibility regardless of age.
 */
export function evaluateTaskRetention(input: EvaluateTaskRetentionInput): TaskRetentionDecision {
  const retentionDays = input.retentionDays ?? DEFAULT_NORMAL_RETENTION_DAYS;
  const retentionMs = retentionDays * MS_PER_DAY;

  const reasons = new Set<RetentionExclusionReason>();
  const intentOpIds = new Set<string>();
  const resultOpIds = new Set<string>();
  let phase: TaskPhase | undefined;
  let lastEventAt: string | undefined;

  for (const ev of input.events) {
    lastEventAt = ev.at;
    switch (ev.kind) {
      case "TASK": {
        phase = ev.payload.eventType === "REGISTERED" ? ev.payload.phase : ev.payload.toPhase;
        break;
      }
      case "EXECUTION_STARTED": {
        phase = ev.payload.phase;
        break;
      }
      case "WRITE_INTENT": {
        intentOpIds.add(ev.payload.operationId);
        if (input.activeQuarantinedOperationIds?.has(ev.payload.operationId) === true) {
          reasons.add("ACTIVE_QUARANTINE");
        }
        break;
      }
      case "WRITE_RESULT": {
        resultOpIds.add(ev.payload.operationId);
        if (ev.payload.outcome === "UNKNOWN") {
          reasons.add("UNKNOWN_WRITE_RESULT");
        }
        if (ev.payload.outcome === "APPLIED" && ev.payload.ownershipEvidence !== undefined) {
          reasons.add("OWNERSHIP_EVIDENCE");
        }
        break;
      }
      case "CLOSURE_VERIFIED": {
        reasons.add("CLOSURE_VERIFIED_EVIDENCE");
        if (
          ev.payload.closed.outcome !== "NOT_APPLIED" &&
          ev.payload.closed.ownershipEvidence !== undefined
        ) {
          reasons.add("OWNERSHIP_EVIDENCE");
        }
        break;
      }
      case "WORLD_GATE": {
        reasons.add("QUARANTINE_RELEASE_EVIDENCE");
        break;
      }
      case "RECONCILIATION": {
        reasons.add("RECONCILIATION_EVIDENCE");
        break;
      }
      case "PLAN":
      case "APPROVAL":
      case "SUMMARY": {
        break;
      }
    }
  }

  if (phase === undefined || isNonTerminalTaskPhase(phase)) {
    reasons.add("UNFINISHED_TASK");
  }

  for (const opId of intentOpIds) {
    if (!resultOpIds.has(opId)) {
      reasons.add("UNCONFIRMED_WRITE_INTENT");
      break;
    }
  }

  let ageMs: number | undefined;
  if (lastEventAt !== undefined) {
    const parsedMs = Date.parse(lastEventAt);
    if (!Number.isNaN(parsedMs)) {
      ageMs = Math.max(0, input.nowMs - parsedMs);
      if (ageMs < retentionMs) {
        reasons.add("WITHIN_RETENTION_WINDOW");
      }
    } else {
      reasons.add("WITHIN_RETENTION_WINDOW");
    }
  } else {
    reasons.add("WITHIN_RETENTION_WINDOW");
  }

  const orderedReasons = RETENTION_EXCLUSION_REASONS.filter((r) => reasons.has(r));
  const excluded = orderedReasons.length > 0;

  return {
    taskId: input.taskId,
    eligibleForFutureCleanup: !excluded,
    excluded,
    reasons: orderedReasons,
    ...(lastEventAt !== undefined ? { lastEventAt } : {}),
    ...(ageMs !== undefined ? { ageMs } : {}),
  };
}
