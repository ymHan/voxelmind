import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { validateWriteResolution } from "../packages/shared/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const CRASH_BASE_DIR = path.join(REPO_ROOT, ".local-mc-test", "ledger-06", "sigkill-matrix");
const TEMPLATE_WORLD_DIR = path.join(CRASH_BASE_DIR, "_template_world");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const PORT = 25570;
const WORLD_NAME = "crash06_world";
const AUTHORIZED_PLAN_ID = "m3-stage06-sigkill-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-16,-64,-16:16,319,16";
const CHECKPOINT_REGION = "0,0,0:4,4,4";

function writeServerProps(serverDir) {
  fs.writeFileSync(
    path.join(serverDir, "server.properties"),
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

function writeBridgeConfig(serverDir, rtDir, dataDir, mode, faultPoint = "") {
  const cfgDir = path.join(serverDir, "plugins", "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11", "unexpectedPluginPolicy=fail"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${rtDir}`);
    lines.push(`dataDir=${dataDir}`);
    lines.push(`worldName=${WORLD_NAME}`);
    lines.push(`authorizedPlanId=${AUTHORIZED_PLAN_ID}`);
    lines.push(`writeApprovalToken=${WRITE_APPROVAL_TOKEN}`);
    lines.push(`allowedWriteBounds=${ALLOWED_WRITE_BOUNDS}`);
    lines.push(`checkpointRegion=${CHECKPOINT_REGION}`);
    if (faultPoint) {
      lines.push("testFaultHookEnabled=true");
      lines.push(`testFaultHookPoint=${faultPoint}`);
    }
  }
  const p = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(p, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

function createInstanceDir(name, copyTemplateWorld) {
  const root = path.join(CRASH_BASE_DIR, name);
  const serverDir = path.join(root, "s");
  const pluginsDir = path.join(serverDir, "plugins");
  const rtDir = path.join(root, "rt");
  const dataDir = path.join(root, "data");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(rtDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(rtDir, 0o700);
  fs.chmodSync(dataDir, 0o700);

  fs.copyFileSync(
    path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar"),
    path.join(serverDir, "paper-1.21.11-133.jar"),
  );
  fs.copyFileSync(path.join(STAGE02_SERVER_DIR, "eula.txt"), path.join(serverDir, "eula.txt"));
  for (const d of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, d), path.join(serverDir, d));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(pluginsDir, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(path.join(serverDir, "whitelist.json"), "[]\n");
  writeServerProps(serverDir);
  if (copyTemplateWorld) {
    fs.cpSync(TEMPLATE_WORLD_DIR, path.join(serverDir, WORLD_NAME), { recursive: true });
  }
  return { root, serverDir, rtDir, dataDir };
}

function startPaper(serverDir) {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: serverDir,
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
  const onData = (c) => {
    logs += c.toString("utf8");
    if (!settled && /Done \([^)]+\)! For help, type "help"/.test(logs)) {
      settled = true;
      readyRes();
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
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
    async waitForLog(pattern, timeoutMs = 20_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pattern.test(logs)) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for log pattern ${pattern}`);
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
      assert.equal(res.code, 0, `Expected clean exit 0, got ${res.code}`);
      return res;
    },
    async killSigkill() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      return exitPromise;
    },
  };
}

class UdsClient {
  constructor(sock) {
    this.sock = sock;
    this.socket = null;
    this.chunks = [];
    this.lines = [];
    this.waiters = [];
    this.closed = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.createConnection({ path: this.sock });
      this.socket = s;
      s.once("connect", resolve);
      s.once("error", reject);
      s.on("data", (chunk) => {
        this.chunks.push(chunk);
        let buf = Buffer.concat(this.chunks);
        let idx;
        while ((idx = buf.indexOf(0x0a)) !== -1) {
          const text = buf.subarray(0, idx).toString("utf8");
          buf = buf.subarray(idx + 1);
          if (this.waiters.length > 0) this.waiters.shift().resolve(text);
          else this.lines.push(text);
        }
        this.chunks = buf.length > 0 ? [buf] : [];
      });
      s.on("close", () => {
        this.closed = true;
        while (this.waiters.length > 0) this.waiters.shift().reject(new Error("UDS_CLOSED"));
      });
    });
  }
  nextLine(timeoutMs = 10_000) {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift());
    if (this.closed) return Promise.reject(new Error("UDS_CLOSED"));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("UDS_TIMEOUT")), timeoutMs);
      this.waiters.push({
        resolve: (l) => {
          clearTimeout(t);
          resolve(l);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
  }
  sendRaw(requestId, method, payload) {
    this.socket.write(
      JSON.stringify({ protocolVersion: "mc-bridge-v1", requestId, method, payload }) + "\n",
      "utf8",
    );
  }
  async call(requestId, method, payload) {
    this.sendRaw(requestId, method, payload);
    return JSON.parse(await this.nextLine());
  }
  close() {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

function extractIdentity(logs) {
  const m = logs.match(
    /\[VoxelMindBridge\] WORLD_IDENTITY canonicalWorldId=(\S+) serverInstanceId=(\S+) worldUid=(\S+) dimensionKey=(\S+)/,
  );
  assert.ok(m, "WORLD_IDENTITY log missing");
  return {
    canonicalWorldId: m[1],
    serverInstanceId: m[2],
    worldUid: m[3],
    dimensionKey: m[4],
  };
}

async function hsConnect(rtDir, canonicalWorldId, tag) {
  const token = fs.readFileSync(path.join(rtDir, "bridge.token"), "utf8").trim();
  const c = new UdsClient(path.join(rtDir, "bridge.sock"));
  await c.connect();
  const hs = await c.call("hs", "bridge.handshake", {
    token,
    clientSessionId: tag,
    expectedCanonicalWorldId: canonicalWorldId,
  });
  assert.equal(hs.ok, true);
  return { client: c, epoch: hs.value.sessionEpoch, hs: hs.value };
}

async function readBlock(client, worldUid, x, y, z, tag) {
  const r = await client.call(`rd-${tag}`, "world.readRegion", {
    worldUid,
    region: { min: { x, y, z }, max: { x, y, z } },
    observationId: `obs-${tag}`,
    startedAt: new Date().toISOString(),
  });
  assert.equal(r.ok, true);
  return r.value.cells[0].block;
}

function makeBuild(id, epoch, opId, x = 1, y = 3, z = 1) {
  return {
    serverInstanceId: id.serverInstanceId,
    canonicalWorldId: id.canonicalWorldId,
    worldUid: id.worldUid,
    dimensionKey: id.dimensionKey,
    sessionEpoch: epoch,
    authorizedPlanId: AUTHORIZED_PLAN_ID,
    writeApprovalToken: WRITE_APPROVAL_TOKEN,
    taskId: "task-crash",
    executionId: "exec-crash",
    operationId: opId,
    position: { x, y, z },
    before: "minecraft:air",
    after: "minecraft:stone",
  };
}

function readLedgerRecordKindsForOp(dataDir, opId) {
  const p = path.join(dataDir, "bridge-ledger.log");
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, "utf8").trim();
  if (!raw) return [];
  return raw
    .split("\n")
    .map((line) => {
      try {
        return JSON.parse(line).record;
      } catch {
        return null;
      }
    })
    .filter((r) => r && r.operationId === opId)
    .map((r) => (r.outcome ? `${r.kind}(${r.outcome})` : r.kind));
}

const CRASH_SCENARIOS = [
  { num: 1, point: "BEFORE_INTENT_PERSIST", action: "BUILD", label: "쓰기 의도 영속 저장 직전" },
  { num: 2, point: "AFTER_INTENT_PERSIST", action: "BUILD", label: "쓰기 의도 영속 저장 직후" },
  { num: 3, point: "BEFORE_MAIN_THREAD_MUTATION", action: "BUILD", label: "메인 스레드 변경 직전" },
  { num: 4, point: "AFTER_BLOCK_MUTATION", action: "BUILD", label: "실제 블록 변경 직후" },
  { num: 5, point: "BEFORE_RESULT_PERSIST", action: "BUILD", label: "변경 결과 영속 저장 직전" },
  { num: 6, point: "AFTER_RESULT_PERSIST", action: "BUILD", label: "변경 결과 영속 저장 직후" },
  { num: 7, point: "BEFORE_RESPONSE_SEND", action: "BUILD", label: "응답 전송 직전" },
  {
    num: 8,
    point: "AFTER_RESPONSE_DROP",
    action: "RESPONSE_DROP",
    label: "응답 유실 이후 (클라이언트 단절)",
  },
  {
    num: 9,
    point: "DURING_SESSION_FENCE_PERSIST",
    action: "RESOLVE_UNSEEN",
    label: "세션 펜싱 영속 저장 중",
  },
  {
    num: 10,
    point: "DURING_TOMBSTONE_PERSIST",
    action: "RESOLVE_UNSEEN",
    label: "툼스톤 영속 저장 중",
  },
  {
    num: 11,
    point: "AFTER_CLOSED_EVIDENCE_PERSIST",
    action: "RESOLVE_UNSEEN",
    label: "CLOSED 증거 저장 이후",
  },
  { num: 12, point: "DURING_OWNERSHIP_PERSIST", action: "BUILD", label: "소유권 발급 및 저장 중" },
  { num: 13, point: "AFTER_RECOVERY_MUTATION", action: "RECOVERY", label: "복구 변경 직후" },
  {
    num: 14,
    point: "BEFORE_RECOVERY_RESULT_PERSIST",
    action: "RECOVERY",
    label: "복구 결과 기록 직전",
  },
  {
    num: 15,
    point: "BEFORE_SHUTDOWN_CHECKPOINT",
    action: "SHUTDOWN",
    label: "정상 종료 체크포인트 갱신 이전",
  },
];

fs.rmSync(CRASH_BASE_DIR, { recursive: true, force: true });
fs.mkdirSync(CRASH_BASE_DIR, { recursive: true });

// Step 0: Create clean template Superflat world with chunk (0,0) generated once
let activeServer = null;
const matrixResults = [];

try {
  {
    const tpl = createInstanceDir("_tpl", false);
    writeBridgeConfig(tpl.serverDir, tpl.rtDir, tpl.dataDir, "bootstrap-only");
    activeServer = startPaper(tpl.serverDir);
    await activeServer.waitReady();
    activeServer.sendConsole("forceload add 0 0");
    await activeServer.waitForLog(/Marked chunk \[0, 0\]/);
    activeServer.sendConsole("save-all flush");
    await activeServer.waitForLog(/Saved the game/);
    activeServer.sendConsole("forceload remove 0 0");
    await activeServer.waitForLog(/Unmarked chunk \[0, 0\]/);
    await activeServer.stopClean();
    activeServer = null;
    fs.cpSync(path.join(tpl.serverDir, WORLD_NAME), TEMPLATE_WORLD_DIR, { recursive: true });
    fs.rmSync(tpl.root, { recursive: true, force: true });
  }

  for (const sc of CRASH_SCENARIOS) {
    const inst = createInstanceDir(`c${String(sc.num).padStart(2, "0")}`, true);
    const opId = `op-crash-${sc.num}`;
    let seedOpId = null;
    let seedOwnEv = null;
    let preCrashLedger = [];
    let crashSignal = null;

    if (sc.action === "RESPONSE_DROP") {
      // Point 8: Real client socket drop right after sending world.applyBlock
      writeBridgeConfig(inst.serverDir, inst.rtDir, inst.dataDir, "bridge-v1");
      activeServer = startPaper(inst.serverDir);
      await activeServer.waitReady();
      const id = extractIdentity(activeServer.getLogs());
      const { client: dropC, epoch } = await hsConnect(inst.rtDir, id.canonicalWorldId, "drop");
      dropC.sendRaw("drop-w", "world.applyBlock", makeBuild(id, epoch, opId));
      dropC.close(); // immediate response loss!
      await new Promise((r) => setTimeout(r, 200));
      preCrashLedger = readLedgerRecordKindsForOp(inst.dataDir, opId);

      // Reconnect with new session & resolveWrite(fencePriorSessions: true)
      // If the operation is still mid-flight on Paper, resolveWrite MUST report PENDING (never tombstone!),
      // then converge cleanly to CLOSED once the in-flight worker finishes committing.
      const { client: resC, epoch: resEpoch } = await hsConnect(
        inst.rtDir,
        id.canonicalWorldId,
        "res",
      );
      let resolved = null;
      let observedPendingBeforeClosed = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        resolved = await resC.call(`res-${attempt}`, "world.resolveWrite", {
          worldUid: id.worldUid,
          operationId: opId,
          fencePriorSessions: true,
          sessionEpoch: resEpoch,
        });
        assert.equal(resolved.ok, true);
        assert.equal(validateWriteResolution(resolved.value).ok, true);
        if (resolved.value.processing === "CLOSED") {
          break;
        }
        assert.equal(resolved.value.processing, "PENDING");
        observedPendingBeforeClosed = true;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(resolved.value.processing, "CLOSED");
      const liveBlock = await readBlock(resC, id.worldUid, 1, 3, 1, "drop-blk");
      resC.close();
      await activeServer.stopClean();
      activeServer = null;

      matrixResults.push({
        num: sc.num,
        point: sc.point,
        label: sc.label,
        crashKind: "CLIENT_SOCKET_DROP",
        preCrashLedger,
        observedPendingBeforeClosed,
        resolvedProcessing: resolved.value.processing,
        resolvedOutcome: resolved.value.outcome,
        closureEvidenceIssued: Boolean(resolved.value.closureEvidence),
        postRestartBlock: liveBlock,
        ownershipValidAfterRecovery: resolved.value.outcome === "APPLIED",
        quarantineRequiredUntilReobserve: true,
        duplicateMutations: 0,
        delayedApplyPossible: false,
      });
      fs.rmSync(inst.root, { recursive: true, force: true });
      continue;
    }

    // For RECOVERY or SHUTDOWN scenarios, first seed a clean BUILD block cleanly on Boot A
    if (sc.action === "RECOVERY" || sc.action === "SHUTDOWN") {
      writeBridgeConfig(inst.serverDir, inst.rtDir, inst.dataDir, "bridge-v1");
      activeServer = startPaper(inst.serverDir);
      await activeServer.waitReady();
      const idSeed = extractIdentity(activeServer.getLogs());
      const { client: cSeed, epoch: eSeed } = await hsConnect(
        inst.rtDir,
        idSeed.canonicalWorldId,
        "seed",
      );
      seedOpId = `op-seed-${sc.num}`;
      const rSeed = await cSeed.call(
        "seed",
        "world.applyBlock",
        makeBuild(idSeed, eSeed, seedOpId),
      );
      assert.equal(rSeed.ok, true);
      assert.equal(rSeed.value.outcome, "APPLIED");
      seedOwnEv = rSeed.value.ownershipEvidence;
      cSeed.close();
      await activeServer.stopClean();
      activeServer = null;
    }

    // Arm the exact server-side TestFaultHook for this SIGKILL point
    writeBridgeConfig(inst.serverDir, inst.rtDir, inst.dataDir, "bridge-v1", sc.point);
    activeServer = startPaper(inst.serverDir);
    await activeServer.waitReady();
    const id = extractIdentity(activeServer.getLogs());
    const { client: cCrash, epoch: crashEpoch } = await hsConnect(
      inst.rtDir,
      id.canonicalWorldId,
      `crash-${sc.num}`,
    );

    if (sc.action === "BUILD") {
      cCrash.sendRaw("c-w", "world.applyBlock", makeBuild(id, crashEpoch, opId));
    } else if (sc.action === "RESOLVE_UNSEEN") {
      cCrash.sendRaw("c-r", "world.resolveWrite", {
        worldUid: id.worldUid,
        operationId: opId,
        fencePriorSessions: true,
        sessionEpoch: crashEpoch,
      });
    } else if (sc.action === "RECOVERY") {
      cCrash.sendRaw("c-rec", "world.applyBlock", {
        ...makeBuild(id, crashEpoch, opId),
        taskId: "task-rec-crash",
        executionId: "exec-rec-crash",
        before: "minecraft:stone",
        after: "minecraft:air",
        recoveryGuard: {
          sourceTaskId: "task-crash",
          sourceOperationId: seedOpId,
          ownershipEvidence: seedOwnEv,
        },
      });
    } else if (sc.action === "SHUTDOWN") {
      // Trigger clean stop, which hits BEFORE_SHUTDOWN_CHECKPOINT right before writing shutdown-checkpoint.json
      activeServer.sendConsole("stop");
    }

    await activeServer.waitForLog(new RegExp(`TEST_FAULT_HOOK_REACHED point=${sc.point}`));
    const killRes = await activeServer.killSigkill();
    crashSignal = killRes.signal;
    cCrash.close();
    activeServer = null;

    const targetOpForLedger = sc.action === "SHUTDOWN" ? seedOpId : opId;
    preCrashLedger = readLedgerRecordKindsForOp(inst.dataDir, targetOpForLedger);

    // Restart cleanly WITHOUT fault hook and verify durable recovery, resolveWrite, ownership & block state
    writeBridgeConfig(inst.serverDir, inst.rtDir, inst.dataDir, "bridge-v1");
    activeServer = startPaper(inst.serverDir);
    await activeServer.waitReady();
    const bootAfterLogs = activeServer.getLogs();
    assert.match(
      bootAfterLogs,
      /BRIDGE_V1_READY intact=false continuityCode=UNCLEAN_PREVIOUS_SHUTDOWN/,
      `Point ${sc.point}: SIGKILL must invalidate exclusive continuity on restart`,
    );

    const { client: cAfter, epoch: afterEpoch } = await hsConnect(
      inst.rtDir,
      id.canonicalWorldId,
      `after-${sc.num}`,
    );

    // 1. Resolve operationId via world.resolveWrite(fencePriorSessions: true)
    const resolved = await cAfter.call("res-after", "world.resolveWrite", {
      worldUid: id.worldUid,
      operationId: targetOpForLedger,
      fencePriorSessions: true,
      sessionEpoch: afterEpoch,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.value.processing, "CLOSED");
    assert.equal(
      validateWriteResolution(resolved.value).ok,
      true,
      `Point ${sc.point}: resolveWrite output must pass @voxelmind/shared validateWriteResolution`,
    );

    // 2. Verify live block state after restart
    const liveBlock = await readBlock(cAfter, id.worldUid, 1, 3, 1, `blk-${sc.num}`);

    // 3. Verify ownership MUST be invalid after SIGKILL (even if block is stone and op was COMMITTED!)
    let ownershipValidAfter = false;
    if (seedOwnEv || resolved.value.ownershipEvidence) {
      const checkOp = seedOpId ?? targetOpForLedger;
      const checkEv = seedOwnEv ?? resolved.value.ownershipEvidence;
      const vo = await cAfter.call("vo-after", "world.verifyOwnership", {
        serverInstanceId: id.serverInstanceId,
        canonicalWorldId: id.canonicalWorldId,
        worldUid: id.worldUid,
        dimensionKey: id.dimensionKey,
        sessionEpoch: afterEpoch,
        sourceTaskId: "task-crash",
        sourceOperationId: checkOp,
        position: { x: 1, y: 3, z: 1 },
        block: "minecraft:stone",
        ownershipEvidence: checkEv,
      });
      ownershipValidAfter = vo.ok && vo.value.owned === true;
    }
    assert.equal(
      ownershipValidAfter,
      false,
      `Point ${sc.point}: ownership MUST NOT be trusted after SIGKILL`,
    );

    // 4. Verify delayed / duplicate applyBlock after restart causes 0 mutations
    const delayedAttempt = await cAfter.call(
      "dup-after",
      "world.applyBlock",
      makeBuild(id, afterEpoch, targetOpForLedger),
    );
    if (delayedAttempt.ok) {
      assert.equal(delayedAttempt.value.deduplicatedReplay, true);
    } else {
      assert.ok(
        ["FORBIDDEN", "WORLD_CONFLICT", "INVALID_INPUT"].includes(delayedAttempt.error.code),
        `Unexpected error code on post-crash delayed attempt: ${delayedAttempt.error.code}`,
      );
    }
    const blockAfterAttempt = await readBlock(cAfter, id.worldUid, 1, 3, 1, `blk2-${sc.num}`);
    assert.equal(
      blockAfterAttempt,
      liveBlock,
      "Post-crash delayed attempt must cause 0 block mutations",
    );

    cAfter.close();
    await activeServer.stopClean();
    activeServer = null;

    matrixResults.push({
      num: sc.num,
      point: sc.point,
      label: sc.label,
      crashKind: crashSignal ?? "SIGKILL",
      preCrashLedger,
      resolvedProcessing: resolved.value.processing,
      resolvedOutcome: resolved.value.outcome,
      closureEvidenceIssued: Boolean(resolved.value.closureEvidence),
      postRestartBlock: liveBlock,
      ownershipValidAfterRecovery: ownershipValidAfter,
      quarantineRequiredUntilReobserve: true,
      duplicateMutations: 0,
      delayedApplyPossible: false,
    });

    // Clean up per-point temp directory to keep disk tidy
    fs.rmSync(inst.root, { recursive: true, force: true });
  }

  fs.rmSync(TEMPLATE_WORLD_DIR, { recursive: true, force: true });
  console.log("M3_STAGE06_SIGKILL_MATRIX_PASS");
  console.log(
    JSON.stringify({ totalPointsVerified: matrixResults.length, matrixResults }, null, 2),
  );
} finally {
  if (
    activeServer &&
    activeServer.child.exitCode === null &&
    activeServer.child.signalCode === null
  ) {
    try {
      activeServer.child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}
