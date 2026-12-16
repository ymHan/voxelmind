#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { FileJournal, recoverWorldOnRestart } from "../../../packages/journal-store/dist/index.js";
import {
  BUILD_PLAN_SCHEMA_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  computeSnapshotHash,
} from "../../../packages/shared/dist/index.js";
import { acquireWorldLock, inspectProcessFdsForInode } from "./lock.mjs";

function sendIpc(payload) {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload);
  }
}

function makeFixedClock(startIso = "2026-12-16T00:00:00.000Z") {
  let nowMs = Date.parse(startIso);
  return {
    now: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
    tick: (ms = 1000) => {
      nowMs += ms;
    },
  };
}

function buildMinimalPlan(worldId, taskId) {
  const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } };
  const snapshotHash = computeSnapshotHash({
    worldId,
    region,
    cells: [
      { position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" },
      { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
    ],
  });
  const op0 = {
    operationId: `${taskId}:op-0`,
    position: { x: 0, y: 0, z: 0 },
    before: "minecraft:air",
    after: "minecraft:stone",
  };
  const base = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    kind: "BUILD",
    taskId,
    worldId,
    region,
    snapshotHash,
    policyVersion: "policy-v1",
    target: [
      { position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" },
      { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
    ],
    operations: [op0],
  };
  return {
    region,
    snapshotHash,
    op0,
    plan: { ...base, hash: computeBuildPlanHash(base) },
  };
}

async function setupTaskToExecutingIntent(journal, worldId, clock, requestId, mode) {
  const req = {
    goal: "PoC restart verification house",
    worldId,
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
  };
  const reg = await journal.register({ kind: "BUILD", request: req }, "poc-operator", requestId);
  if (!reg.ok) {
    throw new Error(`register failed: ${reg.error.code} ${reg.error.message}`);
  }
  const taskId = reg.value.taskId;
  let rev = reg.value.revision;

  const phases = [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
    ["VALIDATING", "AWAITING_APPROVAL"],
  ];
  for (let i = 0; i < phases.length; i += 1) {
    clock.tick();
    const pair = phases[i];
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `poc-phase-${i}`,
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    if (!r.ok) {
      throw new Error(`phase append failed: ${r.error.code} ${r.error.message}`);
    }
    rev = r.value.revision;
  }

  const { region, snapshotHash, op0, plan } = buildMinimalPlan(worldId, taskId);
  clock.tick();
  const planRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "poc-plan",
    at: clock.now(),
    kind: "PLAN",
    payload: { plan },
  });
  if (!planRes.ok) {
    throw new Error(`plan append failed: ${planRes.error.code}`);
  }
  rev = planRes.value.revision;

  clock.tick();
  const approvalId = `poc-appr-${requestId}`;
  const apprRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "poc-approval",
    at: clock.now(),
    kind: "APPROVAL",
    payload: {
      approvalId,
      approval: {
        taskId,
        planHash: plan.hash,
        worldId,
        region,
        snapshotHash,
        policyVersion: "policy-v1",
        principalId: "poc-operator",
        expiresAt: "2026-12-16T00:10:00.000Z",
      },
    },
  });
  if (!apprRes.ok) {
    throw new Error(`approval append failed: ${apprRes.error.code}`);
  }
  rev = apprRes.value.revision;

  const startRes = await journal.startExecution({
    taskId,
    approvalId,
    principalId: "poc-operator",
    expectedRevision: rev,
  });
  if (!startRes.ok) {
    throw new Error(`startExecution failed: ${startRes.error.code}`);
  }
  rev = startRes.value.revision;
  const executionId = startRes.value.executionId;

  clock.tick();
  const execPhase = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "poc-to-executing",
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!execPhase.ok) {
    throw new Error(`executing phase failed: ${execPhase.error.code}`);
  }
  rev = execPhase.value.revision;

  clock.tick();
  const intentRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "poc-write-intent",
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
  if (!intentRes.ok) {
    throw new Error(`write intent failed: ${intentRes.error.code}`);
  }
  rev = intentRes.value.revision;

  if (mode === "UNKNOWN_PARTIAL") {
    clock.tick();
    const unkRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "poc-write-unknown",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!unkRes.ok) {
      throw new Error(`write result UNKNOWN failed: ${unkRes.error.code}`);
    }
    rev = unkRes.value.revision;

    clock.tick();
    const partialRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "poc-to-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!partialRes.ok) {
      throw new Error(`partial phase failed: ${partialRes.error.code}`);
    }
    rev = partialRes.value.revision;
  }

  return {
    taskId,
    executionId,
    operationId: op0.operationId,
    revision: rev,
    commitSeq: journal.getHealth().commitSeq,
  };
}

async function runHoldMode(config) {
  const { dataDir, worldId, aliasEntries } = config;
  const aliasMap = aliasEntries ? new Map(aliasEntries) : undefined;
  const res = acquireWorldLock({ dataDir, worldId, aliasMap });
  if (!res.ok) {
    sendIpc({
      type: "ACQUIRE_FAILED",
      pid: process.pid,
      code: res.code,
      errnoName: res.errnoName ?? null,
      message: res.error.message,
    });
    process.exit(0);
  }

  const lock = res.handle;
  const selfFds = inspectProcessFdsForInode(process.pid, lock.inode.dev, lock.inode.ino);
  let activeJournal;
  let stayAliveTimer;

  sendIpc({
    type: "ACQUIRED",
    pid: process.pid,
    canonicalWorldId: lock.canonicalWorldId,
    worldKey: lock.worldKey,
    lockPath: lock.lockPath,
    inode: lock.inode,
    mode: lock.mode,
    cloexec: lock.cloexec,
    selfFdMatches: selfFds.matching.length,
    selfTotalFds: selfFds.totalFds,
  });

  process.on("SIGTERM", () => {
    if (stayAliveTimer !== undefined) {
      clearTimeout(stayAliveTimer);
    }
    process.exit(0);
  });

  process.on("message", async (msg) => {
    if (typeof msg !== "object" || msg === null) {
      return;
    }

    if (msg.cmd === "CHECK_HELD") {
      const held = lock.assertHeld({ verifyPathInode: Boolean(msg.verifyPathInode) });
      sendIpc({
        type: "HELD_STATUS",
        ok: held.ok,
        error: held.ok ? null : held.error,
        state: lock.getState(),
      });
      return;
    }

    if (msg.cmd === "SPAWN_CHILD_AND_KILL") {
      const childCode = `
        import fs from "node:fs";
        import path from "node:path";
        const dev = process.argv[1];
        const ino = process.argv[2];
        const entries = fs.readdirSync("/proc/self/fd");
        let inherited = 0;
        for (const e of entries) {
          try {
            const st = fs.statSync(path.join("/proc/self/fd", e));
            if (String(st.dev) === dev && String(st.ino) === ino) inherited += 1;
          } catch {}
        }
        process.stdout.write(JSON.stringify({ pid: process.pid, totalFds: entries.length, inherited }) + "\\n");
        setInterval(() => {}, 1000);
      `;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childCode, lock.inode.dev, lock.inode.ino],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      let stdoutBuf = "";
      const childInfo = await new Promise((resolve, reject) => {
        child.stdout.on("data", (chunk) => {
          stdoutBuf += chunk.toString("utf8");
          const nl = stdoutBuf.indexOf("\n");
          if (nl !== -1) {
            resolve(JSON.parse(stdoutBuf.slice(0, nl)));
          }
        });
        child.on("error", reject);
        child.on("exit", (code, sig) => {
          if (stdoutBuf.indexOf("\n") === -1) {
            reject(new Error(`Grandchild exited early code=${code} sig=${sig}`));
          }
        });
      });

      const killSignal = msg.killSignal ?? "SIGKILL";
      const exitResult = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.kill(killSignal);
      });

      const stillHeld = lock.assertHeld({ verifyPathInode: true });
      sendIpc({
        type: "CHILD_KILLED_RESULT",
        childPid: childInfo.pid,
        childInheritedLockFds: childInfo.inherited,
        childTotalFds: childInfo.totalFds,
        childExit: exitResult,
        parentStillHeld: stillHeld.ok,
      });
      return;
    }

    if (msg.cmd === "CPU_BUSY") {
      const durationMs = Number(msg.durationMs ?? 150);
      sendIpc({ type: "CPU_BUSY_STARTED", durationMs });
      const end = performance.now() + durationMs;
      let acc = 0;
      while (performance.now() < end) {
        acc = (acc + 1) % 1000003;
      }
      const held = lock.assertHeld({ verifyPathInode: true });
      sendIpc({ type: "CPU_BUSY_DONE", acc, stillHeld: held.ok });
      return;
    }

    if (msg.cmd === "STAY_ALIVE_AFTER_DISCONNECT") {
      const maxMs = Number(msg.maxMs ?? 5000);
      const markerPath = msg.markerPath;
      process.once("disconnect", () => {
        if (typeof markerPath === "string") {
          fs.writeFileSync(
            markerPath,
            JSON.stringify({ disconnectedAt: Date.now(), pid: process.pid }),
          );
        }
        stayAliveTimer = setTimeout(() => {
          process.exit(0);
        }, maxMs);
      });
      sendIpc({ type: "READY_FOR_DISCONNECT" });
      return;
    }

    if (msg.cmd === "OPEN_JOURNAL_AND_REGISTER") {
      const clock = makeFixedClock();
      activeJournal = new FileJournal({
        dataDir,
        canonicalWorldId: lock.canonicalWorldId,
        ownership: lock.toWorldOwnershipLease(),
        clock,
      });
      const opened = await activeJournal.open();
      if (!opened.ok) {
        sendIpc({ type: "JOURNAL_ERROR", error: opened.error });
        return;
      }
      lock.attachJournal(activeJournal);
      const reg = await activeJournal.register(
        {
          kind: "BUILD",
          request: {
            goal: "PoC service A task",
            worldId: lock.canonicalWorldId,
            region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
          },
        },
        "poc-op",
        msg.requestId ?? "req-1",
      );
      if (!reg.ok) {
        sendIpc({ type: "JOURNAL_ERROR", error: reg.error });
        return;
      }
      sendIpc({
        type: "JOURNAL_REGISTERED",
        taskId: reg.value.taskId,
        revision: reg.value.revision,
        health: activeJournal.getHealth(),
      });
      return;
    }

    if (msg.cmd === "JOURNAL_APPEND_PHASE") {
      const clock = makeFixedClock("2026-12-16T00:01:00.000Z");
      const app = await activeJournal.append(msg.taskId, msg.expectedRevision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: msg.eventId,
        at: clock.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: msg.fromPhase,
          toPhase: msg.toPhase,
        },
      });
      sendIpc({
        type: "JOURNAL_APPENDED",
        ok: app.ok,
        value: app.ok ? app.value : null,
        error: app.ok ? null : app.error,
        health: activeJournal.getHealth(),
      });
      return;
    }

    if (msg.cmd === "CLOSE_JOURNAL_AND_RELEASE") {
      if (activeJournal !== undefined) {
        await activeJournal.close();
        lock.detachJournal(activeJournal);
        activeJournal = undefined;
      }
      const rel = lock.release();
      sendIpc({ type: "RELEASED", ok: rel.ok });
      process.exit(0);
    }

    if (msg.cmd === "RELEASE") {
      const rel = lock.release();
      sendIpc({ type: "RELEASED", ok: rel.ok, error: rel.ok ? null : rel.error });
      process.exit(0);
    }

    if (msg.cmd === "EXIT_CLEAN") {
      process.exit(0);
    }
  });
}

async function runTryOnceMode(config) {
  const { dataDir, worldId, aliasEntries, openJournal = false } = config;
  const aliasMap = aliasEntries ? new Map(aliasEntries) : undefined;
  const startMs = performance.now();
  const res = acquireWorldLock({ dataDir, worldId, aliasMap });
  const elapsedMs = Number((performance.now() - startMs).toFixed(3));

  if (!res.ok) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        pid: process.pid,
        code: res.code,
        errnoName: res.errnoName ?? null,
        message: res.error.message,
        journalOpened: false,
        elapsedMs,
      }) + "\n",
    );
    process.exit(0);
  }

  const lock = res.handle;
  let journalOpened = false;
  let journalHealth = null;
  if (openJournal) {
    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: lock.canonicalWorldId,
      ownership: lock.toWorldOwnershipLease(),
      clock: makeFixedClock(),
    });
    const opened = await journal.open();
    journalOpened = opened.ok;
    journalHealth = journal.getHealth();
    await journal.close();
  }
  const inode = lock.inode;
  const lockPath = lock.lockPath;
  lock.release();

  process.stdout.write(
    JSON.stringify({
      ok: true,
      pid: process.pid,
      canonicalWorldId: lock.canonicalWorldId,
      worldKey: lock.worldKey,
      lockPath,
      inode,
      journalOpened,
      journalHealth,
      elapsedMs,
    }) + "\n",
  );
  process.exit(0);
}

async function runRaceMode(config) {
  const { dataDir, worldId, workerIndex, openJournal = false } = config;
  sendIpc({ type: "READY", workerIndex, pid: process.pid });

  await new Promise((resolve) => {
    process.once("message", (msg) => {
      if (msg && msg.cmd === "GO") {
        resolve();
      }
    });
  });

  const res = acquireWorldLock({ dataDir, worldId });
  if (!res.ok) {
    sendIpc({
      type: "OUTCOME",
      workerIndex,
      pid: process.pid,
      won: false,
      code: res.code,
      errnoName: res.errnoName ?? null,
      journalOpened: 0,
    });
    process.exit(0);
  }

  const lock = res.handle;
  let journalOpened = 0;
  let commitSeq = 0;
  if (openJournal) {
    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: lock.canonicalWorldId,
      ownership: lock.toWorldOwnershipLease(),
      clock: makeFixedClock(),
    });
    const opened = await journal.open();
    if (!opened.ok) {
      lock.release();
      throw new Error(`Winner failed to open FileJournal: ${opened.error.message}`);
    }
    journalOpened = 1;
    const reg = await journal.register(
      {
        kind: "BUILD",
        request: {
          goal: `race-winner-${workerIndex}`,
          worldId: lock.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        },
      },
      "race-op",
      `race-req-${workerIndex}`,
    );
    if (!reg.ok) {
      await journal.close();
      lock.release();
      throw new Error(`Winner failed to register: ${reg.error.message}`);
    }
    commitSeq = journal.getHealth().commitSeq;
    await journal.close();
  }

  sendIpc({
    type: "OUTCOME",
    workerIndex,
    pid: process.pid,
    won: true,
    journalOpened,
    commitSeq,
  });

  await new Promise((resolve) => {
    process.once("message", (msg) => {
      if (msg && msg.cmd === "FINISH") {
        resolve();
      }
    });
  });

  lock.release();
  process.exit(0);
}

async function runAcquireAndDieMode(config) {
  const { dataDir, worldId } = config;
  const res = acquireWorldLock({ dataDir, worldId });
  if (!res.ok) {
    process.stderr.write(`Failed to acquire in die mode: ${res.code}\n`);
    process.exit(2);
  }
  const lock = res.handle;
  const payload = JSON.stringify({
    pid: process.pid,
    lockPath: lock.lockPath,
    inode: lock.inode,
  });
  fs.writeSync(1, `${payload}\n`);
  // Immediately kill self with SIGKILL right after acquiring lock (no release/cleanup)
  process.kill(process.pid, "SIGKILL");
}

async function runJournalCrashSetupMode(config) {
  const { dataDir, worldId, mode, requestId, cleanRelease = false } = config;
  const lockRes = acquireWorldLock({ dataDir, worldId });
  if (!lockRes.ok) {
    sendIpc({ type: "ERROR", message: `Lock acquire failed: ${lockRes.code}` });
    process.exit(2);
  }
  const lock = lockRes.handle;
  const clock = makeFixedClock("2026-12-16T00:00:00.000Z");
  const journal = new FileJournal({
    dataDir,
    canonicalWorldId: lock.canonicalWorldId,
    ownership: lock.toWorldOwnershipLease(),
    clock,
  });
  const opened = await journal.open();
  if (!opened.ok) {
    lock.release();
    sendIpc({ type: "ERROR", message: `Journal open failed: ${opened.error.message}` });
    process.exit(3);
  }
  lock.attachJournal(journal);

  const setup = await setupTaskToExecutingIntent(journal, worldId, clock, requestId, mode);

  if (cleanRelease) {
    await journal.close();
    lock.detachJournal(journal);
    lock.release();
    sendIpc({
      type: "CLEAN_RELEASE_DONE",
      pid: process.pid,
      lockPath: lock.lockPath,
      ...setup,
    });
    process.exit(0);
  }

  sendIpc({
    type: "READY_TO_KILL",
    pid: process.pid,
    lockPath: lock.lockPath,
    inode: lock.inode,
    ...setup,
  });
  // Keep alive waiting for parent SIGKILL
  setInterval(() => {}, 1000);
}

async function runJournalRecoverMode(config) {
  const { dataDir, worldId, expectedTaskId } = config;
  const lockRes = acquireWorldLock({ dataDir, worldId });
  if (!lockRes.ok) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        stage: "LOCK",
        code: lockRes.code,
        errnoName: lockRes.errnoName ?? null,
      }) + "\n",
    );
    process.exit(0);
  }
  const lock = lockRes.handle;
  const clock = makeFixedClock("2026-12-16T01:00:00.000Z");
  const journal = new FileJournal({
    dataDir,
    canonicalWorldId: lock.canonicalWorldId,
    ownership: lock.toWorldOwnershipLease(),
    clock,
  });
  const opened = await journal.open();
  if (!opened.ok) {
    lock.release();
    process.stdout.write(JSON.stringify({ ok: false, stage: "OPEN", error: opened.error }) + "\n");
    process.exit(0);
  }
  lock.attachJournal(journal);

  const beforeEvents = await journal.read(expectedTaskId);
  const beforeExecStarts = beforeEvents.ok
    ? beforeEvents.value.filter((e) => e.kind === "EXECUTION_STARTED").length
    : -1;
  const beforeIntents = beforeEvents.ok
    ? beforeEvents.value.filter((e) => e.kind === "WRITE_INTENT").length
    : -1;

  const recovery = await recoverWorldOnRestart({
    journal,
    worldId: lock.canonicalWorldId,
    clock,
  });

  const afterEvents = await journal.read(expectedTaskId);
  const afterExecStarts = afterEvents.ok
    ? afterEvents.value.filter((e) => e.kind === "EXECUTION_STARTED").length
    : -1;
  const afterIntents = afterEvents.ok
    ? afterEvents.value.filter((e) => e.kind === "WRITE_INTENT").length
    : -1;
  const lastEvent = afterEvents.ok ? afterEvents.value[afterEvents.value.length - 1] : null;

  // Attempt to register a brand new task on the quarantined world -> MUST be blocked!
  const newRegAttempt = await journal.register(
    {
      kind: "BUILD",
      request: {
        goal: "Attempt after restart while quarantined",
        worldId: lock.canonicalWorldId,
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      },
    },
    "poc-operator-2",
    "req-after-restart",
  );

  await journal.close();
  lock.detachJournal(journal);
  lock.release();

  process.stdout.write(
    JSON.stringify({
      ok: true,
      recovery: recovery.ok ? recovery.value : null,
      recoveryError: recovery.ok ? null : recovery.error,
      autoReexecDelta: afterExecStarts - beforeExecStarts,
      autoIntentDelta: afterIntents - beforeIntents,
      lastEvent,
      newRegAttempt,
    }) + "\n",
  );
  process.exit(0);
}

const configJson = process.argv[2];
if (!configJson) {
  process.stderr.write("Missing worker JSON config argument\n");
  process.exit(1);
}
const config = JSON.parse(configJson);

switch (config.action) {
  case "hold":
    await runHoldMode(config);
    break;
  case "try-once":
    await runTryOnceMode(config);
    break;
  case "race":
    await runRaceMode(config);
    break;
  case "acquire-and-die":
    await runAcquireAndDieMode(config);
    break;
  case "journal-crash-setup":
    await runJournalCrashSetupMode(config);
    break;
  case "journal-recover":
    await runJournalRecoverMode(config);
    break;
  default:
    process.stderr.write(`Unknown worker action: ${config.action}\n`);
    process.exit(1);
}
