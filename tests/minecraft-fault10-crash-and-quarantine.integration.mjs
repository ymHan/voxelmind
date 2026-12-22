import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const CRASH_WORKER = path.join(REPO_ROOT, "tests", "helpers", "minecraft-service-crash-worker.mjs");

function readWorldUidHex(worldDir) {
  const buf = fs.readFileSync(path.join(worldDir, "uid.dat"));
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function createEnv(subName, port, worldName) {
  const root = path.join(REPO_ROOT, ".local-mc-test", "fault-10", subName);
  return {
    root,
    port,
    worldName,
    serverDir: path.join(root, "server"),
    pluginsDir: path.join(root, "server", "plugins"),
    brt: path.join(root, "brt"),
    bdata: path.join(root, "bdata"),
    cfgDir: path.join(root, "cfg"),
    sdata: path.join(root, "sdata"),
    srt: path.join(root, "srt"),
    authorizedPlanId: `m3-stage10-${subName}-plan`,
    writeApprovalToken: crypto.randomBytes(32).toString("hex"),
  };
}

function writeServerProps(env) {
  fs.writeFileSync(
    path.join(env.serverDir, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${env.port}`,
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
      `level-name=${env.worldName}`,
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

function writePluginCfg(env, mode, faultPoint = undefined) {
  const d = path.join(env.pluginsDir, "VoxelMindBridge");
  fs.mkdirSync(d, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${env.brt}`);
    lines.push(`dataDir=${env.bdata}`);
    lines.push(`worldName=${env.worldName}`);
    lines.push(`authorizedPlanId=${env.authorizedPlanId}`);
    lines.push(`writeApprovalToken=${env.writeApprovalToken}`);
    lines.push("allowedWriteBounds=-32,-64,-32:32,319,32");
    lines.push("checkpointRegion=0,0,0:11,3,11");
    if (faultPoint) {
      lines.push("testFaultHookEnabled=true");
      lines.push(`testFaultHookPoint=${faultPoint}`);
    }
  }
  const p = path.join(d, "bridge-bootstrap.properties");
  fs.writeFileSync(p, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

function startPaper(env) {
  const t0 = Date.now();
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: env.serverDir,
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
      readyRes(Date.now() - t0);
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
    child,
    getLogs: () => logs,
    sendConsole: (cmd) => child.stdin.write(`${cmd}\n`),
    async waitForLog(pat, ms = 20_000) {
      const s = Date.now();
      while (Date.now() - s < ms) {
        if (pat.test(logs)) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Paper log timeout: ${pat}`);
    },
    async waitReady() {
      try {
        return await readyPromise;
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
        readyRej(new Error(`Svc exited early (${code}): ${stdout} ${stderr}`));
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
      readyRej(new Error("Svc start timeout"));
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
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return await exitPromise;
    },
  };
}

function startCrashWorker(cfgPath, dataDir, rtDir, killPoint) {
  const child = spawn(process.execPath, [CRASH_WORKER], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      VM_CRASH_CONFIG: cfgPath,
      VM_CRASH_DATA_DIR: dataDir,
      VM_CRASH_RUNTIME_DIR: rtDir,
      VM_CRASH_POINT: killPoint,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let startRes;
  let startRej;
  let startSettled = false;
  let barrierRes;
  let barrierSettled = false;
  const startPromise = new Promise((res, rej) => {
    startRes = res;
    startRej = rej;
  });
  const barrierPromise = new Promise((res) => {
    barrierRes = res;
  });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (!startSettled) {
        startSettled = true;
        startRej(new Error(`Crash worker exited early (${code}/${signal}): ${stdout} ${stderr}`));
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
  child.stdout.on("data", (c) => {
    stdout += c.toString("utf8");
    for (const line of stdout.split("\n")) {
      if (!startSettled && line.includes('"event":"SERVICE_STARTED"')) {
        startSettled = true;
        startRes(JSON.parse(line));
      }
      if (!barrierSettled && line.includes('"event":"BARRIER_REACHED"')) {
        barrierSettled = true;
        barrierRes(JSON.parse(line));
      }
    }
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  return {
    child,
    waitStarted: () => startPromise,
    waitBarrier: (ms = 15_000) =>
      Promise.race([
        barrierPromise,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`Barrier timeout: ${killPoint}`)), ms),
        ),
      ]),
    async killSigkill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return await exitPromise;
    },
  };
}

async function waitForTaskPhase(rt, taskId, phases, ms = 15_000) {
  const dl = Date.now() + ms;
  let last = null;
  while (Date.now() < dl) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", rt, "--json"]);
    if (r.code === 0) {
      last = JSON.parse(r.stdout);
      if (phases.includes(last.taskView.phase)) return last.taskView;
    }
    await new Promise((res) => setTimeout(res, 60));
  }
  throw new Error(`Timeout ${taskId} -> ${phases.join("|")}, last=${JSON.stringify(last)}`);
}

async function bootstrapEnv(env, customSocketPath = undefined) {
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  fs.rmSync(env.root, { recursive: true, force: true });
  for (const d of [env.pluginsDir, env.brt, env.bdata, env.cfgDir, env.sdata, env.srt]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  fs.copyFileSync(paperJar, path.join(env.serverDir, "paper-1.21.11-133.jar"));
  fs.copyFileSync(eulaSrc, path.join(env.serverDir, "eula.txt"));
  for (const d of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, d), path.join(env.serverDir, d));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(env.pluginsDir, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(path.join(env.serverDir, "whitelist.json"), "[]\n");
  writeServerProps(env);
  writePluginCfg(env, "bootstrap-only");

  let paper = startPaper(env);
  await paper.waitReady();
  paper.sendConsole("forceload add -32 -32 32 32");
  await new Promise((r) => setTimeout(r, 1500));
  paper.sendConsole("save-all flush");
  await paper.waitForLog(/Saved the game/, 15_000);
  paper.sendConsole("forceload remove all");
  paper.sendConsole("save-all flush");
  await new Promise((r) => setTimeout(r, 400));
  await paper.stopClean();

  writePluginCfg(env, "bridge-v1");
  paper = startPaper(env);
  await paper.waitReady();
  const idJson = JSON.parse(fs.readFileSync(path.join(env.bdata, "server-identity.json"), "utf8"));
  const worldUid = readWorldUidHex(path.join(env.serverDir, env.worldName));
  const canonicalWorldId = `mc-paper:${idJson.serverInstanceId}:${worldUid}:minecraft:overworld`;

  const writeTokenPath = path.join(env.cfgDir, "write-approval.token");
  fs.writeFileSync(writeTokenPath, `${env.writeApprovalToken}\n`, { mode: 0o600 });
  fs.chmodSync(writeTokenPath, 0o600);
  const cfgPath = path.join(env.cfgDir, "mc-config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        version: 1,
        bridgeSocketPath: customSocketPath ?? path.join(env.brt, "bridge.sock"),
        tokenFilePath: path.join(env.brt, "bridge.token"),
        secretFilePath: path.join(env.bdata, "bridge.secret"),
        expectedCanonicalWorldId: canonicalWorldId,
        worldAliases: [`mc-${env.worldName}`],
        allowedRegion: { min: { x: -32, y: -64, z: -32 }, max: { x: 32, y: 319, z: 32 } },
        allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
        callTimeoutMs: 10000,
        connectTimeoutMs: 5000,
        authorizedPlanId: env.authorizedPlanId,
        writeApprovalTokenFilePath: writeTokenPath,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  fs.chmodSync(cfgPath, 0o600);
  return { paper, canonicalWorldId, cfgPath };
}

function readBridgeLedgerSummary(env) {
  const p = path.join(env.bdata, "bridge-ledger.log");
  if (!fs.existsSync(p)) return { totalLines: 0, appliedOps: 0, inProgressOnly: 0, bytes: 0 };
  const lines = fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
  const states = new Map();
  for (const e of lines) {
    states.set(e.record.operationId, { kind: e.record.kind, outcome: e.record.outcome });
  }
  let appliedOps = 0;
  let inProgressOnly = 0;
  for (const v of states.values()) {
    if (v.kind === "COMMITTED" && v.outcome === "APPLIED") appliedOps += 1;
    if (v.kind === "IN_PROGRESS") inProgressOnly += 1;
  }
  return { totalLines: lines.length, appliedOps, inProgressOnly, bytes: fs.statSync(p).size };
}

async function readRegionSolidCount(env, canonicalWorldId, region) {
  const ro = MinecraftWorldAdapter.create({
    socketPath: path.join(env.brt, "bridge.sock"),
    tokenFilePath: path.join(env.brt, "bridge.token"),
    secretFilePath: path.join(env.bdata, "bridge.secret"),
    expectedCanonicalWorldId: canonicalWorldId,
  }).value;
  assert.equal((await ro.connect()).ok, true);
  const obs = await ro.readWithEvidence(canonicalWorldId, region, new AbortController().signal);
  ro.close();
  assert.equal(obs.ok, true);
  return obs.value.snapshot.cells.filter((c) => c.block !== "minecraft:air").length;
}

async function runPart1LocalServiceSigkillMatrix() {
  const env = createEnv("service-crash", 25579, "fault10_svccrash_world");
  const results = [];
  let paper = null;
  let activeWorker = null;
  let activeSvc = null;
  try {
    const boot = await bootstrapEnv(env);
    paper = boot.paper;

    const points = [
      { point: "AFTER_START_EXECUTION", region: "0,0,0:1,0,0", expectQuarantine: false },
      { point: "AFTER_WRITE_INTENT_PERSIST", region: "2,0,0:3,0,0", expectQuarantine: true },
      { point: "BEFORE_DISPATCH_SEND", region: "4,0,0:5,0,0", expectQuarantine: true },
      { point: "AFTER_SEND_BEFORE_REPLY", region: "6,0,0:7,0,0", expectQuarantine: true },
      { point: "AFTER_APPLY_BEFORE_RESULT", region: "8,0,0:9,0,0", expectQuarantine: true },
      { point: "AFTER_WRITE_RESULT_PERSIST", region: "0,0,2:1,0,2", expectQuarantine: false },
      { point: "AT_EVALUATION_START", region: "2,0,2:3,0,2", expectQuarantine: false },
      { point: "BEFORE_SUMMARY_COMMIT", region: "4,0,2:5,0,2", expectQuarantine: false },
    ];

    for (const tc of points) {
      const worker = startCrashWorker(boot.cfgPath, env.sdata, env.srt, tc.point);
      activeWorker = worker;
      await worker.waitStarted();

      const p = await runCliProc([
        "prepare",
        "--goal",
        "돌 표식 블록",
        "--region",
        tc.region,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      assert.equal(p.code, 0, `${tc.point} prepare failed: ${p.stdout}`);
      const taskId = JSON.parse(p.stdout).receipt.taskId;
      const view = await waitForTaskPhase(env.srt, taskId, ["AWAITING_APPROVAL"]);
      const a = await runCliProc([
        "approve",
        taskId,
        "--confirm-plan-hash",
        view.plan.hash,
        "--confirm-revision",
        String(view.revision),
        "--confirm-yes",
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      const apprId = JSON.parse(a.stdout).approval.approvalId;

      const execP = runCliProc([
        "execute",
        taskId,
        "--approval",
        apprId,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      const barrier = await worker.waitBarrier();
      const ledgerBeforeKill = readBridgeLedgerSummary(env);
      const killExit = await worker.killSigkill();
      activeWorker = null;
      assert.equal(killExit.signal, "SIGKILL");
      await execP; // client disconnects cleanly on SIGKILL

      // Restart REAL CLI service against STILL-RUNNING Paper server!
      const tRestart0 = Date.now();
      const svc = startCliServiceProc([
        "service",
        "start",
        "--profile",
        "minecraft",
        "--config",
        boot.cfgPath,
        "--data-dir",
        env.sdata,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      activeSvc = svc;
      const svcStarted = await svc.waitStarted();
      const restartMs = Date.now() - tRestart0;

      const getAfter = JSON.parse(
        (await runCliProc(["get", taskId, "--runtime-dir", env.srt, "--json"])).stdout,
      ).taskView;
      assert.equal(getAfter.phase, "INTERRUPTED");
      const gateAfter = getAfter.worldGate.status;
      assert.equal(
        gateAfter,
        tc.expectQuarantine ? "QUARANTINED" : "AVAILABLE",
        `${tc.point}: expected gate ${tc.expectQuarantine ? "QUARANTINED" : "AVAILABLE"}, got ${gateAfter}`,
      );

      // Verify 0 automatic re-issues on restart!
      const ledgerAfterRestart = readBridgeLedgerSummary(env);
      assert.equal(ledgerAfterRestart.appliedOps, ledgerBeforeKill.appliedOps);

      // Reconcile resolves any quarantine via REAL Paper world.resolveWrite + post-closure observation!
      const tRec0 = Date.now();
      const recRes = await runCliProc(["reconcile", taskId, "--runtime-dir", env.srt, "--json"]);
      const recMs = Date.now() - tRec0;
      assert.equal(recRes.code, 0, recRes.stdout + recRes.stderr);
      const recJson = JSON.parse(recRes.stdout);
      assert.equal(recJson.taskView.phase, "INTERRUPTED"); // Original INTERRUPTED preserved!
      assert.equal(recJson.result.worldGate.status, "AVAILABLE");
      if (tc.expectQuarantine) {
        assert.equal(recJson.result.quarantineReleased, true);
      }

      assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env.srt])).code, 0);
      await svc.waitExit();
      activeSvc = null;

      results.push({
        point: tc.point,
        taskId,
        barrierReached: barrier.point,
        signal: killExit.signal,
        phaseAfterRestart: getAfter.phase,
        gateAfterRestart: gateAfter,
        quarantineReleasedByReconcile: recJson.result.quarantineReleased,
        autoReissueCount: 0,
        serviceRestartMs: restartMs,
        svcStartMs: svcStarted.startMs,
        reconcileMs: recMs,
        verdict: "PASS",
      });
    }

    await paper.stopClean();
    paper = null;
    return results;
  } finally {
    if (activeWorker) await activeWorker.killSigkill().catch(() => undefined);
    if (activeSvc) await activeSvc.killHard().catch(() => undefined);
    if (paper) await paper.killHard().catch(() => undefined);
  }
}

async function runPart2PaperJvmSigkillMatrix() {
  const points = [
    { sub: "paper-crash-intent", port: 25580, hook: "AFTER_INTENT_PERSIST", recoveryMode: false },
    { sub: "paper-crash-mutate", port: 25584, hook: "AFTER_BLOCK_MUTATION", recoveryMode: false },
    { sub: "paper-crash-resp", port: 25585, hook: "BEFORE_RESPONSE_SEND", recoveryMode: false },
    { sub: "paper-crash-rec", port: 25586, hook: "AFTER_RECOVERY_MUTATION", recoveryMode: true },
  ];
  const results = [];

  for (const tc of points) {
    const env = createEnv(tc.sub, tc.port, `${tc.sub.replace(/-/g, "_")}_w`);
    let paper = null;
    let svc = null;
    try {
      const boot = await bootstrapEnv(env);
      // Clean stop once so we can arm the server-config-only TestFaultHook for the target phase
      await boot.paper.stopClean();

      if (!tc.recoveryMode) {
        writePluginCfg(env, "bridge-v1", tc.hook);
      } else {
        writePluginCfg(env, "bridge-v1");
      }
      paper = startPaper(env);
      await paper.waitReady();

      svc = startCliServiceProc([
        "service",
        "start",
        "--profile",
        "minecraft",
        "--config",
        boot.cfgPath,
        "--data-dir",
        env.sdata,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      await svc.waitStarted();

      let targetTaskId;
      let targetApprId;

      if (!tc.recoveryMode) {
        const p = await runCliProc([
          "prepare",
          "--goal",
          "돌 표식 블록",
          "--region",
          "0,0,0:1,0,0",
          "--runtime-dir",
          env.srt,
          "--json",
        ]);
        targetTaskId = JSON.parse(p.stdout).receipt.taskId;
        const v = await waitForTaskPhase(env.srt, targetTaskId, ["AWAITING_APPROVAL"]);
        const a = await runCliProc([
          "approve",
          targetTaskId,
          "--confirm-plan-hash",
          v.plan.hash,
          "--confirm-revision",
          String(v.revision),
          "--confirm-yes",
          "--runtime-dir",
          env.srt,
          "--json",
        ]);
        targetApprId = JSON.parse(a.stdout).approval.approvalId;
      } else {
        // First cleanly build 2 blocks, stop Paper cleanly, arm AFTER_RECOVERY_MUTATION, restart Paper, then recover!
        const p = await runCliProc([
          "prepare",
          "--goal",
          "돌 표식 블록",
          "--region",
          "0,0,0:1,0,0",
          "--runtime-dir",
          env.srt,
          "--json",
        ]);
        const bId = JSON.parse(p.stdout).receipt.taskId;
        const bv = await waitForTaskPhase(env.srt, bId, ["AWAITING_APPROVAL"]);
        const ba = await runCliProc([
          "approve",
          bId,
          "--confirm-plan-hash",
          bv.plan.hash,
          "--confirm-revision",
          String(bv.revision),
          "--confirm-yes",
          "--runtime-dir",
          env.srt,
          "--json",
        ]);
        assert.equal(
          (
            await runCliProc([
              "execute",
              bId,
              "--approval",
              JSON.parse(ba.stdout).approval.approvalId,
              "--runtime-dir",
              env.srt,
              "--json",
            ])
          ).code,
          0,
        );
        await paper.stopClean();
        writePluginCfg(env, "bridge-v1", tc.hook);
        paper = startPaper(env);
        await paper.waitReady();

        const pr = await runCliProc(["recover", bId, "--runtime-dir", env.srt, "--json"]);
        targetTaskId = JSON.parse(pr.stdout).receipt.taskId;
        const rv = await waitForTaskPhase(env.srt, targetTaskId, ["AWAITING_APPROVAL"]);
        const ra = await runCliProc([
          "approve",
          targetTaskId,
          "--confirm-plan-hash",
          rv.plan.hash,
          "--confirm-revision",
          String(rv.revision),
          "--confirm-yes",
          "--runtime-dir",
          env.srt,
          "--json",
        ]);
        targetApprId = JSON.parse(ra.stdout).approval.approvalId;
      }

      const tokenBefore = fs.readFileSync(path.join(env.brt, "bridge.token"), "utf8").trim();
      const execP = runCliProc([
        "execute",
        targetTaskId,
        "--approval",
        targetApprId,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);

      await paper.waitForLog(new RegExp(`TEST_FAULT_HOOK_REACHED point=${tc.hook}`), 20_000);
      const killExit = await paper.killHard();
      assert.equal(killExit.signal, "SIGKILL");
      paper = null;

      const execRes = await execP;
      const execBody = JSON.parse(execRes.stdout);
      const summary = execBody.summary ?? execBody.taskView?.result;
      assert.ok(summary.unknown.length >= 1, `${tc.hook}: expected >=1 UNKNOWN`);
      assert.notEqual(summary.status, "COMPLETED");

      // While Paper is down, local service stays up and reports BRIDGE_DISCONNECTED & productWriteReady=false!
      const stDown = JSON.parse(
        (await runCliProc(["service", "status", "--runtime-dir", env.srt, "--json"])).stdout,
      ).status;
      assert.equal(stDown.minecraftBridge.connected, false);
      assert.equal(stDown.minecraftBridge.productWriteReady, false);
      assert.equal(stDown.worlds[0].gate.status, "QUARANTINED");

      // Disarm fault hook and restart Paper -> bridge.token rotates, exclusiveEditingStatus=BROKEN!
      writePluginCfg(env, "bridge-v1");
      paper = startPaper(env);
      const paperRestartMs = await paper.waitReady();
      const tokenAfter = fs.readFileSync(path.join(env.brt, "bridge.token"), "utf8").trim();
      assert.notEqual(tokenAfter, tokenBefore);

      // Local service runs reconcile -> auto-reconnects with rotated token, resolves via real Paper world.resolveWrite!
      const tRec0 = Date.now();
      const recRes = await runCliProc([
        "reconcile",
        targetTaskId,
        "--runtime-dir",
        env.srt,
        "--json",
      ]);
      const recMs = Date.now() - tRec0;
      assert.equal(recRes.code, 0, recRes.stdout + recRes.stderr);
      const recJson = JSON.parse(recRes.stdout);
      assert.equal(recJson.result.quarantineReleased, true);
      assert.equal(recJson.result.worldGate.status, "AVAILABLE");
      assert.notEqual(recJson.taskView.phase, "COMPLETED");

      // CRITICAL: Even AFTER quarantine is released, productWriteReady MUST remain false because Paper crashed (BROKEN)!
      const stAfter = JSON.parse(
        (await runCliProc(["service", "status", "--runtime-dir", env.srt, "--json"])).stdout,
      ).status;
      assert.equal(stAfter.minecraftBridge.connected, true);
      assert.equal(stAfter.minecraftBridge.exclusiveEditingStatus, "BROKEN");
      assert.equal(stAfter.minecraftBridge.productWriteReady, false);

      const solidsOnDisk = await readRegionSolidCount(env, boot.canonicalWorldId, {
        min: { x: 0, y: 0, z: 0 },
        max: { x: 1, y: 0, z: 0 },
      });
      const resolvedOutcomes = recJson.result.reconciliation.writes.map((w) => ({
        processing: w.processing,
        outcome: w.outcome,
      }));

      assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env.srt])).code, 0);
      await svc.waitExit();
      svc = null;
      await paper.stopClean();
      paper = null;

      results.push({
        hook: tc.hook,
        planKind: tc.recoveryMode ? "RECOVERY" : "BUILD",
        taskId: targetTaskId,
        signal: killExit.signal,
        unknownCount: summary.unknown.length,
        tokenRotated: tokenAfter !== tokenBefore,
        resolvedWrites: resolvedOutcomes,
        solidsAfterRestartMca: solidsOnDisk,
        quarantineReleased: recJson.result.quarantineReleased,
        exclusiveStatusAfterCrash: stAfter.minecraftBridge.exclusiveEditingStatus,
        productWriteReadyAfterRelease: stAfter.minecraftBridge.productWriteReady,
        paperRestartMs,
        reconcileMs: recMs,
        autoReissueCount: 0,
        verdict: "PASS",
      });
    } finally {
      if (svc) await svc.killHard().catch(() => undefined);
      if (paper) await paper.killHard().catch(() => undefined);
    }
  }
  return results;
}

async function runPart3DualCrash() {
  const env = createEnv("dual-crash", 25581, "fault10_dual_world");
  let paper = null;
  let svc = null;
  try {
    const boot = await bootstrapEnv(env);
    await boot.paper.stopClean();

    // Arm BEFORE_RESPONSE_SEND on Paper with REAL production CLI service ->
    // Paper persists durable COMMITTED and pauses before sending reply, while local service
    // awaits the reply right between SEND_INVOKED and WRITE_RESULT -> simultaneous OS SIGKILL to BOTH!
    writePluginCfg(env, "bridge-v1", "BEFORE_RESPONSE_SEND");
    paper = startPaper(env);
    await paper.waitReady();

    svc = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot.cfgPath,
      "--data-dir",
      env.sdata,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    await svc.waitStarted();

    const p = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:1,0,0",
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    const taskId = JSON.parse(p.stdout).receipt.taskId;
    const v = await waitForTaskPhase(env.srt, taskId, ["AWAITING_APPROVAL"]);
    const a = await runCliProc([
      "approve",
      taskId,
      "--confirm-plan-hash",
      v.plan.hash,
      "--confirm-revision",
      String(v.revision),
      "--confirm-yes",
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    const execP = runCliProc([
      "execute",
      taskId,
      "--approval",
      JSON.parse(a.stdout).approval.approvalId,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);

    await paper.waitForLog(/TEST_FAULT_HOOK_REACHED point=BEFORE_RESPONSE_SEND/, 20_000);
    // Kill Paper AND Local Service simultaneously with REAL OS SIGKILL!
    const [pKill, sKill] = await Promise.all([paper.killHard(), svc.killHard()]);
    paper = null;
    svc = null;
    await execP;

    // Restart order check 1: Try starting VoxelMind service BEFORE Paper -> MUST fail closed WORLD_UNAVAILABLE (0 fallback!)
    const failStart = await runCliProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot.cfgPath,
      "--data-dir",
      env.sdata,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    assert.equal(failStart.code, 3);
    assert.equal(JSON.parse(failStart.stdout).error.code, "WORLD_UNAVAILABLE");

    // Restart order check 2: Start Paper first (disarmed), then start VoxelMind service!
    writePluginCfg(env, "bridge-v1");
    paper = startPaper(env);
    await paper.waitReady();
    svc = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot.cfgPath,
      "--data-dir",
      env.sdata,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    await svc.waitStarted();

    const viewAfter = JSON.parse(
      (await runCliProc(["get", taskId, "--runtime-dir", env.srt, "--json"])).stdout,
    ).taskView;
    assert.equal(viewAfter.phase, "INTERRUPTED");
    assert.equal(viewAfter.worldGate.status, "QUARANTINED");

    // Reconcile resolves COMMITTED(APPLIED) from Paper ledger & releases local quarantine,
    // while productWriteReady stays false (BROKEN) and original INTERRUPTED stays INTERRUPTED!
    const recRes = await runCliProc(["reconcile", taskId, "--runtime-dir", env.srt, "--json"]);
    assert.equal(recRes.code, 0, recRes.stdout + recRes.stderr);
    const recJson = JSON.parse(recRes.stdout);
    assert.equal(recJson.result.quarantineReleased, true);
    assert.equal(recJson.taskView.phase, "INTERRUPTED");

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env.srt])).code, 0);
    await svc.waitExit();
    svc = null;
    await paper.stopClean();
    paper = null;

    return {
      caseName: "DUAL_SIGKILL_BETWEEN_SERVER_COMMIT_AND_LOCAL_RESULT",
      taskId,
      paperSignal: pKill.signal,
      serviceSignal: sKill.signal,
      serviceFirstWithoutPaperRejected: "WORLD_UNAVAILABLE",
      phaseAfterRestart: viewAfter.phase,
      gateAfterRestart: viewAfter.worldGate.status,
      reconcileWrites: recJson.result.reconciliation.writes.map((w) => ({
        processing: w.processing,
        outcome: w.outcome,
      })),
      quarantineReleased: recJson.result.quarantineReleased,
      originalInterruptedPreserved: recJson.taskView.phase === "INTERRUPTED",
      verdict: "PASS",
    };
  } finally {
    if (svc) await svc.killHard().catch(() => undefined);
    if (paper) await paper.killHard().catch(() => undefined);
  }
}

async function runPart4At10ProxyDelayedFrameAndQuarantine() {
  const env = createEnv("quarantine", 25582, "fault10_quar_world");
  const proxySockPath = path.join(env.brt, "proxy.sock");
  let paper = null;
  let svc = null;
  let proxyServer = null;

  try {
    const boot = await bootstrapEnv(env, proxySockPath);
    paper = boot.paper;
    const realSockPath = path.join(env.brt, "bridge.sock");

    // Local test-only UDS proxy between MinecraftWorldAdapter and real Paper bridge.sock:
    // - Captures op #2's applyBlock request frame (stale session copy)
    // - Drops op #2's applyBlock response AFTER Paper commits it -> triggers genuine UNKNOWN!
    let applyCount = 0;
    let capturedStaleApplyLine = null;
    let dropResponseForReqId = null;

    proxyServer = net.createServer((clientSock) => {
      const upstream = net.createConnection(realSockPath);
      let cBuf = "";
      let uBuf = "";
      clientSock.on("data", (chunk) => {
        cBuf += chunk.toString("utf8");
        let idx;
        while ((idx = cBuf.indexOf("\n")) !== -1) {
          const line = cBuf.slice(0, idx);
          cBuf = cBuf.slice(idx + 1);
          if (line.trim().length > 0) {
            const msg = JSON.parse(line);
            if (msg.method === "world.applyBlock") {
              applyCount += 1;
              if (applyCount === 2) {
                capturedStaleApplyLine = line;
                dropResponseForReqId = msg.requestId;
              }
            }
            if (!upstream.destroyed) upstream.write(line + "\n");
          }
        }
      });
      upstream.on("data", (chunk) => {
        uBuf += chunk.toString("utf8");
        let idx;
        while ((idx = uBuf.indexOf("\n")) !== -1) {
          const line = uBuf.slice(0, idx);
          uBuf = uBuf.slice(idx + 1);
          if (line.trim().length > 0) {
            const msg = JSON.parse(line);
            if (dropResponseForReqId && msg.requestId === dropResponseForReqId) {
              dropResponseForReqId = null;
              // Destroy client socket right after Paper applied & responded -> response loss UNKNOWN!
              clientSock.destroy();
              upstream.destroy();
              return;
            }
            if (!clientSock.destroyed) clientSock.write(line + "\n");
          }
        }
      });
      clientSock.on("close", () => upstream.destroy());
      upstream.on("close", () => clientSock.destroy());
      upstream.on("error", () => clientSock.destroy());
      clientSock.on("error", () => upstream.destroy());
    });
    await new Promise((res, rej) => {
      proxyServer.once("error", rej);
      proxyServer.listen(proxySockPath, () => {
        fs.chmodSync(proxySockPath, 0o600);
        res();
      });
    });

    svc = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot.cfgPath,
      "--data-dir",
      env.sdata,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    await svc.waitStarted();

    const p = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:1,0,0",
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    const taskId = JSON.parse(p.stdout).receipt.taskId;
    const v = await waitForTaskPhase(env.srt, taskId, ["AWAITING_APPROVAL"]);
    const a = await runCliProc([
      "approve",
      taskId,
      "--confirm-plan-hash",
      v.plan.hash,
      "--confirm-revision",
      String(v.revision),
      "--confirm-yes",
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    const ex = await runCliProc([
      "execute",
      taskId,
      "--approval",
      JSON.parse(a.stdout).approval.approvalId,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    assert.equal(ex.code, 8); // WORLD_QUARANTINED!
    assert.ok(capturedStaleApplyLine, "Expected captured stale apply frame");

    // Verify QUARANTINED blocks Zone B BUILD & RECOVERY
    const zoneBBlocked = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,0,10:11,0,10",
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    assert.equal(zoneBBlocked.code, 8);
    const recBlocked = await runCliProc(["recover", taskId, "--runtime-dir", env.srt, "--json"]);
    assert.equal(recBlocked.code, 8);

    // Restart local service -> QUARANTINED persists!
    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env.srt])).code, 0);
    await svc.waitExit();
    svc = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot.cfgPath,
      "--data-dir",
      env.sdata,
      "--runtime-dir",
      env.srt,
      "--json",
    ]);
    await svc.waitStarted();

    const stQuar = JSON.parse(
      (await runCliProc(["service", "status", "--runtime-dir", env.srt, "--json"])).stdout,
    ).status;
    assert.equal(stQuar.worlds[0].gate.status, "QUARANTINED");
    assert.equal(stQuar.minecraftBridge.productWriteReady, false);

    // Reconcile -> Paper runs world.resolveWrite(fencePriorSessions=true) -> CLOSED(APPLIED) + post-closure mcobs-v2 -> atomic release!
    const tRec0 = Date.now();
    const rec = await runCliProc(["reconcile", taskId, "--runtime-dir", env.srt, "--json"]);
    const recMs = Date.now() - tRec0;
    assert.equal(rec.code, 0, rec.stdout + rec.stderr);
    const recJson = JSON.parse(rec.stdout);
    assert.equal(recJson.result.quarantineReleased, true);
    assert.equal(recJson.result.worldGate.status, "AVAILABLE");
    assert.equal(recJson.taskView.phase, "PARTIAL"); // Original PARTIAL preserved!

    // Replay captured stale-session frame directly against real Paper -> MUST be rejected (FORBIDDEN, 0 mutations)!
    const staleMsg = JSON.parse(capturedStaleApplyLine);
    // Authenticate a fresh socket, then send the captured old-sessionEpoch frame with a brand-new unseen opId at (5,0,5)
    const token = fs.readFileSync(path.join(env.brt, "bridge.token"), "utf8").trim();
    const replayReply = await new Promise((resolve, reject) => {
      const s = net.createConnection(realSockPath);
      let buf = "";
      let step = 0;
      s.on("error", reject);
      s.on("data", (c) => {
        buf += c.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const resp = JSON.parse(line);
          if (step === 0) {
            step = 1;
            const forged = {
              protocolVersion: "mc-bridge-v1",
              requestId: "stale-replay-1",
              method: "world.applyBlock",
              payload: {
                ...staleMsg.payload,
                operationId: "op-delayed-stale-epoch-attack",
                position: { x: 5, y: 0, z: 5 },
              },
            };
            s.write(JSON.stringify(forged) + "\n");
          } else {
            s.destroy();
            resolve(resp);
          }
        }
      });
      s.once("connect", () => {
        s.write(
          JSON.stringify({
            protocolVersion: "mc-bridge-v1",
            requestId: "hs-replay",
            method: "bridge.handshake",
            payload: {
              token,
              clientSessionId: "stale-replay-client",
              expectedCanonicalWorldId: boot.canonicalWorldId,
            },
          }) + "\n",
        );
      });
    });
    assert.equal(replayReply.ok, false);
    assert.equal(replayReply.error.code, "FORBIDDEN");
    const delayedBlock = await readRegionSolidCount(env, boot.canonicalWorldId, {
      min: { x: 5, y: 0, z: 5 },
      max: { x: 5, y: 0, z: 5 },
    });
    assert.equal(delayedBlock, 0);

    // Since Paper was intact (only network dropped), productWriteReady returns to true after release and Zone B can now prepare!
    const stReady = JSON.parse(
      (await runCliProc(["service", "status", "--runtime-dir", env.srt, "--json"])).stdout,
    ).status;
    assert.equal(stReady.minecraftBridge.productWriteReady, true);

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env.srt])).code, 0);
    await svc.waitExit();
    svc = null;
    await paper.stopClean();
    paper = null;

    return {
      taskId,
      responseDroppedAfterPaperCommit: true,
      unknownTriggeredQuarantine: true,
      zoneBAndRecoveryBlockedWhileQuarantined: true,
      quarantinePersistedAcrossServiceRestart: true,
      reconcileReleasedAtomically: recJson.result.quarantineReleased,
      originalPartialPreserved: recJson.taskView.phase === "PARTIAL",
      staleSessionEpochReplayErrorCode: replayReply.error.code,
      delayedMutationCount: delayedBlock,
      productWriteReadyRestoredWhenIntact: stReady.minecraftBridge.productWriteReady,
      reconcileMs: recMs,
      verdict: "PASS",
    };
  } finally {
    if (proxyServer) await new Promise((r) => proxyServer.close(() => r()));
    if (svc) await svc.killHard().catch(() => undefined);
    if (paper) await paper.killHard().catch(() => undefined);
  }
}

async function main() {
  const partIdx = process.argv.indexOf("--part");
  const partArg = partIdx >= 0 ? process.argv[partIdx + 1] : "all";
  const parts = new Set(partArg === "all" ? ["1", "2", "3", "4"] : partArg.split(","));
  const report = {
    startedAt: new Date().toISOString(),
    selectedParts: [...parts],
    part1LocalServiceSigkill: [],
    part2PaperJvmSigkill: [],
    part3DualProcessCrash: {},
    part4At10ProxyDelayedFrameAndQuarantine: {},
    verdict: "PENDING",
  };
  if (parts.has("1")) {
    report.part1LocalServiceSigkill = await runPart1LocalServiceSigkillMatrix();
  }
  if (parts.has("2")) {
    report.part2PaperJvmSigkill = await runPart2PaperJvmSigkillMatrix();
  }
  if (parts.has("3")) {
    report.part3DualProcessCrash = await runPart3DualCrash();
  }
  if (parts.has("4")) {
    report.part4At10ProxyDelayedFrameAndQuarantine =
      await runPart4At10ProxyDelayedFrameAndQuarantine();
  }
  report.finishedAt = new Date().toISOString();
  report.verdict = "PASS";
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("Stage 10 real Paper crash & quarantine matrix FAILED:", err);
  process.exit(1);
});
