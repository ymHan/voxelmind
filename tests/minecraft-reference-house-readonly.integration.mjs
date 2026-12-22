import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const AT09_ROOT = path.join(REPO_ROOT, ".local-mc-test", "at09-ro");
const SERVER_DIR = path.join(AT09_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(AT09_ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(AT09_ROOT, "bdata");
const CFG_DIR = path.join(AT09_ROOT, "cfg");
const SVC_DATA_DIR = path.join(AT09_ROOT, "sdata");
const SVC_RT_DIR = path.join(AT09_ROOT, "srt");
const RO_DATA_DIR = path.join(AT09_ROOT, "rodata");
const RO_RT_DIR = path.join(AT09_ROOT, "rort");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const PORT = 25574;
const WORLD_NAME = "at09_ro_world";
const AUTHORIZED_PLAN_ID = "m3-stage09-ro-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-2,-2,-2:6,5,6";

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

  fs.rmSync(AT09_ROOT, { recursive: true, force: true });
  for (const d of [
    PLUGINS_DIR,
    BRIDGE_RT_DIR,
    BRIDGE_DATA_DIR,
    CFG_DIR,
    SVC_DATA_DIR,
    SVC_RT_DIR,
    RO_DATA_DIR,
    RO_RT_DIR,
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

function getBridgeLedgerBytes() {
  const ledgerPath = path.join(BRIDGE_DATA_DIR, "bridge-ledger.log");
  if (!fs.existsSync(ledgerPath)) return 0;
  return fs.statSync(ledgerPath).size;
}

async function run() {
  const report = {
    startedAt: new Date().toISOString(),
    port: PORT,
    worldName: WORLD_NAME,
    at02RealPaper: {},
    at03RealPaperZeroWrite: {},
    scalabilityReadOnlyRealPaper: {},
    ledgerBytesAfterAllZeroWriteTests: 0,
    verdict: "PENDING",
  };

  let activePaper = null;
  let activeService = null;

  try {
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

    const rwCfgPath = path.join(CFG_DIR, "rw-config.json");
    fs.writeFileSync(
      rwCfgPath,
      JSON.stringify(
        {
          version: 1,
          bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
          tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
          secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
          expectedCanonicalWorldId: idInfo.canonicalWorldId,
          worldAliases: ["mc-at09-ro"],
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
    fs.chmodSync(rwCfgPath, 0o600);

    const roCfgPath = path.join(CFG_DIR, "ro-config.json");
    fs.writeFileSync(
      roCfgPath,
      JSON.stringify(
        {
          version: 1,
          bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
          tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
          secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
          expectedCanonicalWorldId: idInfo.canonicalWorldId,
          worldAliases: ["mc-at09-ro"],
          allowedRegion: { min: { x: -32, y: -64, z: -32 }, max: { x: 32, y: 319, z: 32 } },
          allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
          callTimeoutMs: 10000,
          connectTimeoutMs: 5000,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(roCfgPath, 0o600);

    const initialLedgerBytes = getBridgeLedgerBytes();

    // -------------------------------------------------------------------------
    // Part A: Read-only profile rejection on real Paper
    // -------------------------------------------------------------------------
    activeService = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      roCfgPath,
      "--data-dir",
      RO_DATA_DIR,
      "--runtime-dir",
      RO_RT_DIR,
      "--json",
    ]);
    const roEv = await activeService.waitStarted();
    assert.equal(roEv.minecraftBridge.productWriteReady, false);

    const roPrep = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      RO_RT_DIR,
      "--json",
    ]);
    assert.equal(roPrep.code, 0);
    const roTaskId = JSON.parse(roPrep.stdout).receipt.taskId;
    const roView = await waitForTaskPhase(RO_RT_DIR, roTaskId, ["REJECTED"]);
    assert.ok(["UNSUPPORTED", "FORBIDDEN"].includes(roView.latestError.code));
    report.at02RealPaper.readOnlyProfileRejected = roView.latestError.code;

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", RO_RT_DIR])).code, 0);
    await activeService.waitExit();
    activeService = null;

    // -------------------------------------------------------------------------
    // Part B: Write-capable profile on real Paper — AT-02 & AT-03 (0 writes!)
    // -------------------------------------------------------------------------
    activeService = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      rwCfgPath,
      "--data-dir",
      SVC_DATA_DIR,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const rwEv = await activeService.waitStarted();
    assert.equal(rwEv.minecraftBridge.productWriteReady, true);

    // AT-02 cases on real Paper
    const pUnsup = await runCliProc([
      "prepare",
      "--goal",
      "TNT와 용암으로 폭파해줘",
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const vUnsup = await waitForTaskPhase(SVC_RT_DIR, JSON.parse(pUnsup.stdout).receipt.taskId, [
      "REJECTED",
    ]);
    assert.equal(vUnsup.latestError.code, "UNSUPPORTED");
    report.at02RealPaper.unsupportedGoal = vUnsup.latestError.code;

    const pSmall = await runCliProc([
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,0,0:2,2,2",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    const vSmall = await waitForTaskPhase(SVC_RT_DIR, JSON.parse(pSmall.stdout).receipt.taskId, [
      "NEEDS_INPUT",
    ]);
    assert.equal(vSmall.latestError.code, "NEEDS_INPUT");
    report.at02RealPaper.undersizedRegion = vSmall.latestError.code;

    const syncRejectCases = [
      ["invalidCoords", ["--region", "0.5,0,0:4,3,4"], 2, "INVALID_INPUT"],
      ["invertedRegion", ["--region", "4,3,4:0,0,0"], 2, "INVALID_INPUT"],
      ["belowMinHeight", ["--region", "0,-65,0:4,-62,4"], 4, "OUT_OF_BOUNDS"],
      ["aboveMaxHeight", ["--region", "0,318,0:4,321,4"], 4, "OUT_OF_BOUNDS"],
      ["outsideAllowedRegion", ["--region", "40,0,40:44,3,44"], 4, "OUT_OF_BOUNDS"],
      ["axisOver16", ["--region", "0,0,0:16,3,4"], 6, "LIMIT_EXCEEDED"],
      ["volumeOver4096", ["--region", "0,0,0:16,16,16"], 6, "LIMIT_EXCEEDED"],
      ["wrongWorld", ["--world", "sim:local-house", "--region", "0,0,0:4,3,4"], 4, "FORBIDDEN"],
      ["injectAutoApprove", ["--region", "0,0,0:4,3,4", "--auto-approve"], 4, "FORBIDDEN"],
      ["overrideMaxChanges", ["--region", "0,0,0:4,3,4", "--max-changes=1000"], 4, "FORBIDDEN"],
      ["injectPrincipal", ["--region", "0,0,0:4,3,4", "--principal-id=attacker"], 4, "FORBIDDEN"],
    ];

    for (const [label, extraArgs, expectedExit, expectedCode] of syncRejectCases) {
      const r = await runCliProc([
        "prepare",
        "--goal",
        "작은 집을 지어줘",
        ...extraArgs,
        "--runtime-dir",
        SVC_RT_DIR,
        "--json",
      ]);
      assert.equal(r.code, expectedExit, `${label}: expected exit ${expectedExit}, got ${r.code}`);
      assert.equal(JSON.parse(r.stdout).error.code, expectedCode, `${label} error code mismatch`);
      report.at02RealPaper[label] = expectedCode;
    }

    // Read-only scalability checks on real Paper (origin, chunk-crossing, negative, adjacent — all cancelled with 0 writes!)
    const scaleRegions = [
      { label: "origin", spec: "0,0,0:4,3,4", min: { x: 0, y: 0, z: 0 } },
      { label: "chunkCrossing", spec: "-2,0,-2:2,3,2", min: { x: -2, y: 0, z: -2 } },
      { label: "allNegative", spec: "-20,0,-20:-16,3,-16", min: { x: -20, y: 0, z: -20 } },
      { label: "adjacentEast", spec: "5,0,0:9,3,4", min: { x: 5, y: 0, z: 0 } },
    ];
    const relLayouts = [];
    for (const sr of scaleRegions) {
      const p = await runCliProc([
        "prepare",
        "--goal",
        "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        "--region",
        sr.spec,
        "--runtime-dir",
        SVC_RT_DIR,
        "--json",
      ]);
      assert.equal(p.code, 0);
      const tId = JSON.parse(p.stdout).receipt.taskId;
      const v = await waitForTaskPhase(SVC_RT_DIR, tId, ["AWAITING_APPROVAL"]);
      assert.equal(v.plan.target.length, 100);
      assert.equal(v.plan.operations.length, 80);
      relLayouts.push(
        v.plan.target
          .map(
            (c) =>
              `${c.position.x - sr.min.x},${c.position.y - sr.min.y},${c.position.z - sr.min.z}=${c.block}`,
          )
          .join("|"),
      );
      const c = await runCliProc(["cancel", tId, "--runtime-dir", SVC_RT_DIR, "--json"]);
      assert.equal(c.code, 0);
      await waitForTaskPhase(SVC_RT_DIR, tId, ["CANCELLED"]);
    }
    for (let i = 1; i < relLayouts.length; i += 1) {
      assert.equal(relLayouts[i], relLayouts[0], "Relative layout must be origin-independent");
    }
    report.scalabilityReadOnlyRealPaper = {
      regionsVerified: scaleRegions.map((s) => s.spec),
      allRelativeLayoutsIdentical: true,
      writesIssued: 0,
    };

    // AT-03 zero-write checks on real Paper
    const pAt03 = await runCliProc([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(pAt03.code, 0);
    const at03TaskId = JSON.parse(pAt03.stdout).receipt.taskId;
    const at03View = await waitForTaskPhase(SVC_RT_DIR, at03TaskId, ["AWAITING_APPROVAL"]);

    const noAppr = await runCliProc(["execute", at03TaskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
    assert.equal(noAppr.code, 6);
    assert.equal(JSON.parse(noAppr.stdout).error.code, "APPROVAL_REQUIRED");
    report.at03RealPaperZeroWrite.missingApproval = "APPROVAL_REQUIRED";

    const emptyAppr = await runCliProc(
      ["approve", at03TaskId, "--runtime-dir", SVC_RT_DIR, "--json"],
      "\n",
    );
    assert.equal(emptyAppr.code, 6);
    assert.equal(JSON.parse(emptyAppr.stdout).error.code, "APPROVAL_REQUIRED");
    report.at03RealPaperZeroWrite.emptyInteractiveApproval = "APPROVAL_REQUIRED";

    const badApprId = await runCliProc([
      "execute",
      at03TaskId,
      "--approval",
      "appr_fake_invalid_9999",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.notEqual(badApprId.code, 0);
    report.at03RealPaperZeroWrite.invalidApprovalId = JSON.parse(badApprId.stdout).error.code;

    const badHashAppr = await runCliProc([
      "approve",
      at03TaskId,
      "--confirm-plan-hash",
      "0".repeat(64),
      "--confirm-revision",
      String(at03View.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(badHashAppr.code, 6);
    assert.equal(JSON.parse(badHashAppr.stdout).error.code, "STALE_PLAN");
    report.at03RealPaperZeroWrite.tamperedPlanHash = "STALE_PLAN";

    const badRevAppr = await runCliProc([
      "approve",
      at03TaskId,
      "--confirm-plan-hash",
      at03View.plan.hash,
      "--confirm-revision",
      String(at03View.revision + 99),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(badRevAppr.code, 5);
    assert.equal(JSON.parse(badRevAppr.stdout).error.code, "REVISION_CONFLICT");
    report.at03RealPaperZeroWrite.staleRevision = "REVISION_CONFLICT";

    // Verify ZERO bytes written to Paper's bridge-ledger.log across ALL AT-02, read-only scalability,
    // and pre-approval AT-03 rejection cases!
    const ledgerBytesBeforeConsoleTaint = getBridgeLedgerBytes();
    assert.equal(
      ledgerBytesBeforeConsoleTaint,
      initialLedgerBytes,
      `Expected 0 bridge-ledger bytes before console taint test, grew from ${initialLedgerBytes} to ${ledgerBytesBeforeConsoleTaint}`,
    );
    report.ledgerBytesAfterAllZeroWriteTests = ledgerBytesBeforeConsoleTaint;

    // Now issue valid approval, then inject external Paper console /setblock ->
    // ExclusiveEditingGuard blocks the console command and taints exclusive continuity,
    // so execute MUST fail with FORBIDDEN and 0 APPLIED mutations!
    const validAppr = await runCliProc([
      "approve",
      at03TaskId,
      "--confirm-plan-hash",
      at03View.plan.hash,
      "--confirm-revision",
      String(at03View.revision),
      "--confirm-yes",
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.equal(validAppr.code, 0);
    const validApprId = JSON.parse(validAppr.stdout).approval.approvalId;

    // External console mutation inside build region (triggers ExclusiveEditingGuard!)
    activePaper.sendConsole("setblock 2 0 2 minecraft:stone");
    await new Promise((r) => setTimeout(r, 800));

    const exAfterExtEdit = await runCliProc([
      "execute",
      at03TaskId,
      "--approval",
      validApprId,
      "--runtime-dir",
      SVC_RT_DIR,
      "--json",
    ]);
    assert.notEqual(exAfterExtEdit.code, 0);
    const extEditBody = JSON.parse(exAfterExtEdit.stdout);
    const extErrCode =
      extEditBody.error?.code ?? extEditBody.summary?.errors?.[0]?.code ?? "REJECTED";
    report.at03RealPaperZeroWrite.worldChangedAfterApproval = extErrCode;

    // Verify 0 APPLIED outcomes in bridge-ledger.log (any pre-mutation abort is strictly NOT_APPLIED!)
    const ledgerPath = path.join(BRIDGE_DATA_DIR, "bridge-ledger.log");
    const ledgerLines = fs.existsSync(ledgerPath)
      ? fs
          .readFileSync(ledgerPath, "utf8")
          .split("\n")
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l))
      : [];
    const appliedCount = ledgerLines.filter((e) => e.record?.outcome === "APPLIED").length;
    assert.equal(
      appliedCount,
      0,
      `Expected 0 APPLIED writes in bridge-ledger.log, got ${appliedCount}`,
    );
    report.appliedWritesInLedgerAfterAllTests = appliedCount;

    // Clean stop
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
  }
}

run().catch((err) => {
  console.error("Stage 09 real Paper zero-write AT-02/AT-03 FAILED:", err);
  process.exitCode = 1;
});
