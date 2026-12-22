import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const FINAL12_ROOT = path.join(REPO_ROOT, ".local-mc-test", "final-12");
const SERVER_DIR = path.join(FINAL12_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(FINAL12_ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(FINAL12_ROOT, "bdata");
const CFG_DIR = path.join(FINAL12_ROOT, "cfg");
const SVC_DATA_DIR = path.join(FINAL12_ROOT, "sdata");
const SVC_RT_DIR = path.join(FINAL12_ROOT, "srt");
const STATE_PATH = path.join(FINAL12_ROOT, "demo-state.json");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");

const PORT = 25595;
const WORLD_NAME = "final12_demo_world";
const WORLD_ALIAS = "mc-final12";
const AUTHORIZED_PLAN_ID = "m3-stage12-final-cli-demo";
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-2,-2,-2:6,5,6";
const BUILD_REGION = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } };
const COMPARE_REGION = { min: { x: -2, y: -2, z: -2 }, max: { x: 6, y: 5, z: 6 } };
const BUILD_GOAL = "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.";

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
      "motd=VoxelMind M3-12 Final CLI Integrated Demo Server",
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
  };
}

function runCliProc(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envExtra },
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

function startCliService(configPath) {
  const child = spawn(
    process.execPath,
    [
      CLI_DIST,
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      configPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c.toString("utf8");
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code: code ?? -1, signal, stdout, stderr }));
  });

  return {
    child,
    async waitReady(timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(
            `CLI service exited prematurely (code=${child.exitCode}): ${stderr || stdout}`,
          );
        }
        const st = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"]);
        if (st.code === 0) {
          return JSON.parse(st.stdout);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Timed out waiting for CLI service ready. stderr=${stderr}`);
    },
    async stopClean() {
      if (child.exitCode === null && child.signalCode === null) {
        const stopRes = await runCliProc([
          "service",
          "stop",
          "--runtime-dir",
          SVC_RT_DIR,
          "--json",
        ]);
        assert.equal(stopRes.code, 0, `service stop failed: ${stopRes.stderr || stopRes.stdout}`);
      }
      const res = await exitPromise;
      assert.equal(res.code, 0, `CLI service exit code expected 0, got ${res.code}`);
      return res;
    },
  };
}

function countBlocks(cells) {
  const map = {};
  for (const c of cells) {
    map[c.block] = (map[c.block] ?? 0) + 1;
  }
  return map;
}

function expectedHouseBlock(x, y, z) {
  if (y === 0) return "minecraft:stone";
  if (y === 3) return "minecraft:oak_planks";
  const isPerim = x === 0 || x === 4 || z === 0 || z === 4;
  if (!isPerim) return "minecraft:air";
  if (x === 2 && z === 0) return "minecraft:air";
  return "minecraft:oak_planks";
}

function renderLayerAscii(cells, region) {
  const byKey = new Map();
  for (const c of cells) {
    byKey.set(`${c.position.x},${c.position.y},${c.position.z}`, c.block);
  }
  const sym = (b) => {
    if (b === "minecraft:stone") return "S";
    if (b === "minecraft:oak_planks") return "W";
    if (b === "minecraft:air") return ".";
    return "?";
  };
  const layers = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    const rows = [];
    for (let z = region.min.z; z <= region.max.z; z += 1) {
      let row = "";
      for (let x = region.min.x; x <= region.max.x; x += 1) {
        row += sym(byKey.get(`${x},${y},${z}`) ?? "minecraft:air");
        if (x < region.max.x) row += " ";
      }
      rows.push(`z=${z}: ${row}`);
    }
    layers.push({ y, rows });
  }
  return layers;
}

async function observeIndependent(canonicalWorldId, region) {
  const roRes = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: canonicalWorldId,
  });
  assert.equal(roRes.ok, true, "MinecraftWorldAdapter.create failed");
  const ro = roRes.value;
  try {
    const conn = await ro.connect();
    assert.equal(conn.ok, true, "MinecraftWorldAdapter.connect failed");
    const obs = await ro.readWithEvidence(canonicalWorldId, region, new AbortController().signal);
    assert.equal(obs.ok, true, "MinecraftWorldAdapter.readWithEvidence failed");
    return obs.value;
  } finally {
    ro.close();
  }
}

function verifyOuterUnchanged(preCompareCells, postCompareCells) {
  const preMap = new Map(
    preCompareCells.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c.block]),
  );
  let outerChecked = 0;
  let outerChanged = 0;
  for (const c of postCompareCells) {
    const inBuild =
      c.position.x >= 0 &&
      c.position.x <= 4 &&
      c.position.y >= 0 &&
      c.position.y <= 3 &&
      c.position.z >= 0 &&
      c.position.z <= 4;
    if (!inBuild) {
      outerChecked += 1;
      if (preMap.get(`${c.position.x},${c.position.y},${c.position.z}`) !== c.block) {
        outerChanged += 1;
      }
    }
  }
  assert.equal(outerChecked, 548);
  assert.equal(outerChanged, 0, `Unexpected out-of-region mutations: ${outerChanged}`);
  return { outerChecked, outerChanged };
}

function getLedgerBytes() {
  const bridgeLedgerPath = path.join(BRIDGE_DATA_DIR, "bridge-ledger.log");
  const ownershipLedgerPath = path.join(BRIDGE_DATA_DIR, "ownership-ledger.log");
  return {
    bridgeLedgerBytes: fs.existsSync(bridgeLedgerPath) ? fs.statSync(bridgeLedgerPath).size : 0,
    ownershipLedgerBytes: fs.existsSync(ownershipLedgerPath)
      ? fs.statSync(ownershipLedgerPath).size
      : 0,
  };
}

async function waitForPrepared(taskId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const getRes = await runCliProc(["get", taskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(getRes.code, 0, `get failed: ${getRes.stderr || getRes.stdout}`);
    const view = JSON.parse(getRes.stdout).taskView;
    if (!["PREPARING", "OBSERVING", "PLANNING", "VALIDATING"].includes(view.phase)) {
      return view;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for task ${taskId} to finish PREPARING`);
}

async function modePrepareBuild() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Missing plugin JAR: ${PLUGIN_JAR_SRC}`);
  assert.ok(fs.existsSync(CLI_DIST), `Missing built CLI: ${CLI_DIST}`);
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(paperJar) && fs.existsSync(eulaSrc));
  assert.ok(/^eula=true\b/m.test(fs.readFileSync(eulaSrc, "utf8")));

  const writeApprovalToken = crypto.randomBytes(32).toString("hex");
  fs.rmSync(FINAL12_ROOT, { recursive: true, force: true });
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

  // 1. Bootstrap Superflat world & pre-generate chunks (0 writes to build area)
  let paper = startPaper();
  await paper.waitReady();
  paper.sendConsole("forceload add -32 -32 32 32");
  await new Promise((r) => setTimeout(r, 1500));
  paper.sendConsole("save-all flush");
  await paper.waitForLog(/Saved the game/, 15_000);
  paper.sendConsole("forceload remove all");
  paper.sendConsole("save-all flush");
  await new Promise((r) => setTimeout(r, 600));
  await paper.stopClean();

  // 2. Start Paper in bridge-v1 mode & configure CLI minecraft profile
  writePluginConfig("bridge-v1", writeApprovalToken);
  paper = startPaper();
  let svc = null;
  try {
    await paper.waitReady();
    const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));

    const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
    fs.writeFileSync(writeTokenPath, `${writeApprovalToken}\n`, { mode: 0o600 });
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
          worldAliases: [WORLD_ALIAS],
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

    // 3. Start real CLI LocalTaskService (--profile minecraft)
    svc = startCliService(mcConfigPath);
    const statusPayload = await svc.waitReady();
    const status = statusPayload.status;
    assert.equal(status.profile, "minecraft");
    assert.equal(status.llmMode, "simulation");
    assert.equal(status.minecraftBridge.canonicalWorldId, idInfo.canonicalWorldId);
    assert.equal(status.minecraftBridge.exclusiveEditingStatus, "INTACT");
    assert.equal(status.minecraftBridge.ledgersHealthy, true);
    assert.equal(status.minecraftBridge.productWriteReady, true);

    // 4. Independent initial world observation (100 cells + 648 compare cells, 0 writes)
    const preBuildObs = await observeIndependent(idInfo.canonicalWorldId, BUILD_REGION);
    const preCompareObs = await observeIndependent(idInfo.canonicalWorldId, COMPARE_REGION);
    assert.equal(preBuildObs.snapshot.cells.length, 100);
    assert.equal(countBlocks(preBuildObs.snapshot.cells)["minecraft:air"], 100);

    // 5. Real CLI `prepare`
    const tPrepStart = performance.now();
    const prepRes = await runCliProc([
      "prepare",
      "--goal",
      BUILD_GOAL,
      "--world",
      WORLD_ALIAS,
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const prepMs = +(performance.now() - tPrepStart).toFixed(2);
    assert.equal(prepRes.code, 0, `prepare failed: ${prepRes.stderr || prepRes.stdout}`);
    const prepJson = JSON.parse(prepRes.stdout);
    const buildTaskId = prepJson.receipt.taskId;

    // 6. Real CLI `get` to wait for AWAITING_APPROVAL, inspect stored plan & verify 0 writes
    const view = await waitForPrepared(buildTaskId, 15_000);
    assert.equal(view.phase, "AWAITING_APPROVAL", `Unexpected phase: ${view.phase}`);
    assert.equal(view.plan.target.length, 100);
    assert.equal(view.plan.operations.length, 80);

    const ledgers = getLedgerBytes();
    assert.equal(ledgers.bridgeLedgerBytes, 0, "Zero writes MUST occur before user approval");
    assert.equal(ledgers.ownershipLedgerBytes, 0, "Zero ownership records before user approval");

    const state = {
      createdAt: new Date().toISOString(),
      port: PORT,
      worldName: WORLD_NAME,
      worldAlias: WORLD_ALIAS,
      configPath: mcConfigPath,
      identity: idInfo,
      serviceStatus: {
        profile: status.profile,
        llmMode: status.llmMode,
        exclusiveEditingStatus: status.minecraftBridge.exclusiveEditingStatus,
        ledgersHealthy: status.minecraftBridge.ledgersHealthy,
        productWriteReady: status.minecraftBridge.productWriteReady,
      },
      preBuildObservation: {
        snapshotHash: preBuildObs.snapshot.hash,
        observationId: preBuildObs.observationId,
        causalSeq: preBuildObs.causalSeq,
        blockCounts: countBlocks(preBuildObs.snapshot.cells),
      },
      preCompareCells: preCompareObs.snapshot.cells,
      buildPlan: {
        taskId: view.taskId,
        phase: view.phase,
        revision: view.revision,
        planHash: view.plan.hash,
        policyVersion: view.plan.policyVersion,
        worldId: view.plan.worldId,
        region: view.plan.region,
        targetCells: view.plan.target.length,
        plannedOperations: view.plan.operations.length,
        targetBlockCounts: countBlocks(view.plan.target),
        prepareCliMs: prepMs,
        bridgeLedgerBytesBeforeApproval: ledgers.bridgeLedgerBytes,
      },
    };
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

    console.log(
      JSON.stringify(
        {
          mode: "prepare-build",
          status: "AWAITING_USER_BUILD_APPROVAL",
          identity: idInfo,
          serviceStatus: state.serviceStatus,
          preBuildObservation: state.preBuildObservation,
          buildPlan: state.buildPlan,
          layersPlanned: renderLayerAscii(view.plan.target, view.plan.region),
        },
        null,
        2,
      ),
    );
  } finally {
    if (svc) await svc.stopClean();
    await paper.stopClean();
  }
}

async function modeRunBuildAndPrepareRecovery() {
  assert.ok(fs.existsSync(STATE_PATH), `Missing state file: ${STATE_PATH}`);
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  const { configPath, identity, buildPlan } = state;

  let paper = startPaper();
  let svc = null;

  try {
    await paper.waitReady();
    svc = startCliService(configPath);
    await svc.waitReady();

    // Verify stored plan is still AWAITING_APPROVAL with exact approved planHash/revision
    const preGetRes = await runCliProc([
      "get",
      buildPlan.taskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(preGetRes.code, 0, preGetRes.stderr || preGetRes.stdout);
    const preView = JSON.parse(preGetRes.stdout).taskView;
    assert.equal(
      preView.phase,
      "AWAITING_APPROVAL",
      `Expected AWAITING_APPROVAL (got ${preView.phase}). If expired, re-prepare and re-approve.`,
    );
    assert.equal(preView.plan.hash, buildPlan.planHash);
    assert.equal(preView.revision, buildPlan.revision);

    // 9. Real CLI `approve` (explicit user BUILD approval received!)
    const tApprStart = performance.now();
    const apprRes = await runCliProc([
      "approve",
      buildPlan.taskId,
      "--confirm-plan-hash",
      buildPlan.planHash,
      "--confirm-revision",
      String(buildPlan.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const approveCliMs = +(performance.now() - tApprStart).toFixed(2);
    assert.equal(apprRes.code, 0, `approve failed: ${apprRes.stderr || apprRes.stdout}`);
    const approvalId = JSON.parse(apprRes.stdout).approval.approvalId;
    assert.ok(approvalId && typeof approvalId === "string");

    // 10. Real CLI `execute`
    const tExecStart = performance.now();
    const execRes = await runCliProc([
      "execute",
      buildPlan.taskId,
      "--approval",
      approvalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const executeCliMs = +(performance.now() - tExecStart).toFixed(2);
    assert.equal(execRes.code, 0, `execute failed: ${execRes.stderr || execRes.stdout}`);

    // 11. Real CLI `get`
    const getAfterRes = await runCliProc([
      "get",
      buildPlan.taskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(getAfterRes.code, 0, getAfterRes.stderr || getAfterRes.stdout);
    const viewAfter = JSON.parse(getAfterRes.stdout).taskView;
    assert.equal(viewAfter.phase, "COMPLETED");
    assert.equal(viewAfter.result.confirmedApplied.length, 80);
    assert.equal(viewAfter.result.targetMismatches.length, 0);
    assert.equal(viewAfter.result.targetUnverified.length, 0);
    assert.equal(viewAfter.result.unknown.length, 0);

    // 12. Independent post-build observation (100 cells + outer 548 cells)
    const postBuildObs = await observeIndependent(identity.canonicalWorldId, BUILD_REGION);
    const postCompareObs = await observeIndependent(identity.canonicalWorldId, COMPARE_REGION);
    let matched100 = 0;
    for (const c of postBuildObs.snapshot.cells) {
      if (c.block === expectedHouseBlock(c.position.x, c.position.y, c.position.z)) {
        matched100 += 1;
      }
    }
    assert.equal(matched100, 100, `Expected 100/100 target match, got ${matched100}`);
    const outerAfterBuild = verifyOuterUnchanged(
      state.preCompareCells,
      postCompareObs.snapshot.cells,
    );
    const ledgersAfterBuild = getLedgerBytes();

    const buildReport = {
      taskId: viewAfter.taskId,
      executionId: viewAfter.executionId,
      phase: viewAfter.phase,
      approveCliMs,
      executeCliMs,
      confirmedApplied: viewAfter.result.confirmedApplied.length,
      targetMismatches: viewAfter.result.targetMismatches.length,
      targetUnverified: viewAfter.result.targetUnverified.length,
      unknown: viewAfter.result.unknown.length,
      independentObservation: {
        matchedCells: matched100,
        blockCounts: countBlocks(postBuildObs.snapshot.cells),
        snapshotHash: postBuildObs.snapshot.hash,
        observationId: postBuildObs.observationId,
        causalSeq: postBuildObs.causalSeq,
      },
      outerCheck: outerAfterBuild,
      ledgersAfterBuild,
    };

    // 13. Clean restart of BOTH CLI service and Paper server
    await svc.stopClean();
    svc = null;
    await paper.stopClean();
    paper = null;

    const tRestartStart = performance.now();
    paper = startPaper();
    await paper.waitReady();
    svc = startCliService(configPath);
    const statusAfterRestart = (await svc.waitReady()).status;
    const restartTotalMs = +(performance.now() - tRestartStart).toFixed(2);

    assert.equal(statusAfterRestart.minecraftBridge.canonicalWorldId, identity.canonicalWorldId);
    assert.equal(statusAfterRestart.minecraftBridge.exclusiveEditingStatus, "INTACT");
    assert.equal(statusAfterRestart.minecraftBridge.ledgersHealthy, true);
    assert.equal(statusAfterRestart.minecraftBridge.productWriteReady, true);

    const getRestartRes = await runCliProc([
      "get",
      buildPlan.taskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(getRestartRes.code, 0);
    const viewRestart = JSON.parse(getRestartRes.stdout).taskView;
    assert.equal(viewRestart.phase, "COMPLETED");
    assert.equal(viewRestart.executionId, buildReport.executionId);

    const restartObs = await observeIndependent(identity.canonicalWorldId, BUILD_REGION);
    assert.equal(
      restartObs.snapshot.hash,
      postBuildObs.snapshot.hash,
      "Post-restart snapshotHash must match post-build snapshotHash",
    );
    assert.ok(restartObs.causalSeq > postBuildObs.causalSeq);
    const ledgersAfterRestart = getLedgerBytes();
    assert.equal(ledgersAfterRestart.bridgeLedgerBytes, ledgersAfterBuild.bridgeLedgerBytes);

    const restartReport = {
      restartTotalMs,
      canonicalWorldIdPreserved: true,
      exclusiveEditingStatus: statusAfterRestart.minecraftBridge.exclusiveEditingStatus,
      ledgersHealthy: statusAfterRestart.minecraftBridge.ledgersHealthy,
      phasePreserved: viewRestart.phase,
      snapshotHashMatches: restartObs.snapshot.hash === postBuildObs.snapshot.hash,
      causalSeqBefore: postBuildObs.causalSeq,
      causalSeqAfter: restartObs.causalSeq,
      bridgeLedgerBytesUnchanged: true,
    };

    // 14. Real CLI `recover <buildTaskId>` (0 recovery writes until separate approval!)
    const tRecPrepStart = performance.now();
    const recRes = await runCliProc([
      "recover",
      buildPlan.taskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(recRes.code, 0, `recover failed: ${recRes.stderr || recRes.stdout}`);
    const recTaskId = JSON.parse(recRes.stdout).receipt.taskId;

    const recView = await waitForPrepared(recTaskId, 25_000);
    const recoverTotalPrepMs = +(performance.now() - tRecPrepStart).toFixed(2);
    assert.equal(recView.phase, "AWAITING_APPROVAL", `Unexpected recovery phase: ${recView.phase}`);
    assert.equal(recView.plan.kind, "RECOVERY");
    assert.equal(recView.plan.operations.length, 80);
    assert.equal(recView.recoveryExclusions?.length ?? 0, 0);

    const ledgersBeforeRecApproval = getLedgerBytes();
    assert.equal(
      ledgersBeforeRecApproval.bridgeLedgerBytes,
      ledgersAfterBuild.bridgeLedgerBytes,
      "Zero recovery writes MUST occur before explicit RECOVERY approval",
    );

    const recoveryPlanReport = {
      recoveryTaskId: recView.taskId,
      sourceTaskId: buildPlan.taskId,
      kind: recView.plan.kind,
      phase: recView.phase,
      revision: recView.revision,
      planHash: recView.plan.hash,
      plannedRecoveryOperations: recView.plan.operations.length,
      recoveryExclusions: recView.recoveryExclusions?.length ?? 0,
      firstOperationPosition: recView.plan.operations[0]?.position,
      lastOperationPosition: recView.plan.operations[recView.plan.operations.length - 1]?.position,
      recoverPrepCliMs: recoverTotalPrepMs,
      bridgeLedgerBytesUnchangedBeforeApproval: true,
    };

    state.buildReport = buildReport;
    state.restartReport = restartReport;
    state.recoveryPlan = recoveryPlanReport;
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

    console.log(
      JSON.stringify(
        {
          mode: "run-build-and-prepare-recovery",
          status: "AWAITING_USER_RECOVERY_APPROVAL",
          buildReport,
          restartReport,
          recoveryPlan: recoveryPlanReport,
        },
        null,
        2,
      ),
    );
  } finally {
    if (svc) await svc.stopClean();
    if (paper) await paper.stopClean();
  }
}

async function modeRunRecovery() {
  assert.ok(fs.existsSync(STATE_PATH), `Missing state file: ${STATE_PATH}`);
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  const { configPath, identity, buildPlan, recoveryPlan } = state;
  assert.ok(recoveryPlan, "recoveryPlan missing from state; run build step first");

  const paper = startPaper();
  let svc = null;
  try {
    await paper.waitReady();
    svc = startCliService(configPath);
    await svc.waitReady();

    // Verify recovery plan still AWAITING_APPROVAL with exact approved planHash/revision
    const preRecGet = await runCliProc([
      "get",
      recoveryPlan.recoveryTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(preRecGet.code, 0);
    const preRecView = JSON.parse(preRecGet.stdout).taskView;
    assert.equal(
      preRecView.phase,
      "AWAITING_APPROVAL",
      `Expected AWAITING_APPROVAL for recovery task (got ${preRecView.phase})`,
    );
    assert.equal(preRecView.plan.hash, recoveryPlan.planHash);
    assert.equal(preRecView.revision, recoveryPlan.revision);

    // 15. Real CLI `approve` for RECOVERY (separate explicit user approval received!)
    const tRecApprStart = performance.now();
    const recApprRes = await runCliProc([
      "approve",
      recoveryPlan.recoveryTaskId,
      "--confirm-plan-hash",
      recoveryPlan.planHash,
      "--confirm-revision",
      String(recoveryPlan.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const recApproveCliMs = +(performance.now() - tRecApprStart).toFixed(2);
    assert.equal(recApprRes.code, 0, `recovery approve failed: ${recApprRes.stderr}`);
    const recApprovalId = JSON.parse(recApprRes.stdout).approval.approvalId;

    // 16. Real CLI `execute` for RECOVERY
    const tRecExecStart = performance.now();
    const recExecRes = await runCliProc([
      "execute",
      recoveryPlan.recoveryTaskId,
      "--approval",
      recApprovalId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const recExecuteCliMs = +(performance.now() - tRecExecStart).toFixed(2);
    assert.equal(recExecRes.code, 0, `recovery execute failed: ${recExecRes.stderr}`);

    // 17. Verify recovery COMPLETED, 100% original air restored, outer 548 cells unchanged, original BUILD preserved
    const recAfterRes = await runCliProc([
      "get",
      recoveryPlan.recoveryTaskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(recAfterRes.code, 0);
    const recAfterView = JSON.parse(recAfterRes.stdout).taskView;
    assert.equal(recAfterView.phase, "COMPLETED");
    assert.equal(recAfterView.result.confirmedApplied.length, 80);
    assert.equal(recAfterView.result.targetMismatches.length, 0);
    assert.equal(recAfterView.result.targetUnverified.length, 0);
    assert.equal(recAfterView.result.unknown.length, 0);

    const origBuildRes = await runCliProc([
      "get",
      buildPlan.taskId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(origBuildRes.code, 0);
    const origBuildView = JSON.parse(origBuildRes.stdout).taskView;
    assert.equal(origBuildView.phase, "COMPLETED", "Original BUILD task result must be preserved");

    const postRecObs = await observeIndependent(identity.canonicalWorldId, BUILD_REGION);
    const postRecCompareObs = await observeIndependent(identity.canonicalWorldId, COMPARE_REGION);
    assert.equal(
      postRecObs.snapshot.hash,
      state.preBuildObservation.snapshotHash,
      "Post-recovery build region MUST match pre-build all-air snapshotHash!",
    );
    assert.equal(countBlocks(postRecObs.snapshot.cells)["minecraft:air"], 100);
    const outerAfterRec = verifyOuterUnchanged(
      state.preCompareCells,
      postRecCompareObs.snapshot.cells,
    );
    const ledgersAfterRec = getLedgerBytes();

    const recoveryReport = {
      recoveryTaskId: recAfterView.taskId,
      executionId: recAfterView.executionId,
      sourceTaskId: buildPlan.taskId,
      originalBuildPhasePreserved: origBuildView.phase,
      phase: recAfterView.phase,
      approveCliMs: recApproveCliMs,
      executeCliMs: recExecuteCliMs,
      confirmedApplied: recAfterView.result.confirmedApplied.length,
      targetMismatches: recAfterView.result.targetMismatches.length,
      targetUnverified: recAfterView.result.targetUnverified.length,
      unknown: recAfterView.result.unknown.length,
      restoredExactPreBuildHash:
        postRecObs.snapshot.hash === state.preBuildObservation.snapshotHash,
      blockCountsAfterRecovery: countBlocks(postRecObs.snapshot.cells),
      snapshotHashAfterRecovery: postRecObs.snapshot.hash,
      causalSeqAfterRecovery: postRecObs.causalSeq,
      outerCheck: outerAfterRec,
      ledgersAfterRecovery: ledgersAfterRec,
    };

    state.recoveryReport = recoveryReport;
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

    console.log(
      JSON.stringify(
        {
          mode: "run-recovery",
          status: "COMPLETED_AND_RESTORED",
          recoveryReport,
        },
        null,
        2,
      ),
    );
  } finally {
    if (svc) await svc.stopClean();
    await paper.stopClean();
  }
}

const modeIdx = process.argv.indexOf("--mode");
const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "";

if (mode === "prepare-build") {
  await modePrepareBuild();
} else if (mode === "run-build-and-prepare-recovery") {
  await modeRunBuildAndPrepareRecovery();
} else if (mode === "run-recovery") {
  await modeRunRecovery();
} else {
  console.error(
    "Usage: node tests/minecraft-final12-cli-demo.integration.mjs --mode <prepare-build|run-build-and-prepare-recovery|run-recovery>",
  );
  process.exitCode = 2;
}
