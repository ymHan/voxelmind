import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  isNonEmptyId,
  isNonTerminalTaskPhase,
  ok,
  type ErrorCode,
  type JournalEvent,
  type QuarantinedWriteRef,
  type Result,
  type TaskPhase,
} from "@voxelmind/shared";
import { type FileJournal } from "./file-journal.js";
import { createSystemClock, type JournalClock } from "./types.js";

export type RecoverWorldOnRestartInput = Readonly<{
  journal: FileJournal;
  worldId: string;
  clock?: JournalClock;
  reason?: ErrorCode;
}>;

export type RestartRecoveryReport = Readonly<{
  worldId: string;
  interruptedTaskIds: readonly string[];
  remainingUnfinishedTaskIds: readonly string[];
  quarantinedWrites: readonly QuarantinedWriteRef[];
  worldQuarantined: boolean;
}>;

function deriveCurrentTaskPhase(events: readonly JournalEvent[]): TaskPhase | undefined {
  let phase: TaskPhase | undefined;
  for (const ev of events) {
    if (ev.kind === "TASK") {
      if (ev.payload.eventType === "REGISTERED") {
        phase = ev.payload.phase;
      } else {
        phase = ev.payload.toPhase;
      }
    } else if (ev.kind === "EXECUTION_STARTED") {
      phase = ev.payload.phase;
    }
  }
  return phase;
}

/**
 * Explicit restart recovery step, intentionally separated from FileJournal.open().
 *
 * Inspects an already-opened READY world journal:
 * - Refuses to write if journal health is not READY (CLOSED / READ_ONLY_CORRUPTED / STORE_UNCERTAIN).
 * - Transitions every non-terminal unfinished task (CREATED..CANCELLING) idempotently to INTERRUPTED.
 * - Never overwrites already-terminal tasks, original ExecutionSummary, or WRITE_RESULT records.
 * - Never auto-reexecutes plans, never auto-reissues writes, and NEVER clears world quarantine.
 */
export async function recoverWorldOnRestart(
  input: RecoverWorldOnRestartInput,
): Promise<Result<RestartRecoveryReport>> {
  if (!isNonEmptyId(input.worldId)) {
    return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
  }

  const health = input.journal.getHealth();
  if (health.status !== "READY") {
    return errFrom(
      "JOURNAL_ERROR",
      `Cannot run restart recovery on journal in status "${health.status}"`,
    );
  }
  if (health.canonicalWorldId !== input.worldId) {
    return errFrom(
      "INVALID_INPUT",
      `Restart recovery worldId "${input.worldId}" does not match journal world "${health.canonicalWorldId}"`,
    );
  }

  const unfinishedRes = await input.journal.listUnfinished(input.worldId);
  if (!unfinishedRes.ok) {
    return unfinishedRes;
  }

  const clock = input.clock ?? createSystemClock();
  const reason = input.reason;
  const interruptedTaskIds: string[] = [];

  for (const taskId of unfinishedRes.value) {
    const eventsRes = await input.journal.read(taskId);
    if (!eventsRes.ok) {
      return eventsRes;
    }
    const events = eventsRes.value;
    const currentPhase = deriveCurrentTaskPhase(events);
    if (currentPhase === undefined) {
      return errFrom("JOURNAL_ERROR", `Cannot determine current phase for task "${taskId}"`);
    }
    if (!isNonTerminalTaskPhase(currentPhase)) {
      continue;
    }

    const currentRevision = events.length;
    const eventId = `sys-restart-interrupted-${taskId}-rev-${currentRevision}`;
    const appendRes = await input.journal.append(taskId, currentRevision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: currentPhase,
        toPhase: "INTERRUPTED",
        ...(reason !== undefined ? { reason } : {}),
      },
    });
    if (!appendRes.ok) {
      return appendRes;
    }
    interruptedTaskIds.push(taskId);
  }

  const afterUnfinishedRes = await input.journal.listUnfinished(input.worldId);
  if (!afterUnfinishedRes.ok) {
    return afterUnfinishedRes;
  }
  const quarantinedRes = await input.journal.listQuarantined(input.worldId);
  if (!quarantinedRes.ok) {
    return quarantinedRes;
  }

  return ok({
    worldId: input.worldId,
    interruptedTaskIds,
    remainingUnfinishedTaskIds: afterUnfinishedRes.value,
    quarantinedWrites: quarantinedRes.value,
    worldQuarantined: quarantinedRes.value.length > 0,
  });
}
