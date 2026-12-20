import { randomUUID } from "node:crypto";
import {
  APPROVAL_WAIT_TIMEOUT_MS,
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  isTerminalTaskPhase,
  ok,
  type ErrorCode,
  type Result,
} from "@voxelmind/shared";
import { type MonotonicWallClock, type TimerHandle, type TimerScheduler } from "./clock.js";
import { type TaskAuditLogger } from "./observability.js";
import { type ManagedWorldJournal } from "./service-bootstrap.js";
import { extractTaskSummaryFromEvents, type TaskJournalSummary } from "./task-view.js";

interface TrackedDeadline {
  readonly taskId: string;
  readonly canonicalWorldId: string;
  readonly enteredMonoMs: number;
  readonly enteredWallMs: number;
  readonly waitingDeadlineMonoMs: number;
  readonly waitingDeadlineWallMs: number;
  approvalDeadlineMonoMs: number | undefined;
  approvalExpiresAtWallMs: number | undefined;
  timer: TimerHandle | undefined;
}

export type ApprovalExpiryComputation =
  | Readonly<{
      expired: true;
      code: "APPROVAL_TIMEOUT" | "APPROVAL_EXPIRED";
    }>
  | Readonly<{
      expired: false;
      expiresAtIso: string;
      expiresAtWallMs: number;
      deadlineMonoMs: number;
    }>;

export type ExpirationCheckOutcome = Readonly<{
  expired: boolean;
  code?: "APPROVAL_TIMEOUT" | "APPROVAL_EXPIRED";
  summary: TaskJournalSummary;
}>;

export interface ApprovalExpirationHost {
  readonly clock: MonotonicWallClock;
  readonly scheduler: TimerScheduler;
  readonly auditLogger?: TaskAuditLogger;
  getWorldRuntime(canonicalWorldId: string): Result<
    Readonly<{
      canonicalWorldId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>
  >;
}

/**
 * Manages AWAITING_APPROVAL waiting deadlines (max 300,000ms) and issued approval
 * validity windows (`min(issuedAt + 300_000ms, waitingDeadline)`).
 *
 * Guarantees:
 * - Monotonic elapsed time prevents system wall-clock rollback from extending expiration
 * - Exact boundary `elapsed >= 300_000ms` (or `now >= deadline`) is treated as EXPIRED
 * - Never registers duplicate timers for the same taskId
 * - Distinguishes APPROVAL_TIMEOUT (no valid approval issued) vs APPROVAL_EXPIRED (approval issued)
 * - Cancels timer immediately on startExecution commit, cancel, terminal transition, or shutdown
 * - Revision-safe journal persistence: never reverts REVALIDATING or CANCELLED tasks
 */
export class ApprovalExpirationManager {
  private readonly host: ApprovalExpirationHost;
  private readonly deadlines = new Map<string, TrackedDeadline>();
  private readonly inFlightExpirations = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(host: ApprovalExpirationHost) {
    this.host = host;
  }

  getActiveTimerCount(): number {
    let count = 0;
    for (const entry of this.deadlines.values()) {
      if (entry.timer !== undefined) {
        count += 1;
      }
    }
    return count;
  }

  getTrackedCount(): number {
    return this.deadlines.size;
  }

  registerAwaitingApproval(params: {
    taskId: string;
    canonicalWorldId: string;
    enteredMonoMs?: number;
    enteredWallMs?: number;
  }): void {
    if (this.shuttingDown) {
      return;
    }
    const existing = this.deadlines.get(params.taskId);
    if (existing?.timer !== undefined) {
      existing.timer.cancel();
      existing.timer = undefined;
    }

    const enteredMonoMs = params.enteredMonoMs ?? this.host.clock.nowMonoMs();
    const enteredWallMs = params.enteredWallMs ?? this.host.clock.nowWallMs();
    const waitingDeadlineMonoMs = enteredMonoMs + APPROVAL_WAIT_TIMEOUT_MS;
    const waitingDeadlineWallMs = enteredWallMs + APPROVAL_WAIT_TIMEOUT_MS;

    const entry: TrackedDeadline = {
      taskId: params.taskId,
      canonicalWorldId: params.canonicalWorldId,
      enteredMonoMs,
      enteredWallMs,
      waitingDeadlineMonoMs,
      waitingDeadlineWallMs,
      approvalDeadlineMonoMs: undefined,
      approvalExpiresAtWallMs: undefined,
      timer: undefined,
    };

    const delayMs = Math.max(0, waitingDeadlineMonoMs - this.host.clock.nowMonoMs());
    entry.timer = this.host.scheduler.schedule(delayMs, () => {
      entry.timer = undefined;
      void this.handleTimerExpired(params.taskId, params.canonicalWorldId);
    });

    this.deadlines.set(params.taskId, entry);
  }

  recordIssuedApproval(params: {
    taskId: string;
    deadlineMonoMs: number;
    expiresAtWallMs: number;
  }): void {
    const entry = this.deadlines.get(params.taskId);
    if (entry === undefined) {
      return;
    }
    entry.approvalDeadlineMonoMs = Math.min(params.deadlineMonoMs, entry.waitingDeadlineMonoMs);
    entry.approvalExpiresAtWallMs = Math.min(params.expiresAtWallMs, entry.waitingDeadlineWallMs);
  }

  cancelTaskTimer(taskId: string): void {
    const entry = this.deadlines.get(taskId);
    if (entry === undefined) {
      return;
    }
    if (entry.timer !== undefined) {
      entry.timer.cancel();
      entry.timer = undefined;
    }
    this.deadlines.delete(taskId);
  }

  computeApprovalExpiry(taskId: string, summary: TaskJournalSummary): ApprovalExpiryComputation {
    const nowMonoMs = this.host.clock.nowMonoMs();
    const nowWallMs = this.host.clock.nowWallMs();
    const tracked = this.deadlines.get(taskId);

    const expiredCode: "APPROVAL_TIMEOUT" | "APPROVAL_EXPIRED" = summary.hasValidTargetApproval
      ? "APPROVAL_EXPIRED"
      : "APPROVAL_TIMEOUT";

    if (tracked !== undefined) {
      if (
        nowMonoMs >= tracked.waitingDeadlineMonoMs ||
        nowWallMs >= tracked.waitingDeadlineWallMs
      ) {
        return { expired: true, code: expiredCode };
      }
      const remainingMonoMs = tracked.waitingDeadlineMonoMs - nowMonoMs;
      if (remainingMonoMs <= 0) {
        return { expired: true, code: expiredCode };
      }
      // Cap expiresAt by BOTH original waiting wall deadline AND remaining monotonic time
      // so neither late issuance nor wall-clock rollback can ever extend the 5-minute window.
      const expiresAtWallMs = Math.min(
        nowWallMs + APPROVAL_WAIT_TIMEOUT_MS,
        tracked.waitingDeadlineWallMs,
        nowWallMs + remainingMonoMs,
      );
      if (expiresAtWallMs <= nowWallMs) {
        return { expired: true, code: expiredCode };
      }
      return {
        expired: false,
        expiresAtIso: new Date(expiresAtWallMs).toISOString(),
        expiresAtWallMs,
        deadlineMonoMs: Math.min(
          nowMonoMs + APPROVAL_WAIT_TIMEOUT_MS,
          tracked.waitingDeadlineMonoMs,
        ),
      };
    }

    // Fallback if task entered AWAITING_APPROVAL before tracker observed it (e.g. pre-seeded journal)
    const awaitingAtMs =
      summary.awaitingApprovalAt !== undefined ? Date.parse(summary.awaitingApprovalAt) : nowWallMs;
    const waitingDeadlineWallMs = awaitingAtMs + APPROVAL_WAIT_TIMEOUT_MS;
    if (nowWallMs >= waitingDeadlineWallMs) {
      return { expired: true, code: expiredCode };
    }
    const expiresAtWallMs = Math.min(nowWallMs + APPROVAL_WAIT_TIMEOUT_MS, waitingDeadlineWallMs);
    if (expiresAtWallMs <= nowWallMs) {
      return { expired: true, code: expiredCode };
    }
    return {
      expired: false,
      expiresAtIso: new Date(expiresAtWallMs).toISOString(),
      expiresAtWallMs,
      deadlineMonoMs: nowMonoMs + (expiresAtWallMs - nowWallMs),
    };
  }

  isOverdueNow(
    taskId: string,
    summary: TaskJournalSummary,
    specificApprovalExpiresAt?: string,
  ): boolean {
    const nowMonoMs = this.host.clock.nowMonoMs();
    const nowWallMs = this.host.clock.nowWallMs();
    const tracked = this.deadlines.get(taskId);

    if (tracked !== undefined) {
      if (nowMonoMs >= tracked.waitingDeadlineMonoMs) {
        return true;
      }
      if (nowWallMs >= tracked.waitingDeadlineWallMs) {
        return true;
      }
      if (
        tracked.approvalDeadlineMonoMs !== undefined &&
        nowMonoMs >= tracked.approvalDeadlineMonoMs
      ) {
        return true;
      }
      if (
        tracked.approvalExpiresAtWallMs !== undefined &&
        nowWallMs >= tracked.approvalExpiresAtWallMs
      ) {
        return true;
      }
    } else if (summary.awaitingApprovalAt !== undefined) {
      const awaitingDeadlineWallMs =
        Date.parse(summary.awaitingApprovalAt) + APPROVAL_WAIT_TIMEOUT_MS;
      if (nowWallMs >= awaitingDeadlineWallMs) {
        return true;
      }
    }

    if (
      specificApprovalExpiresAt !== undefined &&
      nowWallMs >= Date.parse(specificApprovalExpiresAt)
    ) {
      return true;
    }

    for (const stored of summary.approvals.values()) {
      if (nowWallMs >= Date.parse(stored.approval.expiresAt)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Synchronously verifies live expiration at a processing boundary (approve/execute/get/timer)
   * and durably commits AWAITING_APPROVAL -> EXPIRED via revision-safe append if overdue.
   * Never reverts a task that has already committed REVALIDATING, CANCELLING, or terminal phase.
   */
  async expireIfOverdue(params: {
    taskId: string;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
    specificApprovalExpiresAt?: string;
  }): Promise<Result<ExpirationCheckOutcome>> {
    const MAX_RETRIES = 16;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const readRes = await params.journal.read(params.taskId);
      if (!readRes.ok) {
        return readRes;
      }
      const summaryRes = extractTaskSummaryFromEvents(readRes.value);
      if (!summaryRes.ok) {
        return summaryRes;
      }
      const summary = summaryRes.value;

      if (summary.phase !== "AWAITING_APPROVAL") {
        this.cancelTaskTimer(params.taskId);
        if (summary.phase === "EXPIRED") {
          const code: "APPROVAL_TIMEOUT" | "APPROVAL_EXPIRED" =
            summary.latestError?.code === "APPROVAL_EXPIRED" || summary.hasValidTargetApproval
              ? "APPROVAL_EXPIRED"
              : "APPROVAL_TIMEOUT";
          return ok({ expired: true, code, summary });
        }
        return ok({ expired: false, summary });
      }

      if (!this.isOverdueNow(params.taskId, summary, params.specificApprovalExpiresAt)) {
        return ok({ expired: false, summary });
      }

      const lockCheck = params.verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }

      const code: "APPROVAL_TIMEOUT" | "APPROVAL_EXPIRED" = summary.hasValidTargetApproval
        ? "APPROVAL_EXPIRED"
        : "APPROVAL_TIMEOUT";
      const message =
        code === "APPROVAL_EXPIRED"
          ? "Issued approval expired before execution started"
          : "Approval waiting window (300,000ms) expired without user approval";

      const appendRes = await params.journal.append(params.taskId, summary.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `ev-expired-${randomUUID()}`,
        at: this.host.clock.nowIso(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "EXPIRED",
          reason: code as ErrorCode,
          error: {
            phase: "AWAITING_APPROVAL",
            code,
            message,
          },
        },
      });

      if (!appendRes.ok) {
        if (appendRes.error.code === "REVISION_CONFLICT") {
          continue;
        }
        return appendRes;
      }

      this.cancelTaskTimer(params.taskId);
      this.host.auditLogger?.emit({
        event: "APPROVAL_EXPIRED",
        taskId: params.taskId,
        worldId: summary.worldId,
        ...(summary.planHash !== undefined ? { planHash: summary.planHash } : {}),
        fromPhase: "AWAITING_APPROVAL",
        toPhase: "EXPIRED",
        phase: "EXPIRED",
        outcome: "EXPIRED",
        errorCode: code,
        reason: message,
      });
      const updatedRead = await params.journal.read(params.taskId);
      if (!updatedRead.ok) {
        return updatedRead;
      }
      const updatedSummary = extractTaskSummaryFromEvents(updatedRead.value);
      if (!updatedSummary.ok) {
        return updatedSummary;
      }
      return ok({ expired: true, code, summary: updatedSummary.value });
    }

    return errFrom(
      "REVISION_CONFLICT",
      `Unable to serialize expiration for task "${params.taskId}"`,
    );
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.deadlines.values()) {
      if (entry.timer !== undefined) {
        entry.timer.cancel();
        entry.timer = undefined;
      }
    }
    this.deadlines.clear();

    if (this.inFlightExpirations.size > 0) {
      await Promise.allSettled([...this.inFlightExpirations.values()]);
      this.inFlightExpirations.clear();
    }
  }

  private async handleTimerExpired(taskId: string, canonicalWorldId: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    if (this.inFlightExpirations.has(taskId)) {
      return;
    }

    const work = (async (): Promise<void> => {
      try {
        const rtRes = this.host.getWorldRuntime(canonicalWorldId);
        if (!rtRes.ok) {
          this.cancelTaskTimer(taskId);
          return;
        }
        const res = await this.expireIfOverdue({
          taskId,
          journal: rtRes.value.journal,
          verifyLockHeld: rtRes.value.verifyLockHeld,
        });
        if (res.ok && isTerminalTaskPhase(res.value.summary.phase)) {
          this.cancelTaskTimer(taskId);
        }
      } catch {
        // Isolate timer callback errors so no unhandled rejection escapes
      }
    })();

    this.inFlightExpirations.set(taskId, work);
    try {
      await work;
    } finally {
      if (this.inFlightExpirations.get(taskId) === work) {
        this.inFlightExpirations.delete(taskId);
      }
    }
  }
}
