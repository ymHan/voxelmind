#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDistUrl = pathToFileURL(path.resolve(here, "../../dist/index.js")).href;
const wlDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/world-lock/dist/index.js"),
).href;
const jsDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/journal-store/dist/index.js"),
).href;
const sharedDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/shared/dist/index.js"),
).href;

const { LocalTaskServiceHost } = await import(cliDistUrl);
const { LinuxFlockWorldLockPort, resolveWorldLockPaths } = await import(wlDistUrl);
const { FileJournal } = await import(jsDistUrl);
const {
  BUILD_PLAN_SCHEMA_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  computeSnapshotHash,
} = await import(sharedDistUrl);

function sendIpc(payload) {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload);
  }
}

function inspectSelfFdsForPathInode(lockPath) {
  const targetSt = fs.lstatSync(lockPath);
  const entries = fs.readdirSync("/proc/self/fd");
  let matches = 0;
  for (const e of entries) {
    try {
      const st = fs.statSync(path.join("/proc/self/fd", e));
      if (st.dev === targetSt.dev && st.ino === targetSt.ino) {
        matches += 1;
      }
    } catch {
      // Ignore transient readdir FD
    }
  }
  return { matches, dev: String(targetSt.dev), ino: String(targetSt.ino) };
}

function makeFixedClock(startIso = "2026-12-16T00:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => new Date(ms).toISOString(),
    nowMs: () => ms,
    tick: (delta = 1000) => {
      ms += delta;
    },
  };
}

const config = JSON.parse(process.argv[2]);

if (config.action === "run-service") {
  const host = new LocalTaskServiceHost({
    dataDir: config.dataDir,
    runtimeDir: config.runtimeDir,
    worlds: config.worlds,
    initialWorldIds: config.initialWorldIds,
    installSignalHandlers: Boolean(config.installSignalHandlers),
  });

  if (config.waitForGo) {
    sendIpc({ type: "READY", workerIndex: config.workerIndex, pid: process.pid });
    await new Promise((resolve) => {
      process.once("message", (m) => {
        if (m && m.cmd === "GO") resolve();
      });
    });
  }

  const started = await host.start();
  if (!started.ok) {
    sendIpc({
      type: "START_FAILED",
      workerIndex: config.workerIndex,
      pid: process.pid,
      error: started.error,
    });
    process.exit(0);
  }

  const firstWorldId = started.value.report.worlds[0]?.entry.canonicalWorldId;
  let fdInfo = null;
  if (firstWorldId) {
    const lp = resolveWorldLockPaths(config.dataDir, firstWorldId);
    if (lp.ok) {
      fdInfo = {
        lockPath: lp.value.lockPath,
        ...inspectSelfFdsForPathInode(lp.value.lockPath),
      };
    }
  }

  sendIpc({
    type: "STARTED",
    workerIndex: config.workerIndex,
    pid: process.pid,
    report: started.value.report,
    runtimePaths: started.value.runtimePaths,
    principalId: started.value.principalId,
    fdInfo,
  });

  if (config.exitOnSigterm === true) {
    process.once("SIGTERM", async () => {
      await host.shutdown();
      process.exit(0);
    });
  }

  let disconnectKeepAlive;
  process.on("message", async (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.cmd === "SHUTDOWN") {
      const res = await host.shutdown();
      sendIpc({ type: "STOPPED", ok: res.ok });
      process.exit(0);
    }
    if (msg.cmd === "SPAWN_CHILD_AND_KILL") {
      const childCode = `
        import fs from "node:fs";
        import path from "node:path";
        const dev = process.argv[1];
        const ino = process.argv[2];
        let inherited = 0;
        for (const e of fs.readdirSync("/proc/self/fd")) {
          try {
            const st = fs.statSync(path.join("/proc/self/fd", e));
            if (String(st.dev) === dev && String(st.ino) === ino) inherited += 1;
          } catch {}
        }
        process.stdout.write(JSON.stringify({ pid: process.pid, inherited }) + "\\n");
        setInterval(() => {}, 1000);
      `;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childCode, fdInfo.dev, fdInfo.ino],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      const info = await new Promise((resolve, reject) => {
        child.stdout.on("data", (d) => {
          out += d.toString("utf8");
          if (out.includes("\n")) resolve(JSON.parse(out.slice(0, out.indexOf("\n"))));
        });
        child.on("error", reject);
      });
      const exitRes = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.kill("SIGKILL");
      });
      const locksOk = host.getAgentCore().verifyAllWorldLocksHeld();
      sendIpc({
        type: "CHILD_RESULT",
        inherited: info.inherited,
        exitRes,
        locksOk: locksOk.ok,
      });
    }
    if (msg.cmd === "STAY_ALIVE_ON_DISCONNECT") {
      process.once("disconnect", () => {
        fs.writeFileSync(msg.markerPath, "disconnected");
        disconnectKeepAlive = setTimeout(() => {
          void host.shutdown().then(() => process.exit(0));
        }, 5000);
      });
      process.once("SIGTERM", async () => {
        if (disconnectKeepAlive) clearTimeout(disconnectKeepAlive);
        await host.shutdown();
        process.exit(0);
      });
      sendIpc({ type: "READY_DISCONNECT" });
    }
  });
} else if (config.action === "acquire-lock-and-sigkill") {
  const port = new LinuxFlockWorldLockPort();
  const res = port.acquire({ dataDir: config.dataDir, canonicalWorldId: config.worldId });
  if (!res.ok) {
    process.stderr.write(res.error.message + "\n");
    process.exit(2);
  }
  const lp = resolveWorldLockPaths(config.dataDir, config.worldId);
  fs.writeSync(
    1,
    JSON.stringify({
      pid: process.pid,
      lockPath: lp.value.lockPath,
      ino: String(fs.lstatSync(lp.value.lockPath).ino),
    }) + "\n",
  );
  process.kill(process.pid, "SIGKILL");
} else if (config.action === "seed-journal-and-crash") {
  const port = new LinuxFlockWorldLockPort();
  const lockRes = port.acquire({ dataDir: config.dataDir, canonicalWorldId: config.worldId });
  if (!lockRes.ok) {
    sendIpc({ type: "ERROR", error: lockRes.error });
    process.exit(2);
  }
  const lock = lockRes.value;
  const clock = makeFixedClock("2026-12-16T00:00:00.000Z");
  const journal = new FileJournal({
    dataDir: config.dataDir,
    canonicalWorldId: config.worldId,
    ownership: lock.toOwnershipLease(),
    clock,
  });
  const opened = await journal.open();
  if (!opened.ok) {
    lock.release();
    sendIpc({ type: "ERROR", error: opened.error });
    process.exit(3);
  }

  const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } };

  // Seed task #1: already terminal (CANCELLED) to verify restart preserves terminal tasks!
  const regTerm = await journal.register(
    { kind: "BUILD", request: { goal: "Already cancelled task", worldId: config.worldId, region } },
    "local-uid-1000",
    "req-term-1",
  );
  if (!regTerm.ok) process.exit(4);
  const termTaskId = regTerm.value.taskId;
  clock.tick();
  const toCancelling = await journal.append(termTaskId, regTerm.value.revision, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-term-1",
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
  });
  if (!toCancelling.ok) process.exit(5);
  clock.tick();
  const toCancelled = await journal.append(termTaskId, toCancelling.value.revision, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-term-2",
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "CANCELLING", toPhase: "CANCELLED" },
  });
  if (!toCancelled.ok) process.exit(6);

  // Seed task #2: active BUILD task progressing through PLAN + APPROVAL + startExecution + WRITE_INTENT
  clock.tick();
  const reg2 = await journal.register(
    { kind: "BUILD", request: { goal: "Crash restart house", worldId: config.worldId, region } },
    "local-uid-1000",
    "req-active-2",
  );
  if (!reg2.ok) process.exit(7);
  const taskId = reg2.value.taskId;
  let rev = reg2.value.revision;

  for (const [idx, pair] of [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
    ["VALIDATING", "AWAITING_APPROVAL"],
  ].entries()) {
    clock.tick();
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-p-${idx}`,
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    if (!r.ok) process.exit(8);
    rev = r.value.revision;
  }

  const snapHash = computeSnapshotHash({
    worldId: config.worldId,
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
  const planBase = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    kind: "BUILD",
    taskId,
    worldId: config.worldId,
    region,
    snapshotHash: snapHash,
    policyVersion: "policy-v1",
    target: [
      { position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" },
      { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
    ],
    operations: [op0],
  };
  const plan = { ...planBase, hash: computeBuildPlanHash(planBase) };

  clock.tick();
  const pRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-plan",
    at: clock.now(),
    kind: "PLAN",
    payload: { plan },
  });
  if (!pRes.ok) process.exit(9);
  rev = pRes.value.revision;

  clock.tick();
  const aRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-appr",
    at: clock.now(),
    kind: "APPROVAL",
    payload: {
      approvalId: "appr-restart-1",
      approval: {
        taskId,
        planHash: plan.hash,
        worldId: config.worldId,
        region,
        snapshotHash: snapHash,
        policyVersion: "policy-v1",
        principalId: "local-uid-1000",
        expiresAt: "2026-12-16T00:10:00.000Z",
      },
    },
  });
  if (!aRes.ok) process.exit(10);
  rev = aRes.value.revision;

  const startRes = await journal.startExecution({
    taskId,
    approvalId: "appr-restart-1",
    principalId: "local-uid-1000",
    expectedRevision: rev,
  });
  if (!startRes.ok) process.exit(11);
  rev = startRes.value.revision;
  const executionId = startRes.value.executionId;

  clock.tick();
  const execPhase = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-exec",
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!execPhase.ok) process.exit(12);
  rev = execPhase.value.revision;

  clock.tick();
  const intentRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-intent",
    at: clock.now(),
    kind: "WRITE_INTENT",
    payload: {
      worldId: config.worldId,
      executionId,
      operationId: op0.operationId,
      position: op0.position,
      before: op0.before,
      after: op0.after,
      planHash: plan.hash,
    },
  });
  if (!intentRes.ok) process.exit(13);
  rev = intentRes.value.revision;

  if (config.mode === "UNKNOWN_CLEAN_RELEASE") {
    clock.tick();
    const unk = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-unk",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!unk.ok) process.exit(14);
    rev = unk.value.revision;

    clock.tick();
    const part = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-part",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!part.ok) process.exit(15);
    rev = part.value.revision;

    await journal.close();
    lock.release();
    sendIpc({
      type: "SEEDED_CLEAN_RELEASE",
      termTaskId,
      taskId,
      operationId: op0.operationId,
      planHash: plan.hash,
      revision: rev,
    });
    process.exit(0);
  }

  sendIpc({
    type: "READY_TO_SIGKILL",
    pid: process.pid,
    termTaskId,
    taskId,
    operationId: op0.operationId,
    planHash: plan.hash,
    revision: rev,
  });
  setInterval(() => {}, 1000);
} else if (config.action === "prepare-midflight-and-wait-sigkill") {
  // Separate OS process running real LocalTaskServiceHost + OS flock + FileJournal,
  // stalling in PLANNING so the parent can SIGKILL it mid-preparation!
  const region = config.region;
  const worldId = config.worldId;
  const policy = {
    version: "policy-v1",
    worldId,
    region,
    allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 60_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
  };
  const cells = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        cells.push({ position: { x, y, z }, block: "minecraft:air" });
      }
    }
  }
  const snapHash = computeSnapshotHash({ worldId, region, cells });
  const stubWorld = {
    capabilities: () => ({
      conditionalWrite: true,
      exclusiveEditing: false,
      placementWithoutSupport: true,
      readableBlocks: ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
      writableBlocks: ["minecraft:stone", "minecraft:oak_planks"],
    }),
    read: async () => ({
      ok: true,
      value: { worldId, region, cells, hash: snapHash, observedAt: "2026-12-16T00:00:00.000Z" },
    }),
    apply: async () => ({
      ok: false,
      error: { code: "UNSUPPORTED", message: "no writes", retryable: false },
    }),
    resolve: async (_w, opId) => ({
      ok: true,
      value: { operationId: opId, processing: "UNKNOWN", outcome: "UNKNOWN" },
    }),
    verifyOwnership: async () => ({ ok: true, value: { owned: false } }),
  };
  let notifiedPlanning = false;
  let taskIdHolder = "";
  const hangingLlm = {
    generateDesign: () =>
      new Promise(() => {
        if (!notifiedPlanning) {
          notifiedPlanning = true;
          sendIpc({
            type: "IN_PLANNING_READY_FOR_SIGKILL",
            pid: process.pid,
            taskId: taskIdHolder,
          });
        }
      }),
  };

  const host = new LocalTaskServiceHost({
    dataDir: config.dataDir,
    runtimeDir: config.runtimeDir,
    worlds: [{ canonicalWorldId: worldId }],
    worldPort: stubWorld,
    llmPort: hangingLlm,
    policyProvider: () => ({ ok: true, value: policy }),
  });
  const started = await host.start();
  if (!started.ok) {
    sendIpc({ type: "ERROR", error: started.error });
    process.exit(2);
  }
  const prep = await host
    .getAgentCore()
    .prepare(
      { goal: "Midflight crash house", worldId, region },
      config.requestId,
      new AbortController().signal,
    );
  if (!prep.ok) {
    sendIpc({ type: "ERROR", error: prep.error });
    process.exit(3);
  }
  taskIdHolder = prep.value.taskId;
  setInterval(() => {}, 1000);
}
