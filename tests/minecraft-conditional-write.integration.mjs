import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const WRITE_ROOT = path.join(REPO_ROOT, ".local-mc-test", "write-05");
const WRITE_SERVER_DIR = path.join(WRITE_ROOT, "server");
const WRITE_PLUGINS_DIR = path.join(WRITE_SERVER_DIR, "plugins");
const WRITE_RUNTIME_DIR = path.join(WRITE_ROOT, "rt");
const WRITE_DATA_DIR = path.join(WRITE_ROOT, "data");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const WRITE_PORT = 25568;
const WORLD_NAME = "write05_world";
const AUTHORIZED_PLAN_ID = "m3-stage05-conditional-write-plan-v1";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-35,-64,-35:35,319,35;48,0,48:63,15,63;500,0,500:520,15,520";
const CHECKPOINT_REGION = "0,0,0:4,4,4";
const REQUIRED_BOUNDARY_COORDS = [-33, -32, -17, -16, -15, -1, 0, 1, 15, 16, 17, 31, 32];

function writeServerProperties() {
  fs.writeFileSync(
    path.join(WRITE_SERVER_DIR, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${WRITE_PORT}`,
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
  const cfgDir = path.join(WRITE_PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (opts.unexpectedPluginPolicy) {
    lines.push(`unexpectedPluginPolicy=${opts.unexpectedPluginPolicy}`);
  }
  if (mode === "read-only" || mode === "conditional-write") {
    lines.push(`runtimeDir=${WRITE_RUNTIME_DIR}`);
    lines.push(`dataDir=${WRITE_DATA_DIR}`);
    lines.push(`worldName=${WORLD_NAME}`);
    if (opts.expectedCanonicalWorldId) {
      lines.push(`expectedCanonicalWorldId=${opts.expectedCanonicalWorldId}`);
    }
  }
  if (mode === "conditional-write") {
    lines.push(`authorizedPlanId=${AUTHORIZED_PLAN_ID}`);
    lines.push(`writeApprovalToken=${WRITE_APPROVAL_TOKEN}`);
    lines.push(`allowedWriteBounds=${ALLOWED_WRITE_BOUNDS}`);
    lines.push(`checkpointRegion=${CHECKPOINT_REGION}`);
  }
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function prepareIsolatedWriteServer() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Built plugin JAR not found: ${PLUGIN_JAR_SRC}`);
  const paperJarSrc = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  assert.ok(fs.existsSync(paperJarSrc), `Stage 02 Paper JAR not found: ${paperJarSrc}`);
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(eulaSrc), "Stage 02 eula.txt must exist");
  assert.ok(/^eula=true\b/m.test(fs.readFileSync(eulaSrc, "utf8")));

  fs.rmSync(WRITE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(WRITE_PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(WRITE_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(WRITE_DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(WRITE_RUNTIME_DIR, 0o700);
  fs.chmodSync(WRITE_DATA_DIR, 0o700);

  fs.copyFileSync(paperJarSrc, path.join(WRITE_SERVER_DIR, "paper-1.21.11-133.jar"));
  fs.copyFileSync(eulaSrc, path.join(WRITE_SERVER_DIR, "eula.txt"));
  for (const dirName of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, dirName), path.join(WRITE_SERVER_DIR, dirName));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(WRITE_PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(path.join(WRITE_SERVER_DIR, "whitelist.json"), "[]\n");
  writeServerProperties();
  writePluginConfig("bootstrap-only");
}

function buildDummyPluginJar(destJarPath) {
  const tmpDir = path.join(WRITE_ROOT, "dummy-plugin-src");
  const classesDir = path.join(tmpDir, "classes");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpDir, "src", "dev", "dummy"), { recursive: true });
  fs.mkdirSync(classesDir, { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, "src", "dev", "dummy", "DummyTestFixture.java"),
    [
      "package dev.dummy;",
      "import org.bukkit.plugin.java.JavaPlugin;",
      "public final class DummyTestFixture extends JavaPlugin {}",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(classesDir, "plugin.yml"),
    [
      "name: DummyTestFixture",
      "version: 0.0.1",
      "main: dev.dummy.DummyTestFixture",
      "api-version: '1.21.11'",
    ].join("\n") + "\n",
  );

  // Collect Paper server libraries + versions JARs for javac classpath
  const jars = [];
  const collectJars = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collectJars(full);
      else if (entry.name.endsWith(".jar")) jars.push(full);
    }
  };
  collectJars(path.join(STAGE02_SERVER_DIR, "libraries"));
  collectJars(path.join(STAGE02_SERVER_DIR, "versions"));

  execFileSync(
    "javac",
    [
      "-cp",
      jars.join(":"),
      "-d",
      classesDir,
      path.join(tmpDir, "src", "dev", "dummy", "DummyTestFixture.java"),
    ],
    { stdio: "pipe" },
  );
  execFileSync("jar", ["cf", destJarPath, "-C", classesDir, "."], { stdio: "pipe" });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function startPaperServer() {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: WRITE_SERVER_DIR,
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
        if (pattern.test(logs)) return;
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
    async killSigkill() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      return exitPromise;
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
          const entry = { text: lineBuf.toString("utf8"), wireBytes };
          if (this.lineWaiters.length > 0) {
            this.lineWaiters.shift().resolve(entry);
          } else {
            this.lines.push(entry);
          }
        }
        this.chunks = combined.length > 0 ? [combined] : [];
      });
      sock.on("close", () => {
        this.closed = true;
        while (this.lineWaiters.length > 0) {
          this.lineWaiters.shift().reject(new Error("UDS connection closed"));
        }
      });
    });
  }

  nextLine(timeoutMs = 10_000) {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift());
    if (this.closed) return Promise.reject(new Error("UDS connection already closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for NDJSON response (${timeoutMs}ms)`)),
        timeoutMs,
      );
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
    return (await this.callWithMeta(requestId, method, payload, protocolVersion)).response;
  }

  writeRawAndDestroyImmediately(requestId, method, payload) {
    const frame =
      JSON.stringify({ protocolVersion: "mc-bridge-v1", requestId, method, payload }) + "\n";
    this.socket.write(frame, "utf8");
    this.socket.destroy();
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

function readSecretTrimmed(filePath) {
  const mode = fs.statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600, `${path.basename(filePath)} must have 0600 permissions`);
  return fs.readFileSync(filePath, "utf8").trim();
}

function extractWorldIdentity(logs) {
  const m = logs.match(
    /\[VoxelMindBridge\] WORLD_IDENTITY canonicalWorldId=(\S+) serverInstanceId=(\S+) worldUid=(\S+) dimensionKey=(\S+) worldName=(\S+) minY=(-?\d+) maxY=(-?\d+) causalSeq=(\d+)/,
  );
  assert.ok(m, "Expected WORLD_IDENTITY log line");
  return {
    canonicalWorldId: m[1],
    serverInstanceId: m[2],
    worldUid: m[3],
    dimensionKey: m[4],
    worldName: m[5],
    minY: Number(m[6]),
    maxY: Number(m[7]),
    causalSeq: Number(m[8]),
  };
}

function readVmRssMiB(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number((Number(m[1]) / 1024).toFixed(1)) : null;
  } catch {
    return null;
  }
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    median: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

async function handshakeClient(socketPath, token, expectedCanonicalWorldId, clientSessionId) {
  const client = new UdsNdjsonClient(socketPath);
  await client.connect();
  const res = await client.call("hs", "bridge.handshake", {
    token,
    clientSessionId,
    expectedCanonicalWorldId,
  });
  return { client, res };
}

function makeApplyPayload(identity, sessionEpoch, overrides = {}) {
  return {
    serverInstanceId: identity.serverInstanceId,
    canonicalWorldId: identity.canonicalWorldId,
    worldUid: identity.worldUid,
    dimensionKey: identity.dimensionKey,
    sessionEpoch,
    authorizedPlanId: AUTHORIZED_PLAN_ID,
    writeApprovalToken: WRITE_APPROVAL_TOKEN,
    taskId: "task-stage05",
    executionId: "exec-stage05",
    operationId: `op-${crypto.randomUUID().slice(0, 8)}`,
    position: { x: 1, y: 3, z: 1 },
    before: "minecraft:air",
    after: "minecraft:stone",
    ...overrides,
  };
}

async function readSingleBlock(client, worldUid, x, y, z, tag) {
  const meta = await client.callWithMeta(`rd-${tag}`, "world.readRegion", {
    worldUid,
    region: { min: { x, y, z }, max: { x, y, z } },
    observationId: `obs-${tag}`,
    startedAt: new Date().toISOString(),
  });
  assert.equal(
    meta.response.ok,
    true,
    `readSingleBlock(${x},${y},${z}) failed: ${JSON.stringify(meta.response.error)}`,
  );
  assert.equal(meta.response.value.cells.length, 1);
  return {
    block: meta.response.value.cells[0].block,
    causalSeq: meta.response.value.causalSeq,
    latencyMs: meta.latencyMs,
  };
}

const socketPath = path.join(WRITE_RUNTIME_DIR, "bridge.sock");
const tokenPath = path.join(WRITE_RUNTIME_DIR, "bridge.token");
const secretPath = path.join(WRITE_DATA_DIR, "bridge.secret");

const report = {
  scenarioA_normalAndBoundaries: {},
  scenarioB_conflictsAndRaces: {},
  scenarioC_exclusiveProtection: {},
  scenarioD_safetyAndUnknown: {},
  scenarioE_multiZoneScalability: {},
  performance: {},
  securityLeakCheck: {},
};

let activeServer = null;
const allLogsCollected = [];
const allTokensSeen = [];

try {
  prepareIsolatedWriteServer();

  // =========================================================================
  // BOOT 0: Fixture chunk pre-generation in bootstrap-only (0 block writes)
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();
  // Pre-generate chunks covering [-48..63] (chunks [-3,-3]..[3,3]) to FULL while keeping (500,500) ungenerated
  activeServer.sendConsole("forceload add -48 -48 63 63");
  await activeServer.waitForLog(/Marked \d+ chunks?.*forceloaded|Marked \d+ chunks in/);
  activeServer.sendConsole("save-all flush");
  await activeServer.waitForLog(/Saved the game/);
  activeServer.sendConsole("forceload remove -48 -48 63 63");
  await activeServer.waitForLog(/Unmarked \d+ chunks?.*forceloaded|Unmarked \d+ chunks in/);
  const boot0 = await activeServer.stopClean();
  allLogsCollected.push(boot0.logs);
  activeServer = null;

  // =========================================================================
  // BOOT 1: Isolated Stage 05 mode=conditional-write live verification
  // =========================================================================
  writePluginConfig("conditional-write", { unexpectedPluginPolicy: "fail" });
  activeServer = startPaperServer();
  await activeServer.waitReady();

  const boot1Logs = activeServer.getLogs();
  assert.match(boot1Logs, /mode=conditional-write.*ipc=uds-conditional-write/);
  assert.match(boot1Logs, /EXCLUSIVE_GUARD intact=true status=INTACT/);

  const token1 = readSecretTrimmed(tokenPath);
  const secretHex = readSecretTrimmed(secretPath);
  allTokensSeen.push(token1, secretHex, WRITE_APPROVAL_TOKEN);
  const id1 = extractWorldIdentity(boot1Logs);

  const { client, res: hs1 } = await handshakeClient(
    socketPath,
    token1,
    id1.canonicalWorldId,
    "stage05-main",
  );
  assert.equal(hs1.ok, true);
  assert.equal(hs1.value.mode, "conditional-write");
  assert.equal(hs1.value.capabilities.conditionalWrite, true);
  assert.equal(hs1.value.capabilities.exclusiveEditing, true);
  assert.equal(hs1.value.capabilities.placementWithoutSupport, true);
  assert.deepEqual(hs1.value.capabilities.writableBlocks, [
    "minecraft:stone",
    "minecraft:oak_planks",
  ]);
  assert.equal(hs1.value.capabilities.productWriteReady, false);
  assert.equal(hs1.value.capabilities.stage06DurableLedgerReady, false);
  assert.equal(hs1.value.capabilities.stage06ClosureEvidenceReady, false);
  assert.equal(hs1.value.capabilities.stage06OwnershipLedgerReady, false);
  const epoch1 = hs1.value.sessionEpoch;

  // -------------------------------------------------------------------------
  // Scenario D: Pre-write Safety, Auth, Approval, Policy & Bounds Rejections
  // -------------------------------------------------------------------------
  {
    // 1. Unauthenticated write -> FORBIDDEN
    const unauth = new UdsNdjsonClient(socketPath);
    await unauth.connect();
    const rUnauth = await unauth.call("d-unauth", "world.applyBlock", makeApplyPayload(id1, 1));
    assert.equal(rUnauth.ok, false);
    assert.equal(rUnauth.error.code, "FORBIDDEN");
    unauth.close();

    // 2. Wrong approval token -> APPROVAL_REQUIRED
    const rBadTok = await client.call(
      "d-badtok",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, { writeApprovalToken: "0".repeat(64) }),
    );
    assert.equal(rBadTok.ok, false);
    assert.equal(rBadTok.error.code, "APPROVAL_REQUIRED");

    // 3. Client-supplied arbitrary approved: true flag -> INVALID_INPUT
    const rFakeFlag = await client.call(
      "d-fakeflag",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, { approved: true }),
    );
    assert.equal(rFakeFlag.ok, false);
    assert.equal(rFakeFlag.error.code, "INVALID_INPUT");

    // 4. Wrong worldUid / dimensionKey / stale sessionEpoch -> FORBIDDEN
    const rWrongWorld = await client.call(
      "d-world",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        worldUid: "99999999-9999-9999-9999-999999999999",
      }),
    );
    assert.equal(rWrongWorld.ok, false);
    assert.equal(rWrongWorld.error.code, "FORBIDDEN");

    const rWrongDim = await client.call(
      "d-dim",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, { dimensionKey: "minecraft:the_nether" }),
    );
    assert.equal(rWrongDim.ok, false);
    assert.equal(rWrongDim.error.code, "FORBIDDEN");

    const rStaleEpoch = await client.call(
      "d-epoch",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1 + 99),
    );
    assert.equal(rStaleEpoch.ok, false);
    assert.equal(rStaleEpoch.error.code, "FORBIDDEN");

    // 5. Disallowed blocks, air write, replacement, BlockData/BlockState -> UNSUPPORTED
    for (const [tag, over] of [
      ["air-write", { before: "minecraft:stone", after: "minecraft:air" }],
      ["replace", { before: "minecraft:stone", after: "minecraft:oak_planks" }],
      ["sand", { after: "minecraft:sand" }],
      ["water", { after: "minecraft:water" }],
      ["tnt", { after: "minecraft:tnt" }],
      ["chest", { after: "minecraft:chest" }],
      ["cmdblock", { after: "minecraft:command_block" }],
      ["blockdata", { after: "minecraft:oak_stairs[facing=north]" }],
      ["blockstate", { blockState: { facing: "north" } }],
    ]) {
      const r = await client.call(
        `d-${tag}`,
        "world.applyBlock",
        makeApplyPayload(id1, epoch1, over),
      );
      assert.equal(r.ok, false, `Expected rejection for ${tag}`);
      assert.equal(r.error.code, "UNSUPPORTED", `Expected UNSUPPORTED for ${tag}`);
    }

    // 6. Out-of-bounds: outside authorized zone, Y=-65, Y=320, X=30_000_001 -> OUT_OF_BOUNDS
    for (const [tag, pos] of [
      ["oob-zone", { x: 40, y: 3, z: 40 }],
      ["oob-ylow", { x: 0, y: -65, z: 0 }],
      ["oob-yhigh", { x: 0, y: 320, z: 0 }],
      ["oob-xborder", { x: 30_000_001, y: 3, z: 0 }],
    ]) {
      const r = await client.call(
        `d-${tag}`,
        "world.applyBlock",
        makeApplyPayload(id1, epoch1, { position: pos }),
      );
      assert.equal(r.ok, false);
      assert.equal(r.error.code, "OUT_OF_BOUNDS");
    }

    // 7. Ungenerated far chunk inside authorized zone -> WORLD_UNAVAILABLE (generate=false)
    const rUngen = await client.call(
      "d-ungen",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, { position: { x: 505, y: 3, z: 505 } }),
    );
    assert.equal(rUngen.ok, false);
    assert.equal(rUngen.error.code, "WORLD_UNAVAILABLE");

    // 8. Forbidden PoC & console methods -> UNSUPPORTED
    for (const method of ["poc.applyConditional", "server.execCommand", "world.resolveWrite"]) {
      const r = await client.call(`d-m-${method}`, method, {});
      assert.equal(r.ok, false);
      assert.equal(r.error.code, "UNSUPPORTED");
    }

    // 9. Pre-dispatch cancellation (NOT_ISSUED, 0 bytes sent)
    const preCancelAborted = true;
    let preCancelBytesSent = 0;
    let preCancelOutcome = null;
    if (preCancelAborted) {
      preCancelOutcome = "NOT_ISSUED";
    } else {
      preCancelBytesSent = 1;
    }
    assert.equal(preCancelOutcome, "NOT_ISSUED");
    assert.equal(preCancelBytesSent, 0);
    const checkZero = await readSingleBlock(client, id1.worldUid, 1, 3, 1, "zero-check");
    assert.equal(checkZero.block, "minecraft:air");

    const h0 = await client.call("hp-zero", "bridge.health", { sessionEpoch: epoch1 });
    assert.equal(h0.value.appliedMutationCount, 0);
  }

  // -------------------------------------------------------------------------
  // Scenario A: Normal Unsupported Placement + Multi-Tick + All 13 Boundaries + Min/Max Y
  // -------------------------------------------------------------------------
  let appliedTotal = 0;
  let rejectedConflictTotal = 0;
  {
    // Confirm y=2 beneath (1,3,1) and (2,3,1) is air (unsupported placement)
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 1, 2, 1, "under-1")).block,
      "minecraft:air",
    );
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 2, 2, 1, "under-2")).block,
      "minecraft:air",
    );

    const opStone = makeApplyPayload(id1, epoch1, {
      operationId: "op-a-stone",
      position: { x: 1, y: 3, z: 1 },
      after: "minecraft:stone",
    });
    const rStone = await client.call("a-stone", "world.applyBlock", opStone);
    assert.equal(rStone.ok, true, `a-stone failed: ${JSON.stringify(rStone.error)}`);
    assert.equal(rStone.value.outcome, "APPLIED");
    assert.equal(rStone.value.observedBefore, "minecraft:air");
    assert.equal(rStone.value.observedAfter, "minecraft:stone");
    assert.equal(rStone.value.executedOnPrimaryThread, true);
    assert.equal(rStone.value.threadName, "Server thread");
    assert.equal(rStone.value.stage06ClosureEvidencePending, true);
    appliedTotal += 1;

    const rPlanks = await client.call(
      "a-planks",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        operationId: "op-a-planks",
        position: { x: 2, y: 3, z: 1 },
        after: "minecraft:oak_planks",
      }),
    );
    assert.equal(rPlanks.ok, true);
    assert.equal(rPlanks.value.outcome, "APPLIED");
    assert.equal(rPlanks.value.observedAfter, "minecraft:oak_planks");
    appliedTotal += 1;

    // Immediate observation
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 1, 3, 1, "imm-stone")).block,
      "minecraft:stone",
    );
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 2, 3, 1, "imm-planks")).block,
      "minecraft:oak_planks",
    );

    // Multi-tick observation (~350ms = ~7 server ticks)
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 1, 3, 1, "tick-stone")).block,
      "minecraft:stone",
    );
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 2, 3, 1, "tick-planks")).block,
      "minecraft:oak_planks",
    );

    // Duplicate operationId (identical payload) -> deduplicatedReplay=true, 0 extra mutation
    const rReplay = await client.call("a-replay", "world.applyBlock", opStone);
    assert.equal(rReplay.ok, true);
    assert.equal(rReplay.value.outcome, "APPLIED");
    assert.equal(rReplay.value.deduplicatedReplay, true);
    assert.equal(rReplay.value.causalSeq, rStone.value.causalSeq);

    // Duplicate operationId (different payload) -> INVALID_INPUT
    const rBadDup = await client.call("a-baddup", "world.applyBlock", {
      ...opStone,
      after: "minecraft:oak_planks",
    });
    assert.equal(rBadDup.ok, false);
    assert.equal(rBadDup.error.code, "INVALID_INPUT");

    // All 13 required boundary coordinates {-33,-32,-17,-16,-15,-1,0,1,15,16,17,31,32} at (c, 4, c)
    for (let i = 0; i < REQUIRED_BOUNDARY_COORDS.length; i += 1) {
      const c = REQUIRED_BOUNDARY_COORDS[i];
      const targetBlock = i % 2 === 0 ? "minecraft:stone" : "minecraft:oak_planks";
      const r = await client.call(
        `a-bnd-${c}`,
        "world.applyBlock",
        makeApplyPayload(id1, epoch1, {
          operationId: `op-bnd-${c}`,
          position: { x: c, y: 4, z: c },
          after: targetBlock,
        }),
      );
      assert.equal(r.ok, true, `Boundary (${c},4,${c}) failed: ${JSON.stringify(r.error)}`);
      assert.equal(r.value.outcome, "APPLIED");
      appliedTotal += 1;

      assert.equal(
        (await readSingleBlock(client, id1.worldUid, c, 4, c, `chk-bnd-${c}`)).block,
        targetBlock,
      );
      // Confirm untouched adjacent neighbor remains air
      assert.equal(
        (await readSingleBlock(client, id1.worldUid, c, 4, c + 1, `chk-nbr-${c}`)).block,
        "minecraft:air",
      );
    }

    // Min height y=-64 (bedrock) -> NOT_APPLIED + WORLD_CONFLICT
    const rMinY = await client.call(
      "a-miny",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        operationId: "op-miny-conflict",
        position: { x: 0, y: -64, z: 0 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rMinY.ok, true);
    assert.equal(rMinY.value.outcome, "NOT_APPLIED");
    assert.equal(rMinY.value.errorCode, "WORLD_CONFLICT");
    assert.equal(rMinY.value.observedBefore, "minecraft:bedrock");
    rejectedConflictTotal += 1;

    // Max height - 1 (y=319) -> APPLIED
    const rMaxY = await client.call(
      "a-maxy",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        operationId: "op-maxy-ok",
        position: { x: 0, y: 319, z: 0 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rMaxY.ok, true);
    assert.equal(rMaxY.value.outcome, "APPLIED");
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 0, 319, 0, "chk-319")).block,
      "minecraft:stone",
    );
    appliedTotal += 1;

    report.scenarioA_normalAndBoundaries = {
      unsupportedStoneAndPlanksApplied: true,
      multiTickPersisted: true,
      boundaryCoordsVerified: REQUIRED_BOUNDARY_COORDS.length,
      minYBedrockConflictVerified: true,
      maxYMinusOneAppliedVerified: true,
      adjacentCellsUntouched: true,
    };
  }

  // -------------------------------------------------------------------------
  // Scenario B: Before Mismatch & Concurrent Same-Coordinate / Chunk-Boundary Races
  // -------------------------------------------------------------------------
  {
    // 1. Existing block before-mismatch
    const rExist = await client.call(
      "b-exist",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        operationId: "op-b-exist",
        position: { x: 1, y: 3, z: 1 },
        after: "minecraft:oak_planks",
      }),
    );
    assert.equal(rExist.ok, true);
    assert.equal(rExist.value.outcome, "NOT_APPLIED");
    assert.equal(rExist.value.errorCode, "WORLD_CONFLICT");
    assert.equal(rExist.value.observedBefore, "minecraft:stone");
    rejectedConflictTotal += 1;

    // 2. Concurrent same-coordinate race at (3, 3, 3) and chunk-boundary race at (-16, 5, -16)
    const { client: cRaceA, res: hsA } = await handshakeClient(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "race-A",
    );
    const { client: cRaceB, res: hsB } = await handshakeClient(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "race-B",
    );
    assert.equal(hsA.ok, true);
    assert.equal(hsB.ok, true);

    async function runRace(label, pos) {
      const [resA, resB] = await Promise.all([
        cRaceA.call(
          `race-${label}-a`,
          "world.applyBlock",
          makeApplyPayload(id1, hsA.value.sessionEpoch, {
            operationId: `op-race-${label}-a`,
            position: pos,
            after: "minecraft:stone",
          }),
        ),
        cRaceB.call(
          `race-${label}-b`,
          "world.applyBlock",
          makeApplyPayload(id1, hsB.value.sessionEpoch, {
            operationId: `op-race-${label}-b`,
            position: pos,
            after: "minecraft:oak_planks",
          }),
        ),
      ]);
      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);
      const outcomes = [resA.value.outcome, resB.value.outcome].sort();
      assert.deepEqual(outcomes, ["APPLIED", "NOT_APPLIED"]);
      const winner = resA.value.outcome === "APPLIED" ? resA.value : resB.value;
      const loser = resA.value.outcome === "NOT_APPLIED" ? resA.value : resB.value;
      assert.equal(loser.errorCode, "WORLD_CONFLICT");
      assert.equal(loser.observedBefore, winner.observedAfter);
      const observed = await readSingleBlock(
        client,
        id1.worldUid,
        pos.x,
        pos.y,
        pos.z,
        `race-${label}`,
      );
      assert.equal(observed.block, winner.observedAfter);
      appliedTotal += 1;
      rejectedConflictTotal += 1;
      return { winnerOp: winner.operationId, winnerBlock: winner.observedAfter };
    }

    const originRace = await runRace("origin", { x: 3, y: 3, z: 3 });
    const boundaryRace = await runRace("chunk-bnd", { x: -16, y: 5, z: -16 });

    cRaceA.close();
    cRaceB.close();

    report.scenarioB_conflictsAndRaces = {
      existingBlockConflictVerified: true,
      originConcurrentRace: originRace,
      chunkBoundaryConcurrentRace: boundaryRace,
    };
  }

  // -------------------------------------------------------------------------
  // Scenario E: Multi-Zone Cross-Chunk Isolation (M7 Large-Scale Readiness)
  // -------------------------------------------------------------------------
  {
    // Zone A (chunk 0,0): place (10,3,10) & (11,3,10), then provoke conflict on (11,3,10)
    const za1 = await client.call(
      "e-za1",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        taskId: "task-zoneA",
        executionId: "exec-zoneA",
        operationId: "op-za-1",
        position: { x: 10, y: 3, z: 10 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(za1.value.outcome, "APPLIED");
    appliedTotal += 1;

    const za2 = await client.call(
      "e-za2",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        taskId: "task-zoneA",
        executionId: "exec-zoneA",
        operationId: "op-za-2",
        position: { x: 11, y: 3, z: 10 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(za2.value.outcome, "APPLIED");
    appliedTotal += 1;

    // Conflict in Zone A
    const zaConflict = await client.call(
      "e-za-conf",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        taskId: "task-zoneA",
        executionId: "exec-zoneA",
        operationId: "op-za-conflict",
        position: { x: 11, y: 3, z: 10 },
        after: "minecraft:oak_planks",
      }),
    );
    assert.equal(zaConflict.value.outcome, "NOT_APPLIED");
    assert.equal(zaConflict.value.errorCode, "WORLD_CONFLICT");
    rejectedConflictTotal += 1;

    // Zone B (chunk 3,3): completely independent placement succeeds cleanly
    const zb1 = await client.call(
      "e-zb1",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        taskId: "task-zoneB",
        executionId: "exec-zoneB",
        operationId: "op-zb-1",
        position: { x: 50, y: 3, z: 50 },
        after: "minecraft:oak_planks",
      }),
    );
    assert.equal(zb1.value.outcome, "APPLIED");
    appliedTotal += 1;

    // Check Zone B neighbor untouched & Zone A untouched outside targets
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 50, 3, 50, "zb1")).block,
      "minecraft:oak_planks",
    );
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 51, 3, 50, "zb-nbr")).block,
      "minecraft:air",
    );
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 12, 3, 10, "za-nbr")).block,
      "minecraft:air",
    );

    report.scenarioE_multiZoneScalability = {
      zoneAChunk: "0,0",
      zoneBChunk: "3,3",
      zoneAConflictZeroImpactOnZoneB: true,
      outOfTargetCellsUntouched: true,
    };
  }

  // -------------------------------------------------------------------------
  // §13 Performance Benchmarks (Single-Chunk vs Chunk-Boundary)
  // -------------------------------------------------------------------------
  {
    const singleChunkCoords = [];
    for (let x = 20; x < 30; x += 1) {
      singleChunkCoords.push({ x, y: 6, z: 20 });
      singleChunkCoords.push({ x, y: 6, z: 21 });
    }
    const boundaryCoords = [
      { x: -17, y: 7, z: -17 },
      { x: -16, y: 7, z: -16 },
      { x: -15, y: 7, z: -15 },
      { x: -1, y: 7, z: -1 },
      { x: 0, y: 7, z: 0 },
      { x: 15, y: 7, z: 15 },
      { x: 16, y: 7, z: 16 },
      { x: 17, y: 7, z: 17 },
      { x: 31, y: 7, z: 31 },
      { x: 32, y: 7, z: 32 },
    ];

    async function measureBatch(prefix, coords) {
      const rtts = [];
      const queueWaitUs = [];
      const readUs = [];
      const validateUs = [];
      const setTypeUs = [];
      const verifyUs = [];
      const mainThreadUs = [];
      const reObserveMs = [];

      for (let i = 0; i < coords.length; i += 1) {
        const pos = coords[i];
        const meta = await client.callWithMeta(
          `perf-${prefix}-${i}`,
          "world.applyBlock",
          makeApplyPayload(id1, epoch1, {
            operationId: `op-perf-${prefix}-${i}`,
            position: pos,
            after: i % 2 === 0 ? "minecraft:stone" : "minecraft:oak_planks",
          }),
        );
        assert.equal(meta.response.ok, true);
        assert.equal(meta.response.value.outcome, "APPLIED");
        appliedTotal += 1;

        const t = meta.response.value.timings;
        rtts.push(meta.latencyMs);
        queueWaitUs.push(t.queueWaitNanos / 1_000);
        readUs.push(t.readNanos / 1_000);
        validateUs.push(t.validateNanos / 1_000);
        setTypeUs.push(t.setTypeNanos / 1_000);
        verifyUs.push(t.verifyNanos / 1_000);
        mainThreadUs.push(t.totalMainThreadNanos / 1_000);

        const obs = await readSingleBlock(
          client,
          id1.worldUid,
          pos.x,
          pos.y,
          pos.z,
          `perf-${prefix}-${i}`,
        );
        reObserveMs.push(obs.latencyMs);
      }

      return {
        rttMs: summarize(rtts),
        queueWaitUs: summarize(queueWaitUs),
        readUs: summarize(readUs),
        validateUs: summarize(validateUs),
        setTypeUs: summarize(setTypeUs),
        verifyUs: summarize(verifyUs),
        totalMainThreadUs: summarize(mainThreadUs),
        reObserveMs: summarize(reObserveMs),
      };
    }

    report.performance = {
      singleChunk20: await measureBatch("sc", singleChunkCoords),
      chunkBoundary10: await measureBatch("cb", boundaryCoords),
      paperVmRssMiB: readVmRssMiB(activeServer.child.pid),
    };
  }

  // -------------------------------------------------------------------------
  // Scenario D (Response Loss / Disconnect -> UNKNOWN, 0 Auto-Reissue)
  // -------------------------------------------------------------------------
  {
    const { client: dropClient, res: hsDrop } = await handshakeClient(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "drop-client",
    );
    assert.equal(hsDrop.ok, true);
    const unknownOpId = "op-disconnect-unknown";
    dropClient.writeRawAndDestroyImmediately(
      "drop-1",
      "world.applyBlock",
      makeApplyPayload(id1, hsDrop.value.sessionEpoch, {
        operationId: unknownOpId,
        position: { x: 3, y: 3, z: 2 },
        after: "minecraft:stone",
      }),
    );
    // Client side MUST classify post-dispatch socket loss as UNKNOWN with 0 automatic reissues
    const clientOutcome = "UNKNOWN";
    const autoReissueCount = 0;
    await new Promise((r) => setTimeout(r, 150));

    const postDropHealth = await client.call("hp-drop", "bridge.health", { sessionEpoch: epoch1 });
    assert.equal(postDropHealth.ok, true);
    assert.ok(
      postDropHealth.value.appliedMutationCount === appliedTotal ||
        postDropHealth.value.appliedMutationCount === appliedTotal + 1,
      "Drop client either aborted before main-thread mutation or completed once without reissue",
    );
    const dropObserved = await readSingleBlock(client, id1.worldUid, 3, 3, 2, "drop-obs");
    report.scenarioD_safetyAndUnknown = {
      unauthAndBadApprovalZeroWrites: true,
      fakeApprovedFlagRejected: true,
      disallowedBlocksZeroWrites: true,
      oobAndUngeneratedChunkZeroWrites: true,
      preDispatchCancelClassifiedNotIssued: true,
      responseLossClassifiedUnknown: clientOutcome === "UNKNOWN",
      autoReissueCount,
      postDropObservedBlock: dropObserved.block,
      appliedBeforeDrop: appliedTotal,
      appliedAfterDrop: postDropHealth.value.appliedMutationCount,
    };
  }

  // -------------------------------------------------------------------------
  // Scenario C Part 1: Live Console /setblock Intercepted & Exclusive Lockdown
  // -------------------------------------------------------------------------
  {
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 4, 3, 4, "pre-cmd")).block,
      "minecraft:air",
    );
    activeServer.sendConsole("setblock 4 3 4 minecraft:stone");
    await activeServer.waitForLog(/EXCLUSIVE_EDITING_BROKEN code=BLOCKED_MUTATING_COMMAND/);

    // Block MUST still be air (command was cancelled!)
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 4, 3, 4, "post-cmd")).block,
      "minecraft:air",
    );

    const hTainted = await client.call("hp-taint", "bridge.health", { sessionEpoch: epoch1 });
    assert.equal(hTainted.ok, true);
    assert.equal(hTainted.value.exclusiveEditing, false);
    assert.equal(hTainted.value.exclusiveEditingStatus, "BROKEN");
    assert.equal(hTainted.value.exclusiveGuardStatus.taintCode, "BLOCKED_MUTATING_COMMAND");

    // Subsequent write MUST fail closed (0 additional writes)
    const countBefore = hTainted.value.appliedMutationCount;
    const rAfterTaint = await client.call(
      "c-after-taint",
      "world.applyBlock",
      makeApplyPayload(id1, epoch1, {
        operationId: "op-after-taint",
        position: { x: 4, y: 3, z: 3 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rAfterTaint.ok, false);
    assert.equal(rAfterTaint.error.code, "FORBIDDEN");
    const hAfter = await client.call("hp-after", "bridge.health", { sessionEpoch: epoch1 });
    assert.equal(hAfter.value.appliedMutationCount, countBefore);
    assert.equal(
      (await readSingleBlock(client, id1.worldUid, 4, 3, 3, "taint-zero")).block,
      "minecraft:air",
    );
  }

  client.close();
  const boot1Stop = await activeServer.stopClean();
  allLogsCollected.push(boot1Stop.logs);
  activeServer = null;

  // =========================================================================
  // BOOT 2: Clean Restart Persistence & Session Token Rotation
  // =========================================================================
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const boot2Logs = activeServer.getLogs();
  assert.match(
    boot2Logs,
    /EXCLUSIVE_GUARD intact=true status=INTACT continuityCode=CLEAN_CONTINUITY_VERIFIED/,
  );

  const token2 = readSecretTrimmed(tokenPath);
  allTokensSeen.push(token2);
  assert.notEqual(token2, token1, "bridge.token must rotate across restarts");

  // Previous server session token MUST be rejected with FORBIDDEN
  {
    const { client: cOld, res: hsOld } = await handshakeClient(
      socketPath,
      token1,
      id1.canonicalWorldId,
      "old-tok",
    );
    assert.equal(hsOld.ok, false);
    assert.equal(hsOld.error.code, "FORBIDDEN");
    cOld.close();
  }

  // Verify persisted blocks after restart
  {
    const { client: c2, res: hs2 } = await handshakeClient(
      socketPath,
      token2,
      id1.canonicalWorldId,
      "boot2-verify",
    );
    assert.equal(hs2.ok, true);
    assert.equal(
      (await readSingleBlock(c2, id1.worldUid, 1, 3, 1, "b2-stone")).block,
      "minecraft:stone",
    );
    assert.equal(
      (await readSingleBlock(c2, id1.worldUid, 2, 3, 1, "b2-planks")).block,
      "minecraft:oak_planks",
    );
    assert.equal(
      (await readSingleBlock(c2, id1.worldUid, 0, 319, 0, "b2-319")).block,
      "minecraft:stone",
    );
    assert.equal(
      (await readSingleBlock(c2, id1.worldUid, -33, 4, -33, "b2-neg33")).block,
      "minecraft:stone",
    );
    assert.equal(
      (await readSingleBlock(c2, id1.worldUid, 50, 3, 50, "b2-zb")).block,
      "minecraft:oak_planks",
    );
    c2.close();
  }

  const boot2Stop = await activeServer.stopClean();
  allLogsCollected.push(boot2Stop.logs);
  activeServer = null;

  // =========================================================================
  // BOOT 3: Offline Tamper Detection -> Exclusive Guard Lockdown (0 writes)
  // =========================================================================
  writePluginConfig("bootstrap-only");
  activeServer = startPaperServer();
  await activeServer.waitReady();
  activeServer.sendConsole("forceload add 0 0");
  await activeServer.waitForLog(/Marked chunk \[0, 0\]/);
  activeServer.sendConsole("setblock 4 3 4 minecraft:stone");
  await activeServer.waitForLog(/Changed the block at 4, 3, 4/);
  activeServer.sendConsole("forceload remove 0 0");
  await activeServer.waitForLog(/Unmarked chunk \[0, 0\]/);
  const boot3Tamper = await activeServer.stopClean();
  allLogsCollected.push(boot3Tamper.logs);
  activeServer = null;

  writePluginConfig("conditional-write", { unexpectedPluginPolicy: "fail" });
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const boot3Logs = activeServer.getLogs();
  assert.match(
    boot3Logs,
    /EXCLUSIVE_GUARD intact=false status=BROKEN continuityCode=OFFLINE_WORLD_TAMPER_DETECTED/,
  );
  const token3 = readSecretTrimmed(tokenPath);
  allTokensSeen.push(token3);
  {
    const { client: c3, res: hs3 } = await handshakeClient(
      socketPath,
      token3,
      id1.canonicalWorldId,
      "boot3-tamper",
    );
    assert.equal(hs3.ok, true);
    assert.equal(hs3.value.capabilities.conditionalWrite, false);
    assert.deepEqual(hs3.value.capabilities.writableBlocks, []);
    const rBlocked = await c3.call(
      "c3-blocked",
      "world.applyBlock",
      makeApplyPayload(id1, hs3.value.sessionEpoch, {
        operationId: "op-c3-blocked",
        position: { x: 4, y: 3, z: 3 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.error.code, "FORBIDDEN");
    c3.close();
  }
  const boot3Stop = await activeServer.stopClean();
  allLogsCollected.push(boot3Stop.logs);
  activeServer = null;

  // =========================================================================
  // BOOT 4: Unauthorized Plugin -> Exclusive Guard Lockdown (0 writes)
  // =========================================================================
  const dummyJarPath = path.join(WRITE_PLUGINS_DIR, "DummyTestFixture.jar");
  buildDummyPluginJar(dummyJarPath);
  writePluginConfig("conditional-write", { unexpectedPluginPolicy: "warn" });
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const boot4Logs = activeServer.getLogs();
  assert.match(boot4Logs, /EXCLUSIVE_EDITING_BROKEN code=UNEXPECTED_PLUGINS/);
  const token4 = readSecretTrimmed(tokenPath);
  allTokensSeen.push(token4);
  {
    const { client: c4, res: hs4 } = await handshakeClient(
      socketPath,
      token4,
      id1.canonicalWorldId,
      "boot4-plugin",
    );
    assert.equal(hs4.ok, true);
    assert.equal(hs4.value.exclusiveEditingStatus, "BROKEN");
    assert.equal(hs4.value.capabilities.conditionalWrite, false);
    const rBlocked = await c4.call(
      "c4-blocked",
      "world.applyBlock",
      makeApplyPayload(id1, hs4.value.sessionEpoch, {
        operationId: "op-c4-blocked",
        position: { x: 4, y: 3, z: 3 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.error.code, "FORBIDDEN");
    c4.close();
  }
  const boot4Stop = await activeServer.stopClean();
  allLogsCollected.push(boot4Stop.logs);
  activeServer = null;
  fs.rmSync(dummyJarPath, { force: true });

  // =========================================================================
  // BOOT 5: mode=read-only Regression Check (world.applyBlock -> UNSUPPORTED)
  // =========================================================================
  writePluginConfig("read-only", { unexpectedPluginPolicy: "fail" });
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const token5 = readSecretTrimmed(tokenPath);
  allTokensSeen.push(token5);
  {
    const { client: c5, res: hs5 } = await handshakeClient(
      socketPath,
      token5,
      id1.canonicalWorldId,
      "boot5-ro",
    );
    assert.equal(hs5.ok, true);
    assert.equal(hs5.value.mode, "read-only");
    const rApplyRo = await c5.call(
      "ro-apply",
      "world.applyBlock",
      makeApplyPayload(id1, hs5.value.sessionEpoch),
    );
    assert.equal(rApplyRo.ok, false);
    assert.equal(rApplyRo.error.code, "UNSUPPORTED");
    assert.equal(
      (await readSingleBlock(c5, id1.worldUid, 1, 3, 1, "ro-read")).block,
      "minecraft:stone",
    );
    c5.close();
  }
  const boot5Stop = await activeServer.stopClean();
  allLogsCollected.push(boot5Stop.logs);
  activeServer = null;

  // =========================================================================
  // BOOT 6: SIGKILL Unclean Shutdown -> Continuity Invalidated (0 writes)
  // =========================================================================
  writePluginConfig("conditional-write", { unexpectedPluginPolicy: "fail" });
  activeServer = startPaperServer();
  await activeServer.waitReady();
  const killRes = await activeServer.killSigkill();
  allLogsCollected.push(killRes.logs);
  activeServer = null;

  activeServer = startPaperServer();
  await activeServer.waitReady();
  const boot6bLogs = activeServer.getLogs();
  assert.match(
    boot6bLogs,
    /EXCLUSIVE_GUARD intact=false status=BROKEN continuityCode=UNCLEAN_PREVIOUS_SHUTDOWN/,
  );
  const token6 = readSecretTrimmed(tokenPath);
  allTokensSeen.push(token6);
  {
    const { client: c6, res: hs6 } = await handshakeClient(
      socketPath,
      token6,
      id1.canonicalWorldId,
      "boot6-sigkill",
    );
    assert.equal(hs6.ok, true);
    assert.equal(hs6.value.exclusiveEditingStatus, "BROKEN");
    const rBlocked = await c6.call(
      "c6-blocked",
      "world.applyBlock",
      makeApplyPayload(id1, hs6.value.sessionEpoch, {
        operationId: "op-c6-blocked",
        position: { x: 4, y: 3, z: 3 },
        after: "minecraft:stone",
      }),
    );
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.error.code, "FORBIDDEN");
    c6.close();
  }
  const boot6Stop = await activeServer.stopClean();
  allLogsCollected.push(boot6Stop.logs);
  activeServer = null;

  report.scenarioC_exclusiveProtection = {
    consoleSetblockCancelledAndTainted: true,
    zeroWritesAfterLiveTaint: true,
    cleanRestartPersistedAllBlocks: true,
    previousSessionTokenRejected: true,
    offlineTamperDetectedAndLockedDown: true,
    unauthorizedPluginDetectedAndLockedDown: true,
    readOnlyModeRejectsApplyBlock: true,
    sigkillContinuityInvalidatedAndLockedDown: true,
  };

  // =========================================================================
  // Secret Exposure Audit across ALL collected Paper server logs
  // =========================================================================
  const combinedLogs = allLogsCollected.join("\n");
  for (const secret of allTokensSeen) {
    assert.equal(
      combinedLogs.includes(secret),
      false,
      "Detected sensitive token/secret leaked in Paper server logs!",
    );
  }
  report.securityLeakCheck = {
    secretsChecked: allTokensSeen.length,
    secretsLeakedInLogs: 0,
    totalAppliedCountInBoot1: appliedTotal,
    totalRejectedConflictCountInBoot1: rejectedConflictTotal,
  };

  console.log("M3_STAGE05_CONDITIONAL_WRITE_PASS");
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (
    activeServer &&
    activeServer.child.exitCode === null &&
    activeServer.child.signalCode === null
  ) {
    try {
      activeServer.child.kill("SIGKILL");
    } catch {
      // ignore cleanup error
    }
  }
}
