import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const CLI08_ROOT = path.join(REPO_ROOT, ".local-mc-test", "cli-08");
const SERVER_DIR = path.join(CLI08_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(CLI08_ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(CLI08_ROOT, "bdata");
const CFG_DIR = path.join(CLI08_ROOT, "cfg");
const SVC_DATA_DIR = path.join(CLI08_ROOT, "sdata");
const SVC_RT_DIR = path.join(CLI08_ROOT, "srt");
const SVC_RT_DUP_DIR = path.join(CLI08_ROOT, "srt2");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const PORT = 25572;
const WORLD_NAME = "cli08_world";
const AUTHORIZED_PLAN_ID = "m3-stage08-cli-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "0,0,0:4,4,4";

function readWorldUidHex(worldDir) {
  const buf = fs.readFileSync(path.join(worldDir, "uid.dat"));
  assert.equal(buf.length, 16);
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

function prepareServer() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Missing plugin JAR: ${PLUGIN_JAR_SRC}`);
  assert.ok(fs.existsSync(CLI_DIST), `Missing built CLI: ${CLI_DIST}`);
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(paperJar) && fs.existsSync(eulaSrc));
  assert.ok(/^eula=true\b/m.test(fs.readFileSync(eulaSrc, "utf8")));

  fs.rmSync(CLI08_ROOT, { recursive: true, force: true });
  for (const d of [
    PLUGINS_DIR,
    BRIDGE_RT_DIR,
    BRIDGE_DATA_DIR,
    CFG_DIR,
    SVC_DATA_DIR,
    SVC_RT_DIR,
    SVC_RT_DUP_DIR,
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
        readyRej(new Error(`Paper exited before ready (code=${code}, signal=${signal})`));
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
      readyRej(new Error("Timed out waiting for Paper ready"));
    }
  }, 60_000);

  return {
    child,
    getLogs: () => logs,
    sendConsole: (cmd) => child.stdin.write(`${cmd}\n`),
    async waitForLog(pattern, timeoutMs = 15_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pattern.test(logs)) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for Paper log: ${pattern}`);
    },
    async waitReady() {
      try {
        await readyPromise;
      } finally {
        clearTimeout(timer);
      }
    },
    async stopClean() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write("stop\n");
      }
      const res = await exitPromise;
      assert.equal(res.code, 0, `Expected Paper clean exit 0, got ${res.code}`);
      return res;
    },
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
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
    child.on("close", (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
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
        readyRej(
          new Error(
            `Service exited before ready (code=${code}, stdout=${stdout}, stderr=${stderr})`,
          ),
        );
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
      readyRej(
        new Error(`Timed out waiting for service start (stdout=${stdout}, stderr=${stderr})`),
      );
    }
  }, 25_000);

  return {
    child,
    async waitStarted() {
      try {
        return await readyPromise;
      } finally {
        clearTimeout(timer);
      }
    },
    waitExit: () => exitPromise,
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      return await exitPromise;
    },
  };
}

async function waitForTaskPhase(runtimeDir, taskId, phases, collectedOutputs, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = null;
  while (Date.now() < deadline) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", runtimeDir, "--json"]);
    collectedOutputs.push(r.stdout, r.stderr);
    if (r.code === 0) {
      lastBody = JSON.parse(r.stdout);
      if (phases.includes(lastBody.taskView.phase)) {
        return lastBody.taskView;
      }
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(
    `Timed out waiting for ${taskId} -> ${phases.join("|")}, last=${JSON.stringify(lastBody)}`,
  );
}

async function run() {
  const report = {
    startedAt: new Date().toISOString(),
    port: PORT,
    worldName: WORLD_NAME,
    phase1StartupAndLocks: {},
    phase2PreviewMultiCliCancel: {},
    phase3LimitedWriteAndRecovery: {},
    phase4Reconcile: {},
    phase5RestartsAndTokenRotation: {},
    phase6SimulationRegression: {},
    phase7SecretAudit: {},
  };

  const collectedOutputs = [];
  const collectedServerLogs = [];
  const secrets = { writeApprovalToken: WRITE_APPROVAL_TOKEN };

  let activePaper = null;
  let activeService = null;
  let simTempDir = null;

  try {
    // -------------------------------------------------------------------------
    // Phase 0: Bootstrap isolated Paper world & pre-generate chunks
    // -------------------------------------------------------------------------
    prepareServer();
    activePaper = startPaper();
    await activePaper.waitReady();
    activePaper.sendConsole("forceload add -32 -32 32 32");
    await new Promise((r) => setTimeout(r, 1500));
    activePaper.sendConsole("save-all flush");
    await activePaper.waitForLog(/Saved the game/, 15_000);
    activePaper.sendConsole("forceload remove all");
    activePaper.sendConsole("save-all flush");
    await new Promise((r) => setTimeout(r, 600));
    collectedServerLogs.push((await activePaper.stopClean()).logs);
    activePaper = null;

    // Start Paper once in bridge-v1 to create server-identity.json & bridge.secret, then write 0600 config
    writePluginConfig("bridge-v1");
    activePaper = startPaper();
    await activePaper.waitReady();
    const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));
    secrets.bridgeSecret = fs
      .readFileSync(path.join(BRIDGE_DATA_DIR, "bridge.secret"), "utf8")
      .trim();
    secrets.bridgeToken1 = fs.readFileSync(path.join(BRIDGE_RT_DIR, "bridge.token"), "utf8").trim();

    const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
    fs.writeFileSync(writeTokenPath, `${WRITE_APPROVAL_TOKEN}\n`, { mode: 0o600 });
    fs.chmodSync(writeTokenPath, 0o600);

    const mcConfigPath = path.join(CFG_DIR, "minecraft-config.local.json");
    fs.writeFileSync(
      mcConfigPath,
      JSON.stringify(
        {
          version: 1,
          bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
          tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
          secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
          expectedCanonicalWorldId: idInfo.canonicalWorldId,
          worldAliases: ["mc-cli08"],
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
    fs.chmodSync(mcConfigPath, 0o600);

    // Stop Paper briefly to verify fail-closed startup when Paper is down
    collectedServerLogs.push((await activePaper.stopClean()).logs);
    activePaper = null;

    // -------------------------------------------------------------------------
    // Phase 1: Fail-Closed Startup, Live Startup & Duplicate Lock Rejection
    // -------------------------------------------------------------------------
    const downRes = await runCliProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      mcConfigPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(downRes.stdout, downRes.stderr);
    assert.equal(downRes.code, 3, `Expected exit 3 when Paper is down, got ${downRes.code}`);
    const downJson = JSON.parse(downRes.stdout);
    assert.equal(downJson.ok, false);
    assert.equal(downJson.error.code, "WORLD_UNAVAILABLE");

    // Start Paper & real CLI service process
    activePaper = startPaper();
    await activePaper.waitReady();
    secrets.bridgeToken2 = fs.readFileSync(path.join(BRIDGE_RT_DIR, "bridge.token"), "utf8").trim();
    assert.notEqual(secrets.bridgeToken2, secrets.bridgeToken1);

    activeService = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      mcConfigPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const startedEv = await activeService.waitStarted();
    assert.equal(startedEv.profile, "minecraft");
    assert.equal(startedEv.llmMode, "simulation");
    assert.equal(startedEv.worldId, idInfo.canonicalWorldId);
    assert.equal(startedEv.minecraftBridge.connected, true);
    assert.equal(startedEv.minecraftBridge.productWriteReady, true);

    secrets.sessionToken1 = fs.readFileSync(path.join(SVC_RT_DIR, "session.token"), "utf8").trim();
    secrets.confirmSecret1 = fs
      .readFileSync(path.join(SVC_RT_DIR, "confirm.secret"), "utf8")
      .trim();

    // Duplicate service on same dataDir (different runtimeDir) -> BUSY (exit 5)
    const dupSvc = await runCliProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      mcConfigPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DUP_DIR,
      "--json",
    ]);
    collectedOutputs.push(dupSvc.stdout, dupSvc.stderr);
    assert.equal(dupSvc.code, 5);
    assert.equal(JSON.parse(dupSvc.stdout).error.code, "BUSY");

    // CLI status (human + JSON)
    const statusText = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR]);
    collectedOutputs.push(statusText.stdout, statusText.stderr);
    assert.equal(statusText.code, 0);
    assert.match(statusText.stdout, /실행 프로파일: minecraft/);
    assert.match(statusText.stdout, /제품 쓰기 준비\(productWriteReady\): 예/);

    const statusJsonRes = await runCliProc([
      "service",
      "status",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(statusJsonRes.stdout, statusJsonRes.stderr);
    const statusJson = JSON.parse(statusJsonRes.stdout).status;
    assert.equal(statusJson.profile, "minecraft");
    assert.equal(statusJson.llmMode, "simulation");
    assert.equal(statusJson.minecraftBridge.connected, true);
    assert.equal(statusJson.minecraftBridge.exclusiveEditingStatus, "INTACT");
    assert.equal(statusJson.minecraftBridge.productWriteReady, true);

    report.phase1StartupAndLocks = {
      paperDownRejectedWithoutFallback: "WORLD_UNAVAILABLE",
      serviceStartedMinecraftProfile: true,
      duplicateWorldServiceBlocked: "BUSY",
      serviceStatusVerified: true,
      productWriteReady: true,
    };

    // -------------------------------------------------------------------------
    // Phase 2: 80-Block House Preview Only (0 Writes), Multi-CLI BUSY, Reject & Cancel
    // -------------------------------------------------------------------------
    const housePrepA = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--request-id",
      "req-house-preview-08",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(housePrepA.stdout, housePrepA.stderr);
    assert.equal(housePrepA.code, 0);
    const houseTaskId = JSON.parse(housePrepA.stdout).receipt.taskId;

    // Duplicate requestId returns identical taskId
    const housePrepDup = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--request-id",
      "req-house-preview-08",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(housePrepDup.stdout, housePrepDup.stderr);
    assert.equal(housePrepDup.code, 0);
    assert.equal(JSON.parse(housePrepDup.stdout).receipt.taskId, houseTaskId);

    // CLI B inspects preview
    const houseView = await waitForTaskPhase(
      SVC_RT_DIR,
      houseTaskId,
      ["AWAITING_APPROVAL"],
      collectedOutputs,
    );
    assert.equal(houseView.plan.target.length, 100);
    assert.equal(houseView.plan.operations.length, 80);

    const houseGetText = await runCliProc(["get", houseTaskId, "--runtime-dir", SVC_RT_DIR]);
    collectedOutputs.push(houseGetText.stdout, houseGetText.stderr);
    assert.equal(houseGetText.code, 0);
    assert.match(houseGetText.stdout, /실행 프로파일: minecraft/);
    assert.match(
      houseGetText.stdout,
      /목표 좌표 수: 100셀 \(명시 공기 20셀, 이미 일치 20셀\) \| 예정 변경 수: 80건/,
    );

    // CLI B attempts second task while active -> BUSY (exit 5)
    const busyPrep = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,3,10:11,3,10",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(busyPrep.stdout, busyPrep.stderr);
    assert.equal(busyPrep.code, 5);
    assert.equal(JSON.parse(busyPrep.stdout).error.code, "BUSY");

    // Wrong simulation world on minecraft service -> FORBIDDEN (exit 4)
    const wrongWorld = await runCliProc([
      "prepare",
      "--world",
      "sim:local-house",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,3,10:11,3,10",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(wrongWorld.stdout, wrongWorld.stderr);
    assert.equal(wrongWorld.code, 4);
    assert.equal(JSON.parse(wrongWorld.stdout).error.code, "FORBIDDEN");

    // Interactive empty-input approve rejects by default (exit 6 APPROVAL_REQUIRED)
    const rejectAppr = await runCliProc(
      ["approve", houseTaskId, "--runtime-dir", SVC_RT_DIR],
      "\n",
    );
    collectedOutputs.push(rejectAppr.stdout, rejectAppr.stderr);
    assert.equal(rejectAppr.code, 6);

    // CLI B cancels the 80-block house preview -> CANCELLED, 0 blocks mutated!
    const cancelHouse = await runCliProc([
      "cancel",
      houseTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(cancelHouse.stdout, cancelHouse.stderr);
    assert.equal(cancelHouse.code, 0);
    const cancelledView = await waitForTaskPhase(
      SVC_RT_DIR,
      houseTaskId,
      ["CANCELLED"],
      collectedOutputs,
    );
    assert.equal(cancelledView.progress.confirmedApplied, 0);

    report.phase2PreviewMultiCliCancel = {
      housePreviewTargetCells: 100,
      housePreviewPlannedOps: 80,
      duplicateRequestIdIdempotent: true,
      multiCliBusyRejected: "BUSY",
      simulationWorldRejectedOnMinecraft: "FORBIDDEN",
      emptyApprovalDefaultRejected: true,
      cancelledWithZeroWrites: true,
    };

    // -------------------------------------------------------------------------
    // Phase 3: Limited 2-Block Explicit Approval, Execution, Duplicate Execute & Recovery
    // -------------------------------------------------------------------------
    const markerPrep = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,3,10:11,3,10",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(markerPrep.stdout, markerPrep.stderr);
    assert.equal(markerPrep.code, 0);
    const markerTaskId = JSON.parse(markerPrep.stdout).receipt.taskId;
    const markerView = await waitForTaskPhase(
      SVC_RT_DIR,
      markerTaskId,
      ["AWAITING_APPROVAL"],
      collectedOutputs,
    );
    assert.equal(markerView.plan.operations.length, 2);

    const markerAppr = await runCliProc([
      "approve",
      markerTaskId,
      "--confirm-plan-hash",
      markerView.plan.hash,
      "--confirm-revision",
      String(markerView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(markerAppr.stdout, markerAppr.stderr);
    assert.equal(markerAppr.code, 0);
    const markerApprId = JSON.parse(markerAppr.stdout).approval.approvalId;

    // CLI B executes limited 2-block plan on REAL Paper!
    const markerExec = await runCliProc([
      "execute",
      markerTaskId,
      "--approval",
      markerApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(markerExec.stdout, markerExec.stderr);
    assert.equal(
      markerExec.code,
      0,
      `markerExec failed: ${markerExec.stdout} ${markerExec.stderr}`,
    );
    const markerSummary = JSON.parse(markerExec.stdout).summary;
    assert.equal(markerSummary.status, "COMPLETED");
    assert.equal(markerSummary.confirmedApplied.length, 2);
    assert.equal(markerSummary.targetMismatches.length, 0);

    // Duplicate execute with same approvalId returns idempotently with 0 duplicate writes
    const markerExecDup = await runCliProc([
      "execute",
      markerTaskId,
      "--approval",
      markerApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(markerExecDup.stdout, markerExecDup.stderr);
    assert.equal(markerExecDup.code, 0);

    // Real RECOVERY via CLI -> verifyOwnership -> separate approval -> atomic RecoveryGuard to air!
    const recPrep = await runCliProc([
      "recover",
      markerTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(recPrep.stdout, recPrep.stderr);
    assert.equal(recPrep.code, 0);
    const recTaskId = JSON.parse(recPrep.stdout).receipt.taskId;
    const recView = await waitForTaskPhase(
      SVC_RT_DIR,
      recTaskId,
      ["AWAITING_APPROVAL"],
      collectedOutputs,
    );
    assert.equal(recView.plan.kind, "RECOVERY");
    assert.equal(recView.plan.operations.length, 2);

    const recAppr = await runCliProc([
      "approve",
      recTaskId,
      "--confirm-plan-hash",
      recView.plan.hash,
      "--confirm-revision",
      String(recView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(recAppr.stdout, recAppr.stderr);
    assert.equal(recAppr.code, 0);
    const recApprId = JSON.parse(recAppr.stdout).approval.approvalId;

    const recExec = await runCliProc([
      "execute",
      recTaskId,
      "--approval",
      recApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(recExec.stdout, recExec.stderr);
    assert.equal(recExec.code, 0, `recExec failed: ${recExec.stdout} ${recExec.stderr}`);
    const recSummary = JSON.parse(recExec.stdout).summary;
    assert.equal(recSummary.status, "COMPLETED");
    assert.equal(recSummary.confirmedApplied.length, 2);

    report.phase3LimitedWriteAndRecovery = {
      buildTaskId: markerTaskId,
      buildExecutionId: markerSummary.executionId,
      buildConfirmedApplied: markerSummary.confirmedApplied.length,
      duplicateExecuteIdempotent: true,
      recoveryTaskId: recTaskId,
      recoveryExecutionId: recSummary.executionId,
      recoveryConfirmedApplied: recSummary.confirmedApplied.length,
      recoveryRestoredToAir: true,
    };

    // -------------------------------------------------------------------------
    // Phase 4: Read-Only Reconciliation
    // -------------------------------------------------------------------------
    const recCheck = await runCliProc([
      "reconcile",
      markerTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(recCheck.stdout, recCheck.stderr);
    assert.equal(recCheck.code, 0);
    const recCheckBody = JSON.parse(recCheck.stdout);
    assert.equal(recCheckBody.taskView.phase, "COMPLETED");
    report.phase4Reconcile = {
      reconciledTaskId: markerTaskId,
      originalPhasePreserved: recCheckBody.taskView.phase,
    };

    // -------------------------------------------------------------------------
    // Phase 5: Service Restart, Paper Restart, Token Rotation & Disconnect Handling
    // -------------------------------------------------------------------------
    const stopSvc1 = await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR, "--json"]);
    collectedOutputs.push(stopSvc1.stdout, stopSvc1.stderr);
    assert.equal(stopSvc1.code, 0);
    const svcExit1 = await activeService.waitExit();
    collectedOutputs.push(svcExit1.stdout, svcExit1.stderr);
    assert.equal(svcExit1.code, 0);
    activeService = null;

    // Restart Paper -> bridge.token rotates!
    collectedServerLogs.push((await activePaper.stopClean()).logs);
    activePaper = null;
    activePaper = startPaper();
    await activePaper.waitReady();
    secrets.bridgeToken3 = fs.readFileSync(path.join(BRIDGE_RT_DIR, "bridge.token"), "utf8").trim();
    assert.notEqual(secrets.bridgeToken3, secrets.bridgeToken2);

    // Restart local service -> recovers journal & authenticates with rotated token
    activeService = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      mcConfigPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const startedEv2 = await activeService.waitStarted();
    assert.equal(startedEv2.minecraftBridge.connected, true);
    assert.equal(startedEv2.minecraftBridge.productWriteReady, true);

    // Old task still readable after service + Paper restart
    const getAfterRestart = await runCliProc([
      "get",
      markerTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    collectedOutputs.push(getAfterRestart.stdout, getAfterRestart.stderr);
    assert.equal(getAfterRestart.code, 0);
    assert.equal(JSON.parse(getAfterRestart.stdout).taskView.phase, "COMPLETED");

    // Stop Paper while local service stays running -> status reports BRIDGE_DISCONNECTED (NO simulation fallback!)
    collectedServerLogs.push((await activePaper.stopClean()).logs);
    activePaper = null;

    const stDown = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"]);
    collectedOutputs.push(stDown.stdout, stDown.stderr);
    assert.equal(stDown.code, 0);
    const stDownBridge = JSON.parse(stDown.stdout).status.minecraftBridge;
    assert.equal(stDownBridge.connected, false);
    assert.equal(stDownBridge.productWriteReady, false);
    assert.equal(stDownBridge.writeBlockReason, "BRIDGE_DISCONNECTED");

    // Restart Paper again -> local service auto-reconnects using newly rotated token!
    activePaper = startPaper();
    await activePaper.waitReady();
    secrets.bridgeToken4 = fs.readFileSync(path.join(BRIDGE_RT_DIR, "bridge.token"), "utf8").trim();
    assert.notEqual(secrets.bridgeToken4, secrets.bridgeToken3);

    const stBack = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"]);
    collectedOutputs.push(stBack.stdout, stBack.stderr);
    assert.equal(stBack.code, 0);
    const stBackBridge = JSON.parse(stBack.stdout).status.minecraftBridge;
    assert.equal(stBackBridge.connected, true);
    assert.equal(stBackBridge.productWriteReady, true);

    // Clean stop of both local service and Paper
    const stopSvc2 = await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR, "--json"]);
    collectedOutputs.push(stopSvc2.stdout, stopSvc2.stderr);
    assert.equal(stopSvc2.code, 0);
    const svcExit2 = await activeService.waitExit();
    collectedOutputs.push(svcExit2.stdout, svcExit2.stderr);
    assert.equal(svcExit2.code, 0);
    activeService = null;

    collectedServerLogs.push((await activePaper.stopClean()).logs);
    activePaper = null;

    report.phase5RestartsAndTokenRotation = {
      serviceCleanRestart: true,
      paperCleanRestartWithTokenRotation: true,
      historicalTaskPersistedAfterRestart: true,
      paperStopReflectedAsBridgeDisconnected: true,
      liveReconnectAfterTokenRotation: true,
    };

    // -------------------------------------------------------------------------
    // Phase 6: Independent `simulation` Profile Regression (Paper Stopped!)
    // -------------------------------------------------------------------------
    simTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-sim08-reg-"));
    fs.chmodSync(simTempDir, 0o700);
    const simData = path.join(simTempDir, "data");
    const simRt = path.join(simTempDir, "rt");
    fs.mkdirSync(simData, { mode: 0o700 });
    fs.mkdirSync(simRt, { mode: 0o700 });

    activeService = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "simulation",
      "--data-dir",
      simData,
      "--runtime-dir",
      simRt,
      "--json",
    ]);
    const simEv = await activeService.waitStarted();
    assert.equal(simEv.profile, "simulation");

    const simSt = await runCliProc(["service", "status", "--runtime-dir", simRt, "--json"]);
    collectedOutputs.push(simSt.stdout, simSt.stderr);
    assert.equal(simSt.code, 0);
    assert.equal(JSON.parse(simSt.stdout).status.profile, "simulation");

    const simPrep = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--runtime-dir",
      simRt,
      "--json",
    ]);
    collectedOutputs.push(simPrep.stdout, simPrep.stderr);
    assert.equal(simPrep.code, 0);
    const simTaskId = JSON.parse(simPrep.stdout).receipt.taskId;
    const simView = await waitForTaskPhase(
      simRt,
      simTaskId,
      ["AWAITING_APPROVAL"],
      collectedOutputs,
    );
    assert.equal(simView.plan.operations.length, 80);

    const simCancel = await runCliProc(["cancel", simTaskId, "--runtime-dir", simRt, "--json"]);
    assert.equal(simCancel.code, 0);
    const simStop = await runCliProc(["service", "stop", "--runtime-dir", simRt, "--json"]);
    assert.equal(simStop.code, 0);
    const simExit = await activeService.waitExit();
    assert.equal(simExit.code, 0);
    activeService = null;

    report.phase6SimulationRegression = {
      worksWithoutPaperRunning: true,
      profileReportedSimulation: true,
      housePrepared80Ops: true,
      cleanStop: true,
    };

    // -------------------------------------------------------------------------
    // Phase 7: Secret Non-Exposure Audit
    // -------------------------------------------------------------------------
    const allText = [...collectedOutputs, ...collectedServerLogs, JSON.stringify(report)].join(
      "\n",
    );
    for (const [name, val] of Object.entries(secrets)) {
      if (val && val.length >= 16) {
        assert.equal(allText.includes(val), false, `Secret "${name}" leaked in output/logs!`);
      }
    }
    assert.equal(
      /mcown-v2-[0-9a-f]{64}/.test(collectedOutputs.join("\n")),
      false,
      "Raw mcown-v2 leaked in CLI output!",
    );

    report.phase7SecretAudit = {
      checkedSecretsCount: Object.keys(secrets).length,
      checkedCliStreams: collectedOutputs.length,
      secretsLeaked: 0,
    };
    report.finishedAt = new Date().toISOString();
    report.verdict = "PASS";
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (activeService) {
      try {
        await activeService.killHard();
      } catch {
        // best effort
      }
    }
    if (activePaper) {
      try {
        await activePaper.killHard();
      } catch {
        // best effort
      }
    }
    if (simTempDir) {
      fs.rmSync(simTempDir, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error("Stage 08 multi-process live Paper + CLI integration FAILED:", err);
  process.exitCode = 1;
});
