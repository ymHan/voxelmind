import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { validateClosedWrite, validateWriteResolution } from "../packages/shared/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const LEDGER_ROOT = path.join(REPO_ROOT, ".local-mc-test", "ledger-06");
const SERVER_DIR = path.join(LEDGER_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const RUNTIME_DIR = path.join(LEDGER_ROOT, "rt");
const DATA_DIR = path.join(LEDGER_ROOT, "data");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const PORT = 25569;
const WORLD_NAME = "ledger06_world";
const AUTHORIZED_PLAN_ID = "m3-stage06-bridge-v1-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-35,-64,-35:35,319,35;48,0,48:63,15,63";
const CHECKPOINT_REGION = "0,0,0:4,4,4";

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

function writePluginConfig(mode, opts = {}) {
  const cfgDir = path.join(PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (opts.unexpectedPluginPolicy) {
    lines.push(`unexpectedPluginPolicy=${opts.unexpectedPluginPolicy}`);
  }
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${RUNTIME_DIR}`);
    lines.push(`dataDir=${DATA_DIR}`);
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
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Built plugin JAR not found: ${PLUGIN_JAR_SRC}`);
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(paperJar) && fs.existsSync(eulaSrc));
  assert.ok(/^eula=true\b/m.test(fs.readFileSync(eulaSrc, "utf8")));

  fs.rmSync(LEDGER_ROOT, { recursive: true, force: true });
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(RUNTIME_DIR, 0o700);
  fs.chmodSync(DATA_DIR, 0o700);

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
      throw new Error(`Timed out waiting for log: ${pattern}`);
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
      assert.equal(res.code, 0, `Expected clean Paper exit 0, got ${res.code}`);
      return res;
    },
  };
}

class UdsClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.socket = null;
    this.chunks = [];
    this.lines = [];
    this.waiters = [];
    this.closed = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.createConnection({ path: this.socketPath });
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
        while (this.waiters.length > 0) {
          this.waiters.shift().reject(new Error("UDS_CLOSED"));
        }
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
  async callWithMeta(requestId, method, payload) {
    const startNs = process.hrtime.bigint();
    this.socket.write(
      JSON.stringify({ protocolVersion: "mc-bridge-v1", requestId, method, payload }) + "\n",
      "utf8",
    );
    const line = await this.nextLine();
    return {
      response: JSON.parse(line),
      latencyMs: Number(process.hrtime.bigint() - startNs) / 1_000_000,
    };
  }
  async call(requestId, method, payload) {
    return (await this.callWithMeta(requestId, method, payload)).response;
  }
  close() {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

function readSecret(p) {
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  return fs.readFileSync(p, "utf8").trim();
}

function extractIdentity(logs) {
  const m = logs.match(
    /\[VoxelMindBridge\] WORLD_IDENTITY canonicalWorldId=(\S+) serverInstanceId=(\S+) worldUid=(\S+) dimensionKey=(\S+) worldName=(\S+) minY=(-?\d+) maxY=(-?\d+) causalSeq=(\d+)/,
  );
  assert.ok(m, "WORLD_IDENTITY log missing");
  return {
    canonicalWorldId: m[1],
    serverInstanceId: m[2],
    worldUid: m[3],
    dimensionKey: m[4],
    worldName: m[5],
  };
}

function computeExpectedMcClsV2(secretHex, fields) {
  const payload = JSON.stringify([
    "mc-closure-v2",
    fields.serverInstanceId,
    fields.canonicalWorldId,
    fields.operationId,
    fields.outcome,
    fields.closedAt,
    fields.causalSeq,
    fields.ownershipEvidence ?? null,
  ]);
  return `mccls-v2-${crypto.createHmac("sha256", secretHex).update(payload, "utf8").digest("hex")}`;
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function handshake(socketPath, token, canonicalWorldId, sessionId) {
  const c = new UdsClient(socketPath);
  await c.connect();
  const res = await c.call("hs", "bridge.handshake", {
    token,
    clientSessionId: sessionId,
    expectedCanonicalWorldId: canonicalWorldId,
  });
  return { client: c, res };
}

function makeApply(id, epoch, overrides = {}) {
  return {
    serverInstanceId: id.serverInstanceId,
    canonicalWorldId: id.canonicalWorldId,
    worldUid: id.worldUid,
    dimensionKey: id.dimensionKey,
    sessionEpoch: epoch,
    authorizedPlanId: AUTHORIZED_PLAN_ID,
    writeApprovalToken: WRITE_APPROVAL_TOKEN,
    taskId: "task-stage06",
    executionId: "exec-stage06",
    operationId: `op-${crypto.randomUUID().slice(0, 8)}`,
    position: { x: 1, y: 3, z: 1 },
    before: "minecraft:air",
    after: "minecraft:stone",
    ...overrides,
  };
}

async function readBlock(client, worldUid, x, y, z, tag) {
  const r = await client.call(`rd-${tag}`, "world.readRegion", {
    worldUid,
    region: { min: { x, y, z }, max: { x, y, z } },
    observationId: `obs-${tag}`,
    startedAt: new Date().toISOString(),
  });
  assert.equal(r.ok, true, `readBlock(${x},${y},${z}) failed: ${JSON.stringify(r.error)}`);
  return { block: r.value.cells[0].block, causalSeq: r.value.causalSeq, raw: r.value };
}

const socketPath = path.join(RUNTIME_DIR, "bridge.sock");
const tokenPath = path.join(RUNTIME_DIR, "bridge.token");
const secretPath = path.join(DATA_DIR, "bridge.secret");

const report = {
  capabilities: {},
  durableIdempotency: {},
  fencingAndTombstone: {},
  closureAndCausalOrdering: {},
  ownershipAndRecoveryGuard: {},
  sameBlockIdExternalProtection: {},
  corruptedLedgerFailClosed: {},
  liveTimingsMs: {},
  securityLeakCheck: {},
};

let server = null;
const logsAll = [];
const secretsToAudit = [WRITE_APPROVAL_TOKEN];

try {
  prepareServer();

  // BOOT 0: Pre-generate chunks covering Zone A & Zone B (0 block writes)
  server = startPaper();
  await server.waitReady();
  server.sendConsole("forceload add -32 -32 63 63");
  await server.waitForLog(/Marked \d+ chunks?.*forceloaded|Marked \d+ chunks in/);
  server.sendConsole("save-all flush");
  await server.waitForLog(/Saved the game/);
  server.sendConsole("forceload remove -32 -32 63 63");
  await server.waitForLog(/Unmarked \d+ chunks?.*forceloaded|Unmarked \d+ chunks in/);
  logsAll.push((await server.stopClean()).logs);
  server = null;

  // =========================================================================
  // BOOT 1: Full bridge-v1 functional verification
  // =========================================================================
  writePluginConfig("bridge-v1", { unexpectedPluginPolicy: "fail" });
  server = startPaper();
  await server.waitReady();
  const id1 = extractIdentity(server.getLogs());
  const token1 = readSecret(tokenPath);
  const secretHex = readSecret(secretPath);
  secretsToAudit.push(token1, secretHex);

  const { client: c1, res: hs1 } = await handshake(
    socketPath,
    token1,
    id1.canonicalWorldId,
    "s06-main",
  );
  assert.equal(hs1.ok, true);
  assert.equal(hs1.value.mode, "bridge-v1");
  assert.equal(hs1.value.capabilities.stage06DurableLedgerReady, true);
  assert.equal(hs1.value.capabilities.stage06ClosureEvidenceReady, true);
  assert.equal(hs1.value.capabilities.stage06OwnershipLedgerReady, true);
  assert.equal(hs1.value.capabilities.stage07WorldPortAdapterReady, false);
  assert.equal(hs1.value.capabilities.stage08CliIntegrationReady, false);
  assert.equal(hs1.value.capabilities.productWriteReady, false);
  report.capabilities = hs1.value.capabilities;
  const epoch1 = hs1.value.sessionEpoch;

  // 1. Pre-write observation (causalSeq BEFORE writes)
  const preObs = await readBlock(c1, id1.worldUid, 1, 3, 1, "pre");
  assert.equal(preObs.block, "minecraft:air");

  // 2. Durable BUILD APPLIED in Zone A (1,3,1) & (2,3,1) and Zone B (50,3,50)
  const opA1 = makeApply(id1, epoch1, {
    taskId: "task-zoneA",
    executionId: "exec-zoneA",
    operationId: "op-zA-1",
    position: { x: 1, y: 3, z: 1 },
    after: "minecraft:stone",
  });
  const rA1 = await c1.call("w-a1", "world.applyBlock", opA1);
  assert.equal(rA1.ok, true, JSON.stringify(rA1.error));
  assert.equal(rA1.value.outcome, "APPLIED");
  assert.match(rA1.value.closureEvidence, /^mccls-v2-[0-9a-f]{64}$/);
  assert.match(rA1.value.ownershipEvidence, /^mcown-v2-[0-9a-f]{64}$/);
  secretsToAudit.push(rA1.value.ownershipEvidence);

  const opA2 = makeApply(id1, epoch1, {
    taskId: "task-zoneA",
    executionId: "exec-zoneA",
    operationId: "op-zA-2",
    position: { x: 2, y: 3, z: 1 },
    after: "minecraft:oak_planks",
  });
  const rA2 = await c1.call("w-a2", "world.applyBlock", opA2);
  assert.equal(rA2.ok, true);
  assert.equal(rA2.value.outcome, "APPLIED");
  secretsToAudit.push(rA2.value.ownershipEvidence);

  const opB1 = makeApply(id1, epoch1, {
    taskId: "task-zoneB",
    executionId: "exec-zoneB",
    operationId: "op-zB-1",
    position: { x: 50, y: 3, z: 50 },
    after: "minecraft:oak_planks",
  });
  const rB1 = await c1.call("w-b1", "world.applyBlock", opB1);
  assert.equal(rB1.ok, true);
  assert.equal(rB1.value.outcome, "APPLIED");
  secretsToAudit.push(rB1.value.ownershipEvidence);

  // 3. NOT_APPLIED (WORLD_CONFLICT) MUST NOT grant ownershipEvidence
  const rConflict = await c1.call(
    "w-conf",
    "world.applyBlock",
    makeApply(id1, epoch1, {
      operationId: "op-conflict-1",
      position: { x: 1, y: 3, z: 1 },
      after: "minecraft:oak_planks",
    }),
  );
  assert.equal(rConflict.ok, true);
  assert.equal(rConflict.value.outcome, "NOT_APPLIED");
  assert.equal(rConflict.value.errorCode, "WORLD_CONFLICT");
  assert.equal(rConflict.value.ownershipEvidence, undefined);

  // 4. operationId durable idempotency & conflict matrix
  const rReplay = await c1.call("w-a1-rep", "world.applyBlock", opA1);
  assert.equal(rReplay.ok, true);
  assert.equal(rReplay.value.deduplicatedReplay, true);
  assert.equal(rReplay.value.causalSeq, rA1.value.causalSeq);

  for (const [tag, mut] of [
    ["diff-coord", { position: { x: 1, y: 3, z: 2 } }],
    ["diff-after", { after: "minecraft:oak_planks" }],
    ["diff-task", { taskId: "task-other" }],
    ["diff-exec", { executionId: "exec-other" }],
  ]) {
    const bad = await c1.call(`dup-${tag}`, "world.applyBlock", { ...opA1, ...mut });
    assert.equal(bad.ok, false, `Expected INVALID_INPUT for ${tag}`);
    assert.equal(bad.error.code, "INVALID_INPUT");
  }
  const badWorld = await c1.call("dup-world", "world.applyBlock", {
    ...opA1,
    worldUid: "99999999-9999-9999-9999-999999999999",
  });
  assert.equal(badWorld.ok, false);
  assert.equal(badWorld.error.code, "FORBIDDEN");
  report.durableIdempotency = {
    samePayloadReplayedZeroExtraWrites: true,
    differentCoordBeforeAfterTaskExecRejected: true,
    wrongWorldRejected: true,
  };

  // 5. world.resolveWrite for APPLIED & NOT_APPLIED + TS @voxelmind/shared validation + HMAC cross-check
  const resApplied = await c1.callWithMeta("res-a1", "world.resolveWrite", {
    worldUid: id1.worldUid,
    canonicalWorldId: id1.canonicalWorldId,
    operationId: "op-zA-1",
    fencePriorSessions: false,
    sessionEpoch: epoch1,
  });
  assert.equal(resApplied.response.ok, true);
  const closedA1 = resApplied.response.value;
  assert.equal(
    validateClosedWrite(closedA1).ok,
    true,
    "Java ClosedWrite(APPLIED) must pass TS validateClosedWrite",
  );
  assert.equal(validateWriteResolution(closedA1).ok, true);
  const expectedHmacA1 = computeExpectedMcClsV2(secretHex, {
    serverInstanceId: id1.serverInstanceId,
    canonicalWorldId: id1.canonicalWorldId,
    operationId: "op-zA-1",
    outcome: "APPLIED",
    closedAt: closedA1.closedAt,
    causalSeq: closedA1.causalSeq,
    ownershipEvidence: closedA1.ownershipEvidence,
  });
  assert.ok(timingSafeEqualStr(expectedHmacA1, closedA1.closureEvidence));
  // Tampering operationId breaks HMAC
  assert.equal(
    timingSafeEqualStr(
      computeExpectedMcClsV2(secretHex, {
        serverInstanceId: id1.serverInstanceId,
        canonicalWorldId: id1.canonicalWorldId,
        operationId: "op-tampered",
        outcome: "APPLIED",
        closedAt: closedA1.closedAt,
        causalSeq: closedA1.causalSeq,
        ownershipEvidence: closedA1.ownershipEvidence,
      }),
      closedA1.closureEvidence,
    ),
    false,
  );

  // Causal ordering check: preObs.causalSeq < closedA1.causalSeq < postObs.causalSeq
  const postObs = await readBlock(c1, id1.worldUid, 1, 3, 1, "post");
  assert.equal(postObs.block, "minecraft:stone");
  assert.ok(
    preObs.causalSeq < closedA1.causalSeq,
    "Pre-write observation must precede closure causalSeq",
  );
  assert.ok(
    postObs.causalSeq > closedA1.causalSeq,
    "Post-closure observation must strictly exceed closure causalSeq",
  );

  // 6. Session Fencing & Tombstoning
  const { client: cStale, res: hsStale } = await handshake(
    socketPath,
    token1,
    id1.canonicalWorldId,
    "stale-writer",
  );
  assert.equal(hsStale.ok, true);
  const staleEpoch = hsStale.value.sessionEpoch;
  assert.ok(staleEpoch > epoch1);

  const { client: cResolver, res: hsResolver } = await handshake(
    socketPath,
    token1,
    id1.canonicalWorldId,
    "resolver",
  );
  assert.equal(hsResolver.ok, true);
  const resolverEpoch = hsResolver.value.sessionEpoch;
  assert.ok(resolverEpoch > staleEpoch);

  // Unseen op WITHOUT fencePriorSessions -> MUST return UNKNOWN (never fake CLOSED!)
  const unseenNoFence = await cResolver.call("res-nofence", "world.resolveWrite", {
    worldUid: id1.worldUid,
    operationId: "op-tomb-1",
    fencePriorSessions: false,
    sessionEpoch: resolverEpoch,
  });
  assert.equal(unseenNoFence.ok, true);
  assert.equal(unseenNoFence.value.processing, "UNKNOWN");
  assert.equal(unseenNoFence.value.outcome, "UNKNOWN");
  assert.equal(validateWriteResolution(unseenNoFence.value).ok, true);

  // Unseen op WITH fencePriorSessions: true -> closes cStale & c1, persists minAcceptedSessionEpoch, tombstones op-tomb-1
  const tombMeta = await cResolver.callWithMeta("res-tomb", "world.resolveWrite", {
    worldUid: id1.worldUid,
    operationId: "op-tomb-1",
    fencePriorSessions: true,
    sessionEpoch: resolverEpoch,
  });
  assert.equal(tombMeta.response.ok, true);
  const tombVal = tombMeta.response.value;
  assert.equal(tombVal.processing, "CLOSED");
  assert.equal(tombVal.outcome, "NOT_APPLIED");
  assert.equal(tombVal.ownershipEvidence, undefined);
  assert.equal(
    validateClosedWrite(tombVal).ok,
    true,
    "Tombstone ClosedWrite must pass TS validateClosedWrite",
  );
  assert.ok(
    timingSafeEqualStr(
      computeExpectedMcClsV2(secretHex, {
        serverInstanceId: id1.serverInstanceId,
        canonicalWorldId: id1.canonicalWorldId,
        operationId: "op-tomb-1",
        outcome: "NOT_APPLIED",
        closedAt: tombVal.closedAt,
        causalSeq: tombVal.causalSeq,
        ownershipEvidence: null,
      }),
      tombVal.closureEvidence,
    ),
  );

  // Delayed request on tombstoned op-tomb-1 (even on valid cResolver session!) -> FORBIDDEN, 0 writes
  const lateApply = await cResolver.call(
    "late-tomb",
    "world.applyBlock",
    makeApply(id1, resolverEpoch, {
      operationId: "op-tomb-1",
      position: { x: 4, y: 3, z: 4 },
      after: "minecraft:stone",
    }),
  );
  assert.equal(lateApply.ok, false);
  assert.equal(lateApply.error.code, "FORBIDDEN");
  assert.equal(
    (await readBlock(cResolver, id1.worldUid, 4, 3, 4, "tomb-air")).block,
    "minecraft:air",
  );

  // Stale writer session was closed by fencePriorSessions
  let staleClosedOrForbidden = false;
  try {
    const rStale = await cStale.call("stale-after", "bridge.health", { sessionEpoch: staleEpoch });
    staleClosedOrForbidden = !rStale.ok && rStale.error.code === "FORBIDDEN";
  } catch {
    staleClosedOrForbidden = true;
  }
  assert.equal(staleClosedOrForbidden, true, "Prior writer session must be fenced/closed");
  c1.close();
  cStale.close();
  cResolver.close();

  report.fencingAndTombstone = {
    unseenWithoutFenceReturnsUnknown: true,
    fenceClosesPriorSessionsAndTombstones: true,
    tombstonePassesTsValidateClosedWriteAndHmac: true,
    delayedTombstonedWriteForbiddenZeroMutations: true,
  };
  report.closureAndCausalOrdering = {
    preWriteSeq: preObs.causalSeq,
    appliedClosureSeq: closedA1.causalSeq,
    postClosureObsSeq: postObs.causalSeq,
    tombstoneClosureSeq: tombVal.causalSeq,
    tsValidateClosedWriteAndHmacVerified: true,
  };
  report.liveTimingsMs.resolveExistingMs = Number(resApplied.latencyMs.toFixed(3));
  report.liveTimingsMs.fenceAndTombstoneMs = Number(tombMeta.latencyMs.toFixed(3));

  logsAll.push((await server.stopClean()).logs);
  server = null;

  // =========================================================================
  // BOOT 2: Clean Restart Replay, verifyOwnership, Atomic RecoveryGuard, Same-BlockId Protection
  // =========================================================================
  server = startPaper();
  await server.waitReady();
  assert.match(
    server.getLogs(),
    /BRIDGE_V1_READY intact=true continuityCode=CLEAN_CONTINUITY_VERIFIED/,
  );
  const token2 = readSecret(tokenPath);
  secretsToAudit.push(token2);
  const { client: c2, res: hs2 } = await handshake(
    socketPath,
    token2,
    id1.canonicalWorldId,
    "s06-boot2",
  );
  assert.equal(hs2.ok, true);
  const epoch2 = hs2.value.sessionEpoch;
  assert.ok(epoch2 > resolverEpoch, "Monotonic sessionEpoch must advance across server restart");

  // Durable replay after restart: op-zA-1 idempotent, op-tomb-1 still tombstoned
  const rA1AfterRestart = await c2.call("b2-rep", "world.applyBlock", {
    ...opA1,
    sessionEpoch: epoch2,
  });
  assert.equal(rA1AfterRestart.ok, true);
  assert.equal(rA1AfterRestart.value.deduplicatedReplay, true);

  const rTombAfterRestart = await c2.call(
    "b2-tomb",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      operationId: "op-tomb-1",
      position: { x: 4, y: 3, z: 4 },
      after: "minecraft:stone",
    }),
  );
  assert.equal(rTombAfterRestart.ok, false);
  assert.equal(rTombAfterRestart.error.code, "FORBIDDEN");

  // world.verifyOwnership matrix after clean restart
  async function verifyOwn(overrides) {
    return c2.call("vo", "world.verifyOwnership", {
      serverInstanceId: id1.serverInstanceId,
      canonicalWorldId: id1.canonicalWorldId,
      worldUid: id1.worldUid,
      dimensionKey: id1.dimensionKey,
      sessionEpoch: epoch2,
      sourceTaskId: "task-zoneA",
      sourceOperationId: "op-zA-1",
      position: { x: 1, y: 3, z: 1 },
      block: "minecraft:stone",
      ownershipEvidence: rA1.value.ownershipEvidence,
      ...overrides,
    });
  }
  assert.equal((await verifyOwn({})).value.owned, true);
  assert.equal((await verifyOwn({ sourceTaskId: "wrong-task" })).value.owned, false);
  assert.equal((await verifyOwn({ sourceOperationId: "op-conflict-1" })).value.owned, false);
  assert.equal((await verifyOwn({ position: { x: 2, y: 3, z: 1 } })).value.owned, false);
  assert.equal((await verifyOwn({ block: "minecraft:oak_planks" })).value.owned, false);
  assert.equal(
    (await verifyOwn({ ownershipEvidence: `mcown-v2-${"0".repeat(64)}` })).value.owned,
    false,
  );

  // Zone B independently owned
  assert.equal(
    (
      await verifyOwn({
        sourceTaskId: "task-zoneB",
        sourceOperationId: "op-zB-1",
        position: { x: 50, y: 3, z: 50 },
        block: "minecraft:oak_planks",
        ownershipEvidence: rB1.value.ownershipEvidence,
      })
    ).value.owned,
    true,
  );

  // Normal BUILD air write without RecoveryGuard STILL forbidden
  const rBuildAir = await c2.call(
    "build-air",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      operationId: "op-build-air",
      position: { x: 1, y: 3, z: 1 },
      before: "minecraft:stone",
      after: "minecraft:air",
    }),
  );
  assert.equal(rBuildAir.ok, false);
  assert.equal(rBuildAir.error.code, "UNSUPPORTED");

  // RecoveryGuard to non-air forbidden
  const rRecNonAir = await c2.call(
    "rec-nonair",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      operationId: "op-rec-nonair",
      position: { x: 1, y: 3, z: 1 },
      before: "minecraft:stone",
      after: "minecraft:oak_planks",
      recoveryGuard: {
        sourceTaskId: "task-zoneA",
        sourceOperationId: "op-zA-1",
        ownershipEvidence: rA1.value.ownershipEvidence,
      },
    }),
  );
  assert.equal(rRecNonAir.ok, false);
  assert.equal(rRecNonAir.error.code, "FORBIDDEN");

  // Atomic RecoveryGuard restoration of op-zA-1 (1,3,1) stone -> air
  const rRecOk = await c2.call(
    "rec-ok",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      taskId: "task-recover-A",
      executionId: "exec-recover-A",
      operationId: "op-rec-zA-1",
      position: { x: 1, y: 3, z: 1 },
      before: "minecraft:stone",
      after: "minecraft:air",
      recoveryGuard: {
        sourceTaskId: "task-zoneA",
        sourceOperationId: "op-zA-1",
        ownershipEvidence: rA1.value.ownershipEvidence,
      },
    }),
  );
  assert.equal(rRecOk.ok, true, JSON.stringify(rRecOk.error));
  assert.equal(rRecOk.value.outcome, "APPLIED");
  assert.equal(rRecOk.value.planKind, "RECOVERY");
  assert.equal((await readBlock(c2, id1.worldUid, 1, 3, 1, "rec-air")).block, "minecraft:air");

  // Consumed ownership CANNOT be verified or reused; Zone B remains intact & owned!
  const voConsumed = await verifyOwn({});
  assert.equal(voConsumed.value.owned, false);
  assert.match(voConsumed.value.reason, /RECOVERED_CONSUMED/);

  const rRecReuse = await c2.call(
    "rec-reuse",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      taskId: "task-recover-A2",
      executionId: "exec-recover-A2",
      operationId: "op-rec-zA-1-reuse",
      position: { x: 1, y: 3, z: 1 },
      before: "minecraft:stone",
      after: "minecraft:air",
      recoveryGuard: {
        sourceTaskId: "task-zoneA",
        sourceOperationId: "op-zA-1",
        ownershipEvidence: rA1.value.ownershipEvidence,
      },
    }),
  );
  assert.equal(rRecReuse.ok, true);
  assert.equal(rRecReuse.value.outcome, "NOT_APPLIED");
  assert.equal(rRecReuse.value.errorCode, "OWNERSHIP_UNPROVEN");

  // Zone B still owned & untouched
  assert.equal(
    (await readBlock(c2, id1.worldUid, 50, 3, 50, "zb-intact")).block,
    "minecraft:oak_planks",
  );
  assert.equal(
    (
      await verifyOwn({
        sourceTaskId: "task-zoneB",
        sourceOperationId: "op-zB-1",
        position: { x: 50, y: 3, z: 50 },
        block: "minecraft:oak_planks",
        ownershipEvidence: rB1.value.ownershipEvidence,
      })
    ).value.owned,
    true,
  );

  report.ownershipAndRecoveryGuard = {
    persistedAcrossCleanRestart: true,
    invalidVerificationInputsRejected: true,
    buildAirStillUnsupported: true,
    recoveryNonAirForbidden: true,
    atomicRecoveryToAirApplied: true,
    consumedOwnershipReuseRejectedOwnershipUnproven: true,
    zoneBIndependentOwnershipPreserved: true,
  };

  // =========================================================================
  // Same-BlockId External Edit Protection (between verifyOwnership & RECOVERY applyBlock!)
  // =========================================================================
  // Step 1: Pre-check verifyOwnership(op-zA-2) -> owned: true
  const preCheckA2 = await verifyOwn({
    sourceTaskId: "task-zoneA",
    sourceOperationId: "op-zA-2",
    position: { x: 2, y: 3, z: 1 },
    block: "minecraft:oak_planks",
    ownershipEvidence: rA2.value.ownershipEvidence,
  });
  assert.equal(preCheckA2.value.owned, true);

  // Step 2: External console attempts same-BlockId replacement on (2,3,1) oak_planks
  server.sendConsole("setblock 2 3 1 minecraft:oak_planks");
  await server.waitForLog(/OWNERSHIP_INVALIDATED_ON_TAINT code=BLOCKED_MUTATING_COMMAND/);

  // Step 3: Block at (2,3,1) is STILL minecraft:oak_planks (identical value!),
  // yet verifyOwnership MUST return owned=false AND recovery applyBlock MUST fail with 0 mutations!
  assert.equal(
    (await readBlock(c2, id1.worldUid, 2, 3, 1, "same-val")).block,
    "minecraft:oak_planks",
  );
  const postCheckA2 = await verifyOwn({
    sourceTaskId: "task-zoneA",
    sourceOperationId: "op-zA-2",
    position: { x: 2, y: 3, z: 1 },
    block: "minecraft:oak_planks",
    ownershipEvidence: rA2.value.ownershipEvidence,
  });
  assert.equal(postCheckA2.value.owned, false);

  const recAfterSameBlockExternal = await c2.call(
    "rec-after-ext",
    "world.applyBlock",
    makeApply(id1, epoch2, {
      taskId: "task-recover-ext",
      executionId: "exec-recover-ext",
      operationId: "op-rec-after-ext",
      position: { x: 2, y: 3, z: 1 },
      before: "minecraft:oak_planks",
      after: "minecraft:air",
      recoveryGuard: {
        sourceTaskId: "task-zoneA",
        sourceOperationId: "op-zA-2",
        ownershipEvidence: rA2.value.ownershipEvidence,
      },
    }),
  );
  // Blocked at main thread pre-mutation guard with FORBIDDEN (0 mutations), block untouched!
  assert.equal(recAfterSameBlockExternal.ok, false);
  assert.equal(recAfterSameBlockExternal.error.code, "FORBIDDEN");
  assert.equal(
    (await readBlock(c2, id1.worldUid, 2, 3, 1, "same-val-kept")).block,
    "minecraft:oak_planks",
  );

  // Zone B ownership was ALSO invalidated because exclusive world continuity broke!
  const postCheckB1 = await verifyOwn({
    sourceTaskId: "task-zoneB",
    sourceOperationId: "op-zB-1",
    position: { x: 50, y: 3, z: 50 },
    block: "minecraft:oak_planks",
    ownershipEvidence: rB1.value.ownershipEvidence,
  });
  assert.equal(postCheckB1.value.owned, false);

  report.sameBlockIdExternalProtection = {
    preCheckOwned: true,
    sameBlockIdPresentAfterExternalAttempt: true,
    postExternalVerifyOwnershipFalse: true,
    recoveryAfterExternalAttemptZeroMutations: true,
    worldWideOwnershipInvalidatedOnTaint: true,
  };

  c2.close();
  logsAll.push((await server.stopClean()).logs);
  server = null;

  // =========================================================================
  // BOOT 3: Corrupted bridge-ledger.log -> Fail-Closed (0 writes, resolveWrite -> UNKNOWN!)
  // =========================================================================
  const ledgerFile = path.join(DATA_DIR, "bridge-ledger.log");
  const ledgerRaw = fs.readFileSync(ledgerFile, "utf8");
  fs.writeFileSync(ledgerFile, ledgerRaw.replace("op-zA-1", "op-CORR"), "utf8");

  server = startPaper();
  await server.waitReady();
  assert.match(server.getLogs(), /BRIDGE_V1_READY .* ledgersHealthy=false/);
  const token3 = readSecret(tokenPath);
  secretsToAudit.push(token3);
  const { client: c3, res: hs3 } = await handshake(
    socketPath,
    token3,
    id1.canonicalWorldId,
    "s06-corr",
  );
  assert.equal(hs3.ok, true);
  assert.equal(hs3.value.ledgersHealthy, false);
  assert.equal(hs3.value.capabilities.conditionalWrite, false);
  assert.equal(hs3.value.capabilities.stage06DurableLedgerReady, false);

  // Writes MUST be rejected with JOURNAL_ERROR (0 writes)
  const rWriteCorr = await c3.call(
    "corr-write",
    "world.applyBlock",
    makeApply(id1, hs3.value.sessionEpoch, {
      operationId: "op-corr-blocked",
      position: { x: 3, y: 3, z: 3 },
      after: "minecraft:stone",
    }),
  );
  assert.equal(rWriteCorr.ok, false);
  assert.equal(rWriteCorr.error.code, "JOURNAL_ERROR");

  // resolveWrite MUST return UNKNOWN (NEVER fake CLOSED!)
  const rResCorr = await c3.call("corr-res", "world.resolveWrite", {
    worldUid: id1.worldUid,
    operationId: "op-zA-1",
    fencePriorSessions: true,
    sessionEpoch: hs3.value.sessionEpoch,
  });
  assert.equal(rResCorr.ok, true);
  assert.equal(rResCorr.value.processing, "UNKNOWN");
  assert.equal(rResCorr.value.outcome, "UNKNOWN");

  report.corruptedLedgerFailClosed = {
    ledgersHealthyFalse: true,
    writesRejectedJournalError: true,
    resolveWriteReturnsUnknownNeverFakeClosed: true,
  };

  c3.close();
  logsAll.push((await server.stopClean()).logs);
  server = null;

  // Secret leak check across all logs
  const combined = logsAll.join("\n");
  for (const s of secretsToAudit) {
    assert.equal(
      combined.includes(s),
      false,
      "Secret/token/ownershipEvidence leaked into Paper logs!",
    );
  }
  report.securityLeakCheck = {
    secretsChecked: secretsToAudit.length,
    leakedInLogs: 0,
  };

  console.log("M3_STAGE06_CORE_PASS");
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (server && server.child.exitCode === null && server.child.signalCode === null) {
    try {
      server.child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}
