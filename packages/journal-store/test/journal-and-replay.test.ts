import fs from "node:fs";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
} from "@voxelmind/shared";
import { resolveStorePaths } from "@voxelmind/journal-store";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupTempDir,
  makeTempDataDir,
  openTestFileJournal,
  setupTaskToAwaitingApproval,
} from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir();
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

describe("FileJournal domain semantics, idempotency, atomic startExecution, and full reopen replay", () => {
  it("enforces register idempotency (including after revision advances and during BUSY), omits plaintext goal from journal, and checks RECOVERY ownership", async () => {
    const dataDir = trackDir();
    const worldId = "reg-world";
    const { journal, clock } = await openTestFileJournal({ dataDir, worldId });
    const secretGoalPhrase = "SECRET_PLAINTEXT_GOAL_MUST_NOT_APPEAR_IN_JOURNAL";
    const req = createTestTaskRequest({ worldId, goal: secretGoalPhrase });

    const r1 = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-1");
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.revision).toBe(1);

    // Advance task revision to 2
    clock.advanceMs(1_000);
    const step = await journal.append(r1.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-obs",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
    });
    expect(step.ok).toBe(true);

    // Re-registering with same key returns ORIGINAL registration revision 1 even while BUSY
    const rRetry = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-1");
    expect(rRetry).toEqual(r1);

    // Different input on same key -> INVALID_INPUT
    const rConflict = await journal.register(
      { kind: "BUILD", request: { ...req, goal: "Different goal" } },
      "user-a",
      "req-1",
    );
    expect(rConflict.ok).toBe(false);
    if (!rConflict.ok) {
      expect(rConflict.error.code).toBe("INVALID_INPUT");
    }

    // New requestId while unfinished task exists -> BUSY
    const rBusy = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-2");
    expect(rBusy.ok).toBe(false);
    if (!rBusy.ok) {
      expect(rBusy.error.code).toBe("BUSY");
    }

    // Verify plaintext natural-language goal is NOT written into world.journal bytes
    const pathsRes = resolveStorePaths(dataDir, worldId);
    expect(pathsRes.ok).toBe(true);
    if (pathsRes.ok) {
      const rawBytes = fs.readFileSync(pathsRes.value.journalPath).toString("utf8");
      expect(rawBytes.includes(secretGoalPhrase)).toBe(false);
    }

    // RECOVERY registration checks: non-terminal -> INVALID_INPUT; wrong principal -> FORBIDDEN
    const recNonTerminal = await journal.register(
      { kind: "RECOVERY", sourceTaskId: r1.value.taskId },
      "user-a",
      "req-rec-1",
    );
    expect(recNonTerminal.ok).toBe(false);
    if (!recNonTerminal.ok) {
      expect(recNonTerminal.error.code).toBe("INVALID_INPUT");
    }

    // Terminate task as FAILED, then check RECOVERY owner isolation & valid registration
    clock.advanceMs(1_000);
    const term = await journal.append(r1.value.taskId, 2, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-fail",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "OBSERVING",
        toPhase: "FAILED",
        reason: "WORLD_UNAVAILABLE",
      },
    });
    expect(term.ok).toBe(true);

    const recWrongUser = await journal.register(
      { kind: "RECOVERY", sourceTaskId: r1.value.taskId },
      "user-b",
      "req-rec-b",
    );
    expect(recWrongUser.ok).toBe(false);
    if (!recWrongUser.ok) {
      expect(recWrongUser.error.code).toBe("FORBIDDEN");
    }

    const recOk = await journal.register(
      { kind: "RECOVERY", sourceTaskId: r1.value.taskId },
      "user-a",
      "req-rec-a",
    );
    expect(recOk.ok).toBe(true);
    await journal.close();
  });

  it("enforces append idempotency ahead of revision, blocks bypasses, and validates WRITE_INTENT/WRITE_RESULT bindings", async () => {
    const dataDir = trackDir();
    const worldId = "append-world";
    const { journal, clock } = await openTestFileJournal({ dataDir, worldId });
    const { taskId, revision, plan } = await setupTaskToAwaitingApproval({
      journal,
      worldId,
      principalId: "op-1",
      requestId: "req-append",
      approvalId: "appr-1",
      clock,
    });

    // Reject expired approval & wrong principal & mismatched plan before starting
    const wrongPrincipal = await journal.startExecution({
      taskId,
      approvalId: "appr-1",
      principalId: "op-2",
      expectedRevision: revision,
    });
    expect(wrongPrincipal.ok).toBe(false);
    if (!wrongPrincipal.ok) {
      expect(wrongPrincipal.error.code).toBe("FORBIDDEN");
    }

    const started = await journal.startExecution({
      taskId,
      approvalId: "appr-1",
      principalId: "op-1",
      expectedRevision: revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    let rev = started.value.revision;
    const { executionId } = started.value;

    // Reusing consumed approval fails
    const reuse = await journal.startExecution({
      taskId,
      approvalId: "appr-1",
      principalId: "op-1",
      expectedRevision: rev,
    });
    expect(reuse.ok).toBe(false);

    // Transition REVALIDATING -> EXECUTING
    clock.advanceMs(1_000);
    const toExecEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-to-exec",
      at: clock.now(),
      kind: "TASK" as const,
      payload: {
        eventType: "PHASE_CHANGED" as const,
        fromPhase: "REVALIDATING" as const,
        toPhase: "EXECUTING" as const,
      },
    };
    const toExec = await journal.append(taskId, rev, toExecEvent);
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    const execRev = toExec.value.revision;

    // Reject WRITE_INTENT for operation not in stored BuildPlan
    const unlistedOp = await journal.append(taskId, execRev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-unlisted-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: "unlisted-op",
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
        planHash: plan.hash,
      },
    });
    expect(unlistedOp.ok).toBe(false);
    if (!unlistedOp.ok) {
      expect(unlistedOp.error.code).toBe("INVALID_INPUT");
    }

    // Reject WRITE_RESULT without prior WRITE_INTENT
    const op0 = plan.operations[0];
    if (op0 === undefined) return;
    const orphanResult = await journal.append(taskId, execRev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-orphan-result",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "APPLIED",
      },
    });
    expect(orphanResult.ok).toBe(false);

    // Valid WRITE_INTENT matching stored BuildPlan
    const intentRes = await journal.append(taskId, execRev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-intent-0",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: plan.hash,
      },
    });
    expect(intentRes.ok).toBe(true);
    if (!intentRes.ok) return;
    rev = intentRes.value.revision;

    // Event idempotency check MUST precede stale expectedRevision check (pass old revision `rev - 2`!)
    const retryToExec = await journal.append(taskId, 1, toExecEvent);
    expect(retryToExec).toEqual(toExec);

    // Duplicate WRITE_INTENT for same operationId -> WRITE_UNKNOWN
    const dupIntent = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-intent-dup",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: plan.hash,
      },
    });
    expect(dupIntent.ok).toBe(false);
    if (!dupIntent.ok) {
      expect(dupIntent.error.code).toBe("WRITE_UNKNOWN");
    }

    // Record WRITE_RESULT = UNKNOWN and terminate as PARTIAL
    const unkRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-res-0",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(unkRes.ok).toBe(true);
    if (!unkRes.ok) return;
    rev = unkRes.value.revision;

    const toPartial = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(toPartial.ok).toBe(true);
    if (!toPartial.ok) return;
    rev = toPartial.value.revision;

    // Re-entering from terminal phase must be rejected
    const terminalReentry = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reenter",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "COMPLETED",
      },
    });
    expect(terminalReentry.ok).toBe(false);

    // releaseQuarantine without trusted verifiers returns FORBIDDEN and MUST NOT remove quarantine causes
    const snapRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    const snapCells = [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
    ];
    const snapHash = computeSnapshotHash({ worldId, region: snapRegion, cells: snapCells });
    const now = clock.now();
    const releaseRes = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          worldId,
          operationId: op0.operationId,
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: "ev-placeholder",
          closedAt: now,
        },
      ],
      observations: [
        {
          snapshot: {
            worldId,
            region: snapRegion,
            cells: snapCells,
            hash: snapHash,
            observedAt: now,
          },
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: "obs-placeholder",
            worldId,
            region: snapRegion,
            snapshotHash: snapHash,
            startedAt: now,
            observedAt: now,
            startedAfterCommitSeq: 1,
            adapterProvenance: "mock-obs-v2:" + "0".repeat(64),
          },
        },
      ],
    });
    expect(releaseRes.ok).toBe(false);
    if (!releaseRes.ok) {
      expect(releaseRes.error.code).toBe("FORBIDDEN");
    }
    expect(await journal.listQuarantined(worldId)).toEqual({
      ok: true,
      value: [{ taskId, operationId: op0.operationId }],
    });

    // Close and reopen in a BRAND NEW FileJournal instance -> full state & quarantine survive!
    await journal.close();

    const { journal: reopened } = await openTestFileJournal({ dataDir, worldId, clock });
    expect(await reopened.listUnfinished(worldId)).toEqual({ ok: true, value: [] });
    expect(await reopened.listQuarantined(worldId)).toEqual({
      ok: true,
      value: [{ taskId, operationId: op0.operationId }],
    });

    // New task blocked by persisted quarantine, while original requestId still returns original receipt
    const blocked = await reopened.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
      "op-1",
      "req-blocked-after-reopen",
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe("WORLD_QUARANTINED");
    }

    const origRetry = await reopened.register(
      {
        kind: "BUILD",
        request: createTestTaskRequest({
          worldId,
          region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
        }),
      },
      "op-1",
      "req-append",
    );
    expect(origRetry).toEqual({ ok: true, value: { taskId, revision: 1 } });

    const replayedLog = await reopened.read(taskId);
    expect(replayedLog.ok).toBe(true);
    if (replayedLog.ok) {
      expect(replayedLog.value).toHaveLength(rev);
      expect(replayedLog.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
    }
    await reopened.close();
  });

  it("enforces ownership lease validation, prevents duplicate coordinators in the same process, and rejects expired approval / bad plan hash", async () => {
    const dataDir = trackDir();
    const worldId = "lease-world";
    const clock = createTestClock("2026-12-15T00:00:00.000Z");

    // 1. Mismatched lease worldId rejected
    const wrongLease = createIsolatedTestLease("other-world", clock.now());
    expect(wrongLease.ok).toBe(true);
    if (!wrongLease.ok) return;
    const jWrong = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: wrongLease.value,
      clock,
    });
    const wrongOpen = await jWrong.open();
    expect(wrongOpen.ok).toBe(false);
    if (!wrongOpen.ok) {
      expect(wrongOpen.error.code).toBe("FORBIDDEN");
    }

    // 2. Released lease rejected
    const relLease = createIsolatedTestLease(worldId, clock.now());
    expect(relLease.ok).toBe(true);
    if (!relLease.ok) return;
    relLease.value.release();
    const jRel = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: relLease.value,
      clock,
    });
    expect((await jRel.open()).ok).toBe(false);

    // 3. Duplicate open for same world in same process -> BUSY
    const { journal: j1 } = await openTestFileJournal({ dataDir, worldId, clock });
    const dupLease = createIsolatedTestLease(worldId, clock.now());
    expect(dupLease.ok).toBe(true);
    if (!dupLease.ok) return;
    const j2 = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: dupLease.value,
      clock,
    });
    const dupRes = await j2.open();
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.error.code).toBe("BUSY");
    }

    // 4. Expired approval & bad plan hash rejected
    const setup = await setupTaskToAwaitingApproval({
      journal: j1,
      worldId,
      principalId: "op-1",
      requestId: "req-exp",
      approvalId: "appr-exp",
      clock,
      approvalExpiresAt: "2026-12-15T00:01:00.000Z",
    });

    // Reject appending a plan with forged hash
    const badPlan = {
      ...createTestBuildPlan({
        taskId: setup.taskId,
        worldId,
        operations: [createTestOperation({ operationId: `${setup.taskId}:op-0` })],
      }),
      hash: "0".repeat(64),
    };
    const badPlanRes = await j1.append(setup.taskId, setup.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-bad-plan",
      at: clock.now(),
      kind: "PLAN",
      payload: { plan: badPlan },
    });
    expect(badPlanRes.ok).toBe(false);

    // Advance clock past expiresAt -> APPROVAL_EXPIRED
    clock.setIso("2026-12-15T00:02:00.000Z");
    const expiredStart = await j1.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-exp",
      principalId: "op-1",
      expectedRevision: setup.revision,
    });
    expect(expiredStart.ok).toBe(false);
    if (!expiredStart.ok) {
      expect(expiredStart.error.code).toBe("APPROVAL_EXPIRED");
    }

    // Add valid non-expired approval, start, then verify mismatched plan approval fails
    const freshAppr = createTestApproval(
      { ...setup.plan, hash: "f".repeat(64) },
      { principalId: "op-1", expiresAt: "2026-12-15T00:10:00.000Z" },
    );
    const staleApprAdd = await j1.append(setup.taskId, setup.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-stale-appr",
      at: clock.now(),
      kind: "APPROVAL",
      payload: { approvalId: "appr-stale", approval: freshAppr },
    });
    expect(staleApprAdd.ok).toBe(true);
    if (!staleApprAdd.ok) return;

    const staleStart = await j1.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-stale",
      principalId: "op-1",
      expectedRevision: staleApprAdd.value.revision,
    });
    expect(staleStart.ok).toBe(false);
    if (!staleStart.ok) {
      expect(staleStart.error.code).toBe("STALE_PLAN");
    }

    await j1.close();
  });
});
