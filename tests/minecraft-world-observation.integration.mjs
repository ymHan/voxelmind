import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  compareVec3,
  computeSnapshotHash,
  validateObservationReceipt,
  validateVerifiedObservation,
} from "../packages/shared/dist/index.js";
import { verifySnapshotIntegrity } from "../packages/world-engine/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const OBS_ROOT = path.join(REPO_ROOT, ".local-mc-test", "obs-04");
const OBS_SERVER_DIR = path.join(OBS_ROOT, "server");
const OBS_PLUGINS_DIR = path.join(OBS_SERVER_DIR, "plugins");
const OBS_RUNTIME_DIR = path.join(OBS_ROOT, "rt");
const OBS_DATA_DIR = path.join(OBS_ROOT, "data");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const OBS_PORT = 25567;
const INITIAL_WORLD_NAME = "obs04_world";
const RENAMED_WORLD_NAME = "obs04_world_renamed";

function writeServerProperties(levelName) {
  fs.writeFileSync(
    path.join(OBS_SERVER_DIR, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${OBS_PORT}`,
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
      `level-name=${levelName}`,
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

function writeReadOnlyPluginConfig({
  worldName,
  expectedCanonicalWorldId = "",
  unexpectedPluginPolicy = "fail",
}) {
  const cfgDir = path.join(OBS_PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [
    "mode=read-only",
    "expectedMinecraftVersion=1.21.11",
    `unexpectedPluginPolicy=${unexpectedPluginPolicy}`,
    `runtimeDir=${OBS_RUNTIME_DIR}`,
    `dataDir=${OBS_DATA_DIR}`,
    `worldName=${worldName}`,
  ];
  if (expectedCanonicalWorldId.length > 0) {
    lines.push(`expectedCanonicalWorldId=${expectedCanonicalWorldId}`);
  }
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function prepareIsolatedObservationServer() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Built plugin JAR not found: ${PLUGIN_JAR_SRC}`);
  const paperJarSrc = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  assert.ok(fs.existsSync(paperJarSrc), `Stage 02 Paper JAR not found: ${paperJarSrc}`);

  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(eulaSrc), "Stage 02 eula.txt must exist");
  const eulaRaw = fs.readFileSync(eulaSrc, "utf8");
  assert.ok(
    /^eula=true\b/m.test(eulaRaw),
    "Existing user EULA consent (eula=true) must already exist in .local-mc-test/server/eula.txt",
  );

  fs.rmSync(OBS_ROOT, { recursive: true, force: true });
  fs.mkdirSync(OBS_PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(OBS_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(OBS_DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(OBS_RUNTIME_DIR, 0o700);
  fs.chmodSync(OBS_DATA_DIR, 0o700);

  fs.copyFileSync(paperJarSrc, path.join(OBS_SERVER_DIR, "paper-1.21.11-133.jar"));
  fs.copyFileSync(eulaSrc, path.join(OBS_SERVER_DIR, "eula.txt"));
  for (const dirName of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, dirName), path.join(OBS_SERVER_DIR, dirName));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(OBS_PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(path.join(OBS_SERVER_DIR, "whitelist.json"), "[]\n");
  writeServerProperties(INITIAL_WORLD_NAME);
  writeReadOnlyPluginConfig({ worldName: INITIAL_WORLD_NAME });
}

function startPaperServer() {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: OBS_SERVER_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let logs = "";
  let settled = false;
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        readyReject(new Error(`Paper exited before ready (code=${code}, signal=${signal})`));
      }
      resolve({ code, signal, logs });
    });
  });

  const onChunk = (chunk) => {
    const text = chunk.toString("utf8");
    logs += text;
    if (!settled && /Done \([^)]+\)! For help, type "help"/.test(logs)) {
      settled = true;
      readyResolve();
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);

  const timeout = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyReject(new Error("Timed out waiting for Paper ready"));
    }
  }, 60_000);

  return {
    child,
    getLogs: () => logs,
    sendConsole(cmd) {
      child.stdin.write(`${cmd}\n`);
    },
    async waitForLog(pattern, timeoutMs = 15_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pattern.test(logs)) {
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for Paper log pattern: ${pattern}`);
    },
    async waitReady() {
      try {
        await readyPromise;
      } finally {
        clearTimeout(timeout);
      }
    },
    async stopClean() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write("stop\n");
      }
      const res = await exitPromise;
      assert.equal(res.code, 0, `Expected clean Paper exit code 0, got ${res.code}`);
      return res;
    },
  };
}

class UdsNdjsonClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.socket = null;
    this.chunks = [];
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
        this.chunks.push(chunk);
        let combined = Buffer.concat(this.chunks);
        let nlIdx;
        while ((nlIdx = combined.indexOf(0x0a)) !== -1) {
          const lineBuf = combined.subarray(0, nlIdx);
          const wireBytes = nlIdx + 1;
          combined = combined.subarray(nlIdx + 1);
          const entry = {
            text: lineBuf.toString("utf8"),
            wireBytes,
          };
          if (this.lineWaiters.length > 0) {
            const waiter = this.lineWaiters.shift();
            waiter.resolve(entry);
          } else {
            this.lines.push(entry);
          }
        }
        this.chunks = combined.length > 0 ? [combined] : [];
      });
      sock.on("close", () => {
        this.closed = true;
        while (this.lineWaiters.length > 0) {
          const waiter = this.lineWaiters.shift();
          waiter.reject(new Error("UDS connection closed"));
        }
      });
    });
  }

  nextLine(timeoutMs = 10_000) {
    if (this.lines.length > 0) {
      return Promise.resolve(this.lines.shift());
    }
    if (this.closed) {
      return Promise.reject(new Error("UDS connection already closed"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for NDJSON response (${timeoutMs}ms)`));
      }, timeoutMs);
      this.lineWaiters.push({
        resolve: (entry) => {
          clearTimeout(timer);
          resolve(entry);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  async callWithMeta(requestId, method, payload, protocolVersion = "mc-bridge-v1") {
    const startNs = process.hrtime.bigint();
    const frame = JSON.stringify({ protocolVersion, requestId, method, payload }) + "\n";
    this.socket.write(frame, "utf8");
    const entry = await this.nextLine();
    const elapsedNs = process.hrtime.bigint() - startNs;
    return {
      response: JSON.parse(entry.text),
      wireBytes: entry.wireBytes,
      latencyMs: Number(elapsedNs) / 1_000_000,
    };
  }

  async call(requestId, method, payload, protocolVersion = "mc-bridge-v1") {
    const res = await this.callWithMeta(requestId, method, payload, protocolVersion);
    return res.response;
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

function readSecretFileTrimmed(filePath) {
  const mode = fs.statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600, `${path.basename(filePath)} must have 0600 permissions`);
  return fs.readFileSync(filePath, "utf8").trim();
}

function extractWorldIdentityFromLog(logs) {
  const match = logs.match(
    /\[VoxelMindBridge\] WORLD_IDENTITY canonicalWorldId=(\S+) serverInstanceId=(\S+) worldUid=(\S+) dimensionKey=(\S+) worldName=(\S+) minY=(-?\d+) maxY=(-?\d+) causalSeq=(\d+)/,
  );
  assert.ok(match, "Expected WORLD_IDENTITY log line from VoxelMindBridge");
  return {
    canonicalWorldId: match[1],
    serverInstanceId: match[2],
    worldUid: match[3],
    dimensionKey: match[4],
    worldName: match[5],
    minY: Number(match[6]),
    maxY: Number(match[7]),
    causalSeq: Number(match[8]),
  };
}

function computeExpectedMcObsV2(secretHex, fields) {
  const canonicalPayload = JSON.stringify([
    "mc-obs-v2",
    fields.serverInstanceId,
    fields.canonicalWorldId,
    fields.observationId,
    {
      min: { x: fields.region.min.x, y: fields.region.min.y, z: fields.region.min.z },
      max: { x: fields.region.max.x, y: fields.region.max.y, z: fields.region.max.z },
    },
    fields.snapshotHash,
    fields.startedAt,
    fields.observedAt,
    fields.causalSeq,
  ]);
  const hex = crypto.createHmac("sha256", secretHex).update(canonicalPayload, "utf8").digest("hex");
  return `mcobs-v2-${hex}`;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function verifyReadResultWithTsContracts(
  val,
  secretHex,
  expectedIdentity,
  expectedRegion,
  expectedObservationId,
  expectedStartedAt,
) {
  assert.equal(val.evidenceVersion, "2");
  assert.equal(val.serverInstanceId, expectedIdentity.serverInstanceId);
  assert.equal(val.canonicalWorldId, expectedIdentity.canonicalWorldId);
  assert.equal(val.worldUid, expectedIdentity.worldUid);
  assert.equal(val.dimensionKey, expectedIdentity.dimensionKey);
  assert.equal(val.observationId, expectedObservationId);
  assert.equal(val.startedAt, expectedStartedAt);
  assert.equal(val.executedOnPrimaryThread, true);
  assert.ok(Number.isSafeInteger(val.causalSeq) && val.causalSeq >= 1);
  assert.ok(Number.isSafeInteger(val.worldTick) && val.worldTick >= 0);
  assert.ok(Number.isSafeInteger(val.scanDurationNanos) && val.scanDurationNanos >= 0);

  // Verify strict canonical ascending (y, x, z) cell order with zero duplicates
  for (let i = 1; i < val.cells.length; i += 1) {
    assert.ok(
      compareVec3(val.cells[i - 1].position, val.cells[i].position) < 0,
      `Cells not strictly ordered at index ${i}`,
    );
  }

  // Cross-verify canonical Snapshot SHA-256 and integrity with @voxelmind/shared & @voxelmind/world-engine
  const snapshot = {
    worldId: val.canonicalWorldId,
    region: val.region,
    cells: val.cells,
    hash: val.snapshotHash,
    observedAt: val.observedAt,
  };
  const tsHash = computeSnapshotHash({
    worldId: snapshot.worldId,
    region: snapshot.region,
    cells: snapshot.cells,
  });
  assert.equal(val.snapshotHash, tsHash, "Java snapshotHash must match TS computeSnapshotHash");

  const snapCheck = verifySnapshotIntegrity(snapshot, {
    worldId: expectedIdentity.canonicalWorldId,
    region: expectedRegion,
  });
  assert.equal(
    snapCheck.ok,
    true,
    snapCheck.ok ? "ok" : `verifySnapshotIntegrity failed: ${snapCheck.error.message}`,
  );

  // Validate ADR-0008 ObservationReceipt & VerifiedObservation contracts
  const receipt = {
    evidenceVersion: "2",
    observationId: val.observationId,
    worldId: val.canonicalWorldId,
    region: val.region,
    snapshotHash: val.snapshotHash,
    startedAt: val.startedAt,
    observedAt: val.observedAt,
    startedAfterCommitSeq: 0,
    adapterProvenance: val.adapterProvenance,
    causalSeq: val.causalSeq,
  };
  const receiptCheck = validateObservationReceipt(receipt);
  assert.equal(
    receiptCheck.ok,
    true,
    receiptCheck.ok ? "ok" : `validateObservationReceipt failed: ${receiptCheck.error.message}`,
  );
  const verifiedObsCheck = validateVerifiedObservation({ snapshot, receipt });
  assert.equal(
    verifiedObsCheck.ok,
    true,
    verifiedObsCheck.ok
      ? "ok"
      : `validateVerifiedObservation failed: ${verifiedObsCheck.error.message}`,
  );

  // Verify mcobs-v2 HMAC-SHA256 provenance using bridge.secret
  assert.match(val.adapterProvenance, /^mcobs-v2-[0-9a-f]{64}$/);
  const expectedProv = computeExpectedMcObsV2(secretHex, {
    serverInstanceId: val.serverInstanceId,
    canonicalWorldId: val.canonicalWorldId,
    observationId: val.observationId,
    region: val.region,
    snapshotHash: val.snapshotHash,
    startedAt: val.startedAt,
    observedAt: val.observedAt,
    causalSeq: val.causalSeq,
  });
  assert.ok(
    timingSafeStringEqual(expectedProv, val.adapterProvenance),
    "HMAC-SHA256 mcobs-v2 provenance mismatch between Java and Node",
  );

  // Verify tampering causalSeq breaks HMAC verification
  const tamperedProv = computeExpectedMcObsV2(secretHex, {
    serverInstanceId: val.serverInstanceId,
    canonicalWorldId: val.canonicalWorldId,
    observationId: val.observationId,
    region: val.region,
    snapshotHash: val.snapshotHash,
    startedAt: val.startedAt,
    observedAt: val.observedAt,
    causalSeq: val.causalSeq + 1,
  });
  assert.equal(timingSafeStringEqual(tamperedProv, val.adapterProvenance), false);

  return { snapshot, receipt };
}

async function connectReadOnlyHandshake(socketPath, token, expectedCanonicalWorldId, sessionId) {
  const client = new UdsNdjsonClient(socketPath);
  await client.connect();
  const res = await client.call("hs-1", "bridge.handshake", {
    token,
    clientSessionId: sessionId,
    expectedCanonicalWorldId,
  });
  return { client, res };
}

function summarizeNumbers(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: Number(sorted[0].toFixed(3)),
    median: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    avg: Number((sum / sorted.length).toFixed(3)),
  };
}

const socketPath = path.join(OBS_RUNTIME_DIR, "bridge.sock");
const tokenPath = path.join(OBS_RUNTIME_DIR, "bridge.token");
const secretPath = path.join(OBS_DATA_DIR, "bridge.secret");
const serverIdentityPath = path.join(OBS_DATA_DIR, "server-identity.json");
const causalSeqPath = path.join(OBS_DATA_DIR, "causal-seq.json");

const report = {
  boot1_identityAndAuth: {},
  boot1_observations: {},
  boot1_partitionComparison: {},
  boot1_errorInjection: {},
  boot1_measurements: [],
  boot2_restartAndRename: {},
  boot3_worldReplacement: {},
  boot4_startupGuard: {},
};

let activeServer = null;

try {
  prepareIsolatedObservationServer();

  // =========================================================================
  // BOOT 1: Fresh isolated server in mode=read-only (0 block writes)
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();

  // In Minecraft 1.21.11 (minimal spawn radius), only chunk (0,0) is initially generated to FULL
  // while (-1,-1)/(-1,0)/(0,-1) stop at partial Status=minecraft:spawn. Pre-generate those 4 origin
  // chunks to FULL via read-only chunk loading (forceload add/remove, ZERO block writes) while
  // keeping far chunks (e.g. (500,500)) and partial-status chunks (e.g. (-3,-3)) untouched.
  activeServer.sendConsole("forceload add -16 -16 15 15");
  await activeServer.waitForLog(
    /Marked 4 chunks?.*forceloaded|Marked 4 chunks in minecraft:overworld/,
  );
  activeServer.sendConsole("forceload remove -16 -16 15 15");
  await activeServer.waitForLog(
    /Unmarked 4 chunks?.*forceloaded|Unmarked 4 chunks in minecraft:overworld/,
  );

  const boot1Logs = activeServer.getLogs();
  assert.match(boot1Logs, /mode=read-only.*worldMutations=0.*ipc=uds-read-only/);

  // Verify POSIX permissions on runtime & data files
  assert.equal(fs.statSync(OBS_RUNTIME_DIR).mode & 0o777, 0o700);
  assert.equal(fs.statSync(OBS_DATA_DIR).mode & 0o777, 0o700);
  assert.ok(fs.lstatSync(socketPath).isSocket());
  assert.equal(fs.lstatSync(socketPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(serverIdentityPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(causalSeqPath).mode & 0o777, 0o600);

  const token1 = readSecretFileTrimmed(tokenPath);
  const secretHex = readSecretFileTrimmed(secretPath);
  assert.match(token1, /^[0-9a-f]{64}$/);
  assert.match(secretHex, /^[0-9a-f]{64}$/);
  assert.notEqual(token1, secretHex);

  const id1 = extractWorldIdentityFromLog(boot1Logs);
  const serverIdJson = JSON.parse(fs.readFileSync(serverIdentityPath, "utf8"));
  assert.equal(serverIdJson.serverInstanceId, id1.serverInstanceId);
  assert.equal(
    id1.canonicalWorldId,
    `mc-paper:${id1.serverInstanceId}:${id1.worldUid}:${id1.dimensionKey}`,
  );
  assert.equal(id1.dimensionKey, "minecraft:overworld");
  assert.equal(id1.minY, -64);
  assert.equal(id1.maxY, 320);

  // Auth & wrong world / wrong session rejections
  {
    const unauth = new UdsNdjsonClient(socketPath);
    await unauth.connect();
    const r = await unauth.call("u1", "bridge.health", { sessionEpoch: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "FORBIDDEN");
    unauth.close();
  }
  {
    const { client, res } = await connectReadOnlyHandshake(
      socketPath,
      "0".repeat(64),
      id1.canonicalWorldId,
      "bad-tok",
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "FORBIDDEN");
    client.close();
  }
  {
    const wrongExpected = `mc-paper:${id1.serverInstanceId}:99999999-9999-9999-9999-999999999999:minecraft:overworld`;
    const { client, res } = await connectReadOnlyHandshake(
      socketPath,
      token1,
      wrongExpected,
      "bad-world",
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "FORBIDDEN");
    client.close();
  }

  // Authenticated read-only session
  const { client, res: hs1 } = await connectReadOnlyHandshake(
    socketPath,
    token1,
    id1.canonicalWorldId,
    "obs-client-1",
  );
  assert.equal(hs1.ok, true);
  assert.equal(hs1.value.mode, "read-only");
  assert.equal(hs1.value.pocMode, false);
  assert.equal(hs1.value.canonicalWorldId, id1.canonicalWorldId);
  assert.deepEqual(hs1.value.capabilities.writableBlocks, []);
  assert.equal(hs1.value.capabilities.conditionalWrite, false);
  assert.equal(hs1.value.capabilities.exclusiveEditing, false);
  const epoch1 = hs1.value.sessionEpoch;
  assert.ok(epoch1 >= 1);

  // Health OK vs wrong sessionEpoch FORBIDDEN
  const healthOk = await client.call("hp-ok", "bridge.health", { sessionEpoch: epoch1 });
  assert.equal(healthOk.ok, true);
  assert.equal(healthOk.value.ready, true);
  assert.equal(healthOk.value.worldLoaded, true);
  assert.equal(healthOk.value.pluginCount, 1);
  assert.equal(healthOk.value.unexpectedPluginCount, 0);
  assert.equal(healthOk.value.exclusiveEditing, false);

  const healthBadEpoch = await client.call("hp-bad", "bridge.health", {
    sessionEpoch: epoch1 + 10,
  });
  assert.equal(healthBadEpoch.ok, false);
  assert.equal(healthBadEpoch.error.code, "FORBIDDEN");

  // Re-handshake on authenticated socket -> FORBIDDEN (test on dedicated socket so client stays open)
  {
    const { client: cRe, res: hsRe } = await connectReadOnlyHandshake(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "obs-rehs",
    );
    assert.equal(hsRe.ok, true);
    const secondHs = await cRe.call("hs-again", "bridge.handshake", {
      token: token1,
      clientSessionId: "obs-rehs",
      expectedCanonicalWorldId: id1.canonicalWorldId,
    });
    assert.equal(secondHs.ok, false);
    assert.equal(secondHs.error.code, "FORBIDDEN");
    cRe.close();
  }

  // Verify ALL PoC & write methods are rejected with UNSUPPORTED in read-only mode
  for (const method of [
    "poc.applyConditional",
    "poc.readRegion",
    "poc.checkpointStatus",
    "world.applyBlock",
    "world.resolveWrite",
    "world.verifyOwnership",
    "server.execCommand",
  ]) {
    const blocked = await client.call(`blk-${method}`, method, {});
    assert.equal(blocked.ok, false, `Expected ${method} to be rejected in read-only mode`);
    assert.equal(blocked.error.code, "UNSUPPORTED");
  }

  report.boot1_identityAndAuth = {
    canonicalWorldIdFormatVerified: true,
    posix0700And0600Verified: true,
    unauthAndWrongTokenForbidden: true,
    wrongExpectedWorldForbidden: true,
    wrongSessionEpochForbidden: true,
    reHandshakeForbidden: true,
    pocAndWriteMethodsUnsupported: true,
  };

  // Helper for world.readRegion
  let lastCausalSeq = 0;
  let reqSeq = 0;
  async function readRegion(region, observationId, overrides = {}) {
    reqSeq += 1;
    const startedAt = overrides.startedAt ?? new Date().toISOString();
    const payload = {
      worldUid: overrides.worldUid ?? id1.worldUid,
      region,
      observationId,
      startedAt,
      ...(overrides.sessionEpoch !== undefined ? { sessionEpoch: overrides.sessionEpoch } : {}),
    };
    const meta = await client.callWithMeta(`rd-${reqSeq}`, "world.readRegion", payload);
    return { ...meta, startedAt };
  }

  // Case A: 100 cells air footprint (0,0,0)~(4,3,4)
  {
    const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } };
    const { response, startedAt, wireBytes } = await readRegion(region, "obs-100-air");
    assert.equal(response.ok, true);
    assert.equal(response.value.cells.length, 100);
    assert.ok(wireBytes <= 262_144);
    assert.ok(response.value.cells.every((c) => c.block === "minecraft:air"));
    assert.ok(response.value.causalSeq > lastCausalSeq);
    lastCausalSeq = response.value.causalSeq;
    verifyReadResultWithTsContracts(
      response.value,
      secretHex,
      id1,
      region,
      "obs-100-air",
      startedAt,
    );
  }

  // Case B: 100 cells ground strata (0,-64,0)~(4,-61,4)
  let savedBoot1Receipt = null;
  {
    const region = { min: { x: 0, y: -64, z: 0 }, max: { x: 4, y: -61, z: 4 } };
    const { response, startedAt } = await readRegion(region, "obs-100-ground");
    assert.equal(response.ok, true);
    assert.equal(response.value.cells.length, 100);
    const byY = new Map();
    for (const c of response.value.cells) {
      if (!byY.has(c.position.y)) byY.set(c.position.y, new Set());
      byY.get(c.position.y).add(c.block);
    }
    assert.deepEqual([...byY.get(-64)], ["minecraft:bedrock"]);
    assert.deepEqual([...byY.get(-63)], ["minecraft:dirt"]);
    assert.deepEqual([...byY.get(-62)], ["minecraft:dirt"]);
    assert.deepEqual([...byY.get(-61)], ["minecraft:grass_block"]);
    assert.ok(response.value.causalSeq > lastCausalSeq);
    lastCausalSeq = response.value.causalSeq;
    verifyReadResultWithTsContracts(
      response.value,
      secretHex,
      id1,
      region,
      "obs-100-ground",
      startedAt,
    );
    savedBoot1Receipt = response.value;
  }

  // Case C: Pure negative single-chunk boundary (-16,-64,-16)~(-1,-61,-1) -> 1024 cells, 1 chunk
  {
    const region = { min: { x: -16, y: -64, z: -16 }, max: { x: -1, y: -61, z: -1 } };
    const { response, startedAt } = await readRegion(region, "obs-neg-1chunk");
    assert.equal(response.ok, true, `obs-neg-1chunk failed: ${JSON.stringify(response.error)}`);
    assert.equal(response.value.cells.length, 1024);
    assert.equal(response.value.chunkCount, 1);
    assert.ok(response.value.causalSeq > lastCausalSeq);
    lastCausalSeq = response.value.causalSeq;
    verifyReadResultWithTsContracts(
      response.value,
      secretHex,
      id1,
      region,
      "obs-neg-1chunk",
      startedAt,
    );
  }

  // Case D & F: 4096 cells crossing origin & negative 4 chunks + adjacent 4-way partition comparison
  {
    const fullRegion = { min: { x: -8, y: -64, z: -8 }, max: { x: 7, y: -49, z: 7 } };
    const fullRes = await readRegion(fullRegion, "obs-4096-full-4chunk");
    assert.equal(
      fullRes.response.ok,
      true,
      `obs-4096-full-4chunk failed: ${JSON.stringify(fullRes.response.error)}`,
    );
    assert.equal(fullRes.response.value.cells.length, 4096);
    assert.equal(fullRes.response.value.chunkCount, 4);
    assert.ok(fullRes.wireBytes <= 262_144);
    assert.ok(fullRes.response.value.causalSeq > lastCausalSeq);
    lastCausalSeq = fullRes.response.value.causalSeq;
    verifyReadResultWithTsContracts(
      fullRes.response.value,
      secretHex,
      id1,
      fullRegion,
      "obs-4096-full-4chunk",
      fullRes.startedAt,
    );

    const partitions = [
      {
        id: "obs-part-nw",
        region: { min: { x: -8, y: -64, z: -8 }, max: { x: -1, y: -49, z: -1 } },
      },
      { id: "obs-part-sw", region: { min: { x: -8, y: -64, z: 0 }, max: { x: -1, y: -49, z: 7 } } },
      { id: "obs-part-ne", region: { min: { x: 0, y: -64, z: -8 }, max: { x: 7, y: -49, z: -1 } } },
      { id: "obs-part-se", region: { min: { x: 0, y: -64, z: 0 }, max: { x: 7, y: -49, z: 7 } } },
    ];

    const fullMap = new Map();
    for (const c of fullRes.response.value.cells) {
      fullMap.set(`${c.position.x},${c.position.y},${c.position.z}`, c.block);
    }

    const combinedCells = [];
    const seenKeys = new Set();
    const provenanceSet = new Set([fullRes.response.value.adapterProvenance]);
    const causalSeqSet = new Set([fullRes.response.value.causalSeq]);
    const snapshotHashSet = new Set([fullRes.response.value.snapshotHash]);
    let duplicates = 0;
    let mismatches = 0;

    for (const part of partitions) {
      const partRes = await readRegion(part.region, part.id);
      assert.equal(
        partRes.response.ok,
        true,
        `${part.id} failed: ${JSON.stringify(partRes.response.error)}`,
      );
      assert.equal(partRes.response.value.cells.length, 1024);
      assert.equal(partRes.response.value.chunkCount, 1);
      assert.ok(partRes.response.value.causalSeq > lastCausalSeq);
      lastCausalSeq = partRes.response.value.causalSeq;

      verifyReadResultWithTsContracts(
        partRes.response.value,
        secretHex,
        id1,
        part.region,
        part.id,
        partRes.startedAt,
      );

      provenanceSet.add(partRes.response.value.adapterProvenance);
      causalSeqSet.add(partRes.response.value.causalSeq);
      snapshotHashSet.add(partRes.response.value.snapshotHash);

      for (const c of partRes.response.value.cells) {
        const key = `${c.position.x},${c.position.y},${c.position.z}`;
        if (seenKeys.has(key)) {
          duplicates += 1;
        }
        seenKeys.add(key);
        if (fullMap.get(key) !== c.block) {
          mismatches += 1;
        }
        combinedCells.push(c);
      }
    }

    const missing = fullMap.size - seenKeys.size;
    assert.equal(duplicates, 0);
    assert.equal(missing, 0);
    assert.equal(mismatches, 0);
    assert.equal(provenanceSet.size, 5, "Full + 4 partitions must retain 5 distinct receipts");
    assert.equal(causalSeqSet.size, 5, "Full + 4 partitions must have 5 distinct causalSeqs");
    assert.equal(snapshotHashSet.size, 5, "Full + 4 partitions must have 5 distinct region hashes");

    const combinedHash = computeSnapshotHash({
      worldId: id1.canonicalWorldId,
      region: fullRegion,
      cells: combinedCells,
    });
    assert.equal(combinedHash, fullRes.response.value.snapshotHash);

    report.boot1_partitionComparison = {
      fullCells: 4096,
      partitionCount: 4,
      cellsPerPartition: 1024,
      missing: 0,
      duplicates: 0,
      blockMismatches: 0,
      combinedSnapshotHashMatchesFull: true,
      distinctReceiptsRetained: provenanceSet.size,
    };
  }

  // Case E: 4096 cells origin air cube (0,0,0)~(15,15,15) and all-negative (-16,-64,-16)~(-1,-49,-1)
  {
    const origin4096 = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } };
    const rOrig = await readRegion(origin4096, "obs-4096-origin");
    assert.equal(
      rOrig.response.ok,
      true,
      `obs-4096-origin failed: ${JSON.stringify(rOrig.response.error)}`,
    );
    assert.equal(rOrig.response.value.cells.length, 4096);
    assert.equal(rOrig.response.value.chunkCount, 1);
    assert.ok(rOrig.wireBytes <= 262_144);
    lastCausalSeq = rOrig.response.value.causalSeq;
    verifyReadResultWithTsContracts(
      rOrig.response.value,
      secretHex,
      id1,
      origin4096,
      "obs-4096-origin",
      rOrig.startedAt,
    );

    const neg4096 = { min: { x: -16, y: -64, z: -16 }, max: { x: -1, y: -49, z: -1 } };
    const rNeg = await readRegion(neg4096, "obs-4096-all-neg");
    assert.equal(
      rNeg.response.ok,
      true,
      `obs-4096-all-neg failed: ${JSON.stringify(rNeg.response.error)}`,
    );
    assert.equal(rNeg.response.value.cells.length, 4096);
    assert.equal(rNeg.response.value.chunkCount, 1);
    assert.ok(rNeg.wireBytes <= 262_144);
    lastCausalSeq = rNeg.response.value.causalSeq;
    verifyReadResultWithTsContracts(
      rNeg.response.value,
      secretHex,
      id1,
      neg4096,
      "obs-4096-all-neg",
      rNeg.startedAt,
    );

    report.boot1_observations = {
      house100AirVerified: true,
      ground100StrataVerified: true,
      negative1ChunkVerified: true,
      origin4096Verified: true,
      negative4Chunk4096Verified: true,
      allNegative4096Verified: true,
      tsSha256AndHmacCrossVerified: true,
    };
  }

  // Case G: Real Paper error injection tests
  {
    // Wrong worldUid -> FORBIDDEN
    const badUid = await readRegion(
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      "err-bad-uid",
      { worldUid: "99999999-9999-9999-9999-999999999999" },
    );
    assert.equal(badUid.response.ok, false);
    assert.equal(badUid.response.error.code, "FORBIDDEN");

    // Wrong sessionEpoch on world.readRegion -> FORBIDDEN
    const badEp = await readRegion(
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      "err-bad-epoch",
      { sessionEpoch: epoch1 + 7 },
    );
    assert.equal(badEp.response.ok, false);
    assert.equal(badEp.response.error.code, "FORBIDDEN");

    // Axis 17 -> LIMIT_EXCEEDED
    const axis17 = await readRegion(
      { min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 0, z: 0 } },
      "err-axis-17",
    );
    assert.equal(axis17.response.ok, false);
    assert.equal(axis17.response.error.code, "LIMIT_EXCEEDED");

    // Below minY (-65) -> OUT_OF_BOUNDS
    const lowY = await readRegion(
      { min: { x: 0, y: -65, z: 0 }, max: { x: 0, y: -64, z: 0 } },
      "err-low-y",
    );
    assert.equal(lowY.response.ok, false);
    assert.equal(lowY.response.error.code, "OUT_OF_BOUNDS");

    // Exclusive maxY (320) -> OUT_OF_BOUNDS; inclusive maxY (319) -> OK
    const highY = await readRegion(
      { min: { x: 0, y: 319, z: 0 }, max: { x: 0, y: 320, z: 0 } },
      "err-high-y",
    );
    assert.equal(highY.response.ok, false);
    assert.equal(highY.response.error.code, "OUT_OF_BOUNDS");

    const topOk = await readRegion(
      { min: { x: 0, y: 319, z: 0 }, max: { x: 0, y: 319, z: 0 } },
      "ok-top-y319",
    );
    assert.equal(topOk.response.ok, true);
    assert.equal(topOk.response.value.cells[0].block, "minecraft:air");
    lastCausalSeq = topOk.response.value.causalSeq;

    // Ungenerated far chunk (500, 500) -> WORLD_UNAVAILABLE and zero .mca creation (generate=false!)
    const farMcaPath = path.join(OBS_SERVER_DIR, INITIAL_WORLD_NAME, "region", "r.15.15.mca");
    assert.equal(fs.existsSync(farMcaPath), false);
    const ungen = await readRegion(
      { min: { x: 8000, y: 0, z: 8000 }, max: { x: 8000, y: 0, z: 8000 } },
      "err-ungen-chunk",
    );
    assert.equal(ungen.response.ok, false);
    assert.equal(ungen.response.error.code, "WORLD_UNAVAILABLE");
    assert.equal(
      fs.existsSync(farMcaPath),
      false,
      "generate=false MUST NOT generate r.15.15.mca on disk",
    );

    // Invalid startedAt (future & malformed) -> INVALID_INPUT
    const futureTs = await readRegion(
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      "err-future-ts",
      { startedAt: "2099-01-01T00:00:00.000Z" },
    );
    assert.equal(futureTs.response.ok, false);
    assert.equal(futureTs.response.error.code, "INVALID_INPUT");

    const badDate = await readRegion(
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      "err-bad-date",
      { startedAt: "2026-02-30T00:00:00.000Z" },
    );
    assert.equal(badDate.response.ok, false);
    assert.equal(badDate.response.error.code, "INVALID_INPUT");

    report.boot1_errorInjection = {
      wrongWorldUidForbidden: true,
      wrongReadSessionEpochForbidden: true,
      axis17LimitExceeded: true,
      belowMinYOutOfBounds: true,
      atExclusiveMaxYOutOfBounds: true,
      atInclusiveMaxY319Ok: true,
      ungeneratedChunkWorldUnavailableNoMcaCreated: true,
      invalidStartedAtRejected: true,
    };
  }

  // Case H: Quantitative measurements (1 / 100 / 512 / 1024 / 2048 / 4096 cells, 5 runs each)
  const benchCases = [
    {
      label: "1 cell (1 chunk)",
      cells: 1,
      region: { min: { x: 0, y: -64, z: 0 }, max: { x: 0, y: -64, z: 0 } },
    },
    {
      label: "100 cells 5x4x5 ground (1 chunk)",
      cells: 100,
      region: { min: { x: 0, y: -64, z: 0 }, max: { x: 4, y: -61, z: 4 } },
    },
    {
      label: "512 cells 8x8x8 ground+air (1 chunk)",
      cells: 512,
      region: { min: { x: 0, y: -64, z: 0 }, max: { x: 7, y: -57, z: 7 } },
    },
    {
      label: "1024 cells 16x4x16 ground (4 chunks, neg+origin)",
      cells: 1024,
      region: { min: { x: -8, y: -64, z: -8 }, max: { x: 7, y: -61, z: 7 } },
    },
    {
      label: "2048 cells 16x8x16 ground+air (4 chunks, neg+origin)",
      cells: 2048,
      region: { min: { x: -8, y: -64, z: -8 }, max: { x: 7, y: -57, z: 7 } },
    },
    {
      label: "4096 cells 16x16x16 air (1 chunk, origin)",
      cells: 4096,
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } },
    },
    {
      label: "4096 cells 16x16x16 ground+air (4 chunks, neg+origin)",
      cells: 4096,
      region: { min: { x: -8, y: -64, z: -8 }, max: { x: 7, y: -49, z: 7 } },
    },
    {
      label: "4096 cells 16x16x16 ground+air (1 chunk, all-negative)",
      cells: 4096,
      region: { min: { x: -16, y: -64, z: -16 }, max: { x: -1, y: -49, z: -1 } },
    },
  ];

  const RUNS_PER_BENCH = 5;
  for (const bc of benchCases) {
    const wireSizes = [];
    const latencies = [];
    const tickScanMs = [];
    let chunkCount = 0;

    for (let i = 0; i < RUNS_PER_BENCH; i += 1) {
      const obsId = `bench-${bc.cells}-${i}`;
      const r = await readRegion(bc.region, obsId);
      assert.equal(
        r.response.ok,
        true,
        `Bench ${bc.label} (run ${i}) failed: ${JSON.stringify(r.response.error)}`,
      );
      assert.equal(r.response.value.cells.length, bc.cells);
      assert.ok(r.wireBytes <= 262_144, `Bench ${bc.label} exceeded 256 KiB: ${r.wireBytes}`);
      assert.ok(r.response.value.causalSeq > lastCausalSeq);
      lastCausalSeq = r.response.value.causalSeq;
      chunkCount = r.response.value.chunkCount;
      wireSizes.push(r.wireBytes);
      latencies.push(r.latencyMs);
      tickScanMs.push(r.response.value.scanDurationNanos / 1_000_000);
    }

    report.boot1_measurements.push({
      label: bc.label,
      cells: bc.cells,
      chunks: chunkCount,
      runs: RUNS_PER_BENCH,
      wireBytesMax: Math.max(...wireSizes),
      wireBytesMin: Math.min(...wireSizes),
      pctOf256KiB: Number(((Math.max(...wireSizes) / 262_144) * 100).toFixed(2)),
      latencyMs: summarizeNumbers(latencies),
      mainThreadScanMs: summarizeNumbers(tickScanMs),
    });
  }

  client.close();
  const boot1Exit = await activeServer.stopClean();
  activeServer = null;

  // Verify ZERO secret/token exposure in full server logs and cleanup of runtime files
  assert.equal(boot1Exit.logs.includes(token1), false, "bridge.token must NEVER appear in logs");
  assert.equal(
    boot1Exit.logs.includes(secretHex),
    false,
    "bridge.secret must NEVER appear in logs",
  );
  assert.equal(fs.existsSync(socketPath), false, "bridge.sock must be cleaned on clean stop");
  assert.equal(fs.existsSync(tokenPath), false, "bridge.token must be cleaned on clean stop");
  assert.equal(fs.existsSync(secretPath), true, "bridge.secret must persist across restarts");
  assert.equal(fs.existsSync(serverIdentityPath), true, "server-identity.json must persist");
  assert.equal(fs.existsSync(causalSeqPath), true, "causal-seq.json must persist");

  const boot1FinalCausalSeq = lastCausalSeq;

  // =========================================================================
  // BOOT 2: Clean Restart + World Folder Rename (same uid.dat -> same canonicalWorldId!)
  // =========================================================================
  fs.renameSync(
    path.join(OBS_SERVER_DIR, INITIAL_WORLD_NAME),
    path.join(OBS_SERVER_DIR, RENAMED_WORLD_NAME),
  );
  writeServerProperties(RENAMED_WORLD_NAME);
  writeReadOnlyPluginConfig({
    worldName: RENAMED_WORLD_NAME,
    expectedCanonicalWorldId: id1.canonicalWorldId,
  });

  activeServer = startPaperServer();
  await activeServer.waitReady();

  const token2 = readSecretFileTrimmed(tokenPath);
  assert.notEqual(token2, token1, "bridge.token MUST rotate on restart");
  assert.equal(
    readSecretFileTrimmed(secretPath),
    secretHex,
    "bridge.secret MUST persist unchanged",
  );

  const id2 = extractWorldIdentityFromLog(activeServer.getLogs());
  assert.equal(id2.serverInstanceId, id1.serverInstanceId);
  assert.equal(id2.worldUid, id1.worldUid, "Folder rename MUST preserve worldUid");
  assert.equal(
    id2.canonicalWorldId,
    id1.canonicalWorldId,
    "Folder rename MUST preserve canonicalWorldId",
  );
  assert.equal(id2.worldName, RENAMED_WORLD_NAME);

  // Old token from Boot 1 rejected
  {
    const { client: cOld, res: rOld } = await connectReadOnlyHandshake(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "stale-token",
    );
    assert.equal(rOld.ok, false);
    assert.equal(rOld.error.code, "FORBIDDEN");
    cOld.close();
  }

  // Handshake with original Boot 1 canonicalWorldId SUCCEEDS after folder rename
  const { client: c2, res: hs2 } = await connectReadOnlyHandshake(
    socketPath,
    token2,
    id1.canonicalWorldId,
    "obs-client-2",
  );
  assert.equal(hs2.ok, true);
  assert.equal(hs2.value.worldName, RENAMED_WORLD_NAME);
  assert.equal(hs2.value.causalSeq, boot1FinalCausalSeq);

  const startedAtBoot2 = new Date().toISOString();
  const boot2Read = await c2.call("b2-rd1", "world.readRegion", {
    worldUid: id1.worldUid,
    region: { min: { x: 0, y: -64, z: 0 }, max: { x: 4, y: -61, z: 4 } },
    observationId: "obs-boot2-after-rename",
    startedAt: startedAtBoot2,
  });
  assert.equal(boot2Read.ok, true);
  assert.equal(
    boot2Read.value.causalSeq,
    boot1FinalCausalSeq + 1,
    "causalSeq MUST continue strictly monotonically across restart without reuse",
  );
  assert.equal(boot2Read.value.snapshotHash, savedBoot1Receipt.snapshotHash);
  verifyReadResultWithTsContracts(
    boot2Read.value,
    secretHex,
    id2,
    { min: { x: 0, y: -64, z: 0 }, max: { x: 4, y: -61, z: 4 } },
    "obs-boot2-after-rename",
    startedAtBoot2,
  );

  // Pre-restart Boot 1 receipt MUST still verify with persisted bridge.secret
  const recomputedBoot1Prov = computeExpectedMcObsV2(secretHex, {
    serverInstanceId: savedBoot1Receipt.serverInstanceId,
    canonicalWorldId: savedBoot1Receipt.canonicalWorldId,
    observationId: savedBoot1Receipt.observationId,
    region: savedBoot1Receipt.region,
    snapshotHash: savedBoot1Receipt.snapshotHash,
    startedAt: savedBoot1Receipt.startedAt,
    observedAt: savedBoot1Receipt.observedAt,
    causalSeq: savedBoot1Receipt.causalSeq,
  });
  assert.ok(timingSafeStringEqual(recomputedBoot1Prov, savedBoot1Receipt.adapterProvenance));

  const boot2FinalCausalSeq = boot2Read.value.causalSeq;
  c2.close();
  const boot2Exit = await activeServer.stopClean();
  activeServer = null;
  assert.equal(boot2Exit.logs.includes(token2), false);
  assert.equal(boot2Exit.logs.includes(secretHex), false);

  report.boot2_restartAndRename = {
    tokenRotatedOldTokenRejected: true,
    secretPersistedAndPriorReceiptStillValid: true,
    worldRenamedFrom: INITIAL_WORLD_NAME,
    worldRenamedTo: RENAMED_WORLD_NAME,
    canonicalWorldIdPreserved: true,
    causalSeqBeforeRestart: boot1FinalCausalSeq,
    causalSeqAfterRestart: boot2FinalCausalSeq,
  };

  // =========================================================================
  // BOOT 3: World Replacement (same folder name, brand new uid.dat -> old world FORBIDDEN!)
  // =========================================================================
  fs.rmSync(path.join(OBS_SERVER_DIR, RENAMED_WORLD_NAME), { recursive: true, force: true });
  writeReadOnlyPluginConfig({ worldName: RENAMED_WORLD_NAME });

  activeServer = startPaperServer();
  await activeServer.waitReady();

  const token3 = readSecretFileTrimmed(tokenPath);
  const id3 = extractWorldIdentityFromLog(activeServer.getLogs());
  assert.equal(id3.serverInstanceId, id1.serverInstanceId, "serverInstanceId must remain same");
  assert.notEqual(id3.worldUid, id1.worldUid, "Replaced world MUST have a new worldUid");
  assert.notEqual(
    id3.canonicalWorldId,
    id1.canonicalWorldId,
    "Replaced world MUST have a new canonicalWorldId",
  );

  // Client expecting old world -> REJECTED with FORBIDDEN at handshake!
  {
    const { client: cOldWorld, res: rOldWorld } = await connectReadOnlyHandshake(
      socketPath,
      token3,
      id1.canonicalWorldId,
      "stale-world-client",
    );
    assert.equal(rOldWorld.ok, false);
    assert.equal(rOldWorld.error.code, "FORBIDDEN");
    cOldWorld.close();
  }

  // Client expecting new world -> handshake OK, old worldUid in readRegion FORBIDDEN, new worldUid OK
  const { client: c3, res: hs3 } = await connectReadOnlyHandshake(
    socketPath,
    token3,
    id3.canonicalWorldId,
    "new-world-client",
  );
  assert.equal(hs3.ok, true);

  const staleUidRead = await c3.call("b3-old-uid", "world.readRegion", {
    worldUid: id1.worldUid,
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    observationId: "obs-stale-uid",
    startedAt: new Date().toISOString(),
  });
  assert.equal(staleUidRead.ok, false);
  assert.equal(staleUidRead.error.code, "FORBIDDEN");

  const startedAtBoot3 = new Date().toISOString();
  const newWorldRead = await c3.call("b3-new-uid", "world.readRegion", {
    worldUid: id3.worldUid,
    region: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    observationId: "obs-new-world",
    startedAt: startedAtBoot3,
  });
  assert.equal(newWorldRead.ok, true);
  assert.equal(newWorldRead.value.causalSeq, boot2FinalCausalSeq + 1);
  verifyReadResultWithTsContracts(
    newWorldRead.value,
    secretHex,
    id3,
    { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    "obs-new-world",
    startedAtBoot3,
  );

  c3.close();
  const boot3Exit = await activeServer.stopClean();
  activeServer = null;
  assert.equal(boot3Exit.logs.includes(token3), false);
  assert.equal(boot3Exit.logs.includes(secretHex), false);

  report.boot3_worldReplacement = {
    sameFolderNameReplacedWorldChangedUid: true,
    oldCanonicalWorldIdHandshakeForbidden: true,
    oldWorldUidReadForbidden: true,
    newWorldObservedMonotonicCausalSeq: newWorldRead.value.causalSeq,
  };

  // =========================================================================
  // BOOT 4: Server-side expectedCanonicalWorldId mismatch -> Fail-Closed onEnable
  // =========================================================================
  writeReadOnlyPluginConfig({
    worldName: RENAMED_WORLD_NAME,
    expectedCanonicalWorldId: id1.canonicalWorldId, // Old world ID vs Boot 3 replaced world
  });

  activeServer = startPaperServer();
  await activeServer.waitReady();

  const boot4Logs = activeServer.getLogs();
  assert.match(boot4Logs, /INIT_FAILED code=READ_ONLY_INIT_FAILED/);
  assert.equal(
    fs.existsSync(socketPath),
    false,
    "UDS socket MUST NOT open when server-side expectedCanonicalWorldId mismatches",
  );

  const boot4Exit = await activeServer.stopClean();
  activeServer = null;
  assert.equal(boot4Exit.logs.includes(secretHex), false);

  report.boot4_startupGuard = {
    serverSideExpectedWorldMismatchFailClosed: true,
    socketNotOpened: true,
  };

  console.log(JSON.stringify({ status: "PASS", blockWrites: 0, report }, null, 2));
} finally {
  if (
    activeServer &&
    activeServer.child.exitCode === null &&
    activeServer.child.signalCode === null
  ) {
    try {
      await activeServer.stopClean();
    } catch {
      activeServer.child.kill("SIGTERM");
    }
  }
}
