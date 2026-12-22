import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const ROOT = path.join(REPO_ROOT, ".local-mc-test", "fault-10", "partial-cancel");
const SERVER_DIR = path.join(ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(ROOT, "bdata");
const CFG_DIR = path.join(ROOT, "cfg");
const SVC_DATA_DIR = path.join(ROOT, "sdata");
const SVC_RT_DIR = path.join(ROOT, "srt");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const PORT = 25577;
const WORLD_NAME = "fault10_cancel_world";
const AUTHORIZED_PLAN_ID = "m3-stage10-cancel-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-4,-2,-4:11,5,11";

function readWorldUidHex(worldDir) {
  const buf = fs.readFileSync(path.join(worldDir, "uid.dat"));
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function readCanonicalWorldId(dataDir, worldDir) {
  const idJson = JSON.parse(fs.readFileSync(path.join(dataDir, "server-identity.json"), "utf8"));
  const worldUid = readWorldUidHex(worldDir);
  return {
    serverInstanceId: idJson.serverInstanceId,
    worldUid,
    canonicalWorldId: `mc-paper:${idJson.serverInstanceId}:${worldUid}:minecraft:overworld`,
  };
}

function writeServerProperties() {
  fs.writeFileSync(
    path.join(SERVER_DIR, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${PORT}`,
      "online-mode=true",
      "white-list=true",
      "enforce-whitelist=true",
      "max-players=0",
      "enable-rcon=false",
      "enable-query=false",
      "enable-command-block=false",
      "gamemode=creative",
      "force-gamemode=true",
      "difficulty=peaceful",
      `level-name=${WORLD_NAME}`,
      "level-type=minecraft\\:flat",
      "generate-structures=false",
      "spawn-protection=0",
      "pvp=false",
      "allow-flight=true",
      "allow-nether=false",
      "spawn-monsters=false",
      "spawn-animals=false",
      "spawn-npcs=false",
      "view-distance=4",
      "simulation-distance=4",
    ].join("\n") + "\n",
  );
}

function writePluginConfig(mode) {
  const cfgDir = path.join(PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${BRIDGE_RT_DIR}`);
    lines.push(`dataDir=${BRIDGE_DATA_DIR}`);
    lines.push(`worldName=${WORLD_NAME}`);
    lines.push(`authorizedPlanId=${AUTHORIZED_PLAN_ID}`);
    lines.push(`writeApprovalToken=${WRITE_APPROVAL_TOKEN}`);
    lines.push(`allowedWriteBounds=${ALLOWED_WRITE_BOUNDS}`);
    lines.push(`checkpointRegion=${CHECKPOINT_REGION}`);
  }
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function startPaper() {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: SERVER_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let logs = "";
  let settled = false;
  let readyRes;
  let readyRej;
  const readyPromise = new Promise((res, rej) => {
    readyRes = res;
    readyRej = rej;
  });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        readyRej(new Error(`Paper exited early (${code}/${signal})`));
      }
      resolve({ code, signal, logs });
    });
  });
  const onChunk = (c) => {
    logs += c.toString("utf8");
    if (!settled && /Done \([^)]+\)! For help, type "help"/.test(logs)) {
      settled = true;
      readyRes();
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyRej(new Error("Paper ready timeout"));
    }
  }, 60_000);
  return {
    sendConsole: (cmd) => child.stdin.write(`${cmd}\n`),
    async waitForLog(pattern, timeoutMs = 15_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pattern.test(logs)) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Paper log timeout: ${pattern}`);
    },
    async waitReady() {
      try {
        await readyPromise;
      } finally {
        clearTimeout(timer);
      }
    },
    async stopClean() {
      if (child.exitCode === null && child.signalCode === null) child.stdin.write("stop\n");
      const res = await exitPromise;
      assert.equal(res.code, 0);
      return res;
    },
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return await exitPromise;
    },
  };
}

function runCliProc(args, stdinText = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    if (stdinText !== undefined) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function startCliServiceProc(args) {
  const child = spawn(process.execPath, [CLI_DIST, ...args], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let readyRes;
  let readyRej;
  let settled = false;
  const readyPromise = new Promise((res, rej) => {
    readyRes = res;
    readyRej = rej;
  });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        readyRej(new Error(`Service exited early: ${stdout} ${stderr}`));
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
  child.stdout.on("data", (c) => {
    stdout += c.toString("utf8");
    if (!settled && stdout.includes('"event":"SERVICE_STARTED"')) {
      const line = stdout.split("\n").find((l) => l.includes('"event":"SERVICE_STARTED"'));
      if (line) {
        settled = true;
        readyRes(JSON.parse(line));
      }
    }
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyRej(new Error("Service start timeout"));
    }
  }, 25_000);
  return {
    async waitStarted() {
      try {
        return await readyPromise;
      } finally {
        clearTimeout(timer);
      }
    },
    waitExit: () => exitPromise,
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return await exitPromise;
    },
  };
}

async function waitForTaskPhase(runtimeDir, taskId, phases, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = null;
  while (Date.now() < deadline) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", runtimeDir, "--json"]);
    if (r.code === 0) {
      lastBody = JSON.parse(r.stdout);
      if (phases.includes(lastBody.taskView.phase)) return lastBody.taskView;
    }
    await new Promise((res) => setTimeout(res, 60));
  }
  throw new Error(`Timeout ${taskId} -> ${phases.join("|")}, last=${JSON.stringify(lastBody)}`);
}

async function countSolidBlocks(idInfo, region) {
  const ro = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: idInfo.canonicalWorldId,
  }).value;
  assert.equal((await ro.connect()).ok, true);
  const obs = await ro.readWithEvidence(
    idInfo.canonicalWorldId,
    region,
    new AbortController().signal,
  );
  ro.close();
  assert.equal(obs.ok, true);
  return obs.value.snapshot.cells.filter((c) => c.block !== "minecraft:air").length;
}

async function waitUntilAppliedAtLeast(runtimeDir, taskId, minApplied, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", runtimeDir, "--json"]);
    if (r.code === 0) {
      const v = JSON.parse(r.stdout).taskView;
      if (
        v.progress.confirmedApplied >= minApplied ||
        ["COMPLETED", "PARTIAL", "FAILED", "CANCELLED"].includes(v.phase)
      ) {
        return v;
      }
    }
    await new Promise((res) => setTimeout(res, 40));
  }
  throw new Error(`Timed out waiting for confirmedApplied >= ${minApplied}`);
}

async function run() {
  const report = {
    startedAt: new Date().toISOString(),
    port: PORT,
    worldName: WORLD_NAME,
    cancellations: [],
    partialRecovery: {},
    chunkCrossingPartialAndRecovery: {},
    verdict: "PENDING",
  };

  let paper = null;
  let svc = null;

  try {
    const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
    const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
    fs.rmSync(ROOT, { recursive: true, force: true });
    for (const d of [
      PLUGINS_DIR,
      BRIDGE_RT_DIR,
      BRIDGE_DATA_DIR,
      CFG_DIR,
      SVC_DATA_DIR,
      SVC_RT_DIR,
    ]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.chmodSync(d, 0o700);
    }
    fs.copyFileSync(paperJar, path.join(SERVER_DIR, "paper-1.21.11-133.jar"));
    fs.copyFileSync(eulaSrc, path.join(SERVER_DIR, "eula.txt"));
    for (const d of ["cache", "libraries", "versions"]) {
      fs.symlinkSync(path.join(STAGE02_SERVER_DIR, d), path.join(SERVER_DIR, d));
    }
    fs.copyFileSync(PLUGIN_JAR_SRC, path.join(PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar"));
    fs.writeFileSync(path.join(SERVER_DIR, "whitelist.json"), "[]\n");
    writeServerProperties();
    writePluginConfig("bootstrap-only");

    paper = startPaper();
    await paper.waitReady();
    paper.sendConsole("forceload add -32 -32 32 32");
    await new Promise((r) => setTimeout(r, 1500));
    paper.sendConsole("save-all flush");
    await paper.waitForLog(/Saved the game/, 15_000);
    paper.sendConsole("forceload remove all");
    paper.sendConsole("save-all flush");
    await new Promise((r) => setTimeout(r, 400));
    await paper.stopClean();
    paper = null;

    writePluginConfig("bridge-v1");
    paper = startPaper();
    await paper.waitReady();
    const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));
    report.canonicalWorldId = idInfo.canonicalWorldId;

    const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
    fs.writeFileSync(writeTokenPath, `${WRITE_APPROVAL_TOKEN}\n`, { mode: 0o600 });
    fs.chmodSync(writeTokenPath, 0o600);
    const cfgPath = path.join(CFG_DIR, "cancel-config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          version: 1,
          bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
          tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
          secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
          expectedCanonicalWorldId: idInfo.canonicalWorldId,
          worldAliases: ["mc-fault10-cancel"],
          allowedRegion: { min: { x: -32, y: -64, z: -32 }, max: { x: 32, y: 319, z: 32 } },
          allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
          callTimeoutMs: 10000,
          connectTimeoutMs: 5000,
          authorizedPlanId: AUTHORIZED_PLAN_ID,
          writeApprovalTokenFilePath: writeTokenPath,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(cfgPath, 0o600);

    svc = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      cfgPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await svc.waitStarted();

    // -------------------------------------------------------------------------
    // Case 1: Cancel during PREPARING (immediately after prepare returns CREATED)
    // -------------------------------------------------------------------------
    const pPrep = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const prepTaskId = JSON.parse(pPrep.stdout).receipt.taskId;
    const cPrep = await runCliProc(["cancel", prepTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(cPrep.code, 0);
    const prepFinal = await waitForTaskPhase(SVC_RT_DIR, prepTaskId, ["CANCELLED"]);
    assert.equal(prepFinal.progress.confirmedApplied, 0);
    // Repeated cancel is idempotent (accepted=false)
    const cPrepDup = await runCliProc([
      "cancel",
      prepTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(JSON.parse(cPrepDup.stdout).accepted, false);
    report.cancellations.push({
      stage: "PREPARING_OR_AWAITING",
      taskId: prepTaskId,
      finalPhase: prepFinal.phase,
      confirmedApplied: 0,
      repeatedCancelAccepted: false,
      solidsInWorld: await countSolidBlocks(idInfo, {
        min: { x: 0, y: 0, z: 0 },
        max: { x: 4, y: 3, z: 4 },
      }),
    });

    // -------------------------------------------------------------------------
    // Case 2: Cancel at AWAITING_APPROVAL
    // -------------------------------------------------------------------------
    const pAwait = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const awaitTaskId = JSON.parse(pAwait.stdout).receipt.taskId;
    await waitForTaskPhase(SVC_RT_DIR, awaitTaskId, ["AWAITING_APPROVAL"]);
    const cAwait = await runCliProc(["cancel", awaitTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(cAwait.code, 0);
    const awaitFinal = await waitForTaskPhase(SVC_RT_DIR, awaitTaskId, ["CANCELLED"]);
    assert.equal(awaitFinal.progress.confirmedApplied, 0);
    report.cancellations.push({
      stage: "AWAITING_APPROVAL",
      taskId: awaitTaskId,
      finalPhase: awaitFinal.phase,
      confirmedApplied: 0,
      solidsInWorld: await countSolidBlocks(idInfo, {
        min: { x: 0, y: 0, z: 0 },
        max: { x: 4, y: 3, z: 4 },
      }),
    });

    // -------------------------------------------------------------------------
    // Helper: if async CLI cancel aborted an in-flight RPC (after SEND_INVOKED),
    // verify world entered QUARANTINED, reconcile resolves the 1 UNKNOWN op and
    // releases quarantine WITHOUT changing the original PARTIAL status!
    // -------------------------------------------------------------------------
    async function reconcileIfQuarantined(summary, sourceTaskId) {
      if (summary.unknown.length === 0) {
        return {
          quarantinedByInFlightCancel: false,
          reconciled: false,
          resolvedAppliedOpIds: [],
        };
      }
      assert.equal(summary.unknown.length, 1);
      const stQ = JSON.parse(
        (await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"])).stdout,
      ).status;
      assert.equal(stQ.worlds[0].gate.status, "QUARANTINED");
      assert.ok(stQ.worlds[0].quarantinedWriteCount >= 1);
      const recRes = await runCliProc([
        "reconcile",
        sourceTaskId,
        "--runtime-dir",
        SVC_RT_DIR,
        "--json",
      ]);
      assert.equal(recRes.code, 0, recRes.stdout + recRes.stderr);
      const recJson = JSON.parse(recRes.stdout);
      assert.equal(recJson.result.quarantineReleased, true);
      const taskAfterRec = JSON.parse(
        (await runCliProc(["get", sourceTaskId, "--runtime-dir", SVC_RT_DIR, "--json"])).stdout,
      ).taskView;
      assert.equal(taskAfterRec.phase, "PARTIAL");
      const resolvedAppliedOpIds = recJson.result.reconciliation.writes
        .filter((w) => w.processing === "CLOSED" && w.outcome === "APPLIED")
        .map((w) => w.operationId);
      return {
        quarantinedByInFlightCancel: true,
        reconciled: true,
        resolvedOps: recJson.result.reconciliation.writes.length,
        resolvedAppliedOpIds,
        quarantineReleased: recJson.result.quarantineReleased,
      };
    }

    // -------------------------------------------------------------------------
    // Case 3: Mid-build cancel (~25 blocks into 80-block house) -> PARTIAL + Partial Reverse Recovery!
    //         Uses disjoint region (6,0,6)~(10,3,10) inside checkpointRegion (-4,-2,-4)~(11,5,11)
    // -------------------------------------------------------------------------
    const pMid = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "6,0,6:10,3,10",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const midTaskId = JSON.parse(pMid.stdout).receipt.taskId;
    const midView = await waitForTaskPhase(SVC_RT_DIR, midTaskId, ["AWAITING_APPROVAL"]);
    const aMid = await runCliProc([
      "approve",
      midTaskId,
      "--confirm-plan-hash",
      midView.plan.hash,
      "--confirm-revision",
      String(midView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const midApprId = JSON.parse(aMid.stdout).approval.approvalId;

    const execMidP = runCliProc([
      "execute",
      midTaskId,
      "--approval",
      midApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await waitUntilAppliedAtLeast(SVC_RT_DIR, midTaskId, 20);
    const cMid = await runCliProc(["cancel", midTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(cMid.code, 0);
    const execMidRes = await execMidP;
    const midSummary = JSON.parse(execMidRes.stdout).summary;
    assert.equal(midSummary.status, "PARTIAL");
    const appliedMid = midSummary.confirmedApplied.length;
    assert.ok(
      appliedMid >= 20 && appliedMid < 80,
      `Expected partial build (20..79), got ${appliedMid}`,
    );
    assert.ok(
      midSummary.notIssued.length <= 1,
      `Expected at most 1 pre-send NOT_ISSUED, got ${midSummary.notIssued.length}`,
    );
    assert.ok(
      midSummary.unknown.length <= 1,
      `Expected at most 1 in-flight UNKNOWN on async cancel, got ${midSummary.unknown.length}`,
    );
    const unprocessedMid =
      80 -
      appliedMid -
      midSummary.confirmedNotApplied.length -
      midSummary.notIssued.length -
      midSummary.unknown.length;
    assert.ok(unprocessedMid > 0);

    const midReconcile = await reconcileIfQuarantined(midSummary, midTaskId);

    // Wait 500ms to prove 0 additional blocks placed after cancel!
    await new Promise((r) => setTimeout(r, 500));
    const solidsAfterMidCancel = await countSolidBlocks(idInfo, {
      min: { x: 6, y: 0, z: 6 },
      max: { x: 10, y: 3, z: 10 },
    });
    assert.ok(
      solidsAfterMidCancel >= appliedMid &&
        solidsAfterMidCancel <= appliedMid + midSummary.unknown.length,
      `Expected solids in [${appliedMid}, ${appliedMid + midSummary.unknown.length}], got ${solidsAfterMidCancel}`,
    );
    const expectedMidRecoverableOps = [
      ...midSummary.confirmedApplied,
      ...midReconcile.resolvedAppliedOpIds,
    ];
    assert.equal(solidsAfterMidCancel, expectedMidRecoverableOps.length);

    // Repeated cancel idempotent
    const cMidDup = await runCliProc(["cancel", midTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(JSON.parse(cMidDup.stdout).accepted, false);

    report.cancellations.push({
      stage: "MID_EXECUTING",
      taskId: midTaskId,
      finalPhase: "PARTIAL",
      confirmedApplied: appliedMid,
      confirmedNotApplied: midSummary.confirmedNotApplied.length,
      notIssued: midSummary.notIssued.length,
      unprocessed: unprocessedMid,
      unknown: midSummary.unknown.length,
      solidsInWorld: solidsAfterMidCancel,
      newWritesAfterCancel: 0,
      ...midReconcile,
    });

    // Partial Recovery: MUST include ONLY the actually-applied blocks (confirmedApplied + reconciled CLOSED/APPLIED with mcown-v2), 0 writes on unapplied blocks!
    const pPartRec = await runCliProc([
      "recover",
      midTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pPartRec.code, 0, pPartRec.stdout + pPartRec.stderr);
    const partRecTaskId = JSON.parse(pPartRec.stdout).receipt.taskId;
    const partRecView = await waitForTaskPhase(SVC_RT_DIR, partRecTaskId, ["AWAITING_APPROVAL"]);
    assert.equal(partRecView.plan.operations.length, expectedMidRecoverableOps.length);
    assert.deepEqual(
      partRecView.plan.operations.map((o) => o.sourceOperationId),
      [...expectedMidRecoverableOps].reverse(),
    );

    const aPartRec = await runCliProc([
      "approve",
      partRecTaskId,
      "--confirm-plan-hash",
      partRecView.plan.hash,
      "--confirm-revision",
      String(partRecView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const tPartRec0 = Date.now();
    const ePartRec = await runCliProc([
      "execute",
      partRecTaskId,
      "--approval",
      JSON.parse(aPartRec.stdout).approval.approvalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const partRecMs = Date.now() - tPartRec0;
    assert.equal(ePartRec.code, 0, ePartRec.stdout + ePartRec.stderr);
    const partRecSummary = JSON.parse(ePartRec.stdout).summary;
    assert.equal(partRecSummary.status, "COMPLETED");
    assert.equal(partRecSummary.confirmedApplied.length, expectedMidRecoverableOps.length);
    const solidsAfterPartRec = await countSolidBlocks(idInfo, {
      min: { x: 6, y: 0, z: 6 },
      max: { x: 10, y: 3, z: 10 },
    });
    assert.equal(solidsAfterPartRec, 0);

    report.partialRecovery = {
      sourceTaskId: midTaskId,
      recoveryTaskId: partRecTaskId,
      appliedInPartialBuild: appliedMid,
      reconciledAppliedFromInFlightCancel: midReconcile.resolvedAppliedOpIds.length,
      recoveredCount: partRecSummary.confirmedApplied.length,
      unappliedCoordsTouched: 0,
      solidsRemainingAfterPartialRecovery: solidsAfterPartRec,
      partialRecoveryMs: partRecMs,
    };

    // -------------------------------------------------------------------------
    // Case 4: Early cancel (~5 blocks) on disjoint region (6,0,0)~(10,3,4),
    //         Late cancel (~55 blocks) + Cancel during RECOVERY on chunk-crossing (-2,0,-2)~(2,3,2)!
    // -------------------------------------------------------------------------
    const pEarly = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "6,0,0:10,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const earlyId = JSON.parse(pEarly.stdout).receipt.taskId;
    const earlyView = await waitForTaskPhase(SVC_RT_DIR, earlyId, ["AWAITING_APPROVAL"]);
    const aEarly = await runCliProc([
      "approve",
      earlyId,
      "--confirm-plan-hash",
      earlyView.plan.hash,
      "--confirm-revision",
      String(earlyView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const exEarlyP = runCliProc([
      "execute",
      earlyId,
      "--approval",
      JSON.parse(aEarly.stdout).approval.approvalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await waitUntilAppliedAtLeast(SVC_RT_DIR, earlyId, 5);
    await runCliProc(["cancel", earlyId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    const earlySummary = JSON.parse((await exEarlyP).stdout).summary;
    assert.equal(earlySummary.status, "PARTIAL");
    assert.ok(earlySummary.unknown.length <= 1);
    const earlyReconcile = await reconcileIfQuarantined(earlySummary, earlyId);
    report.cancellations.push({
      stage: "EARLY_EXECUTING",
      taskId: earlyId,
      finalPhase: earlySummary.status,
      confirmedApplied: earlySummary.confirmedApplied.length,
      confirmedNotApplied: earlySummary.confirmedNotApplied.length,
      notIssued: earlySummary.notIssued.length,
      unprocessed:
        80 -
        earlySummary.confirmedApplied.length -
        earlySummary.confirmedNotApplied.length -
        earlySummary.notIssued.length -
        earlySummary.unknown.length,
      unknown: earlySummary.unknown.length,
      ...earlyReconcile,
    });

    // Clean up early partial build via recovery, then test LATE cancel & RECOVERY cancel on chunk-crossing (-2,0,-2)..(2,3,2)!
    const pRecEarly = await runCliProc(["recover", earlyId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(pRecEarly.code, 0, pRecEarly.stdout + pRecEarly.stderr);
    const recEarlyId = JSON.parse(pRecEarly.stdout).receipt.taskId;
    const recEarlyView = await waitForTaskPhase(SVC_RT_DIR, recEarlyId, ["AWAITING_APPROVAL"]);
    const aRecEarly = await runCliProc([
      "approve",
      recEarlyId,
      "--confirm-plan-hash",
      recEarlyView.plan.hash,
      "--confirm-revision",
      String(recEarlyView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(
      (
        await runCliProc([
          "execute",
          recEarlyId,
          "--approval",
          JSON.parse(aRecEarly.stdout).approval.approvalId,
          "--runtime-dir",
          SVC_RT_DIR,
          "--json",
        ])
      ).code,
      0,
    );

    // Chunk-crossing (-2,0,-2)..(2,3,2) LATE cancel (~55 blocks) + RECOVERY mid-cancel + remaining clean check!
    const pCross = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "-2,0,-2:2,3,2",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const crossId = JSON.parse(pCross.stdout).receipt.taskId;
    const crossView = await waitForTaskPhase(SVC_RT_DIR, crossId, ["AWAITING_APPROVAL"]);
    const aCross = await runCliProc([
      "approve",
      crossId,
      "--confirm-plan-hash",
      crossView.plan.hash,
      "--confirm-revision",
      String(crossView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const exCrossP = runCliProc([
      "execute",
      crossId,
      "--approval",
      JSON.parse(aCross.stdout).approval.approvalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await waitUntilAppliedAtLeast(SVC_RT_DIR, crossId, 52);
    await runCliProc(["cancel", crossId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    const crossSummary = JSON.parse((await exCrossP).stdout).summary;
    assert.equal(crossSummary.status, "PARTIAL");
    const crossApplied = crossSummary.confirmedApplied.length;
    assert.ok(
      crossApplied >= 50 && crossApplied < 80,
      `Expected late partial (50..79), got ${crossApplied}`,
    );
    assert.ok(crossSummary.unknown.length <= 1);
    const crossReconcile = await reconcileIfQuarantined(crossSummary, crossId);
    const crossSolidsBeforeRec = await countSolidBlocks(idInfo, {
      min: { x: -2, y: 0, z: -2 },
      max: { x: 2, y: 3, z: 2 },
    });
    const crossExpectedRecoverable = crossApplied + crossReconcile.resolvedAppliedOpIds.length;
    assert.equal(crossSolidsBeforeRec, crossExpectedRecoverable);
    report.cancellations.push({
      stage: "LATE_EXECUTING_CHUNK_CROSSING",
      taskId: crossId,
      finalPhase: crossSummary.status,
      confirmedApplied: crossApplied,
      confirmedNotApplied: crossSummary.confirmedNotApplied.length,
      notIssued: crossSummary.notIssued.length,
      unprocessed:
        80 -
        crossApplied -
        crossSummary.confirmedNotApplied.length -
        crossSummary.notIssued.length -
        crossSummary.unknown.length,
      unknown: crossSummary.unknown.length,
      ...crossReconcile,
    });

    // Cancel DURING RECOVERY of the chunk-crossing partial build!
    const pCrossRec = await runCliProc(["recover", crossId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(pCrossRec.code, 0, pCrossRec.stdout + pCrossRec.stderr);
    const crossRecId = JSON.parse(pCrossRec.stdout).receipt.taskId;
    const crossRecView = await waitForTaskPhase(SVC_RT_DIR, crossRecId, ["AWAITING_APPROVAL"]);
    assert.equal(crossRecView.plan.operations.length, crossExpectedRecoverable);
    const aCrossRec = await runCliProc([
      "approve",
      crossRecId,
      "--confirm-plan-hash",
      crossRecView.plan.hash,
      "--confirm-revision",
      String(crossRecView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const exCrossRecP = runCliProc([
      "execute",
      crossRecId,
      "--approval",
      JSON.parse(aCrossRec.stdout).approval.approvalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await waitUntilAppliedAtLeast(SVC_RT_DIR, crossRecId, 15);
    await runCliProc(["cancel", crossRecId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    const crossRecSummary = JSON.parse((await exCrossRecP).stdout).summary;
    assert.equal(crossRecSummary.status, "PARTIAL");
    const recApplied = crossRecSummary.confirmedApplied.length;
    assert.ok(recApplied >= 15 && recApplied < crossExpectedRecoverable);
    assert.ok(crossRecSummary.unknown.length <= 1);
    const crossRecReconcile = await reconcileIfQuarantined(crossRecSummary, crossRecId);
    const remainingSolids = await countSolidBlocks(idInfo, {
      min: { x: -2, y: 0, z: -2 },
      max: { x: 2, y: 3, z: 2 },
    });
    const recTotalApplied = recApplied + crossRecReconcile.resolvedAppliedOpIds.length;
    assert.equal(remainingSolids, crossExpectedRecoverable - recTotalApplied);

    report.cancellations.push({
      stage: "DURING_RECOVERY",
      taskId: crossRecId,
      finalPhase: crossRecSummary.status,
      confirmedApplied: recApplied,
      confirmedNotApplied: crossRecSummary.confirmedNotApplied.length,
      notIssued: crossRecSummary.notIssued.length,
      unprocessed:
        crossExpectedRecoverable -
        recApplied -
        crossRecSummary.confirmedNotApplied.length -
        crossRecSummary.notIssued.length -
        crossRecSummary.unknown.length,
      unknown: crossRecSummary.unknown.length,
      remainingSolidsInWorld: remainingSolids,
      ...crossRecReconcile,
    });

    // Finish remaining partial recovery cleanly -> proves second recover only selects unrecovered owned solids!
    const pCrossRec2 = await runCliProc([
      "recover",
      crossId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pCrossRec2.code, 0, pCrossRec2.stdout + pCrossRec2.stderr);
    const crossRec2Id = JSON.parse(pCrossRec2.stdout).receipt.taskId;
    const crossRec2View = await waitForTaskPhase(SVC_RT_DIR, crossRec2Id, ["AWAITING_APPROVAL"]);
    assert.equal(crossRec2View.plan.operations.length, remainingSolids);
    const aCrossRec2 = await runCliProc([
      "approve",
      crossRec2Id,
      "--confirm-plan-hash",
      crossRec2View.plan.hash,
      "--confirm-revision",
      String(crossRec2View.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(
      (
        await runCliProc([
          "execute",
          crossRec2Id,
          "--approval",
          JSON.parse(aCrossRec2.stdout).approval.approvalId,
          "--runtime-dir",
          SVC_RT_DIR,
          "--json",
        ])
      ).code,
      0,
    );
    const finalCrossSolids = await countSolidBlocks(idInfo, {
      min: { x: -2, y: 0, z: -2 },
      max: { x: 2, y: 3, z: 2 },
    });
    assert.equal(finalCrossSolids, 0);

    report.chunkCrossingPartialAndRecovery = {
      region: "(-2,0,-2)~(2,3,2)",
      chunksCrossed: 4,
      partialApplied: crossApplied,
      partialReconciledApplied: crossReconcile.resolvedAppliedOpIds.length,
      firstRecoveryCancelledAt: recApplied,
      firstRecoveryReconciledApplied: crossRecReconcile.resolvedAppliedOpIds.length,
      secondRecoveryPickedExactRemaining: remainingSolids,
      finalSolidsRemaining: finalCrossSolids,
    };

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR])).code, 0);
    await svc.waitExit();
    svc = null;
    await paper.stopClean();
    paper = null;

    report.finishedAt = new Date().toISOString();
    report.verdict = "PASS";
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (svc) await svc.killHard().catch(() => undefined);
    if (paper) await paper.killHard().catch(() => undefined);
  }
}

run().catch((err) => {
  console.error("Stage 10 real Paper cancel & partial recovery FAILED:", err);
  process.exitCode = 1;
});
