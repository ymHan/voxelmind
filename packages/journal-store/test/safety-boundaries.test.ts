import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  errFrom,
  ok,
  type DomainError,
  type WorldOwnershipLease,
} from "@voxelmind/shared";
import * as journalStoreMain from "@voxelmind/journal-store";
import { FileJournal } from "@voxelmind/journal-store";
import { createIsolatedTestLease } from "@voxelmind/journal-store/testing";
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
  makeTempDataDir,
  openTestFileJournal,
  setupTaskToAwaitingApproval,
} from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir("voxelmind-safety-");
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

describe("M2 02 safety boundary regressions (ownership entrypoint & WRITE_INTENT quarantine guards)", () => {
  it("excludes createIsolatedTestLease from the main production entrypoint and isolates it under ./testing", () => {
    expect("createIsolatedTestLease" in journalStoreMain).toBe(false);
    expect(typeof createIsolatedTestLease).toBe("function");
  });

  it("blocks new WRITE_INTENT during MISSING_RESULT/UNKNOWN quarantine, terminal/INTERRUPTED/non-executing phases, and wrong executionId while preserving quarantine", async () => {
    const dataDir = trackDir();
    const worldId = "safety-guard-world";
    const { journal, clock } = await openTestFileJournal({ dataDir, worldId });

    const ops = [
      createTestOperation({
        operationId: "op-guard-0",
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      }),
      createTestOperation({
        operationId: "op-guard-1",
        position: { x: 1, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      }),
    ];
    const op0 = ops[0];
    const op1 = ops[1];
    if (op0 === undefined || op1 === undefined) return;

    const setup = await setupTaskToAwaitingApproval({
      journal,
      worldId,
      principalId: "op-1",
      requestId: "req-safety-1",
      approvalId: "appr-safety-1",
      clock,
      operations: ops,
    });

    // 1. WRITE_INTENT before execution starts (AWAITING_APPROVAL) -> INVALID_INPUT
    const beforeStartIntent = await journal.append(setup.taskId, setup.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-before-start-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId: "exec-fake",
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(beforeStartIntent.ok).toBe(false);
    if (!beforeStartIntent.ok) {
      expect(beforeStartIntent.error.code).toBe("INVALID_INPUT");
    }

    const started = await journal.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-safety-1",
      principalId: "op-1",
      expectedRevision: setup.revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    let rev = started.value.revision;
    const { executionId } = started.value;

    // 2. WRITE_INTENT during REVALIDATING (not yet EXECUTING) -> INVALID_INPUT
    const revalIntent = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reval-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(revalIntent.ok).toBe(false);
    if (!revalIntent.ok) {
      expect(revalIntent.error.code).toBe("INVALID_INPUT");
    }

    // Move to EXECUTING
    const toExec = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-to-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    rev = toExec.value.revision;

    // Record first WRITE_INTENT (now MISSING_RESULT -> world quarantined)
    const intent0 = await journal.append(setup.taskId, rev, {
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
        planHash: setup.plan.hash,
      },
    });
    expect(intent0.ok).toBe(true);
    if (!intent0.ok) return;
    rev = intent0.value.revision;

    // 3. New WRITE_INTENT with different operationId while prior WRITE_INTENT lacks result -> WORLD_QUARANTINED
    const intentWhileMissing = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-intent-while-missing",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op1.operationId,
        position: op1.position,
        before: op1.before,
        after: op1.after,
        planHash: setup.plan.hash,
      },
    });
    expect(intentWhileMissing.ok).toBe(false);
    if (!intentWhileMissing.ok) {
      expect(intentWhileMissing.error.code).toBe("WORLD_QUARANTINED");
    }

    // 4. WRITE_RESULT with wrong executionId -> INVALID_INPUT
    const wrongExecResult = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-wrong-exec-res",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId: "exec-different-wrong",
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(wrongExecResult.ok).toBe(false);
    if (!wrongExecResult.ok) {
      expect(wrongExecResult.error.code).toBe("INVALID_INPUT");
    }

    // 5. Legitimate WRITE_RESULT(UNKNOWN) IS allowed while quarantined!
    const res0 = await journal.append(setup.taskId, rev, {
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
    expect(res0.ok).toBe(true);
    if (!res0.ok) return;
    rev = res0.value.revision;

    // 6. Reusing same operationId after UNKNOWN -> WRITE_UNKNOWN
    const reuseAfterUnknown = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reuse-op0",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(reuseAfterUnknown.ok).toBe(false);
    if (!reuseAfterUnknown.ok) {
      expect(reuseAfterUnknown.error.code).toBe("WRITE_UNKNOWN");
    }

    // 7. New WRITE_INTENT with different operationId after UNKNOWN -> WORLD_QUARANTINED
    const newOpAfterUnknown = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-new-op1-after-unknown",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op1.operationId,
        position: op1.position,
        before: op1.before,
        after: op1.after,
        planHash: setup.plan.hash,
      },
    });
    expect(newOpAfterUnknown.ok).toBe(false);
    if (!newOpAfterUnknown.ok) {
      expect(newOpAfterUnknown.error.code).toBe("WORLD_QUARANTINED");
    }

    // Terminate task as PARTIAL -> quarantine MUST persist, and WRITE_INTENT on terminated task rejected
    const toPartial = await journal.append(setup.taskId, rev, {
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

    const intentAfterTerminal = await journal.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-after-terminal",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op1.operationId,
        position: op1.position,
        before: op1.before,
        after: op1.after,
        planHash: setup.plan.hash,
      },
    });
    expect(intentAfterTerminal.ok).toBe(false);
    if (!intentAfterTerminal.ok) {
      expect(intentAfterTerminal.error.code).toBe("INVALID_INPUT");
    }

    // Quarantine preserved across close/reopen even after task termination
    expect(await journal.listQuarantined(worldId)).toEqual({
      ok: true,
      value: [{ taskId: setup.taskId, operationId: op0.operationId }],
    });
    await journal.close();

    const { journal: reopened } = await openTestFileJournal({ dataDir, worldId, clock });
    expect(await reopened.listQuarantined(worldId)).toEqual({
      ok: true,
      value: [{ taskId: setup.taskId, operationId: op0.operationId }],
    });
    await reopened.close();
  });

  it("blocks WRITE_INTENT on INTERRUPTED task and preserves unresolved quarantine after FAILED/INTERRUPTED", async () => {
    for (const termPhase of ["FAILED", "INTERRUPTED"] as const) {
      const dataDir = trackDir();
      const worldId = `safety-term-${termPhase.toLowerCase()}`;
      const { journal, clock } = await openTestFileJournal({ dataDir, worldId });
      const ops = [
        createTestOperation({
          operationId: `op-${termPhase}-0`,
          position: { x: 0, y: 0, z: 0 },
          before: MOCK_AIR_BLOCK,
          after: MOCK_STONE_BLOCK,
        }),
        createTestOperation({
          operationId: `op-${termPhase}-1`,
          position: { x: 1, y: 0, z: 0 },
          before: MOCK_AIR_BLOCK,
          after: MOCK_STONE_BLOCK,
        }),
      ];
      const op0 = ops[0];
      const op1 = ops[1];
      if (op0 === undefined || op1 === undefined) return;

      const setup = await setupTaskToAwaitingApproval({
        journal,
        worldId,
        principalId: "op-1",
        requestId: `req-${termPhase}`,
        approvalId: `appr-${termPhase}`,
        clock,
        operations: ops,
      });
      const started = await journal.startExecution({
        taskId: setup.taskId,
        approvalId: `appr-${termPhase}`,
        principalId: "op-1",
        expectedRevision: setup.revision,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      let rev = started.value.revision;

      const execRes = await journal.append(setup.taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `exec-${termPhase}`,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
      });
      expect(execRes.ok).toBe(true);
      if (!execRes.ok) return;
      rev = execRes.value.revision;

      const intentRes = await journal.append(setup.taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `intent-${termPhase}`,
        at: clock.now(),
        kind: "WRITE_INTENT",
        payload: {
          worldId,
          executionId: started.value.executionId,
          operationId: op0.operationId,
          position: op0.position,
          before: op0.before,
          after: op0.after,
          planHash: setup.plan.hash,
        },
      });
      expect(intentRes.ok).toBe(true);
      if (!intentRes.ok) return;
      rev = intentRes.value.revision;

      const termRes = await journal.append(setup.taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `term-${termPhase}`,
        at: clock.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "EXECUTING",
          toPhase: termPhase,
        },
      });
      expect(termRes.ok).toBe(true);
      if (!termRes.ok) return;
      rev = termRes.value.revision;

      // WRITE_INTENT after INTERRUPTED/FAILED MUST be rejected
      const afterTermIntent = await journal.append(setup.taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `intent-after-${termPhase}`,
        at: clock.now(),
        kind: "WRITE_INTENT",
        payload: {
          worldId,
          executionId: started.value.executionId,
          operationId: op1.operationId,
          position: op1.position,
          before: op1.before,
          after: op1.after,
          planHash: setup.plan.hash,
        },
      });
      expect(afterTermIntent.ok).toBe(false);
      if (!afterTermIntent.ok) {
        expect(afterTermIntent.error.code).toBe("INVALID_INPUT");
      }

      // Unresolved quarantine cause MUST survive termination and reopen
      expect(await journal.listQuarantined(worldId)).toEqual({
        ok: true,
        value: [{ taskId: setup.taskId, operationId: op0.operationId }],
      });
      await journal.close();

      const { journal: reopened } = await openTestFileJournal({ dataDir, worldId, clock });
      expect(await reopened.listQuarantined(worldId)).toEqual({
        ok: true,
        value: [{ taskId: setup.taskId, operationId: op0.operationId }],
      });
      await reopened.close();
    }
  });

  it("enforces production OS_WORLD_LOCK ownership: rejects forged plain objects, ISOLATED_TEST_LEASE, wrong dataDir, and blocks reads/writes + triggers STORE_UNCERTAIN on loss", async () => {
    const dataDir = trackDir();
    const otherDataDir = trackDir();
    const worldId = "prod-ownership-world";
    const keyRes = computeWorldKey(worldId);
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const worldKey = keyRes.value;

    // 1. Plain forged JS object pretending to be OS_WORLD_LOCK -> rejected (FORBIDDEN)
    const forged: WorldOwnershipLease = {
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey,
      dataDir,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      isHeld: () => true,
      assertHeld: () => ok(true),
    };
    const forgedJournal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: forged,
    });
    const forgedOpen = await forgedJournal.open();
    expect(forgedOpen.ok).toBe(false);
    if (!forgedOpen.ok) {
      expect(forgedOpen.error.code).toBe("FORBIDDEN");
    }

    // 2. ISOLATED_TEST_LEASE passed to production new FileJournal() -> rejected (FORBIDDEN)
    const testLease = createIsolatedTestLease(worldId, "2026-12-16T00:00:00.000Z");
    expect(testLease.ok).toBe(true);
    if (!testLease.ok) return;
    const prodWithTestLease = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: testLease.value,
    });
    const testLeaseOpen = await prodWithTestLease.open();
    expect(testLeaseOpen.ok).toBe(false);
    if (!testLeaseOpen.ok) {
      expect(testLeaseOpen.error.code).toBe("FORBIDDEN");
    }

    // 3. Branded OS_WORLD_LOCK bound to a DIFFERENT dataDir -> rejected (FORBIDDEN)
    const wrongDirLease = createBrandedWorldOwnershipLease({
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey,
      dataDir: otherDataDir,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      verifyHeld: () => ok(true),
    });
    expect(wrongDirLease.ok).toBe(true);
    if (!wrongDirLease.ok) return;
    const wrongDirJournal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: wrongDirLease.value,
    });
    const wrongDirOpen = await wrongDirJournal.open();
    expect(wrongDirOpen.ok).toBe(false);
    if (!wrongDirOpen.ok) {
      expect(wrongDirOpen.error.code).toBe("FORBIDDEN");
    }

    // 4. Valid OS_WORLD_LOCK -> open attaches consumer, read & write verify ownership,
    //    and ownership loss blocks READS too + enters STORE_UNCERTAIN + notifies onOwnershipLost
    let held = true;
    const attached = new Set<object>();
    const lostErrors: DomainError[] = [];
    const validLease = createBrandedWorldOwnershipLease({
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey,
      dataDir,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      verifyHeld: () => (held ? ok(true) : errFrom("JOURNAL_ERROR", "Simulated lock loss")),
      attachConsumer: (c) => {
        attached.add(c);
        return ok(true);
      },
      detachConsumer: (c) => {
        attached.delete(c);
      },
    });
    expect(validLease.ok).toBe(true);
    if (!validLease.ok) return;

    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: validLease.value,
      clock: createTestClock("2026-12-16T00:00:00.000Z"),
      onOwnershipLost: (e) => {
        lostErrors.push(e);
      },
    });
    expect((await journal.open()).ok).toBe(true);
    expect(attached.size).toBe(1);

    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
      "op-1",
      "req-prod-1",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    // Simulate unexpected lock loss -> READ boundary MUST catch it and transition to STORE_UNCERTAIN!
    held = false;
    const readAfterLoss = await journal.read(reg.value.taskId);
    expect(readAfterLoss.ok).toBe(false);
    if (!readAfterLoss.ok) {
      expect(readAfterLoss.error.code).toBe("JOURNAL_ERROR");
    }
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect(lostErrors).toHaveLength(1);

    // Subsequent listUnfinished / write also blocked
    expect((await journal.listUnfinished(worldId)).ok).toBe(false);
    expect((await journal.getCommitSeq(worldId)).ok).toBe(false);

    // Closing journal detaches consumer cleanly
    await journal.close();
    expect(attached.size).toBe(0);
  });
});
