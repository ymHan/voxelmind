import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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

function writePluginCfg(env, mode) {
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
  }
  const p = path.join(d, "bridge-bootstrap.properties");
  fs.writeFileSync(p, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

function startPaper(env) {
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
      readyRes();
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyRej(new Error("Paper timeout"));
    }
  }, 60_000);
  return {
    sendConsole: (cmd) => child.stdin.write(`${cmd}\n`),
    async waitForLog(pat, ms = 15_000) {
      const s = Date.now();
      while (Date.now() - s < ms) {
        if (pat.test(logs)) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Paper log timeout: ${pat}`);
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
        readyRej(new Error(`Svc exited early: ${stdout} ${stderr}`));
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
      readyRej(new Error("Svc start timeout"));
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

async function waitForTaskPhase(rt, taskId, phases, ms = 15_000) {
  const dl = Date.now() + ms;
  let last = null;
  while (Date.now() < dl) {
    const r = await runCliProc(["get", taskId, "--runtime-dir", rt, "--json"]);
    if (r.code === 0) {
      last = JSON.parse(r.stdout);
      if (phases.includes(last.taskView.phase)) return last.taskView;
    }
    await new Promise((res) => setTimeout(res, 70));
  }
  throw new Error(`Timeout ${taskId} -> ${phases.join("|")}, last=${JSON.stringify(last)}`);
}

async function bootstrapEnv(env) {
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
        bridgeSocketPath: path.join(env.brt, "bridge.sock"),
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

async function readBlock(env, canonicalWorldId, x, y, z) {
  const ro = MinecraftWorldAdapter.create({
    socketPath: path.join(env.brt, "bridge.sock"),
    tokenFilePath: path.join(env.brt, "bridge.token"),
    secretFilePath: path.join(env.bdata, "bridge.secret"),
    expectedCanonicalWorldId: canonicalWorldId,
  }).value;
  assert.equal((await ro.connect()).ok, true);
  const obs = await ro.readWithEvidence(
    canonicalWorldId,
    { min: { x, y, z }, max: { x, y, z } },
    new AbortController().signal,
  );
  ro.close();
  assert.equal(obs.ok, true);
  return obs.value.snapshot.cells[0].block;
}

async function run() {
  const report = {
    startedAt: new Date().toISOString(),
    zoneABIndependentRecovery: {},
    sameBlockIdExternalEditRealPaper: {},
    uncleanCrashOwnershipInvalidationRealPaper: {},
    verdict: "PENDING",
  };

  // =========================================================================
  // Part A & B: Zone A/B independent recovery + Same-BlockId external edit
  // =========================================================================
  const env1 = createEnv("ownership-conflict", 25578, "fault10_at05_world");
  let paper1 = null;
  let svc1 = null;
  try {
    const boot1 = await bootstrapEnv(env1);
    paper1 = boot1.paper;
    svc1 = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot1.cfgPath,
      "--data-dir",
      env1.sdata,
      "--runtime-dir",
      env1.srt,
      "--json",
    ]);
    await svc1.waitStarted();

    // Build Zone A (0,0,0)..(1,0,0) and Zone B (10,0,10)..(11,0,10)
    const buildMarker = async (region) => {
      const p = await runCliProc([
        "prepare",
        "--goal",
        "돌 표식 블록",
        "--region",
        region,
        "--runtime-dir",
        env1.srt,
        "--json",
      ]);
      const tId = JSON.parse(p.stdout).receipt.taskId;
      const v = await waitForTaskPhase(env1.srt, tId, ["AWAITING_APPROVAL"]);
      const a = await runCliProc([
        "approve",
        tId,
        "--confirm-plan-hash",
        v.plan.hash,
        "--confirm-revision",
        String(v.revision),
        "--confirm-yes",
        "--runtime-dir",
        env1.srt,
        "--json",
      ]);
      const e = await runCliProc([
        "execute",
        tId,
        "--approval",
        JSON.parse(a.stdout).approval.approvalId,
        "--runtime-dir",
        env1.srt,
        "--json",
      ]);
      assert.equal(e.code, 0, e.stdout + e.stderr);
      return tId;
    };

    const taskA = await buildMarker("0,0,0:1,0,0");
    const taskB = await buildMarker("10,0,10:11,0,10");

    // Recover Zone A -> Zone B blocks & ownership MUST remain untouched!
    const pRecA = await runCliProc(["recover", taskA, "--runtime-dir", env1.srt, "--json"]);
    const recAId = JSON.parse(pRecA.stdout).receipt.taskId;
    const recAView = await waitForTaskPhase(env1.srt, recAId, ["AWAITING_APPROVAL"]);
    const aRecA = await runCliProc([
      "approve",
      recAId,
      "--confirm-plan-hash",
      recAView.plan.hash,
      "--confirm-revision",
      String(recAView.revision),
      "--confirm-yes",
      "--runtime-dir",
      env1.srt,
      "--json",
    ]);
    const eRecA = await runCliProc([
      "execute",
      recAId,
      "--approval",
      JSON.parse(aRecA.stdout).approval.approvalId,
      "--runtime-dir",
      env1.srt,
      "--json",
    ]);
    assert.equal(eRecA.code, 0);
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 0, 0, 0), "minecraft:air");
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 1, 0, 0), "minecraft:air");
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 10, 0, 10), "minecraft:stone");
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 11, 0, 10), "minecraft:oak_planks");

    // Re-recovering already-consumed Zone A -> RECOVERY_UNAVAILABLE (0 removals)
    const pRecADup = await runCliProc(["recover", taskA, "--runtime-dir", env1.srt, "--json"]);
    const recADupView = await waitForTaskPhase(
      env1.srt,
      JSON.parse(pRecADup.stdout).receipt.taskId,
      ["REJECTED"],
    );
    assert.equal(recADupView.latestError.code, "RECOVERY_UNAVAILABLE");

    report.zoneABIndependentRecovery = {
      zoneATaskId: taskA,
      zoneBTaskId: taskB,
      zoneARecoveredToAir: true,
      zoneBBlocksPreserved: true,
      reRecoverZoneARejected: recADupView.latestError.code,
    };

    // Part B: Same-BlockId external edit on Zone B AFTER verifyOwnership passed & recovery approved!
    const pRecB = await runCliProc(["recover", taskB, "--runtime-dir", env1.srt, "--json"]);
    const recBId = JSON.parse(pRecB.stdout).receipt.taskId;
    const recBView = await waitForTaskPhase(env1.srt, recBId, ["AWAITING_APPROVAL"]);
    assert.equal(recBView.plan.operations.length, 2); // verifyOwnership PASSED for both blocks!
    const aRecB = await runCliProc([
      "approve",
      recBId,
      "--confirm-plan-hash",
      recBView.plan.hash,
      "--confirm-revision",
      String(recBView.revision),
      "--confirm-yes",
      "--runtime-dir",
      env1.srt,
      "--json",
    ]);
    const recBApprId = JSON.parse(aRecB.stdout).approval.approvalId;

    // Inject SAME-VALUE external edit: setblock 10 0 10 minecraft:stone!
    paper1.sendConsole("setblock 10 0 10 minecraft:stone");
    await new Promise((r) => setTimeout(r, 800));

    // Execute recovery -> ExclusiveEditingGuard tainted + OwnershipLedger invalidated -> 0 removals!
    const eRecB = await runCliProc([
      "execute",
      recBId,
      "--approval",
      recBApprId,
      "--runtime-dir",
      env1.srt,
      "--json",
    ]);
    assert.notEqual(eRecB.code, 0);
    // Both blocks MUST still exist (0 removals!)
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 10, 0, 10), "minecraft:stone");
    assert.equal(await readBlock(env1, boot1.canonicalWorldId, 11, 0, 10), "minecraft:oak_planks");
    // Original Zone B BUILD result preserved
    const origB = JSON.parse(
      (await runCliProc(["get", taskB, "--runtime-dir", env1.srt, "--json"])).stdout,
    ).taskView;
    assert.equal(origB.phase, "COMPLETED");

    const st1 = JSON.parse(
      (await runCliProc(["service", "status", "--runtime-dir", env1.srt, "--json"])).stdout,
    ).status;
    assert.equal(st1.minecraftBridge.productWriteReady, false);

    report.sameBlockIdExternalEditRealPaper = {
      sourceTaskId: taskB,
      recoveryTaskId: recBId,
      verifyOwnershipPassedBeforeTamper: true,
      sameValueExternalCommand: "setblock 10 0 10 minecraft:stone",
      recoveryExitCode: eRecB.code,
      blocksRemovedCount: 0,
      blockAt10_0_10Preserved: "minecraft:stone",
      exclusiveEditingStatusAfter: st1.minecraftBridge.exclusiveEditingStatus,
      productWriteReadyAfter: st1.minecraftBridge.productWriteReady,
      originalBuildPreserved: origB.phase,
    };

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env1.srt])).code, 0);
    await svc1.waitExit();
    svc1 = null;
    await paper1.stopClean();
    paper1 = null;
  } finally {
    if (svc1) await svc1.killHard().catch(() => undefined);
    if (paper1) await paper1.killHard().catch(() => undefined);
  }

  // =========================================================================
  // Part C: Unclean Paper SIGKILL breaks exclusive continuity -> ownership invalidated -> RECOVERY_UNAVAILABLE
  // =========================================================================
  const env2 = createEnv("ownership-crash", 25583, "fault10_owncrash_world");
  let paper2 = null;
  let svc2 = null;
  try {
    const boot2 = await bootstrapEnv(env2);
    paper2 = boot2.paper;
    svc2 = startCliServiceProc([
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      boot2.cfgPath,
      "--data-dir",
      env2.sdata,
      "--runtime-dir",
      env2.srt,
      "--json",
    ]);
    await svc2.waitStarted();

    const p = await runCliProc([
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:1,0,0",
      "--runtime-dir",
      env2.srt,
      "--json",
    ]);
    const tId = JSON.parse(p.stdout).receipt.taskId;
    const v = await waitForTaskPhase(env2.srt, tId, ["AWAITING_APPROVAL"]);
    const a = await runCliProc([
      "approve",
      tId,
      "--confirm-plan-hash",
      v.plan.hash,
      "--confirm-revision",
      String(v.revision),
      "--confirm-yes",
      "--runtime-dir",
      env2.srt,
      "--json",
    ]);
    const e = await runCliProc([
      "execute",
      tId,
      "--approval",
      JSON.parse(a.stdout).approval.approvalId,
      "--runtime-dir",
      env2.srt,
      "--json",
    ]);
    assert.equal(e.code, 0);

    // Flush chunks cleanly, then deliver REAL OS SIGKILL to Paper JVM!
    paper2.sendConsole("save-all flush");
    await new Promise((r) => setTimeout(r, 600));
    await paper2.killHard();
    paper2 = null;

    // Restart Paper -> detects active-session.json crash marker -> exclusiveEditingStatus=BROKEN & ownership invalidated!
    paper2 = startPaper(env2);
    await paper2.waitReady();

    // Reconnect status check: productWriteReady MUST be false!
    const stAfter = JSON.parse(
      (await runCliProc(["service", "status", "--runtime-dir", env2.srt, "--json"])).stdout,
    ).status;
    assert.equal(stAfter.minecraftBridge.productWriteReady, false);
    assert.notEqual(stAfter.minecraftBridge.exclusiveEditingStatus, "INTACT");

    // Attempt recover -> capabilities.supportsRecovery=false after BROKEN continuity -> Fail-Closed UNSUPPORTED (exit 4), 0 removals!
    const pRec = await runCliProc(["recover", tId, "--runtime-dir", env2.srt, "--json"]);
    let recoveryPhase = "IMMEDIATELY_REJECTED";
    let errorCode;
    let recoveryTaskId = null;
    let excludedCount = 0;
    let excludedReason = null;
    if (pRec.code === 0) {
      recoveryTaskId = JSON.parse(pRec.stdout).receipt.taskId;
      const recView = await waitForTaskPhase(env2.srt, recoveryTaskId, ["REJECTED"]);
      recoveryPhase = recView.phase;
      errorCode = recView.latestError.code;
      excludedCount = recView.recoveryExcluded.length;
      excludedReason = recView.recoveryExcluded[0]?.reason ?? null;
      assert.equal(errorCode, "RECOVERY_UNAVAILABLE");
    } else {
      assert.equal(pRec.code, 4, pRec.stdout + pRec.stderr);
      const errObj = JSON.parse(pRec.stdout);
      errorCode = errObj.error?.code;
      assert.equal(errorCode, "UNSUPPORTED");
    }

    // Verify both blocks remain untouched in Paper world (0 removals)
    const ro2 = MinecraftWorldAdapter.create({
      socketPath: path.join(env2.brt, "bridge.sock"),
      tokenFilePath: path.join(env2.brt, "bridge.token"),
      secretFilePath: path.join(env2.bdata, "bridge.secret"),
      expectedCanonicalWorldId: boot2.canonicalWorldId,
    }).value;
    assert.equal((await ro2.connect()).ok, true);
    const afterCrashObs = await ro2.readWithEvidence(
      boot2.canonicalWorldId,
      { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      new AbortController().signal,
    );
    ro2.close();
    assert.equal(afterCrashObs.ok, true);
    const solidsRemaining = afterCrashObs.value.snapshot.cells.filter(
      (c) => c.block !== "minecraft:air",
    ).length;
    assert.equal(solidsRemaining, 2);

    report.uncleanCrashOwnershipInvalidationRealPaper = {
      sourceTaskId: tId,
      recoveryTaskId,
      exclusiveEditingStatusAfterCrash: stAfter.minecraftBridge.exclusiveEditingStatus,
      productWriteReadyAfterCrash: stAfter.minecraftBridge.productWriteReady,
      recoveryPhase,
      errorCode,
      excludedCount,
      excludedReason,
      solidBlocksPreserved: solidsRemaining,
      blocksRemovedCount: 0,
    };

    assert.equal((await runCliProc(["service", "stop", "--runtime-dir", env2.srt])).code, 0);
    await svc2.waitExit();
    svc2 = null;
    await paper2.stopClean();
    paper2 = null;
  } finally {
    if (svc2) await svc2.killHard().catch(() => undefined);
    if (paper2) await paper2.killHard().catch(() => undefined);
  }

  report.finishedAt = new Date().toISOString();
  report.verdict = "PASS";
  console.log(JSON.stringify(report, null, 2));
}

run().catch((err) => {
  console.error("Stage 10 real Paper AT-05 ownership suite FAILED:", err);
  process.exitCode = 1;
});
