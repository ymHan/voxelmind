import fs from "node:fs";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  NON_TERMINAL_TASK_PHASES,
  TERMINAL_TASK_PHASES,
  computeSnapshotHash,
  type JournalEvent,
  type NonTerminalTaskPhase,
  type TerminalTaskPhase,
} from "@voxelmind/shared";
import {
  DEFAULT_NORMAL_RETENTION_DAYS,
  evaluateTaskRetention,
  recoverWorldOnRestart,
  resolveStorePaths,
} from "@voxelmind/journal-store";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  createTestClock,
  createTestOperation,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupTempDir,
  createFaultInjectableIo,
  makeTempDataDir,
  openTestFileJournal,
  setupTaskToAwaitingApproval,
} from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir("voxelmind-restart-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      cleanupTempDir(dir);
    }
  }
});

async function buildTaskAtNonTerminalPhase(
  dataDir: string,
  worldId: string,
  targetPhase: NonTerminalTaskPhase,
): Promise<{ taskId: string; revision: number }> {
  const clock = createTestClock("2026-12-15T00:00:00.000Z");
  const { journal } = await openTestFileJournal({ dataDir, worldId, clock });
  try {
    if (targetPhase === "CREATED") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      return { taskId: reg.value.taskId, revision: reg.value.revision };
    }

    if (targetPhase === "OBSERVING" || targetPhase === "PLANNING" || targetPhase === "VALIDATING") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      let rev = reg.value.revision;
      const chain: readonly (readonly [
        "CREATED" | "OBSERVING" | "PLANNING",
        "OBSERVING" | "PLANNING" | "VALIDATING",
      ])[] =
        targetPhase === "OBSERVING"
          ? [["CREATED", "OBSERVING"]]
          : targetPhase === "PLANNING"
            ? [
                ["CREATED", "OBSERVING"],
                ["OBSERVING", "PLANNING"],
              ]
            : [
                ["CREATED", "OBSERVING"],
                ["OBSERVING", "PLANNING"],
                ["PLANNING", "VALIDATING"],
              ];
      for (let i = 0; i < chain.length; i += 1) {
        const pair = chain[i];
        if (pair === undefined) continue;
        clock.advanceMs(1000);
        const r = await journal.append(reg.value.taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `step-${targetPhase}-${i}`,
          at: clock.now(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
        });
        if (!r.ok) throw new Error(r.error.message);
        rev = r.value.revision;
      }
      return { taskId: reg.value.taskId, revision: rev };
    }

    if (targetPhase === "CANCELLING") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      const r = await journal.append(reg.value.taskId, reg.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "step-cancelling",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
      });
      if (!r.ok) throw new Error(r.error.message);
      return { taskId: reg.value.taskId, revision: r.value.revision };
    }

    const setup = await setupTaskToAwaitingApproval({
      journal,
      worldId,
      principalId: "op-1",
      requestId: `req-${targetPhase}`,
      approvalId: `appr-${targetPhase}`,
      clock,
    });
    if (targetPhase === "AWAITING_APPROVAL") {
      return { taskId: setup.taskId, revision: setup.revision };
    }

    const started = await journal.startExecution({
      taskId: setup.taskId,
      approvalId: `appr-${targetPhase}`,
      principalId: "op-1",
      expectedRevision: setup.revision,
    });
    if (!started.ok) throw new Error(started.error.message);
    let rev = started.value.revision;
    if (targetPhase === "REVALIDATING") {
      return { taskId: setup.taskId, revision: rev };
    }

    const execRes = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `exec-${targetPhase}`,
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    if (!execRes.ok) throw new Error(execRes.error.message);
    rev = execRes.value.revision;
    if (targetPhase === "EXECUTING") {
      return { taskId: setup.taskId, revision: rev };
    }

    // EVALUATING
    const evalRes = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "eval-step",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "EVALUATING" },
    });
    if (!evalRes.ok) throw new Error(evalRes.error.message);
    return { taskId: setup.taskId, revision: evalRes.value.revision };
  } finally {
    await journal.close();
  }
}

async function buildTaskAtTerminalPhase(
  dataDir: string,
  worldId: string,
  targetPhase: TerminalTaskPhase,
): Promise<{ taskId: string; revision: number }> {
  const clock = createTestClock("2026-12-15T00:00:00.000Z");
  const { journal } = await openTestFileJournal({ dataDir, worldId, clock });
  try {
    if (targetPhase === "CANCELLED") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      const c1 = await journal.append(reg.value.taskId, 1, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "t-cancelling",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
      });
      if (!c1.ok) throw new Error(c1.error.message);
      const c2 = await journal.append(reg.value.taskId, c1.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "t-cancelled",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CANCELLING", toPhase: "CANCELLED" },
      });
      if (!c2.ok) throw new Error(c2.error.message);
      return { taskId: reg.value.taskId, revision: c2.value.revision };
    }

    if (targetPhase === "REJECTED") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      let rev = reg.value.revision;
      for (const [idx, pair] of (
        [
          ["CREATED", "OBSERVING"],
          ["OBSERVING", "PLANNING"],
          ["PLANNING", "VALIDATING"],
          ["VALIDATING", "REJECTED"],
        ] as const
      ).entries()) {
        const r = await journal.append(reg.value.taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `rej-${idx}`,
          at: clock.now(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
        });
        if (!r.ok) throw new Error(r.error.message);
        rev = r.value.revision;
      }
      return { taskId: reg.value.taskId, revision: rev };
    }

    if (targetPhase === "FAILED" || targetPhase === "INTERRUPTED") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      const r = await journal.append(reg.value.taskId, 1, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `term-${targetPhase}`,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: targetPhase },
      });
      if (!r.ok) throw new Error(r.error.message);
      return { taskId: reg.value.taskId, revision: r.value.revision };
    }

    if (targetPhase === "NEEDS_INPUT") {
      const reg = await journal.register(
        { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
        "op-1",
        `req-${targetPhase}`,
      );
      if (!reg.ok) throw new Error(reg.error.message);
      let rev = reg.value.revision;
      for (const [idx, pair] of (
        [
          ["CREATED", "OBSERVING"],
          ["OBSERVING", "PLANNING"],
          ["PLANNING", "NEEDS_INPUT"],
        ] as const
      ).entries()) {
        const r = await journal.append(reg.value.taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `needs-${idx}`,
          at: clock.now(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
        });
        if (!r.ok) throw new Error(r.error.message);
        rev = r.value.revision;
      }
      return { taskId: reg.value.taskId, revision: rev };
    }

    const setup = await setupTaskToAwaitingApproval({
      journal,
      worldId,
      principalId: "op-1",
      requestId: `req-${targetPhase}`,
      approvalId: `appr-${targetPhase}`,
      clock,
    });
    if (targetPhase === "EXPIRED") {
      const r = await journal.append(setup.taskId, setup.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `term-${targetPhase}`,
        at: clock.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "EXPIRED",
        },
      });
      if (!r.ok) throw new Error(r.error.message);
      return { taskId: setup.taskId, revision: r.value.revision };
    }

    const started = await journal.startExecution({
      taskId: setup.taskId,
      approvalId: `appr-${targetPhase}`,
      principalId: "op-1",
      expectedRevision: setup.revision,
    });
    if (!started.ok) throw new Error(started.error.message);
    let rev = started.value.revision;

    const toExec = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `exec-${targetPhase}`,
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    if (!toExec.ok) throw new Error(toExec.error.message);
    rev = toExec.value.revision;

    if (targetPhase === "PARTIAL") {
      const r = await journal.append(setup.taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "term-partial",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "PARTIAL" },
      });
      if (!r.ok) throw new Error(r.error.message);
      return { taskId: setup.taskId, revision: r.value.revision };
    }

    // COMPLETED with SUMMARY preserved
    const toEval = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "to-eval",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "EVALUATING" },
    });
    if (!toEval.ok) throw new Error(toEval.error.message);
    rev = toEval.value.revision;

    const summary = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "summary-completed",
      at: clock.now(),
      kind: "SUMMARY",
      payload: {
        summary: {
          taskId: setup.taskId,
          executionId: started.value.executionId,
          status: "COMPLETED",
          confirmedApplied: [setup.plan.operations[0]?.operationId ?? `${setup.taskId}:op-0`],
          confirmedNotApplied: [],
          notIssued: [],
          unknown: [],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [],
          errors: [],
        },
      },
    });
    if (!summary.ok) throw new Error(summary.error.message);
    rev = summary.value.revision;

    const comp = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "term-completed",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "EVALUATING", toPhase: "COMPLETED" },
    });
    if (!comp.ok) throw new Error(comp.error.message);
    return { taskId: setup.taskId, revision: comp.value.revision };
  } finally {
    await journal.close();
  }
}

describe("Restart recovery coordinator (recoverWorldOnRestart) and retention exclusion policy", () => {
  it("transitions all 9 non-terminal phases idempotently to INTERRUPTED on restart without auto-reexecution", async () => {
    expect(NON_TERMINAL_TASK_PHASES).toHaveLength(9);

    for (const phase of NON_TERMINAL_TASK_PHASES) {
      const dataDir = trackDir();
      const worldId = `restart-nonterm-${phase.toLowerCase()}`;
      const { taskId, revision } = await buildTaskAtNonTerminalPhase(dataDir, worldId, phase);

      const clock = createTestClock("2026-12-15T01:00:00.000Z");
      const { journal } = await openTestFileJournal({ dataDir, worldId, clock });

      // FileJournal.open() alone does NOT mutate phase (separation of open vs restart recovery)
      expect(await journal.listUnfinished(worldId)).toEqual({ ok: true, value: [taskId] });

      const firstRecover = await recoverWorldOnRestart({ journal, worldId, clock });
      expect(firstRecover.ok).toBe(true);
      if (firstRecover.ok) {
        expect(firstRecover.value.interruptedTaskIds).toEqual([taskId]);
        expect(firstRecover.value.remainingUnfinishedTaskIds).toEqual([]);
      }

      const logAfterFirst = await journal.read(taskId);
      expect(logAfterFirst.ok).toBe(true);
      if (logAfterFirst.ok) {
        expect(logAfterFirst.value).toHaveLength(revision + 1);
        const last = logAfterFirst.value[logAfterFirst.value.length - 1];
        expect(last?.kind).toBe("TASK");
        if (last?.kind === "TASK" && last.payload.eventType === "PHASE_CHANGED") {
          expect(last.payload.fromPhase).toBe(phase);
          expect(last.payload.toPhase).toBe("INTERRUPTED");
        }
      }

      // Repeated restart recovery is 100% idempotent (0 duplicate INTERRUPTED events)
      const secondRecover = await recoverWorldOnRestart({ journal, worldId, clock });
      expect(secondRecover.ok).toBe(true);
      if (secondRecover.ok) {
        expect(secondRecover.value.interruptedTaskIds).toEqual([]);
        expect(secondRecover.value.remainingUnfinishedTaskIds).toEqual([]);
      }
      const logAfterSecond = await journal.read(taskId);
      expect(logAfterSecond.ok && logAfterSecond.value.length).toBe(revision + 1);

      await journal.close();
    }
  });

  it("leaves all 8 terminal phases and existing summaries untouched on restart recovery", async () => {
    expect(TERMINAL_TASK_PHASES).toHaveLength(8);

    for (const phase of TERMINAL_TASK_PHASES) {
      const dataDir = trackDir();
      const worldId = `restart-term-${phase.toLowerCase()}`;
      const { taskId, revision } = await buildTaskAtTerminalPhase(dataDir, worldId, phase);

      const clock = createTestClock("2026-12-15T01:00:00.000Z");
      const { journal } = await openTestFileJournal({ dataDir, worldId, clock });

      const report = await recoverWorldOnRestart({ journal, worldId, clock });
      expect(report.ok).toBe(true);
      if (report.ok) {
        expect(report.value.interruptedTaskIds).toEqual([]);
        expect(report.value.remainingUnfinishedTaskIds).toEqual([]);
      }
      const log = await journal.read(taskId);
      expect(log.ok && log.value.length).toBe(revision);
      await journal.close();
    }
  });

  it("refuses restart recovery when journal is CLOSED, READ_ONLY_CORRUPTED, or STORE_UNCERTAIN", async () => {
    const dataDir = trackDir();
    const worldId = "restart-unhealthy-world";
    const faultIo = createFaultInjectableIo();
    const clock = createTestClock("2026-12-15T00:00:00.000Z");
    const lease = createIsolatedTestLease(worldId, clock.now());
    if (!lease.ok) return;

    // 1. CLOSED
    const jClosed = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      io: faultIo.io,
      clock,
    });
    const closedRes = await recoverWorldOnRestart({ journal: jClosed, worldId, clock });
    expect(closedRes.ok).toBe(false);
    if (!closedRes.ok) {
      expect(closedRes.error.code).toBe("JOURNAL_ERROR");
    }

    // 2. STORE_UNCERTAIN (via fsync failure)
    expect((await jClosed.open()).ok).toBe(true);
    faultIo.failNextFsync("DROP_UNFLUSHED_ON_FAIL", "EIO");
    expect(
      (
        await jClosed.register(
          { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
          "op-1",
          "req-uncertain",
        )
      ).ok,
    ).toBe(false);
    expect(jClosed.getHealth().status).toBe("STORE_UNCERTAIN");

    const uncertainRes = await recoverWorldOnRestart({ journal: jClosed, worldId, clock });
    expect(uncertainRes.ok).toBe(false);
    if (!uncertainRes.ok) {
      expect(uncertainRes.error.code).toBe("JOURNAL_ERROR");
    }
    await jClosed.close();

    // 3. READ_ONLY_CORRUPTED
    const paths = resolveStorePaths(dataDir, worldId);
    if (!paths.ok) return;
    fs.writeFileSync(paths.value.journalPath, Buffer.from("CORRUPT_HEADER_BYTES", "ascii"), {
      mode: 0o600,
    });
    expect((await jClosed.open()).ok).toBe(false);
    expect(jClosed.getHealth().status).toBe("READ_ONLY_CORRUPTED");
    const corruptRes = await recoverWorldOnRestart({ journal: jClosed, worldId, clock });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) {
      expect(corruptRes.error.code).toBe("JOURNAL_ERROR");
    }
  });

  it("evaluates 30-day retention exclusion policy without ever deleting files and protects all safety/recovery evidence", () => {
    expect(DEFAULT_NORMAL_RETENTION_DAYS).toBe(30);
    const t0 = "2026-01-01T00:00:00.000Z";
    const day10Ms = Date.parse("2026-01-11T00:00:00.000Z");
    const day365Ms = Date.parse("2027-01-01T00:00:00.000Z");

    const baseReg: JournalEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reg",
      taskId: "t-1",
      sequence: 1,
      at: t0,
      kind: "TASK",
      payload: {
        eventType: "REGISTERED",
        phase: "CREATED",
        kind: "BUILD",
        worldId: "w-1",
        principalId: "u-1",
        requestId: "r-1",
        inputDigest: "a".repeat(64),
      },
    };

    const cancelledEvents: JournalEvent[] = [
      baseReg,
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-c1",
        taskId: "t-1",
        sequence: 2,
        at: t0,
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-c2",
        taskId: "t-1",
        sequence: 3,
        at: t0,
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CANCELLING", toPhase: "CANCELLED" },
      },
    ];

    // Within 30-day window -> excluded
    const withinWindow = evaluateTaskRetention({
      taskId: "t-1",
      events: cancelledEvents,
      nowMs: day10Ms,
    });
    expect(withinWindow.eligibleForFutureCleanup).toBe(false);
    expect(withinWindow.reasons).toContain("WITHIN_RETENTION_WINDOW");

    // Cleanly terminated & past 30 days -> eligible
    const cleanOld = evaluateTaskRetention({
      taskId: "t-1",
      events: cancelledEvents,
      nowMs: day365Ms,
    });
    expect(cleanOld.eligibleForFutureCleanup).toBe(true);
    expect(cleanOld.excluded).toBe(false);
    expect(cleanOld.reasons).toEqual([]);

    // Unfinished task past 365 days -> MUST be excluded
    const unfinishedOld = evaluateTaskRetention({
      taskId: "t-1",
      events: [baseReg],
      nowMs: day365Ms,
    });
    expect(unfinishedOld.eligibleForFutureCleanup).toBe(false);
    expect(unfinishedOld.reasons).toContain("UNFINISHED_TASK");

    // Unconfirmed WRITE_INTENT + active quarantine past 365 days -> MUST be excluded
    const unconfirmedIntent = evaluateTaskRetention({
      taskId: "t-1",
      events: [
        ...cancelledEvents,
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-wi",
          taskId: "t-1",
          sequence: 4,
          at: t0,
          kind: "WRITE_INTENT",
          payload: {
            worldId: "w-1",
            executionId: "ex-1",
            operationId: "op-1",
            position: { x: 0, y: 0, z: 0 },
            before: MOCK_AIR_BLOCK,
            after: MOCK_STONE_BLOCK,
            planHash: "b".repeat(64),
          },
        },
      ],
      activeQuarantinedOperationIds: new Set(["op-1"]),
      nowMs: day365Ms,
    });
    expect(unconfirmedIntent.eligibleForFutureCleanup).toBe(false);
    expect(unconfirmedIntent.reasons).toContain("UNCONFIRMED_WRITE_INTENT");
    expect(unconfirmedIntent.reasons).toContain("ACTIVE_QUARANTINE");

    // UNKNOWN write result, ownershipEvidence, CLOSURE_VERIFIED, WORLD_GATE, RECONCILIATION past 365 days -> ALL excluded
    const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
    const cells = [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }];
    const hash = computeSnapshotHash({ worldId: "w-1", region, cells });
    const closedWrite = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: "w-1",
      operationId: "op-1",
      processing: "CLOSED" as const,
      outcome: "APPLIED" as const,
      closureEvidence: "ev-closed",
      closedAt: t0,
      ownershipEvidence: "own-1",
    };
    const withAllEvidence = evaluateTaskRetention({
      taskId: "t-1",
      events: [
        ...cancelledEvents,
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-wi",
          taskId: "t-1",
          sequence: 4,
          at: t0,
          kind: "WRITE_INTENT",
          payload: {
            worldId: "w-1",
            executionId: "ex-1",
            operationId: "op-1",
            position: { x: 0, y: 0, z: 0 },
            before: MOCK_AIR_BLOCK,
            after: MOCK_STONE_BLOCK,
            planHash: "b".repeat(64),
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-wr",
          taskId: "t-1",
          sequence: 5,
          at: t0,
          kind: "WRITE_RESULT",
          payload: {
            executionId: "ex-1",
            operationId: "op-1",
            outcome: "UNKNOWN",
            reason: "WRITE_UNKNOWN",
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-cv",
          taskId: "t-1",
          sequence: 6,
          at: t0,
          kind: "CLOSURE_VERIFIED",
          payload: {
            worldId: "w-1",
            operationId: "op-1",
            closureCommitSeq: 6,
            closed: closedWrite,
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-wg",
          taskId: "t-1",
          sequence: 7,
          at: t0,
          kind: "WORLD_GATE",
          payload: {
            action: "RELEASED",
            worldId: "w-1",
            closed: [closedWrite],
            observations: [
              {
                snapshot: { worldId: "w-1", region, cells, hash, observedAt: t0 },
                receipt: {
                  evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                  observationId: "obs-1",
                  worldId: "w-1",
                  region,
                  snapshotHash: hash,
                  startedAt: t0,
                  observedAt: t0,
                  startedAfterCommitSeq: 6,
                  adapterProvenance: "prov-1",
                },
              },
            ],
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-rec",
          taskId: "t-1",
          sequence: 8,
          at: t0,
          kind: "RECONCILIATION",
          payload: {
            reconciliation: {
              checkedAt: t0,
              writes: [],
              targetMismatches: [],
              targetUnverified: [],
              recoveryExcluded: [],
              errors: [],
            },
          },
        },
      ],
      nowMs: day365Ms,
    });
    expect(withAllEvidence.eligibleForFutureCleanup).toBe(false);
    expect(withAllEvidence.reasons).toEqual([
      "UNKNOWN_WRITE_RESULT",
      "CLOSURE_VERIFIED_EVIDENCE",
      "QUARANTINE_RELEASE_EVIDENCE",
      "RECONCILIATION_EVIDENCE",
      "OWNERSHIP_EVIDENCE",
    ]);
  });
});

export { createTestOperation };
