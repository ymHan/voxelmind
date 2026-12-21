import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const POC_ROOT = path.join(REPO_ROOT, ".local-mc-test", "poc-03");
const POC_SERVER_DIR = path.join(POC_ROOT, "server");
const POC_PLUGINS_DIR = path.join(POC_SERVER_DIR, "plugins");
const POC_RUNTIME_DIR = path.join(POC_ROOT, "rt");
const POC_DATA_DIR = path.join(POC_ROOT, "data");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const POC_PORT = 25566;
const POC_PLAN_ID = "m3-poc-03-fixed-plan-v1";
const POC_APPROVAL_TOKEN = "poc03-approved-" + crypto.randomBytes(16).toString("hex");

function writePluginConfig(extra = {}) {
  const cfgDir = path.join(POC_PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [
    `mode=${extra.mode ?? "poc-03"}`,
    `expectedMinecraftVersion=1.21.11`,
    `unexpectedPluginPolicy=${extra.unexpectedPluginPolicy ?? "warn"}`,
    `runtimeDir=${POC_RUNTIME_DIR}`,
    `dataDir=${POC_DATA_DIR}`,
    `worldName=poc03_world`,
    `pocPlanId=${POC_PLAN_ID}`,
    `pocApprovalToken=${POC_APPROVAL_TOKEN}`,
  ];
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function prepareFreshPocServer() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Built plugin JAR not found: ${PLUGIN_JAR_SRC}`);
  assert.ok(
    fs.existsSync(path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar")),
    "Stage 02 Paper JAR must exist",
  );
  const eulaRaw = fs.readFileSync(path.join(STAGE02_SERVER_DIR, "eula.txt"), "utf8");
  assert.ok(eulaRaw.includes("eula=true"), "User must have agreed to eula.txt in Stage 02");

  fs.rmSync(POC_ROOT, { recursive: true, force: true });
  fs.mkdirSync(POC_PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(POC_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(POC_DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(POC_RUNTIME_DIR, 0o700);
  fs.chmodSync(POC_DATA_DIR, 0o700);

  fs.copyFileSync(
    path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar"),
    path.join(POC_SERVER_DIR, "paper-1.21.11-133.jar"),
  );
  fs.copyFileSync(path.join(STAGE02_SERVER_DIR, "eula.txt"), path.join(POC_SERVER_DIR, "eula.txt"));
  for (const dirName of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, dirName), path.join(POC_SERVER_DIR, dirName));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(POC_PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(
    path.join(POC_SERVER_DIR, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${POC_PORT}`,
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
      "level-name=poc03_world",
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
  fs.writeFileSync(path.join(POC_SERVER_DIR, "whitelist.json"), "[]\n");
  writePluginConfig();
}

function startPaperServer() {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: POC_SERVER_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let logs = "";
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      readyReject(new Error(`Paper exited before ready (code=${code}, signal=${signal})`));
      resolve({ code, signal, logs });
    });
  });

  const onChunk = (chunk) => {
    const text = chunk.toString("utf8");
    logs += text;
    if (/Done \([^)]+\)! For help, type "help"/.test(logs)) {
      readyResolve();
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);

  const timeout = setTimeout(() => {
    readyReject(new Error("Timed out waiting for Paper ready"));
  }, 60_000);

  return {
    child,
    getLogs: () => logs,
    async waitReady() {
      try {
        await readyPromise;
      } finally {
        clearTimeout(timeout);
      }
    },
    sendConsole(cmd) {
      child.stdin.write(`${cmd}\n`);
    },
    async stopClean() {
      child.stdin.write("stop\n");
      const res = await exitPromise;
      assert.equal(res.code, 0, `Expected clean stop exit code 0, got ${res.code}`);
      return res;
    },
    async killSigkill() {
      child.kill("SIGKILL");
      return await exitPromise;
    },
  };
}

class UdsNdjsonClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.socket = null;
    this.buffer = "";
    this.lineWaiters = [];
    this.lines = [];
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      this.socket = sock;
      sock.once("connect", () => resolve());
      sock.once("error", reject);
      sock.on("data", (chunk) => {
        this.buffer += chunk.toString("utf8");
        let idx;
        while ((idx = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          if (this.lineWaiters.length > 0) {
            const w = this.lineWaiters.shift();
            w.resolve(line);
          } else {
            this.lines.push(line);
          }
        }
      });
      sock.on("close", () => {
        this.closed = true;
        while (this.lineWaiters.length > 0) {
          const w = this.lineWaiters.shift();
          w.reject(new Error("UDS connection closed"));
        }
      });
    });
  }

  nextLine(timeoutMs = 5000) {
    if (this.lines.length > 0) {
      return Promise.resolve(this.lines.shift());
    }
    if (this.closed) {
      return Promise.reject(new Error("UDS connection already closed"));
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error(`Timed out waiting for NDJSON response (${timeoutMs}ms)`));
      }, timeoutMs);
      this.lineWaiters.push({
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
  }

  async call(requestId, method, payload, protocolVersion = "mc-bridge-v1") {
    const msg = JSON.stringify({ protocolVersion, requestId, method, payload }) + "\n";
    this.socket.write(msg);
    const line = await this.nextLine();
    return JSON.parse(line);
  }

  async writeRaw(buf) {
    this.socket.write(buf);
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

async function connectAndHandshake(socketPath, token, clientSessionId = "poc-client") {
  const client = new UdsNdjsonClient(socketPath);
  await client.connect();
  const res = await client.call("hs-1", "bridge.handshake", { token, clientSessionId });
  return { client, res };
}

function readToken() {
  return fs.readFileSync(path.join(POC_RUNTIME_DIR, "bridge.token"), "utf8").trim();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cellMap(readResp) {
  const map = new Map();
  for (const c of readResp.value.cells) {
    map.set(`${c.position.x},${c.position.y},${c.position.z}`, c.block);
  }
  return map;
}

const summary = {
  poc1_udsAndAuth: {},
  poc2_atomicConditional: {},
  poc3_unsupportedPlacementAndPhysics: {},
  poc4_checkpointAndOfflineTamper: {},
  poc5_sigkill: {},
};

const socketPath = path.join(POC_RUNTIME_DIR, "bridge.sock");
const tokenPath = path.join(POC_RUNTIME_DIR, "bridge.token");

let activeServer = null;

try {
  prepareFreshPocServer();

  // =========================================================================
  // BOOT 1: PoC 1 (UDS/Auth/Framing), PoC 2 (Main-Thread Atomic), PoC 3 (Unsupported + Physics)
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();

  const rtMode = fs.statSync(POC_RUNTIME_DIR).mode & 0o777;
  const sockStat = fs.lstatSync(socketPath);
  const sockMode = sockStat.mode & 0o777;
  const tokenMode = fs.statSync(tokenPath).mode & 0o777;
  const sockPathUtf8Bytes = Buffer.byteLength(socketPath, "utf8");
  const token1 = readToken();

  assert.equal(rtMode, 0o700, `runtimeDir mode must be 0700, got ${rtMode.toString(8)}`);
  assert.ok(sockStat.isSocket(), "bridge.sock must be a Unix domain socket");
  assert.equal(sockMode, 0o600, `bridge.sock mode must be 0600, got ${sockMode.toString(8)}`);
  assert.equal(tokenMode, 0o600, `bridge.token mode must be 0600, got ${tokenMode.toString(8)}`);
  assert.equal(token1.length, 64, "bridge.token must be 64 hex chars (32B CSPRNG)");
  assert.ok(sockPathUtf8Bytes <= 107, `sun_path must be <= 107 bytes, got ${sockPathUtf8Bytes}`);
  assert.ok(
    !activeServer.getLogs().includes(token1),
    "bridge.token MUST NOT appear in server logs",
  );
  assert.ok(
    !activeServer.getLogs().includes(POC_APPROVAL_TOKEN),
    "pocApprovalToken MUST NOT appear in server logs",
  );

  // PoC 1 negative/boundary tests over live UDS
  {
    // Unauthenticated call -> FORBIDDEN
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    const unauth = await c.call("unauth-1", "bridge.health", {});
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error.code, "FORBIDDEN");
    c.close();
  }
  {
    // Wrong token -> FORBIDDEN
    const { client, res } = await connectAndHandshake(socketPath, "0".repeat(64));
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "FORBIDDEN");
    client.close();
  }
  {
    // Missing token -> INVALID_INPUT
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    const res = await c.call("no-tok", "bridge.handshake", { clientSessionId: "c" });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "INVALID_INPUT");
    c.close();
  }
  {
    // Unsupported protocolVersion -> UNSUPPORTED
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    const res = await c.call("bad-ver", "bridge.health", {}, "mc-bridge-v99");
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "UNSUPPORTED");
    c.close();
  }
  {
    // Malformed JSON, empty frame, invalid UTF-8
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    await c.writeRaw(Buffer.from("{not-json\n", "utf8"));
    const rBadJson = JSON.parse(await c.nextLine());
    assert.equal(rBadJson.ok, false);
    assert.equal(rBadJson.error.code, "INVALID_INPUT");

    await c.writeRaw(Buffer.from("\n", "utf8"));
    const rEmpty = JSON.parse(await c.nextLine());
    assert.equal(rEmpty.ok, false);
    assert.equal(rEmpty.error.code, "INVALID_INPUT");

    await c.writeRaw(Buffer.from([0xff, 0xfe, 0x80, 0x0a]));
    const rBadUtf8 = JSON.parse(await c.nextLine());
    assert.equal(rBadUtf8.ok, false);
    assert.equal(rBadUtf8.error.code, "INVALID_INPUT");
    c.close();
  }
  {
    // Exact 256 KiB boundary vs 256 KiB + 1 byte oversized
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    const prefix =
      '{"protocolVersion":"mc-bridge-v1","requestId":"max-ok","method":"bridge.handshake","payload":{"token":"';
    const suffix = '","clientSessionId":"c"}}';
    const padLen = 262144 - Buffer.byteLength(prefix + suffix, "utf8");
    const exact256k = prefix + "a".repeat(padLen) + suffix;
    assert.equal(Buffer.byteLength(exact256k, "utf8"), 262144);
    await c.writeRaw(Buffer.from(exact256k + "\n", "utf8"));
    const rBoundary = JSON.parse(await c.nextLine());
    assert.equal(rBoundary.ok, false);
    // Token is wrong, NOT LIMIT_EXCEEDED — proves exact 256KiB frame was accepted for parsing!
    assert.equal(rBoundary.error.code, "FORBIDDEN");
    c.close();

    const cOver = new UdsNdjsonClient(socketPath);
    await cOver.connect();
    await cOver.writeRaw(Buffer.alloc(262145, 0x61));
    const rOver = JSON.parse(await cOver.nextLine());
    assert.equal(rOver.ok, false);
    assert.equal(rOver.error.code, "LIMIT_EXCEEDED");
    cOver.close();
  }
  {
    // Truncated frame at EOF (half-close write side)
    const c = new UdsNdjsonClient(socketPath);
    await c.connect();
    c.socket.end('{"protocolVersion":"mc-bridge-v1","requestId":"trunc"');
    const rTrunc = JSON.parse(await c.nextLine());
    assert.equal(rTrunc.ok, false);
    assert.equal(rTrunc.error.code, "INVALID_INPUT");
    c.close();
  }

  // Authenticated session + split frame + multi-frame + reconnect
  const { client: c1, res: hs1 } = await connectAndHandshake(socketPath, token1, "client-1");
  assert.equal(hs1.ok, true);
  assert.equal(hs1.value.protocolVersion, "mc-bridge-v1");
  assert.equal(hs1.value.pocMode, true);
  assert.equal(hs1.value.dimensionKey, "minecraft:overworld");
  assert.equal(hs1.value.minY, -64);
  assert.equal(hs1.value.maxY, 320);
  assert.equal(hs1.value.capabilities.conditionalWrite, false);
  assert.equal(hs1.value.capabilities.exclusiveEditing, false);
  assert.equal(hs1.value.capabilities.placementWithoutSupport, false);
  assert.equal(hs1.value.exclusiveEditingStatus, "INTACT");
  assert.equal(hs1.value.checkpointStatus.code, "INITIAL_BOOT");

  // Split frame (3 chunks)
  const splitMsg = JSON.stringify({
    protocolVersion: "mc-bridge-v1",
    requestId: "split-1",
    method: "bridge.health",
    payload: {},
  });
  await c1.writeRaw(Buffer.from(splitMsg.slice(0, 20), "utf8"));
  await sleep(30);
  await c1.writeRaw(Buffer.from(splitMsg.slice(20, 60), "utf8"));
  await sleep(30);
  await c1.writeRaw(Buffer.from(splitMsg.slice(60) + "\n", "utf8"));
  const rSplit = JSON.parse(await c1.nextLine());
  assert.equal(rSplit.ok, true);
  assert.equal(rSplit.requestId, "split-1");

  // Multi-frame combined in single write
  const fA = JSON.stringify({
    protocolVersion: "mc-bridge-v1",
    requestId: "multi-a",
    method: "bridge.health",
    payload: {},
  });
  const fB = JSON.stringify({
    protocolVersion: "mc-bridge-v1",
    requestId: "multi-b",
    method: "poc.checkpointStatus",
    payload: {},
  });
  await c1.writeRaw(Buffer.from(`${fA}\n${fB}\n`, "utf8"));
  const rMultiA = JSON.parse(await c1.nextLine());
  const rMultiB = JSON.parse(await c1.nextLine());
  assert.equal(rMultiA.ok, true);
  assert.equal(rMultiA.requestId, "multi-a");
  assert.equal(rMultiB.ok, true);
  assert.equal(rMultiB.requestId, "multi-b");

  // Reconnect increments sessionEpoch
  const { client: c2, res: hs2 } = await connectAndHandshake(socketPath, token1, "client-2");
  assert.equal(hs2.ok, true);
  assert.ok(hs2.value.sessionEpoch > hs1.value.sessionEpoch);

  summary.poc1_udsAndAuth = {
    socketPathUtf8Bytes: sockPathUtf8Bytes,
    runtimeDirMode: "0700",
    socketMode: "0600",
    tokenMode: "0600",
    canonicalWorldId: hs1.value.canonicalWorldId,
    sessionEpoch1: hs1.value.sessionEpoch,
    sessionEpoch2: hs2.value.sessionEpoch,
    negativeAndBoundaryChecks: "ALL_PASSED",
  };

  // =========================================================================
  // PoC 2 & PoC 3: Ground height observation + Atomic conditional write + Race + Unsupported placement
  // =========================================================================
  const groundProbe = await c1.call("probe-1", "poc.readRegion", {
    region: { min: { x: 0, y: -64, z: 0 }, max: { x: 0, y: -58, z: 0 } },
  });
  assert.equal(groundProbe.ok, true);
  const groundMap = cellMap(groundProbe);
  assert.equal(groundMap.get("0,-64,0"), "minecraft:bedrock");
  assert.equal(groundMap.get("0,-61,0"), "minecraft:grass_block");
  assert.equal(groundMap.get("0,-60,0"), "minecraft:air");

  const initialRegion = await c1.call("read-init", "poc.readRegion", {
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 4, z: 4 } },
  });
  assert.equal(initialRegion.ok, true);
  assert.equal(initialRegion.value.cells.length, 125);
  for (const cell of initialRegion.value.cells) {
    assert.equal(
      cell.block,
      "minecraft:air",
      "Initial PoC region (0,0,0)~(4,4,4) must be 100% air",
    );
  }

  // Approval / bounds / disallowed block guards
  const badApproval = await c1.call("bad-appr", "poc.applyConditional", {
    operationId: "op-bad-appr",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: "wrong-approval",
    position: { x: 0, y: 3, z: 0 },
    before: "minecraft:air",
    after: "minecraft:stone",
    applyPhysics: false,
  });
  assert.equal(badApproval.ok, false);
  assert.equal(badApproval.error.code, "APPROVAL_REQUIRED");

  const outOfBounds = await c1.call("oob", "poc.applyConditional", {
    operationId: "op-oob",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 10, y: 3, z: 10 },
    before: "minecraft:air",
    after: "minecraft:stone",
    applyPhysics: false,
  });
  assert.equal(outOfBounds.ok, false);
  assert.equal(outOfBounds.error.code, "OUT_OF_BOUNDS");

  const disallowedBlock = await c1.call("bad-blk", "poc.applyConditional", {
    operationId: "op-sand",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 0, y: 3, z: 0 },
    before: "minecraft:air",
    after: "minecraft:sand",
    applyPhysics: false,
  });
  assert.equal(disallowedBlock.ok, false);
  assert.equal(disallowedBlock.error.code, "UNSUPPORTED");

  // PoC 2A: Matching before -> APPLIED on primary server thread
  const wA = await c1.call("w-a", "poc.applyConditional", {
    operationId: "poc-op-a",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 0, y: 3, z: 0 },
    before: "minecraft:air",
    after: "minecraft:stone",
    applyPhysics: false,
  });
  assert.equal(wA.ok, true);
  assert.equal(wA.value.applied, true);
  assert.equal(wA.value.outcome, "APPLIED");
  assert.equal(wA.value.executedOnPrimaryThread, true);
  assert.equal(wA.value.observedBefore, "minecraft:air");
  assert.equal(wA.value.observedAfter, "minecraft:stone");
  assert.equal(wA.value.mutationSeq, 1);

  // PoC 2B: Stale before (external change already mutated (0,3,0) to stone) -> WORLD_CONFLICT, 0 mutation
  const wB = await c1.call("w-b", "poc.applyConditional", {
    operationId: "poc-op-b",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 0, y: 3, z: 0 },
    before: "minecraft:air",
    after: "minecraft:oak_planks",
    applyPhysics: false,
  });
  assert.equal(wB.ok, true);
  assert.equal(wB.value.applied, false);
  assert.equal(wB.value.outcome, "WORLD_CONFLICT");
  assert.equal(wB.value.observedBefore, "minecraft:stone");
  assert.equal(wB.value.observedAfter, "minecraft:stone");
  assert.equal(wB.value.mutationSeq, 1);

  // PoC 2C: Concurrent race on (1,3,0) from 2 simultaneous clients expecting before=air
  const [race1, race2] = await Promise.all([
    c1.call("race-1", "poc.applyConditional", {
      operationId: "poc-race-1",
      pocPlanId: POC_PLAN_ID,
      pocApprovalToken: POC_APPROVAL_TOKEN,
      position: { x: 1, y: 3, z: 0 },
      before: "minecraft:air",
      after: "minecraft:stone",
      applyPhysics: false,
    }),
    c2.call("race-2", "poc.applyConditional", {
      operationId: "poc-race-2",
      pocPlanId: POC_PLAN_ID,
      pocApprovalToken: POC_APPROVAL_TOKEN,
      position: { x: 1, y: 3, z: 0 },
      before: "minecraft:air",
      after: "minecraft:oak_planks",
      applyPhysics: false,
    }),
  ]);
  assert.equal(race1.ok, true);
  assert.equal(race2.ok, true);
  const raceWinners = [race1.value, race2.value].filter((r) => r.applied);
  const raceLosers = [race1.value, race2.value].filter((r) => !r.applied);
  assert.equal(raceWinners.length, 1, "Exactly one concurrent writer must win");
  assert.equal(raceLosers.length, 1, "Exactly one concurrent writer must get WORLD_CONFLICT");
  assert.equal(raceLosers[0].outcome, "WORLD_CONFLICT");
  assert.equal(raceWinners[0].mutationSeq, 2);

  summary.poc2_atomicConditional = {
    primaryThreadName: wA.value.threadName,
    caseA_applied: wA.value.outcome,
    caseB_conflict: wB.value.outcome,
    concurrentRaceWinner: raceWinners[0].operationId,
    concurrentRaceWinnerBlock: raceWinners[0].observedAfter,
    concurrentRaceLoserOutcome: raceLosers[0].outcome,
    totalMutationsAfterPoC2: raceWinners[0].mutationSeq,
  };

  // PoC 3: Unsupported y=3 placement comparison (stone & oak_planks x applyPhysics false/true)
  const physicsTargets = [
    {
      id: "stone-phys-false",
      pos: { x: 2, y: 3, z: 0 },
      block: "minecraft:stone",
      applyPhysics: false,
    },
    {
      id: "stone-phys-true",
      pos: { x: 2, y: 3, z: 2 },
      block: "minecraft:stone",
      applyPhysics: true,
    },
    {
      id: "planks-phys-false",
      pos: { x: 3, y: 3, z: 0 },
      block: "minecraft:oak_planks",
      applyPhysics: false,
    },
    {
      id: "planks-phys-true",
      pos: { x: 3, y: 3, z: 2 },
      block: "minecraft:oak_planks",
      applyPhysics: true,
    },
  ];
  let firstTick = 0;
  for (const t of physicsTargets) {
    const r = await c1.call(t.id, "poc.applyConditional", {
      operationId: `poc-${t.id}`,
      pocPlanId: POC_PLAN_ID,
      pocApprovalToken: POC_APPROVAL_TOKEN,
      position: t.pos,
      before: "minecraft:air",
      after: t.block,
      applyPhysics: t.applyPhysics,
    });
    assert.equal(r.ok, true);
    assert.equal(r.value.applied, true);
    assert.equal(r.value.observedAfter, t.block);
    if (firstTick === 0) firstTick = r.value.worldTick;
  }

  // Wait >10 server ticks (~700ms) and verify all placed unsupported blocks + neighbors
  await sleep(700);
  const afterTicksRead = await c1.call("read-ticks", "poc.readRegion", {
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 4, z: 4 } },
  });
  assert.equal(afterTicksRead.ok, true);
  const ticksElapsed = afterTicksRead.value.worldTick - firstTick;
  assert.ok(ticksElapsed >= 5, `Expected multiple server ticks elapsed, got ${ticksElapsed}`);
  const afterTicksMap = cellMap(afterTicksRead);
  for (const t of physicsTargets) {
    assert.equal(afterTicksMap.get(`${t.pos.x},${t.pos.y},${t.pos.z}`), t.block);
    assert.equal(
      afterTicksMap.get(`${t.pos.x},${t.pos.y - 1},${t.pos.z}`),
      "minecraft:air",
      "Cell directly underneath must remain air (no support)",
    );
  }
  const hashBeforeStop1 = afterTicksRead.value.stateHash;

  c1.close();
  c2.close();

  // CLEAN SHUTDOWN #1
  const stop1 = await activeServer.stopClean();
  activeServer = null;
  assert.ok(stop1.logs.includes("CHECKPOINT_SAVED"), "Clean shutdown must save checkpoint");
  assert.ok(stop1.logs.includes("state=CLEAN_SHUTDOWN"));
  assert.ok(!fs.existsSync(socketPath), "bridge.sock must be deleted on clean stop");
  assert.ok(!fs.existsSync(tokenPath), "bridge.token must be deleted on clean stop");
  assert.ok(
    !fs.existsSync(path.join(POC_DATA_DIR, "active-session.json")),
    "active-session.json must be removed on clean stop",
  );
  assert.ok(
    fs.existsSync(path.join(POC_DATA_DIR, "shutdown-checkpoint.json")),
    "shutdown-checkpoint.json must exist on clean stop",
  );

  // =========================================================================
  // BOOT 2 (Clean Restart #1): Verify token rotation, block persistence, checkpoint continuity
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();

  const token2 = readToken();
  assert.notEqual(token2, token1, "bridge.token must rotate on every server startup");

  // Old token MUST be rejected
  {
    const { client, res } = await connectAndHandshake(socketPath, token1, "stale-token-client");
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "FORBIDDEN");
    client.close();
  }

  const { client: cBoot2, res: hsBoot2 } = await connectAndHandshake(socketPath, token2, "boot2");
  assert.equal(hsBoot2.ok, true);
  assert.equal(hsBoot2.value.checkpointStatus.code, "CLEAN_CONTINUITY_VERIFIED");
  assert.equal(hsBoot2.value.checkpointStatus.exclusiveContinuityIntact, true);
  assert.equal(hsBoot2.value.checkpointStatus.priorOwnershipTrusted, true);
  assert.equal(hsBoot2.value.checkpointStatus.lastCleanShutdownVerified, true);
  const mcaMatchedCycle1 = hsBoot2.value.checkpointStatus.mcaFileHashesMatched;

  // Verify ALL unsupported blocks survived full server restart!
  const afterRestart1 = await cBoot2.call("read-r1", "poc.readRegion", {
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 4, z: 4 } },
  });
  assert.equal(afterRestart1.ok, true);
  assert.equal(
    afterRestart1.value.stateHash,
    hashBeforeStop1,
    "Region state hash must persist identically",
  );
  const restart1Map = cellMap(afterRestart1);
  assert.equal(restart1Map.get("0,3,0"), "minecraft:stone");
  assert.equal(restart1Map.get("1,3,0"), raceWinners[0].observedAfter);
  for (const t of physicsTargets) {
    assert.equal(restart1Map.get(`${t.pos.x},${t.pos.y},${t.pos.z}`), t.block);
    assert.equal(restart1Map.get(`${t.pos.x},${t.pos.y - 1},${t.pos.z}`), "minecraft:air");
  }

  summary.poc3_unsupportedPlacementAndPhysics = {
    groundTopBlock: "y=-61 minecraft:grass_block; y=-60..4 minecraft:air",
    ticksObservedBeforeStop: ticksElapsed,
    allFourPhysicsTargetsPersistedAfterRestart: true,
    stonePhysFalse: restart1Map.get("2,3,0"),
    stonePhysTrue: restart1Map.get("2,3,2"),
    planksPhysFalse: restart1Map.get("3,3,0"),
    planksPhysTrue: restart1Map.get("3,3,2"),
  };

  // Clean Cycle #2: Place one more unsupported oak_planks at (4,3,4), clean stop, restart & verify
  const wCycle2 = await cBoot2.call("w-c2", "poc.applyConditional", {
    operationId: "poc-cycle2-op",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 4, y: 3, z: 4 },
    before: "minecraft:air",
    after: "minecraft:oak_planks",
    applyPhysics: false,
  });
  assert.equal(wCycle2.ok, true);
  assert.equal(wCycle2.value.applied, true);
  cBoot2.close();

  await activeServer.stopClean();
  activeServer = null;

  // BOOT 3 (Clean Restart #2)
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token3 = readToken();
  const { client: cBoot3, res: hsBoot3 } = await connectAndHandshake(socketPath, token3, "boot3");
  assert.equal(hsBoot3.ok, true);
  assert.equal(hsBoot3.value.checkpointStatus.code, "CLEAN_CONTINUITY_VERIFIED");
  assert.equal(hsBoot3.value.checkpointStatus.exclusiveContinuityIntact, true);
  const mcaMatchedCycle2 = hsBoot3.value.checkpointStatus.mcaFileHashesMatched;
  const readBoot3 = await cBoot3.call("read-r2", "poc.readRegion", {
    region: { min: { x: 4, y: 2, z: 4 }, max: { x: 4, y: 3, z: 4 } },
  });
  assert.equal(cellMap(readBoot3).get("4,3,4"), "minecraft:oak_planks");
  assert.equal(cellMap(readBoot3).get("4,2,4"), "minecraft:air");
  cBoot3.close();
  await activeServer.stopClean();
  activeServer = null;

  // =========================================================================
  // PoC 4B: OFFLINE WORLD TAMPER (Real Paper console setblock with bridge plugin removed)
  // =========================================================================
  const pluginInServer = path.join(POC_PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar");
  const pluginBackup = path.join(POC_ROOT, "voxelmind-bridge-0.1.0.jar.bak");
  fs.renameSync(pluginInServer, pluginBackup);

  activeServer = startPaperServer();
  await activeServer.waitReady();
  activeServer.sendConsole("forceload add 0 0");
  await sleep(400);
  activeServer.sendConsole("setblock 2 3 0 minecraft:oak_planks");
  await sleep(600);
  activeServer.sendConsole("forceload remove 0 0");
  await sleep(300);
  const offlineRes = await activeServer.stopClean();
  activeServer = null;
  assert.ok(
    offlineRes.logs.includes("Changed the block at 2, 3, 0"),
    `Expected offline console setblock to succeed; log tail:\n${offlineRes.logs.slice(-1500)}`,
  );

  fs.renameSync(pluginBackup, pluginInServer);

  // Restart WITH bridge plugin -> MUST detect OFFLINE_WORLD_TAMPER_DETECTED!
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token4 = readToken();
  const { client: cBoot4, res: hsBoot4 } = await connectAndHandshake(socketPath, token4, "boot4");
  assert.equal(hsBoot4.ok, true);
  assert.equal(hsBoot4.value.checkpointStatus.code, "OFFLINE_WORLD_TAMPER_DETECTED");
  assert.equal(hsBoot4.value.checkpointStatus.exclusiveContinuityIntact, false);
  assert.equal(hsBoot4.value.checkpointStatus.priorOwnershipTrusted, false);
  cBoot4.close();
  await activeServer.stopClean();
  activeServer = null;

  // Corrupted checkpoint detection
  fs.writeFileSync(
    path.join(POC_DATA_DIR, "shutdown-checkpoint.json"),
    "{corrupted-truncated",
    "utf8",
  );
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token5 = readToken();
  const { client: cBoot5, res: hsBoot5 } = await connectAndHandshake(socketPath, token5, "boot5");
  assert.equal(hsBoot5.ok, true);
  assert.equal(hsBoot5.value.checkpointStatus.code, "CHECKPOINT_CORRUPTED");
  assert.equal(hsBoot5.value.checkpointStatus.exclusiveContinuityIntact, false);
  cBoot5.close();
  await activeServer.stopClean();
  activeServer = null;

  // Missing checkpoint detection
  fs.rmSync(path.join(POC_DATA_DIR, "shutdown-checkpoint.json"), { force: true });
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token6 = readToken();
  const { client: cBoot6, res: hsBoot6 } = await connectAndHandshake(socketPath, token6, "boot6");
  assert.equal(hsBoot6.ok, true);
  assert.equal(hsBoot6.value.checkpointStatus.code, "CHECKPOINT_MISSING");
  assert.equal(hsBoot6.value.checkpointStatus.exclusiveContinuityIntact, false);
  cBoot6.close();
  await activeServer.stopClean();
  activeServer = null;

  summary.poc4_checkpointAndOfflineTamper = {
    cleanCycle1Code: hsBoot2.value.checkpointStatus.code,
    cleanCycle1McaHashMatched: mcaMatchedCycle1,
    cleanCycle2Code: hsBoot3.value.checkpointStatus.code,
    cleanCycle2McaHashMatched: mcaMatchedCycle2,
    offlineTamperCode: hsBoot4.value.checkpointStatus.code,
    corruptedCheckpointCode: hsBoot5.value.checkpointStatus.code,
    missingCheckpointCode: hsBoot6.value.checkpointStatus.code,
  };

  // =========================================================================
  // PoC 5: REAL SIGKILL CRASH INJECTION
  // Case 5A: After clean shutdown, reboot with ZERO block changes, then SIGKILL while client connected!
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token7 = readToken();
  const { client: cSigkillA, res: hsSigkillA } = await connectAndHandshake(
    socketPath,
    token7,
    "sigkill-zero-mutation",
  );
  assert.equal(hsSigkillA.ok, true);
  assert.equal(hsSigkillA.value.checkpointStatus.code, "CLEAN_CONTINUITY_VERIFIED");

  // SIGKILL with ZERO block changes while authenticated UDS client is connected
  const killResA = await activeServer.killSigkill();
  activeServer = null;
  assert.equal(killResA.signal, "SIGKILL");
  await sleep(200);
  assert.equal(
    cSigkillA.closed,
    true,
    "Authenticated UDS client must observe disconnect on SIGKILL",
  );
  assert.ok(fs.existsSync(socketPath), "Stale bridge.sock expected to remain after SIGKILL");
  assert.ok(
    fs.existsSync(path.join(POC_DATA_DIR, "active-session.json")),
    "active-session.json must survive SIGKILL to prevent stale checkpoint replay",
  );
  cSigkillA.close();

  // Restart after 0-mutation SIGKILL -> MUST reject continuity even though block states are unchanged!
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token8 = readToken();
  assert.notEqual(token8, token7, "Token must rotate after SIGKILL restart");

  // Old pre-SIGKILL token rejected
  {
    const { client, res } = await connectAndHandshake(socketPath, token7, "old-sigkill-token");
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "FORBIDDEN");
    client.close();
  }

  const { client: cAfterKillA, res: hsAfterKillA } = await connectAndHandshake(
    socketPath,
    token8,
    "after-sigkill-a",
  );
  assert.equal(hsAfterKillA.ok, true);
  assert.equal(hsAfterKillA.value.checkpointStatus.code, "UNCLEAN_PREVIOUS_SHUTDOWN");
  assert.equal(hsAfterKillA.value.checkpointStatus.exclusiveContinuityIntact, false);
  assert.equal(hsAfterKillA.value.checkpointStatus.priorOwnershipTrusted, false);

  // Case 5B: Place a block then SIGKILL immediately before clean shutdown
  const wBeforeKillB = await cAfterKillA.call("w-kill-b", "poc.applyConditional", {
    operationId: "poc-before-sigkill-b",
    pocPlanId: POC_PLAN_ID,
    pocApprovalToken: POC_APPROVAL_TOKEN,
    position: { x: 0, y: 3, z: 4 },
    before: "minecraft:air",
    after: "minecraft:stone",
    applyPhysics: false,
  });
  assert.equal(wBeforeKillB.ok, true);
  assert.equal(wBeforeKillB.value.applied, true);

  const killResB = await activeServer.killSigkill();
  activeServer = null;
  assert.equal(killResB.signal, "SIGKILL");
  cAfterKillA.close();

  // Final restart & clean stop
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token9 = readToken();
  const { client: cAfterKillB, res: hsAfterKillB } = await connectAndHandshake(
    socketPath,
    token9,
    "after-sigkill-b",
  );
  assert.equal(hsAfterKillB.ok, true);
  assert.equal(hsAfterKillB.value.checkpointStatus.code, "UNCLEAN_PREVIOUS_SHUTDOWN");
  assert.equal(hsAfterKillB.value.checkpointStatus.exclusiveContinuityIntact, false);
  assert.equal(hsAfterKillB.value.checkpointStatus.priorOwnershipTrusted, false);
  assert.equal(hsAfterKillB.value.checkpointStatus.mutationCount ?? 0, 0);
  cAfterKillB.close();

  await activeServer.stopClean();
  activeServer = null;

  summary.poc5_sigkill = {
    zeroMutationSigkillCodeAfterRestart: hsAfterKillA.value.checkpointStatus.code,
    zeroMutationPriorOwnershipTrusted: hsAfterKillA.value.checkpointStatus.priorOwnershipTrusted,
    postWriteSigkillCodeAfterRestart: hsAfterKillB.value.checkpointStatus.code,
    staleSocketRecoveredAndTokenRotated: true,
    cleanFinalStop: true,
  };

  // Verify zero lingering sockets, processes, ports
  assert.ok(!fs.existsSync(socketPath), "bridge.sock must be cleaned after final stop");
  assert.ok(!fs.existsSync(tokenPath), "bridge.token must be cleaned after final stop");
  const lingeringPorts = execSync("ss -tln", { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(`:${POC_PORT}`) || l.includes(":25565") || l.includes(":25575"));
  assert.equal(
    lingeringPorts.length,
    0,
    `Unexpected lingering ports: ${lingeringPorts.join("; ")}`,
  );

  console.log("=== M3 STAGE 03 LIVE PAPER POC SUITE: ALL PASSED ===");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (activeServer !== null) {
    try {
      await activeServer.killSigkill();
    } catch {
      // ignore cleanup error
    }
  }
}
