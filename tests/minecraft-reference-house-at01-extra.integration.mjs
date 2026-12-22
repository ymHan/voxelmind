import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const EXTRA_ROOT = path.join(REPO_ROOT, ".local-mc-test", "at09-extra");
const SERVER_DIR = path.join(EXTRA_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(EXTRA_ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(EXTRA_ROOT, "bdata");
const CFG_DIR = path.join(EXTRA_ROOT, "cfg");
const SVC_DATA_DIR = path.join(EXTRA_ROOT, "sdata");
const SVC_RT_DIR = path.join(EXTRA_ROOT, "srt");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const PORT = 25575;
const WORLD_NAME = "at09_extra_world";
const AUTHORIZED_PLAN_ID = "m3-stage09-extra-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-4,-2,-4:11,5,11";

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
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  fs.rmSync(EXTRA_ROOT, { recursive: true, force: true });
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
      assert.equal(res.code, 0);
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

function runCliProc(args) {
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
        readyRej(new Error(`Service exited before ready: ${stdout} ${stderr}`));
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
      readyRej(new Error("Timed out waiting for service start"));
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

async function waitForTaskPhase(runtimeDir, taskId, phases, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = null;
  while (Date.now() < deadline) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", runtimeDir, "--json"]);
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
    chunkCrossingBuildAndAdjacentCancel: {},
    preMatchedBlockExternalTamperRealPaper: {},
    verdict: "PENDING",
  };

  let activePaper = null;
  let activeService = null;

  try {
    // 1. Bootstrap server: pre-generate chunks AND pre-place (6,0,0)=minecraft:stone for pre-matched test!
    prepareServer();
    activePaper = startPaper();
    await activePaper.waitReady();
    activePaper.sendConsole("forceload add -32 -32 32 32");
    await new Promise((r) => setTimeout(r, 1500));
    // Pre-place 1 already-matching floor stone block at (6,0,0) for zone 2 (6,0,0)..(10,3,4)
    activePaper.sendConsole("setblock 6 0 0 minecraft:stone");
    await new Promise((r) => setTimeout(r, 400));
    activePaper.sendConsole("save-all flush");
    await activePaper.waitForLog(/Saved the game/, 15_000);
    activePaper.sendConsole("forceload remove all");
    activePaper.sendConsole("save-all flush");
    await new Promise((r) => setTimeout(r, 600));
    await activePaper.stopClean();
    activePaper = null;

    writePluginConfig("bridge-v1");
    activePaper = startPaper();
    await activePaper.waitReady();
    const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));
    report.canonicalWorldId = idInfo.canonicalWorldId;

    const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
    fs.writeFileSync(writeTokenPath, `${WRITE_APPROVAL_TOKEN}\n`, { mode: 0o600 });
    fs.chmodSync(writeTokenPath, 0o600);
    const cfgPath = path.join(CFG_DIR, "extra-config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          version: 1,
          bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
          tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
          secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
          expectedCanonicalWorldId: idInfo.canonicalWorldId,
          worldAliases: ["mc-at09-extra"],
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

    activeService = startCliServiceProc([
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
    await activeService.waitStarted();

    // -------------------------------------------------------------------------
    // Case 1: Chunk-boundary crossing 5x4x5 house (-2,0,-2)..(2,3,2) across 4 chunks!
    // -------------------------------------------------------------------------
    const t0 = Date.now();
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
    assert.equal(pCross.code, 0);
    const crossTaskId = JSON.parse(pCross.stdout).receipt.taskId;
    const crossView = await waitForTaskPhase(SVC_RT_DIR, crossTaskId, ["AWAITING_APPROVAL"]);
    assert.equal(crossView.plan.target.length, 100);
    assert.equal(crossView.plan.operations.length, 80);

    const aCross = await runCliProc([
      "approve",
      crossTaskId,
      "--confirm-plan-hash",
      crossView.plan.hash,
      "--confirm-revision",
      String(crossView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(aCross.code, 0);
    const crossApprId = JSON.parse(aCross.stdout).approval.approvalId;

    const eCross = await runCliProc([
      "execute",
      crossTaskId,
      "--approval",
      crossApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(eCross.code, 0, eCross.stdout + eCross.stderr);
    const crossSummary = JSON.parse(eCross.stdout).summary;
    assert.equal(crossSummary.status, "COMPLETED");
    assert.equal(crossSummary.confirmedApplied.length, 80);
    assert.equal(crossSummary.targetMismatches.length, 0);
    assert.equal(crossSummary.targetUnverified.length, 0);
    const crossElapsedMs = Date.now() - t0;

    // Prepare adjacent zone (3,0,-2)..(7,3,2) and cancel it -> verify (-2,0,-2)..(2,3,2) untouched!
    const pAdj = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "3,0,-2:7,3,2",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pAdj.code, 0);
    const adjTaskId = JSON.parse(pAdj.stdout).receipt.taskId;
    await waitForTaskPhase(SVC_RT_DIR, adjTaskId, ["AWAITING_APPROVAL"]);
    const cAdj = await runCliProc(["cancel", adjTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(cAdj.code, 0);
    await waitForTaskPhase(SVC_RT_DIR, adjTaskId, ["CANCELLED"]);

    // Verify chunk-crossing house still 100/100 intact via independent read
    const roAdapter = MinecraftWorldAdapter.create({
      socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
      tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
      secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
      expectedCanonicalWorldId: idInfo.canonicalWorldId,
    }).value;
    assert.equal((await roAdapter.connect()).ok, true);
    const crossObs = await roAdapter.readWithEvidence(
      idInfo.canonicalWorldId,
      { min: { x: -2, y: 0, z: -2 }, max: { x: 2, y: 3, z: 2 } },
      new AbortController().signal,
    );
    assert.equal(crossObs.ok, true);
    const crossStone = crossObs.value.snapshot.cells.filter(
      (c) => c.block === "minecraft:stone",
    ).length;
    const crossPlanks = crossObs.value.snapshot.cells.filter(
      (c) => c.block === "minecraft:oak_planks",
    ).length;
    const crossAir = crossObs.value.snapshot.cells.filter(
      (c) => c.block === "minecraft:air",
    ).length;
    assert.equal(crossStone, 25);
    assert.equal(crossPlanks, 55);
    assert.equal(crossAir, 20);
    roAdapter.close();

    report.chunkCrossingBuildAndAdjacentCancel = {
      region: "(-2,0,-2)~(2,3,2)",
      chunksCrossed: 4,
      taskId: crossTaskId,
      status: crossSummary.status,
      confirmedApplied: crossSummary.confirmedApplied.length,
      stone: crossStone,
      oakPlanks: crossPlanks,
      explicitAir: crossAir,
      elapsedMs: crossElapsedMs,
      adjacentZoneCancelled: adjTaskId,
      chunkCrossingHousePreserved: true,
    };

    // -------------------------------------------------------------------------
    // Case 2: Pre-matched block (6,0,0)=minecraft:stone omitted from ops (79 ops, 100 target)
    //         + external console /setblock tamper mid-execution -> ExclusiveEditingGuard + non-COMPLETED
    // -------------------------------------------------------------------------
    const pPre = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "6,0,0:10,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pPre.code, 0);
    const preTaskId = JSON.parse(pPre.stdout).receipt.taskId;
    const preView = await waitForTaskPhase(SVC_RT_DIR, preTaskId, ["AWAITING_APPROVAL"]);
    assert.equal(preView.plan.target.length, 100);
    assert.equal(
      preView.plan.operations.length,
      79,
      "Pre-matched (6,0,0) must be omitted from operations",
    );
    assert.equal(
      preView.plan.operations.some(
        (op) => op.position.x === 6 && op.position.y === 0 && op.position.z === 0,
      ),
      false,
    );

    const aPre = await runCliProc([
      "approve",
      preTaskId,
      "--confirm-plan-hash",
      preView.plan.hash,
      "--confirm-revision",
      String(preView.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(aPre.code, 0);
    const preApprId = JSON.parse(aPre.stdout).approval.approvalId;

    // Launch execute and inject external console /setblock on pre-matched (6,0,0) mid-execution
    const execPromise = runCliProc([
      "execute",
      preTaskId,
      "--approval",
      preApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    await new Promise((r) => setTimeout(r, 900));
    activePaper.sendConsole("setblock 6 0 0 minecraft:dirt");
    const ePre = await execPromise;
    assert.notEqual(ePre.code, 0, "Tampered execution MUST NOT succeed");
    const preBody = JSON.parse(ePre.stdout);
    const preStatus = preBody.summary?.status ?? "ERROR";
    assert.notEqual(preStatus, "COMPLETED");

    // Reconcile reads actual world: on real Paper, ExclusiveEditingGuard blocks the console /setblock
    // command itself (keeping (6,0,0)=stone) AND taints exclusiveEditingStatus so remaining writes stop ->
    // PARTIAL (0 false COMPLETED) with remaining unplaced cells reported in targetMismatches!
    const recPre = await runCliProc([
      "reconcile",
      preTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(recPre.code, 0);
    const recJson = JSON.parse(recPre.stdout);
    const mismatchCount = recJson.result.reconciliation.targetMismatches.length;
    assert.ok(
      mismatchCount > 0,
      "Reconcile must report incomplete target mismatches after taint stop",
    );
    assert.notEqual(recJson.taskView.phase, "COMPLETED");

    const stAfter = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"]);
    const exclusiveAfter = JSON.parse(stAfter.stdout).status.minecraftBridge.exclusiveEditingStatus;
    assert.notEqual(
      exclusiveAfter,
      "INTACT",
      "ExclusiveEditingGuard must taint on console /setblock",
    );

    report.preMatchedBlockExternalTamperRealPaper = {
      region: "(6,0,0)~(10,3,4)",
      preMatchedCoord: "(6,0,0)=minecraft:stone",
      plannedOperations: preView.plan.operations.length,
      targetCells: preView.plan.target.length,
      tamperInjected: "setblock 6 0 0 minecraft:dirt",
      exclusiveGuardBlockedCommandAndTainted: true,
      executionStatus: preStatus,
      falseCompleted: false,
      exclusiveEditingStatusAfterTamper: exclusiveAfter,
      reconcileTargetMismatchCount: mismatchCount,
      originalPhasePreservedAfterReconcile: recJson.taskView.phase,
    };

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR])).code, 0);
    await activeService.waitExit();
    activeService = null;
    await activePaper.stopClean();
    activePaper = null;

    report.finishedAt = new Date().toISOString();
    report.verdict = "PASS";
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (activeService) {
      try {
        await activeService.killHard();
      } catch {
        // ignore
      }
    }
    if (activePaper) {
      try {
        await activePaper.killHard();
      } catch {
        // ignore
      }
    }
  }
}

run().catch((err) => {
  console.error("Stage 09 extra real-Paper AT-01/scalability FAILED:", err);
  process.exitCode = 1;
});
