import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const ROOT = path.join(REPO_ROOT, ".local-mc-test", "fault-10", "normal-recovery");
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
const PORT = 25576;
const WORLD_NAME = "fault10_normal_world";
const AUTHORIZED_PLAN_ID = "m3-stage10-normal-recovery-plan";
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-2,-2,-2:6,5,6";
const BUILD_REGION = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } };
const COMPARE_REGION = { min: { x: -2, y: -2, z: -2 }, max: { x: 6, y: 5, z: 6 } };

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
    dimensionKey: "minecraft:overworld",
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

function writePluginConfig(mode, writeApprovalToken) {
  const cfgDir = path.join(PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${BRIDGE_RT_DIR}`);
    lines.push(`dataDir=${BRIDGE_DATA_DIR}`);
    lines.push(`worldName=${WORLD_NAME}`);
    lines.push(`authorizedPlanId=${AUTHORIZED_PLAN_ID}`);
    lines.push(`writeApprovalToken=${writeApprovalToken}`);
    lines.push(`allowedWriteBounds=${ALLOWED_WRITE_BOUNDS}`);
    lines.push(`checkpointRegion=${CHECKPOINT_REGION}`);
  }
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function startPaper() {
  const t0 = Date.now();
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
        readyRej(new Error(`Paper exited early (code=${code}, signal=${signal})`));
      }
      resolve({ code, signal, logs });
    });
  });
  const onChunk = (c) => {
    logs += c.toString("utf8");
    if (!settled && /Done \([^)]+\)! For help, type "help"/.test(logs)) {
      settled = true;
      readyRes(Date.now() - t0);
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
        return await readyPromise;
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
  const t0 = Date.now();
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
        readyRes({ event: JSON.parse(line), startMs: Date.now() - t0 });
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
      if (phases.includes(lastBody.taskView.phase)) return lastBody.taskView;
    }
    await new Promise((res) => setTimeout(res, 80));
  }
  throw new Error(
    `Timed out waiting for ${taskId} -> ${phases.join("|")}, last=${JSON.stringify(lastBody)}`,
  );
}

function countBlocks(cells) {
  const map = {};
  for (const c of cells) map[c.block] = (map[c.block] ?? 0) + 1;
  return map;
}

async function cmdSetupAndPrepare() {
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  const writeApprovalToken = crypto.randomBytes(32).toString("hex");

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
  writePluginConfig("bootstrap-only", writeApprovalToken);

  let paper = startPaper();
  await paper.waitReady();
  paper.sendConsole("forceload add -32 -32 32 32");
  await new Promise((r) => setTimeout(r, 1500));
  paper.sendConsole("save-all flush");
  await paper.waitForLog(/Saved the game/, 15_000);
  paper.sendConsole("forceload remove all");
  paper.sendConsole("save-all flush");
  await new Promise((r) => setTimeout(r, 500));
  await paper.stopClean();

  writePluginConfig("bridge-v1", writeApprovalToken);
  paper = startPaper();
  await paper.waitReady();
  const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));

  const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
  fs.writeFileSync(writeTokenPath, `${writeApprovalToken}\n`, { mode: 0o600 });
  fs.chmodSync(writeTokenPath, 0o600);
  const cfgPath = path.join(CFG_DIR, "minecraft-config.local.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        version: 1,
        bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
        tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
        secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
        expectedCanonicalWorldId: idInfo.canonicalWorldId,
        worldAliases: ["mc-fault10-normal"],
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

  // Capture pre-build baseline Snapshot (0 writes)
  const ro = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: idInfo.canonicalWorldId,
  }).value;
  assert.equal((await ro.connect()).ok, true);
  const preBuildObs = await ro.readWithEvidence(
    idInfo.canonicalWorldId,
    BUILD_REGION,
    new AbortController().signal,
  );
  const preCompareObs = await ro.readWithEvidence(
    idInfo.canonicalWorldId,
    COMPARE_REGION,
    new AbortController().signal,
  );
  ro.close();
  assert.equal(preBuildObs.ok && preCompareObs.ok, true);

  // Start VoxelMind service & prepare preview (0 writes)
  const svc = startCliServiceProc([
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
  const prep = await runCliProc([
    "prepare",
    "--goal",
    "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
    "--region",
    "0,0,0:4,3,4",
    "--request-id",
    "req-fault10-normal-preview",
    "--runtime-dir",
    SVC_RT_DIR,
    "--json",
  ]);
  assert.equal(prep.code, 0);
  const previewTaskId = JSON.parse(prep.stdout).receipt.taskId;
  const previewView = await waitForTaskPhase(SVC_RT_DIR, previewTaskId, ["AWAITING_APPROVAL"]);
  const ledgerBytes = fs.existsSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log"))
    ? fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size
    : 0;
  assert.equal(ledgerBytes, 0);

  // Cancel preview cleanly before stopping so world is ready for approved run
  await runCliProc(["cancel", previewTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
  await waitForTaskPhase(SVC_RT_DIR, previewTaskId, ["CANCELLED"]);
  await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR]);
  await svc.waitExit();
  await paper.stopClean();

  const meta = {
    worldName: WORLD_NAME,
    port: PORT,
    identity: idInfo,
    configPath: cfgPath,
    preBuildSnapshotHash: preBuildObs.value.snapshot.hash,
    preCompareSnapshotHash: preCompareObs.value.snapshot.hash,
    preBuildBlockCounts: countBlocks(preBuildObs.value.snapshot.cells),
    preCompareBlockCounts: countBlocks(preCompareObs.value.snapshot.cells),
    previewPlan: {
      taskId: previewView.taskId,
      planHash: previewView.plan.hash,
      targetCells: previewView.plan.target.length,
      plannedOperations: previewView.plan.operations.length,
      bridgeLedgerBytesBeforeApproval: ledgerBytes,
    },
  };
  fs.writeFileSync(path.join(ROOT, "meta.json"), JSON.stringify(meta, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(JSON.stringify(meta, null, 2));
}

async function cmdRunBuildAndRecovery() {
  const meta = JSON.parse(fs.readFileSync(path.join(ROOT, "meta.json"), "utf8"));
  const idInfo = meta.identity;
  const cfgPath = meta.configPath;
  let paper = null;
  let svc = null;

  try {
    paper = startPaper();
    const paperStart1Ms = await paper.waitReady();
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
    const svcStart1 = await svc.waitStarted();

    // 1. Approved 80-block BUILD
    const pBuild = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--request-id",
      "req-fault10-normal-build",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pBuild.code, 0);
    const buildTaskId = JSON.parse(pBuild.stdout).receipt.taskId;
    const buildView = await waitForTaskPhase(SVC_RT_DIR, buildTaskId, ["AWAITING_APPROVAL"]);
    assert.equal(buildView.plan.target.length, 100);
    assert.equal(buildView.plan.operations.length, 80);

    const aBuild = await runCliProc(
      ["approve", buildTaskId, "--runtime-dir", SVC_RT_DIR, "--json"],
      "yes\n",
    );
    assert.equal(aBuild.code, 0);
    const buildApprId = JSON.parse(aBuild.stdout).approval.approvalId;

    const tBuild0 = Date.now();
    const eBuild = await runCliProc([
      "execute",
      buildTaskId,
      "--approval",
      buildApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const buildExecMs = Date.now() - tBuild0;
    assert.equal(eBuild.code, 0, eBuild.stdout + eBuild.stderr);
    const buildSummary = JSON.parse(eBuild.stdout).summary;
    assert.equal(buildSummary.status, "COMPLETED");
    assert.equal(buildSummary.confirmedApplied.length, 80);
    assert.equal(buildSummary.targetMismatches.length, 0);

    // Confirm server ownership ledger has 80 GRANTED
    const ownLinesAfterBuild = fs
      .readFileSync(path.join(BRIDGE_DATA_DIR, "ownership-ledger.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const grantedAfterBuild = ownLinesAfterBuild.filter((l) => l.record?.kind === "GRANTED").length;
    assert.equal(grantedAfterBuild, 80);

    // 2. Prepare RECOVERY (must be 80 ops in STRICT REVERSE order, 0 exclusions, 0 writes before recovery approval!)
    const ledgerBytesBeforeRec = fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size;
    const pRec = await runCliProc([
      "recover",
      buildTaskId,
      "--request-id",
      "req-fault10-normal-recovery",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pRec.code, 0);
    const recTaskId = JSON.parse(pRec.stdout).receipt.taskId;
    assert.notEqual(recTaskId, buildTaskId);
    const recView = await waitForTaskPhase(SVC_RT_DIR, recTaskId, ["AWAITING_APPROVAL"]);
    assert.equal(recView.plan.kind, "RECOVERY");
    assert.equal(recView.plan.sourceTaskId, buildTaskId);
    assert.equal(recView.plan.operations.length, 80);
    assert.equal(recView.recoveryExcluded?.length ?? 0, 0);

    // Verify strict reverse order of original applied operationIds!
    const expectedReverseSourceOps = [...buildSummary.confirmedApplied].reverse();
    const actualRecSourceOps = recView.plan.operations.map((op) => op.sourceOperationId);
    assert.deepEqual(actualRecSourceOps, expectedReverseSourceOps);
    // Verify 0 writes before separate recovery approval
    assert.equal(
      fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size,
      ledgerBytesBeforeRec,
    );

    // Verify BUILD approvalId is REJECTED on RECOVERY!
    const badReuse = await runCliProc([
      "execute",
      recTaskId,
      "--approval",
      buildApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.notEqual(badReuse.code, 0);

    // 3. Issue SEPARATE recovery approval and execute 80-block reverse RECOVERY
    const aRec = await runCliProc(
      ["approve", recTaskId, "--runtime-dir", SVC_RT_DIR, "--json"],
      "yes\n",
    );
    assert.equal(aRec.code, 0);
    const recApprId = JSON.parse(aRec.stdout).approval.approvalId;

    const tRec0 = Date.now();
    const eRec = await runCliProc([
      "execute",
      recTaskId,
      "--approval",
      recApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const recExecMs = Date.now() - tRec0;
    assert.equal(eRec.code, 0, eRec.stdout + eRec.stderr);
    const recSummary = JSON.parse(eRec.stdout).summary;
    assert.equal(recSummary.status, "COMPLETED");
    assert.equal(recSummary.confirmedApplied.length, 80);
    assert.equal(recSummary.targetMismatches.length, 0);
    assert.equal(recSummary.recoveryExcluded.length, 0);

    // Idempotent duplicate recovery execute -> 0 extra writes
    const ledgerBytesAfterRec = fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size;
    const eRecDup = await runCliProc([
      "execute",
      recTaskId,
      "--approval",
      recApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(eRecDup.code, 0);
    assert.equal(
      fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size,
      ledgerBytesAfterRec,
    );

    // Independent world observation: MUST match pre-build baseline Snapshot (100% air + outer 548 unchanged)!
    const ro1 = MinecraftWorldAdapter.create({
      socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
      tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
      secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
      expectedCanonicalWorldId: idInfo.canonicalWorldId,
    }).value;
    assert.equal((await ro1.connect()).ok, true);
    const afterRecBuildObs = await ro1.readWithEvidence(
      idInfo.canonicalWorldId,
      BUILD_REGION,
      new AbortController().signal,
    );
    const afterRecCompareObs = await ro1.readWithEvidence(
      idInfo.canonicalWorldId,
      COMPARE_REGION,
      new AbortController().signal,
    );
    ro1.close();
    assert.equal(afterRecBuildObs.value.snapshot.hash, meta.preBuildSnapshotHash);
    assert.equal(afterRecCompareObs.value.snapshot.hash, meta.preCompareSnapshotHash);

    // Ownership ledger: all 80 consumed (INVALIDATED)!
    const ownLinesAfterRec = fs
      .readFileSync(path.join(BRIDGE_DATA_DIR, "ownership-ledger.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const invalidatedAfterRec = ownLinesAfterRec.filter(
      (l) => l.record?.kind === "INVALIDATED",
    ).length;
    assert.equal(invalidatedAfterRec, 80);

    // Second recover on already-recovered build -> REJECTED (RECOVERY_UNAVAILABLE), 0 writes!
    const pRec2 = await runCliProc([
      "recover",
      buildTaskId,
      "--request-id",
      "req-fault10-normal-recovery-2",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pRec2.code, 0);
    const rec2Id = JSON.parse(pRec2.stdout).receipt.taskId;
    const rec2View = await waitForTaskPhase(SVC_RT_DIR, rec2Id, ["REJECTED"]);
    assert.equal(rec2View.latestError.code, "RECOVERY_UNAVAILABLE");

    // 4. Clean restart of BOTH VoxelMind service and Paper -> verify post-restart persistence!
    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR])).code, 0);
    await svc.waitExit();
    svc = null;
    await paper.stopClean();
    paper = null;

    paper = startPaper();
    const paperRestartMs = await paper.waitReady();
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
    const svcRestart = await svc.waitStarted();

    const getBuildAfter = await runCliProc([
      "get",
      buildTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const getRecAfter = await runCliProc(["get", recTaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(JSON.parse(getBuildAfter.stdout).taskView.phase, "COMPLETED");
    assert.equal(JSON.parse(getRecAfter.stdout).taskView.phase, "COMPLETED");

    const ro2 = MinecraftWorldAdapter.create({
      socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
      tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
      secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
      expectedCanonicalWorldId: idInfo.canonicalWorldId,
    }).value;
    assert.equal((await ro2.connect()).ok, true);
    const postRestartObs = await ro2.readWithEvidence(
      idInfo.canonicalWorldId,
      BUILD_REGION,
      new AbortController().signal,
    );
    ro2.close();
    assert.equal(postRestartObs.value.snapshot.hash, meta.preBuildSnapshotHash);

    // Clean stop
    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", SVC_RT_DIR])).code, 0);
    await svc.waitExit();
    svc = null;
    await paper.stopClean();
    paper = null;

    console.log(
      JSON.stringify(
        {
          verdict: "PASS",
          worldName: WORLD_NAME,
          canonicalWorldId: idInfo.canonicalWorldId,
          buildTaskId,
          buildExecutionId: buildSummary.executionId,
          buildConfirmedApplied: buildSummary.confirmedApplied.length,
          buildExecMs,
          recoveryTaskId: recTaskId,
          recoveryExecutionId: recSummary.executionId,
          recoveryConfirmedApplied: recSummary.confirmedApplied.length,
          recoveryExecMs: recExecMs,
          strictReverseOrderVerified: true,
          buildApprovalRejectedOnRecovery: true,
          duplicateRecoveryExecuteZeroWrites: true,
          restoredMatchesPreBuildSnapshotHash: true,
          outer548CellsUnchanged: true,
          ownershipGranted80AndConsumed80: true,
          reRecoverRejectedRecoveryUnavailable: true,
          postRestartBuildAndRecoveryPreserved: true,
          postRestartAllAirPreserved: true,
          timingsMs: {
            paperStart1Ms,
            svcStart1Ms: svcStart1.startMs,
            buildExecMs,
            recExecMs,
            paperRestartMs,
            svcRestartMs: svcRestart.startMs,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    if (svc) await svc.killHard().catch(() => undefined);
    if (paper) await paper.killHard().catch(() => undefined);
  }
}

const modeIdx = process.argv.indexOf("--mode");
const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "setup-and-prepare";
if (mode === "setup-and-prepare") {
  await cmdSetupAndPrepare();
} else if (mode === "run-build-and-recovery") {
  await cmdRunBuildAndRecovery();
} else {
  console.error("Unknown --mode");
  process.exitCode = 2;
}
