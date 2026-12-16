import { JOURNAL_EVENT_SCHEMA_VERSION, errFrom } from "@voxelmind/shared";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import { createTestClock, createTestTaskRequest } from "@voxelmind/test-support";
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

describe("I/O fault injection, STORE_UNCERTAIN reconciliation, concurrency, and FD cleanup", () => {
  it("handles short writes cleanly, enters STORE_UNCERTAIN on EIO/ENOSPC/fsync/dir-fsync/meta failures, and reconciles both flushed and unflushed fsync failures on reopen", async () => {
    const dataDir = trackDir();
    const worldId = "io-fault-world";
    const faultIo = createFaultInjectableIo();
    const clock = createTestClock("2026-12-15T00:00:00.000Z");

    // 1. Open failure leaves 0 open FDs
    faultIo.failNextOpen("EACCES");
    const lease = createIsolatedTestLease(worldId, clock.now());
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    const jOpenFail = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      io: faultIo.io,
      clock,
    });
    expect((await jOpenFail.open()).ok).toBe(false);
    expect(faultIo.getOpenFdCount()).toBe(0);

    // 2. Multi-chunk short write (7 bytes per write call) succeeds durably
    const journal = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      io: faultIo.io,
      clock,
    });
    expect((await journal.open()).ok).toBe(true);

    faultIo.setMaxWriteChunk(7);
    const rShortOk = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
      "op-1",
      "req-short-ok",
    );
    faultIo.setMaxWriteChunk(undefined);
    expect(rShortOk.ok).toBe(true);
    if (!rShortOk.ok) return;
    const { taskId } = rShortOk.value;

    // 3. Failure BEFORE any byte written (e.g. EBADF/EPERM before byte 0) -> remains READY
    faultIo.failNextWrite("BEFORE_ANY_BYTE", "EACCES");
    const preWriteFail = await journal.append(taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-pre-fail",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
    });
    expect(preWriteFail.ok).toBe(false);
    expect(journal.getHealth().status).toBe("READY");

    // 4. fsync failure where bytes DID reach disk -> STORE_UNCERTAIN -> blocks writes -> reopen() reconciles via eventId!
    faultIo.failNextFsync("AFTER_WRITE", "EIO");
    const evFsyncFlushed = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-fsync-flushed",
      at: clock.now(),
      kind: "TASK" as const,
      payload: {
        eventType: "PHASE_CHANGED" as const,
        fromPhase: "CREATED" as const,
        toPhase: "OBSERVING" as const,
      },
    };
    const fsyncFailFlushed = await journal.append(taskId, 1, evFsyncFlushed);
    expect(fsyncFailFlushed.ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect(faultIo.getOpenFdCount()).toBe(0);

    // Subsequent write while STORE_UNCERTAIN MUST be rejected (no duplicate sequence/revision issued!)
    const blockedWhileUncertain = await journal.append(taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-must-block",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
    });
    expect(blockedWhileUncertain.ok).toBe(false);
    if (!blockedWhileUncertain.ok) {
      expect(blockedWhileUncertain.error.code).toBe("JOURNAL_ERROR");
    }

    // Safe reopen replays the flushed record; retrying ev-fsync-flushed idempotently returns original (rev=2, seq=2)
    expect((await journal.reopen()).ok).toBe(true);
    expect(journal.getHealth().status).toBe("READY");
    const reconciledFlushed = await journal.append(taskId, 1, evFsyncFlushed);
    expect(reconciledFlushed).toEqual({ ok: true, value: { revision: 2, sequence: 2 } });

    // 5. fsync failure where bytes did NOT reach disk -> STORE_UNCERTAIN -> reopen() shows rev still 2 -> safe retry commits rev=3!
    faultIo.failNextFsync("DROP_UNFLUSHED_ON_FAIL", "EIO");
    const evFsyncDropped = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-fsync-dropped",
      at: clock.now(),
      kind: "TASK" as const,
      payload: {
        eventType: "PHASE_CHANGED" as const,
        fromPhase: "OBSERVING" as const,
        toPhase: "PLANNING" as const,
      },
    };
    expect((await journal.append(taskId, 2, evFsyncDropped)).ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");

    expect((await journal.reopen()).ok).toBe(true);
    const retryAfterDrop = await journal.append(taskId, 2, evFsyncDropped);
    expect(retryAfterDrop).toEqual({ ok: true, value: { revision: 3, sequence: 3 } });

    // 6. Mid-write EIO (partial bytes written) -> STORE_UNCERTAIN -> reopen recovers Type A tail cleanly
    faultIo.failNextWrite("AFTER_PARTIAL_BYTES", "EIO");
    const midFail = await journal.append(taskId, 3, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-mid-eio",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "PLANNING", toPhase: "VALIDATING" },
    });
    expect(midFail.ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    const reopenAfterMid = await journal.reopen();
    expect(reopenAfterMid.ok).toBe(true);
    if (reopenAfterMid.ok) {
      expect(reopenAfterMid.value.recoveredTailBackups).toHaveLength(1);
    }

    // 7. ENOSPC and stalled 0-byte short write -> STORE_UNCERTAIN (no infinite loop!)
    faultIo.failNextWrite("STALL_ZERO");
    const stallRes = await journal.append(taskId, 3, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-stall-zero",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "PLANNING", toPhase: "VALIDATING" },
    });
    expect(stallRes.ok).toBe(false);

    faultIo.failNextWrite("BEFORE_ANY_BYTE", "ENOSPC");
    const enospcRes = await journal.append(taskId, 3, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-enospc",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "PLANNING", toPhase: "VALIDATING" },
    });
    expect(enospcRes.ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect((await journal.reopen()).ok).toBe(true);

    // 8. Metadata rename/dir-fsync failure AFTER durable journal commit:
    // enters STORE_UNCERTAIN, yet the already-committed journal record SURVIVES reopen!
    faultIo.failNextRename("EIO");
    const evMetaFail = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-meta-rename-fail",
      at: clock.now(),
      kind: "TASK" as const,
      payload: {
        eventType: "PHASE_CHANGED" as const,
        fromPhase: "PLANNING" as const,
        toPhase: "VALIDATING" as const,
      },
    };
    expect((await journal.append(taskId, 3, evMetaFail)).ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");

    expect((await journal.reopen()).ok).toBe(true);
    expect(await journal.append(taskId, 3, evMetaFail)).toEqual({
      ok: true,
      value: { revision: 4, sequence: 4 },
    });

    // 9. Directory fsync failure during metadata update -> STORE_UNCERTAIN -> journal record survives reopen
    faultIo.failNextDirFsync("EIO");
    const evDirFail = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-dir-fsync-fail",
      at: clock.now(),
      kind: "TASK" as const,
      payload: {
        eventType: "PHASE_CHANGED" as const,
        fromPhase: "VALIDATING" as const,
        toPhase: "AWAITING_APPROVAL" as const,
      },
    };
    expect((await journal.append(taskId, 4, evDirFail)).ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect((await journal.reopen()).ok).toBe(true);
    expect(await journal.append(taskId, 4, evDirFail)).toEqual({
      ok: true,
      value: { revision: 5, sequence: 5 },
    });

    // 10. Normal close and duplicate close leave 0 open FDs
    expect((await journal.close()).ok).toBe(true);
    expect((await journal.close()).ok).toBe(true);
    expect(faultIo.getOpenFdCount()).toBe(0);
    expect(faultIo.getFsyncCount()).toBeGreaterThan(0);
  });

  it("handles post-commit response loss via onAfterCommit and recovers idempotently without duplicate commits", async () => {
    const dataDir = trackDir();
    const worldId = "lost-response-world";
    let dropCommitSeq: number | undefined = 1;
    const { journal } = await openTestFileJournal({
      dataDir,
      worldId,
      onAfterCommit: (seq) => {
        if (seq === dropCommitSeq) {
          dropCommitSeq = undefined;
          return errFrom("JOURNAL_ERROR", "Simulated post-commit response loss", true).error;
        }
        return undefined;
      },
    });

    const req = createTestTaskRequest({ worldId });
    const lost = await journal.register({ kind: "BUILD", request: req }, "op-1", "req-lost-1");
    expect(lost.ok).toBe(false);

    const recovered = await journal.register({ kind: "BUILD", request: req }, "op-1", "req-lost-1");
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.revision).toBe(1);
    }
    await journal.close();
  });

  it("serializes concurrent register, append, startExecution, close, isolates queued input mutations, and halts queued writes after STORE_UNCERTAIN", async () => {
    const dataDir = trackDir();
    const worldId = "concurrency-world";
    const faultIo = createFaultInjectableIo();
    const { journal, clock } = await openTestFileJournal({ dataDir, worldId, io: faultIo.io });

    // 1. Concurrent register race: exactly 1 succeeds, 1 gets BUSY
    const mutableReq = {
      goal: "Initial goal",
      worldId,
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
    };
    const r1p = journal.register({ kind: "BUILD", request: mutableReq }, "op-1", "conc-req-1");
    // Mutate caller object immediately after calling register (must NOT affect queued input!)
    mutableReq.goal = "MUTATED_AFTER_CALL";
    const r2p = journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
      "op-1",
      "conc-req-2",
    );
    const [r1, r2] = await Promise.all([r1p, r2p]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.code).toBe("BUSY");
    }
    if (!r1.ok) return;
    // Original goal digest matches "Initial goal", NOT "MUTATED_AFTER_CALL"
    const retryOrig = await journal.register(
      {
        kind: "BUILD",
        request: {
          goal: "Initial goal",
          worldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        },
      },
      "op-1",
      "conc-req-1",
    );
    expect(retryOrig).toEqual(r1);

    // 2. Concurrent append race on same revision -> exactly 1 wins, 1 REVISION_CONFLICT
    const a1p = journal.append(r1.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "conc-a1",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
    });
    const a2p = journal.append(r1.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "conc-a2",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
    });
    const [a1, a2] = await Promise.all([a1p, a2p]);
    expect([a1.ok, a2.ok].filter(Boolean)).toHaveLength(1);
    const loser = a1.ok ? a2 : a1;
    expect(loser.ok).toBe(false);
    if (!loser.ok) {
      expect(loser.error.code).toBe("REVISION_CONFLICT");
    }
    await journal.close();

    // 3. Concurrent startExecution + append race on a fresh world
    const worldId2 = "concurrency-start-world";
    const { journal: j2, clock: c2 } = await openTestFileJournal({
      dataDir,
      worldId: worldId2,
      io: faultIo.io,
    });
    const setup = await setupTaskToAwaitingApproval({
      journal: j2,
      worldId: worldId2,
      principalId: "op-1",
      requestId: "req-s-race",
      approvalId: "appr-s-race",
      clock: c2,
    });

    const [s1, s2, cancelRace] = await Promise.all([
      j2.startExecution({
        taskId: setup.taskId,
        approvalId: "appr-s-race",
        principalId: "op-1",
        expectedRevision: setup.revision,
      }),
      j2.startExecution({
        taskId: setup.taskId,
        approvalId: "appr-s-race",
        principalId: "op-1",
        expectedRevision: setup.revision,
      }),
      j2.append(setup.taskId, setup.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-cancel-race",
        at: c2.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "CANCELLING",
        },
      }),
    ]);

    const winners = [s1, s2, cancelRace].filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    const log = await j2.read(setup.taskId);
    expect(log.ok).toBe(true);
    if (log.ok) {
      expect(log.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
    }

    // 4. Queued requests after STORE_UNCERTAIN MUST ALL fail without mutating disk
    const revAfterStart = s1.ok ? s1.value.revision : setup.revision + 1;
    faultIo.failNextFsync("DROP_UNFLUSHED_ON_FAIL", "EIO");
    const q1 = j2.append(setup.taskId, revAfterStart, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-fail-fsync",
      at: c2.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    const q2 = j2.append(setup.taskId, revAfterStart + 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-after-uncertain",
      at: c2.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "CANCELLING" },
    });
    const [qr1, qr2] = await Promise.all([q1, q2]);
    expect(qr1.ok).toBe(false);
    expect(qr2.ok).toBe(false);
    expect(j2.getHealth().status).toBe("STORE_UNCERTAIN");

    await j2.close();
    expect(faultIo.getOpenFdCount()).toBe(0);
  });
});
