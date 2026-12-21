import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  AIR_BLOCK_ID,
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  ok,
  validateClosedWrite,
  validateSnapshot,
  validateWorldCapabilities,
  validateWriteResolution,
} from "../packages/shared/dist/index.js";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "../packages/journal-store/dist/testing.js";
import {
  WORLD_PORT_CONFORMANCE_CASES,
  createTestApproval,
  createTestBuildPlan,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "../packages/test-support/dist/index.js";
import {
  MC_BRIDGE_MAX_MESSAGE_BYTES,
  MAX_UDS_PATH_UTF8_BYTES,
  MinecraftWorldAdapter,
  createMinecraftClosureProofVerifier,
  createMinecraftObservationProvenanceVerifier,
} from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const ADAPTER_ROOT = path.join(REPO_ROOT, ".local-mc-test", "adapter-07");
const SERVER_DIR = path.join(ADAPTER_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const RUNTIME_DIR = path.join(ADAPTER_ROOT, "rt");
const DATA_DIR = path.join(ADAPTER_ROOT, "data");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const PORT = 25571;
const WORLD_NAME = "adapter07_world";
const AUTHORIZED_PLAN_ID = "m3-stage07-adapter-plan";
const WRITE_APPROVAL_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_WRITE_BOUNDS = "-35,-64,-35:35,319,35;48,0,48:63,15,63";
const CHECKPOINT_REGION = "0,0,0:4,4,4";

const allowDispatch = (send) => {
  send();
  return ok({ issued: true });
};

function readWorldUidHex(worldDir) {
  const buf = fs.readFileSync(path.join(worldDir, "uid.dat"));
  assert.equal(buf.length, 16, "uid.dat must be 16 bytes");
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function readCanonicalWorldId(dataDir, worldDir) {
  const identityJson = JSON.parse(
    fs.readFileSync(path.join(dataDir, "server-identity.json"), "utf8"),
  );
  const worldUid = readWorldUidHex(worldDir);
  return {
    serverInstanceId: identityJson.serverInstanceId,
    worldUid,
    canonicalWorldId: `mc-paper:${identityJson.serverInstanceId}:${worldUid}:minecraft:overworld`,
  };
}

function createAdapterOrThrow(openAdapters, options) {
  const created = MinecraftWorldAdapter.create(options);
  assert.equal(created.ok, true, !created.ok ? `create failed: ${created.error.message}` : "");
  openAdapters.add(created.value);
  return created.value;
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

  fs.rmSync(ADAPTER_ROOT, { recursive: true, force: true });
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
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      return await exitPromise;
    },
  };
}

function readSecretFile(filePath) {
  return fs.readFileSync(filePath, "utf8").trim();
}

function assertNoSecretLeak(text, secrets, contextLabel) {
  for (const [name, value] of Object.entries(secrets)) {
    if (value && value.length >= 16) {
      assert.equal(text.includes(value), false, `Secret "${name}" leaked in ${contextLabel}`);
    }
  }
}

async function run() {
  const report = {
    startedAt: new Date().toISOString(),
    serverDir: SERVER_DIR,
    port: PORT,
    worldName: WORLD_NAME,
    filesystemAndSecurity: {},
    readOnlyAndReadiness: {},
    observationAndEvidence: {},
    conformanceCases: [],
    conditionalWritesOwnershipRecovery: {},
    faultInjectionAndQuarantine: {},
    sameBlockIdExternalEdit: {},
    wrongIdentityReconnect: {},
    performanceAndLimits: {},
    secretLeakAudit: {},
  };

  const collectedErrors = [];
  const collectedServerLogs = [];
  const socketPath = path.join(RUNTIME_DIR, "bridge.sock");
  const tokenPath = path.join(RUNTIME_DIR, "bridge.token");
  const secretPath = path.join(DATA_DIR, "bridge.secret");

  let activeServer = null;
  const openAdapters = new Set();

  try {
    // -------------------------------------------------------------------------
    // Phase 0: Isolated Superflat world bootstrap & chunk pre-generation
    // -------------------------------------------------------------------------
    prepareServer();
    activeServer = startPaper();
    await activeServer.waitReady();
    activeServer.sendConsole("forceload add -32 -32 32 32");
    activeServer.sendConsole("forceload add 48 48 63 63");
    await new Promise((r) => setTimeout(r, 1500));
    activeServer.sendConsole("save-all flush");
    await activeServer.waitForLog(/Saved the game/, 15_000);
    activeServer.sendConsole("forceload remove all");
    activeServer.sendConsole("save-all flush");
    await new Promise((r) => setTimeout(r, 600));
    const bootRes = await activeServer.stopClean();
    collectedServerLogs.push(bootRes.logs);
    activeServer = null;

    // -------------------------------------------------------------------------
    // Phase 1: Start Paper in bridge-v1 mode & verify security/auth/readiness
    // -------------------------------------------------------------------------
    writePluginConfig("bridge-v1");
    activeServer = startPaper();
    await activeServer.waitReady();

    const rtMode = fs.statSync(RUNTIME_DIR).mode & 0o777;
    const sockMode = fs.statSync(socketPath).mode & 0o777;
    const tokMode = fs.statSync(tokenPath).mode & 0o777;
    const secMode = fs.statSync(secretPath).mode & 0o777;
    const socketPathUtf8Bytes = Buffer.byteLength(socketPath, "utf8");
    assert.equal(rtMode, 0o700);
    assert.equal(sockMode, 0o600);
    assert.equal(tokMode, 0o600);
    assert.equal(secMode, 0o600);
    assert.ok(socketPathUtf8Bytes <= MAX_UDS_PATH_UTF8_BYTES);

    const diskIdentity = readCanonicalWorldId(DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));
    const worldId = diskIdentity.canonicalWorldId;
    const tokenSession1 = readSecretFile(tokenPath);
    const bridgeSecret = readSecretFile(secretPath);
    const secrets = {
      tokenSession1,
      bridgeSecret,
      writeApprovalToken: WRITE_APPROVAL_TOKEN,
    };

    report.filesystemAndSecurity = {
      runtimeDirMode: `0${rtMode.toString(8)}`,
      socketMode: `0${sockMode.toString(8)}`,
      tokenFileMode: `0${tokMode.toString(8)}`,
      secretFileMode: `0${secMode.toString(8)}`,
      socketPathUtf8Bytes,
      maxUdsPathUtf8Bytes: MAX_UDS_PATH_UTF8_BYTES,
    };

    // Wrong token rejected without leaking token
    const badTokenFile = path.join(RUNTIME_DIR, "bad.token");
    const bogusToken = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(badTokenFile, `${bogusToken}\n`, { mode: 0o600 });
    fs.chmodSync(badTokenFile, 0o600);
    const badTokenAdapter = createAdapterOrThrow(openAdapters, {
      socketPath,
      tokenFilePath: badTokenFile,
      expectedCanonicalWorldId: worldId,
      clientSessionIdPrefix: "stage07-bad-token",
    });
    const badTokRes = await badTokenAdapter.connect();
    assert.equal(badTokRes.ok, false);
    if (!badTokRes.ok) {
      assert.equal(badTokRes.error.code, "FORBIDDEN");
      collectedErrors.push(badTokRes.error.message);
      assertNoSecretLeak(badTokRes.error.message, { ...secrets, bogusToken }, "bad-token error");
    }
    badTokenAdapter.close();
    fs.rmSync(badTokenFile, { force: true });

    // Wrong expectedCanonicalWorldId rejected with FORBIDDEN
    const badWorldAdapter = createAdapterOrThrow(openAdapters, {
      socketPath,
      tokenFilePath: tokenPath,
      expectedCanonicalWorldId:
        "mc-paper:00000000-0000-0000-0000-000000000000:11111111-1111-1111-1111-111111111111:minecraft:overworld",
      clientSessionIdPrefix: "stage07-bad-world",
    });
    const badWorldRes = await badWorldAdapter.connect();
    assert.equal(badWorldRes.ok, false);
    if (!badWorldRes.ok) {
      assert.equal(badWorldRes.error.code, "FORBIDDEN");
      collectedErrors.push(badWorldRes.error.message);
    }
    badWorldAdapter.close();

    // Valid Read-Only adapter (no writeScope) with cryptographic secret verification
    const roAdapter = createAdapterOrThrow(openAdapters, {
      socketPath,
      tokenFilePath: tokenPath,
      secretFilePath: secretPath,
      expectedCanonicalWorldId: worldId,
      clientSessionIdPrefix: "stage07-readonly",
    });
    const roConn = await roAdapter.connect();
    assert.equal(roConn.ok, true, !roConn.ok ? roConn.error.message : "");
    const identity = roConn.value;
    assert.equal(identity.canonicalWorldId, worldId);
    assert.equal(identity.serverInstanceId, diskIdentity.serverInstanceId);
    assert.equal(identity.worldUid, diskIdentity.worldUid);

    const healthRes = await roAdapter.health(new AbortController().signal);
    assert.equal(healthRes.ok, true, !healthRes.ok ? healthRes.error.message : "");
    assert.equal(healthRes.value.ready, true);
    assert.equal(healthRes.value.productWriteReady, false);

    const roCaps = roAdapter.capabilities();
    assert.equal(validateWorldCapabilities(roCaps).ok, true);
    assert.equal(roCaps.conditionalWrite, false);
    assert.equal(roCaps.exclusiveEditing, true);
    assert.equal(roCaps.placementWithoutSupport, false);
    assert.deepEqual(roCaps.writableBlocks, []);

    const readiness = roAdapter.getBridgeReadiness();
    assert.ok(readiness !== undefined);
    assert.equal(readiness.serverStage06Ready, true);
    assert.equal(readiness.serverExclusiveEditingIntact, true);
    assert.equal(readiness.serverLedgersHealthy, true);
    assert.equal(readiness.adapterConformanceReady, true);
    assert.equal(readiness.adapterWriteScopeBound, false);
    assert.equal(readiness.cliApprovalIntegrationReady, false);
    assert.equal(readiness.productWriteReady, false);

    // Read-only adapter MUST refuse apply() with FORBIDDEN and 0 mutations
    const roApply = await roAdapter.apply(
      worldId,
      {
        operationId: "op-ro-forbidden",
        position: { x: 0, y: 3, z: 0 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      },
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(roApply.ok, false);
    if (!roApply.ok) {
      assert.equal(roApply.error.code, "APPROVAL_REQUIRED");
      collectedErrors.push(roApply.error.message);
    }

    report.readOnlyAndReadiness = {
      canonicalWorldId: worldId,
      serverInstanceId: identity.serverInstanceId,
      worldUid: identity.worldUid,
      dimensionKey: identity.dimensionKey,
      sessionEpoch: identity.sessionEpoch,
      minY: identity.minY,
      maxY: identity.maxY,
      exclusiveEditingStatus: identity.exclusiveEditingStatus,
      readOnlyCapabilities: roCaps,
      bridgeReadiness: readiness,
      readOnlyApplyRejectedApprovalRequired: true,
    };

    // -------------------------------------------------------------------------
    // Phase 2: Real World Observation & mcobs-v2 Provenance Verification
    // -------------------------------------------------------------------------
    const obsVerifier = createMinecraftObservationProvenanceVerifier({
      bridgeSecret,
      serverInstanceId: identity.serverInstanceId,
      expectedCanonicalWorldId: worldId,
    });
    const clsVerifier = createMinecraftClosureProofVerifier({
      bridgeSecret,
      serverInstanceId: identity.serverInstanceId,
      expectedCanonicalWorldId: worldId,
    });

    const obsCases = [
      {
        label: "1-cell-air",
        region: createTestRegion({ x: 0, y: 3, z: 0 }, { x: 0, y: 3, z: 0 }),
        expectedCells: 1,
      },
      {
        label: "100-cell-house-footprint",
        region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 4, y: 3, z: 4 }),
        expectedCells: 100,
      },
      {
        label: "negative-coords",
        region: createTestRegion({ x: -17, y: -64, z: -17 }, { x: -15, y: -60, z: -15 }),
        expectedCells: 45,
      },
      {
        label: "2-chunk-crossing",
        region: createTestRegion({ x: -1, y: -64, z: 0 }, { x: 0, y: -60, z: 0 }),
        expectedCells: 10,
      },
      {
        label: "4-chunk-crossing",
        region: createTestRegion({ x: -1, y: -64, z: -1 }, { x: 0, y: -60, z: 0 }),
        expectedCells: 20,
      },
      {
        label: "4096-cell-origin-4chunks",
        region: createTestRegion({ x: -8, y: -64, z: -8 }, { x: 7, y: -49, z: 7 }),
        expectedCells: 4096,
      },
    ];
    const obsSummary = {};
    for (const c of obsCases) {
      const t0 = performance.now();
      const res = await roAdapter.readWithEvidence(worldId, c.region, new AbortController().signal);
      const rttMs = Number((performance.now() - t0).toFixed(2));
      assert.equal(res.ok, true, `${c.label}: ${!res.ok ? res.error.message : ""}`);
      assert.equal(validateSnapshot(res.value.snapshot).ok, true);
      assert.equal(res.value.snapshot.cells.length, c.expectedCells);

      const receipt = {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        observationId: res.value.observationId,
        worldId,
        region: c.region,
        snapshotHash: res.value.snapshot.hash,
        startedAt: res.value.startedAt,
        observedAt: res.value.snapshot.observedAt,
        startedAfterCommitSeq: 0,
        adapterProvenance: res.value.adapterProvenance,
        ...(res.value.causalSeq !== undefined ? { causalSeq: res.value.causalSeq } : {}),
      };
      const vOk = obsVerifier(receipt);
      assert.equal(
        vOk.valid,
        true,
        `mcobs-v2 verification failed for ${c.label}: ${vOk.reason ?? ""}`,
      );

      // Tampered hash MUST fail verification
      const vBad = obsVerifier({ ...receipt, snapshotHash: "0".repeat(64) });
      assert.equal(vBad.valid, false);

      obsSummary[c.label] = {
        cells: res.value.snapshot.cells.length,
        rttMs,
        causalSeq: res.value.causalSeq,
        mcobsV2Verified: true,
      };
    }

    // Ungenerated chunk -> WORLD_UNAVAILABLE
    const ungenRes = await roAdapter.read(
      worldId,
      createTestRegion({ x: 500, y: 3, z: 500 }, { x: 500, y: 3, z: 500 }),
      new AbortController().signal,
    );
    assert.equal(ungenRes.ok, false);
    if (!ungenRes.ok) {
      assert.equal(ungenRes.error.code, "WORLD_UNAVAILABLE");
      collectedErrors.push(ungenRes.error.message);
    }

    // Out-of-height -> OUT_OF_BOUNDS
    const lowYRes = await roAdapter.read(
      worldId,
      createTestRegion({ x: 0, y: -65, z: 0 }, { x: 0, y: -65, z: 0 }),
      new AbortController().signal,
    );
    assert.equal(lowYRes.ok, false);
    if (!lowYRes.ok) {
      assert.equal(lowYRes.error.code, "OUT_OF_BOUNDS");
      collectedErrors.push(lowYRes.error.message);
    }
    const highYRes = await roAdapter.read(
      worldId,
      createTestRegion({ x: 0, y: 320, z: 0 }, { x: 0, y: 320, z: 0 }),
      new AbortController().signal,
    );
    assert.equal(highYRes.ok, false);
    if (!highYRes.ok) {
      assert.equal(highYRes.error.code, "OUT_OF_BOUNDS");
      collectedErrors.push(highYRes.error.message);
    }

    // Unregistered worldId -> FORBIDDEN
    const wrongWorldRead = await roAdapter.read(
      "mc-paper:00000000-0000-0000-0000-000000000000:11111111-1111-1111-1111-111111111111:minecraft:overworld",
      createTestRegion({ x: 0, y: 3, z: 0 }, { x: 0, y: 3, z: 0 }),
      new AbortController().signal,
    );
    assert.equal(wrongWorldRead.ok, false);
    if (!wrongWorldRead.ok) {
      assert.equal(wrongWorldRead.error.code, "FORBIDDEN");
      collectedErrors.push(wrongWorldRead.error.message);
    }

    roAdapter.close();
    report.observationAndEvidence = {
      cases: obsSummary,
      ungeneratedChunkRejected: "WORLD_UNAVAILABLE",
      outOfHeightMinRejected: "OUT_OF_BOUNDS",
      outOfHeightMaxRejected: "OUT_OF_BOUNDS",
      wrongWorldRejected: "FORBIDDEN",
    };

    // -------------------------------------------------------------------------
    // Phase 3: Exact Unmodified WORLD_PORT_CONFORMANCE_CASES (5/5) on LIVE Paper
    // -------------------------------------------------------------------------
    const confAdapter = createAdapterOrThrow(openAdapters, {
      socketPath,
      tokenFilePath: tokenPath,
      secretFilePath: secretPath,
      expectedCanonicalWorldId: worldId,
      worldIdAliases: ["conformance-world"],
      clientSessionIdPrefix: "stage07-conformance",
      writeScope: {
        authorizedPlanId: AUTHORIZED_PLAN_ID,
        writeApprovalToken: WRITE_APPROVAL_TOKEN,
        defaultTaskId: "task-conf-07",
        defaultExecutionId: "exec-conf-07",
      },
    });
    const confConn = await confAdapter.connect();
    assert.equal(confConn.ok, true, !confConn.ok ? confConn.error.message : "");
    assert.equal(confAdapter.capabilities().conditionalWrite, true);
    assert.equal(confAdapter.capabilities().placementWithoutSupport, true);

    for (const tc of WORLD_PORT_CONFORMANCE_CASES) {
      const t0 = performance.now();
      await tc.run(confAdapter);
      report.conformanceCases.push({
        name: tc.name,
        status: "PASS",
        durationMs: Number((performance.now() - t0).toFixed(2)),
      });
    }
    confAdapter.close();

    // -------------------------------------------------------------------------
    // Phase 4: Normal Writes, Conflict, Deduplication, Ownership & RecoveryGuard
    // -------------------------------------------------------------------------
    const writeAdapter = createAdapterOrThrow(openAdapters, {
      socketPath,
      tokenFilePath: tokenPath,
      secretFilePath: secretPath,
      expectedCanonicalWorldId: worldId,
      clientSessionIdPrefix: "stage07-rw",
      writeScope: {
        authorizedPlanId: AUTHORIZED_PLAN_ID,
        writeApprovalToken: WRITE_APPROVAL_TOKEN,
        defaultTaskId: "task-rw-07",
        defaultExecutionId: "exec-rw-07",
      },
    });
    const rwConn = await writeAdapter.connect();
    assert.equal(rwConn.ok, true, !rwConn.ok ? rwConn.error.message : "");

    const opStone = {
      operationId: "op-rw-stone-1",
      position: { x: 10, y: 3, z: 10 },
      before: AIR_BLOCK_ID,
      after: "minecraft:stone",
    };
    const opOak = {
      operationId: "op-rw-oak-1",
      position: { x: 11, y: 3, z: 10 },
      before: AIR_BLOCK_ID,
      after: "minecraft:oak_planks",
    };

    const rStone = await writeAdapter.apply(
      worldId,
      opStone,
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(rStone.ok, true, !rStone.ok ? rStone.error.message : "");
    assert.equal(rStone.value.outcome, "APPLIED");
    assert.ok(rStone.value.ownershipEvidence?.startsWith("mcown-v2-"));
    secrets.stoneOwnershipEvidence = rStone.value.ownershipEvidence;

    const rOak = await writeAdapter.apply(
      worldId,
      opOak,
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(rOak.ok, true, !rOak.ok ? rOak.error.message : "");
    assert.equal(rOak.value.outcome, "APPLIED");
    assert.ok(rOak.value.ownershipEvidence?.startsWith("mcown-v2-"));
    secrets.oakOwnershipEvidence = rOak.value.ownershipEvidence;

    // Immediate observation verifies both placed blocks
    const afterPlaceSnap = await writeAdapter.read(
      worldId,
      createTestRegion({ x: 10, y: 3, z: 10 }, { x: 11, y: 3, z: 10 }),
      new AbortController().signal,
    );
    assert.equal(afterPlaceSnap.ok, true);
    assert.equal(afterPlaceSnap.value.cells[0]?.block, "minecraft:stone");
    assert.equal(afterPlaceSnap.value.cells[1]?.block, "minecraft:oak_planks");

    // Duplicate operationId with same payload returns idempotent cached APPLIED
    const dupSame = await writeAdapter.apply(
      worldId,
      opStone,
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(dupSame.ok, true);
    assert.equal(dupSame.value.outcome, "APPLIED");

    // Duplicate operationId with different payload is rejected cleanly
    const dupDiff = await writeAdapter.apply(
      worldId,
      { ...opStone, after: "minecraft:oak_planks" },
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(dupDiff.ok, false);
    if (!dupDiff.ok) {
      assert.equal(dupDiff.error.code, "INVALID_INPUT");
      collectedErrors.push(dupDiff.error.message);
    }

    // Before mismatch returns WORLD_CONFLICT
    const mismatch = await writeAdapter.apply(
      worldId,
      {
        operationId: "op-rw-mismatch",
        position: { x: 10, y: 3, z: 10 },
        before: AIR_BLOCK_ID,
        after: "minecraft:oak_planks",
      },
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.error.code, "WORLD_CONFLICT");
      collectedErrors.push(mismatch.error.message);
    }

    // verifyOwnership returns owned: true for stone
    const voTrue = await writeAdapter.verifyOwnership(
      worldId,
      opStone,
      rStone.value.ownershipEvidence,
      new AbortController().signal,
    );
    assert.equal(voTrue.ok, true);
    assert.equal(voTrue.value.owned, true);

    // Forged ownership evidence returns owned: false
    const voForged = await writeAdapter.verifyOwnership(
      worldId,
      opStone,
      `mcown-v2-${"0".repeat(64)}`,
      new AbortController().signal,
    );
    assert.equal(voForged.ok, true);
    assert.equal(voForged.value.owned, false);

    // Atomic RecoveryGuard restoration of stone -> air (5th argument)
    const stoneRecoveryGuard = {
      sourceTaskId: "task-rw-07",
      sourceOperationId: opStone.operationId,
      ownershipEvidence: rStone.value.ownershipEvidence,
    };
    const recApplied = await writeAdapter.apply(
      worldId,
      {
        operationId: "op-rec-stone-1",
        position: { x: 10, y: 3, z: 10 },
        before: "minecraft:stone",
        after: AIR_BLOCK_ID,
      },
      allowDispatch,
      new AbortController().signal,
      stoneRecoveryGuard,
    );
    assert.equal(recApplied.ok, true, !recApplied.ok ? recApplied.error.message : "");
    assert.equal(recApplied.value.outcome, "APPLIED");

    const afterRecSnap = await writeAdapter.read(
      worldId,
      createTestRegion({ x: 10, y: 3, z: 10 }, { x: 10, y: 3, z: 10 }),
      new AbortController().signal,
    );
    assert.equal(afterRecSnap.ok, true);
    assert.equal(afterRecSnap.value.cells[0]?.block, AIR_BLOCK_ID);

    // Consumed ownership MUST fail verifyOwnership AND reuse RecoveryGuard -> OWNERSHIP_UNPROVEN
    const voConsumed = await writeAdapter.verifyOwnership(
      worldId,
      opStone,
      rStone.value.ownershipEvidence,
      new AbortController().signal,
    );
    assert.equal(voConsumed.ok, true);
    assert.equal(voConsumed.value.owned, false);

    const recReuse = await writeAdapter.apply(
      worldId,
      {
        operationId: "op-rec-stone-reuse",
        position: { x: 10, y: 3, z: 10 },
        before: "minecraft:stone",
        after: AIR_BLOCK_ID,
      },
      allowDispatch,
      new AbortController().signal,
      stoneRecoveryGuard,
    );
    assert.equal(recReuse.ok, false);
    if (!recReuse.ok) {
      assert.equal(recReuse.error.code, "OWNERSHIP_UNPROVEN");
      collectedErrors.push(recReuse.error.message);
    }

    // Pre-dispatch abort -> CANCELLED, 0 mutations
    const aborted = new AbortController();
    aborted.abort();
    const preAbortRes = await writeAdapter.apply(
      worldId,
      {
        operationId: "op-pre-abort",
        position: { x: 12, y: 3, z: 10 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      },
      allowDispatch,
      aborted.signal,
    );
    assert.equal(preAbortRes.ok, false);
    if (!preAbortRes.ok) {
      assert.equal(preAbortRes.error.code, "CANCELLED");
      collectedErrors.push(preAbortRes.error.message);
    }

    report.conditionalWritesOwnershipRecovery = {
      stoneAndOakPlaced: true,
      duplicateSameIdempotent: true,
      duplicateDifferentRejected: "INVALID_INPUT",
      beforeMismatchRejected: "WORLD_CONFLICT",
      ownershipVerified: true,
      forgedOwnershipRejected: true,
      atomicRecoveryToAirApplied: true,
      consumedOwnershipRejected: "OWNERSHIP_UNPROVEN",
      preDispatchAbortNotIssued: "CANCELLED",
    };

    // -------------------------------------------------------------------------
    // Phase 5: Performance, Memory & 256 KiB Response Limit Measurement (§19)
    // -------------------------------------------------------------------------
    const heapBefore = process.memoryUsage().heapUsed;
    const obsRtts = [];
    const houseRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 4, y: 3, z: 4 });
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      const r = await writeAdapter.readWithEvidence(
        worldId,
        houseRegion,
        new AbortController().signal,
      );
      obsRtts.push(performance.now() - t0);
      assert.equal(r.ok, true);
    }
    const writeRtts = [];
    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now();
      const r = await writeAdapter.apply(
        worldId,
        {
          operationId: `op-perf-${i}`,
          position: { x: 15 + i, y: 3, z: 15 },
          before: AIR_BLOCK_ID,
          after: i % 2 === 0 ? "minecraft:stone" : "minecraft:oak_planks",
        },
        allowDispatch,
        new AbortController().signal,
      );
      writeRtts.push(performance.now() - t0);
      assert.equal(r.ok, true);
      assert.equal(r.value.outcome, "APPLIED");
    }

    const r1 = await writeAdapter.readWithEvidence(
      worldId,
      createTestRegion({ x: 0, y: 3, z: 0 }, { x: 0, y: 3, z: 0 }),
      new AbortController().signal,
    );
    const r100 = await writeAdapter.readWithEvidence(
      worldId,
      houseRegion,
      new AbortController().signal,
    );
    const r4096 = await writeAdapter.readWithEvidence(
      worldId,
      createTestRegion({ x: -8, y: -64, z: -8 }, { x: 7, y: -49, z: 7 }),
      new AbortController().signal,
    );
    assert.equal(r1.ok && r100.ok && r4096.ok, true);
    const approxWireBytes = (snap) =>
      Buffer.byteLength(
        JSON.stringify(
          snap.cells.map((c) => ({
            x: c.position.x,
            y: c.position.y,
            z: c.position.z,
            block: c.block,
          })),
        ),
        "utf8",
      );
    const bytes1 = approxWireBytes(r1.value.snapshot);
    const bytes100 = approxWireBytes(r100.value.snapshot);
    const bytes4096 = approxWireBytes(r4096.value.snapshot);
    const heapAfter = process.memoryUsage().heapUsed;

    const avg = (xs) => Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2));
    const max = (xs) => Number(Math.max(...xs).toFixed(2));
    const p95 = (xs) => {
      const sorted = [...xs].sort((a, b) => a - b);
      return Number(
        sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].toFixed(2),
      );
    };

    assert.equal(writeAdapter.getConnectionStats().inFlightCount, 0);
    report.performanceAndLimits = {
      repeated100CellObservations: {
        iterations: obsRtts.length,
        avgRttMs: avg(obsRtts),
        p95RttMs: p95(obsRtts),
        maxRttMs: max(obsRtts),
      },
      repeatedConditionalWrites: {
        iterations: writeRtts.length,
        avgRttMs: avg(writeRtts),
        p95RttMs: p95(writeRtts),
        maxRttMs: max(writeRtts),
      },
      cellArrayJsonBytes: {
        cells1: bytes1,
        cells100: bytes100,
        cells4096MixedSuperflat: bytes4096,
        maxBridgeMessageBytes: MC_BRIDGE_MAX_MESSAGE_BYTES,
        headroomBytesFor4096: MC_BRIDGE_MAX_MESSAGE_BYTES - bytes4096,
      },
      heapDeltaBytes: heapAfter - heapBefore,
      inFlightAfterWork: writeAdapter.getConnectionStats().inFlightCount,
    };

    // -------------------------------------------------------------------------
    // Phase 6: Post-Dispatch SIGKILL -> UNKNOWN (0 auto-reissues) -> Restart ->
    //          Token Rotation -> reconnect() -> resolve() -> FileJournal Quarantine Release
    // -------------------------------------------------------------------------
    const journalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vm-stage07-fj-"));
    try {
      const leaseRes = createIsolatedTestLease(worldId);
      assert.equal(leaseRes.ok, true);
      const lease = leaseRes.value;
      const journal = createIsolatedTestFileJournal({
        dataDir: journalRoot,
        canonicalWorldId: worldId,
        ownership: lease,
        closureProofVerifier: clsVerifier,
        observationProvenanceVerifier: obsVerifier,
      });
      assert.equal((await journal.open()).ok, true);

      try {
        const qPos = { x: 13, y: 3, z: 10 };
        const qRegion = createTestRegion(qPos, qPos);
        const preClosureObs = await writeAdapter.readWithEvidence(
          worldId,
          qRegion,
          new AbortController().signal,
        );
        assert.equal(preClosureObs.ok, true);

        const reg = await journal.register(
          { kind: "BUILD", request: createTestTaskRequest({ worldId, region: qRegion }) },
          "op-stage07",
          "req-stage07-q",
        );
        assert.equal(reg.ok, true);
        const taskId = reg.value.taskId;
        let rev = reg.value.revision;
        for (const [idx, pair] of [
          ["CREATED", "OBSERVING"],
          ["OBSERVING", "PLANNING"],
          ["PLANNING", "VALIDATING"],
          ["VALIDATING", "AWAITING_APPROVAL"],
        ].entries()) {
          const r = await journal.append(taskId, rev, {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: `ev-ph-${idx}`,
            at: new Date().toISOString(),
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
          });
          assert.equal(r.ok, true);
          rev = r.value.revision;
        }

        const sigkillOpId = `${taskId}:op-sigkill`;
        const qOp = createTestOperation({
          operationId: sigkillOpId,
          position: qPos,
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        });
        const plan = createTestBuildPlan({
          taskId,
          worldId,
          region: qRegion,
          target: [{ position: qPos, block: "minecraft:stone" }],
          operations: [qOp],
        });
        const pRes = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-plan",
          at: new Date().toISOString(),
          kind: "PLAN",
          payload: { plan },
        });
        assert.equal(pRes.ok, true);
        rev = pRes.value.revision;

        const aRes = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-approval",
          at: new Date().toISOString(),
          kind: "APPROVAL",
          payload: {
            approvalId: "appr-stage07-q",
            approval: createTestApproval(plan, {
              principalId: "op-stage07",
              expiresAt: "2030-01-01T00:00:00.000Z",
            }),
          },
        });
        assert.equal(aRes.ok, true, !aRes.ok ? aRes.error.message : "");
        rev = aRes.value.revision;

        const started = await journal.startExecution({
          taskId,
          approvalId: "appr-stage07-q",
          principalId: "op-stage07",
          expectedRevision: rev,
        });
        assert.equal(started.ok, true, !started.ok ? started.error.message : "");
        rev = started.value.revision;
        const { executionId } = started.value;

        const exPhase = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-exec",
          at: new Date().toISOString(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
        });
        assert.equal(exPhase.ok, true, !exPhase.ok ? exPhase.error.message : "");
        rev = exPhase.value.revision;

        const intent = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-intent",
          at: new Date().toISOString(),
          kind: "WRITE_INTENT",
          payload: {
            worldId,
            executionId,
            operationId: sigkillOpId,
            position: qPos,
            before: AIR_BLOCK_ID,
            after: "minecraft:stone",
            planHash: plan.hash,
          },
        });
        assert.equal(intent.ok, true, !intent.ok ? intent.error.message : "");
        rev = intent.value.revision;

        // Dispatch write AND immediately SIGKILL Paper after synchronous send()!
        let sendInvoked = 0;
        const killAfterSendDispatch = (send) => {
          sendInvoked += 1;
          send();
          activeServer.child.kill("SIGKILL");
          return ok({ issued: true });
        };

        const unknownRes = await writeAdapter.apply(
          worldId,
          qOp,
          killAfterSendDispatch,
          new AbortController().signal,
        );
        assert.equal(sendInvoked, 1, "WriteDispatch MUST NOT auto-reissue on SIGKILL");
        assert.equal(unknownRes.ok, true);
        assert.equal(unknownRes.value.outcome, "UNKNOWN");

        const killExit = await activeServer.killHard();
        collectedServerLogs.push(killExit.logs);
        activeServer = null;

        // Record UNKNOWN outcome in FileJournal -> world quarantined
        const recUnknown = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-unknown",
          at: new Date().toISOString(),
          kind: "WRITE_RESULT",
          payload: {
            executionId,
            operationId: sigkillOpId,
            outcome: "UNKNOWN",
            reason: "WRITE_UNKNOWN",
          },
        });
        assert.equal(recUnknown.ok, true, !recUnknown.ok ? recUnknown.error.message : "");
        const qList = await journal.listQuarantined(worldId);
        assert.equal(qList.ok, true);
        assert.equal(qList.value.length, 1);

        // Restart Paper cleanly -> bridge.token rotates!
        activeServer = startPaper();
        await activeServer.waitReady();
        const tokenSession2 = readSecretFile(tokenPath);
        assert.notEqual(tokenSession2, tokenSession1, "bridge.token MUST rotate on restart");
        secrets.tokenSession2 = tokenSession2;

        // Verify old token from session 1 is rejected
        const staleTokFile = path.join(RUNTIME_DIR, "stale.token");
        fs.writeFileSync(staleTokFile, `${tokenSession1}\n`, { mode: 0o600 });
        fs.chmodSync(staleTokFile, 0o600);
        const staleAdapter = createAdapterOrThrow(openAdapters, {
          socketPath,
          tokenFilePath: staleTokFile,
          expectedCanonicalWorldId: worldId,
          clientSessionIdPrefix: "stage07-stale-tok",
        });
        const staleRes = await staleAdapter.connect();
        assert.equal(staleRes.ok, false);
        if (!staleRes.ok) {
          assert.equal(staleRes.error.code, "FORBIDDEN");
          collectedErrors.push(staleRes.error.message);
        }
        staleAdapter.close();
        fs.rmSync(staleTokFile, { force: true });

        // Reconnect existing writeAdapter -> reads rotated token, verifies same serverInstanceId & canonicalWorldId!
        const reconnected = await writeAdapter.reconnect();
        assert.equal(reconnected.ok, true, !reconnected.ok ? reconnected.error.message : "");
        assert.equal(reconnected.value.serverInstanceId, identity.serverInstanceId);
        assert.equal(reconnected.value.canonicalWorldId, worldId);
        assert.ok(reconnected.value.sessionEpoch > identity.sessionEpoch);

        // Resolve UNKNOWN write with fencePriorSessions=true -> CLOSED + mccls-v2!
        const resolved = await writeAdapter.resolve(
          worldId,
          sigkillOpId,
          new AbortController().signal,
        );
        assert.equal(resolved.ok, true, !resolved.ok ? resolved.error.message : "");
        assert.equal(validateWriteResolution(resolved.value).ok, true);
        assert.equal(resolved.value.processing, "CLOSED");
        assert.equal(validateClosedWrite(resolved.value).ok, true);

        const verifiedClosure = await journal.recordClosureVerified({
          worldId,
          closed: resolved.value,
        });
        assert.equal(
          verifiedClosure.ok,
          true,
          !verifiedClosure.ok ? verifiedClosure.error.message : "",
        );
        const seqAfterClosure = await journal.getCommitSeq(worldId);
        assert.equal(seqAfterClosure.ok, true);

        // Pre-closure observation MUST be rejected for quarantine release!
        const rejectPreClosure = await journal.releaseQuarantine({
          worldId,
          closed: [resolved.value],
          observations: [
            {
              snapshot: preClosureObs.value.snapshot,
              receipt: {
                evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                observationId: preClosureObs.value.observationId,
                worldId,
                region: qRegion,
                snapshotHash: preClosureObs.value.snapshot.hash,
                startedAt: preClosureObs.value.startedAt,
                observedAt: preClosureObs.value.snapshot.observedAt,
                startedAfterCommitSeq: seqAfterClosure.value,
                adapterProvenance: preClosureObs.value.adapterProvenance,
                ...(preClosureObs.value.causalSeq !== undefined
                  ? { causalSeq: preClosureObs.value.causalSeq }
                  : {}),
              },
            },
          ],
        });
        assert.equal(rejectPreClosure.ok, false);
        if (!rejectPreClosure.ok) {
          collectedErrors.push(rejectPreClosure.error.message);
        }

        // Fresh post-closure observation -> quarantine released cleanly!
        const postClosureObs = await writeAdapter.readWithEvidence(
          worldId,
          qRegion,
          new AbortController().signal,
        );
        assert.equal(postClosureObs.ok, true);
        assert.ok(postClosureObs.value.causalSeq > resolved.value.causalSeq);

        const released = await journal.releaseQuarantine({
          worldId,
          closed: [resolved.value],
          observations: [
            {
              snapshot: postClosureObs.value.snapshot,
              receipt: {
                evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                observationId: postClosureObs.value.observationId,
                worldId,
                region: qRegion,
                snapshotHash: postClosureObs.value.snapshot.hash,
                startedAt: postClosureObs.value.startedAt,
                observedAt: postClosureObs.value.snapshot.observedAt,
                startedAfterCommitSeq: seqAfterClosure.value,
                adapterProvenance: postClosureObs.value.adapterProvenance,
                ...(postClosureObs.value.causalSeq !== undefined
                  ? { causalSeq: postClosureObs.value.causalSeq }
                  : {}),
              },
            },
          ],
        });
        assert.equal(released.ok, true, !released.ok ? released.error.message : "");
        assert.deepEqual(await journal.listQuarantined(worldId), ok([]));

        // Also prove ADR-0010 unclean-crash ownership invalidation: pre-SIGKILL opOak
        // ownership MUST now be invalid (owned: false) after unclean crash!
        const postCrashOakVo = await writeAdapter.verifyOwnership(
          worldId,
          opOak,
          rOak.value.ownershipEvidence,
          new AbortController().signal,
        );
        assert.equal(postCrashOakVo.ok, true);
        assert.equal(postCrashOakVo.value.owned, false);

        report.faultInjectionAndQuarantine = {
          sigkillClassifiedUnknown: true,
          autoReissueCount: 0,
          tokenRotatedAfterRestart: true,
          staleTokenRejected: "FORBIDDEN",
          reconnectSessionEpochBefore: identity.sessionEpoch,
          reconnectSessionEpochAfter: reconnected.value.sessionEpoch,
          resolvedProcessing: resolved.value.processing,
          resolvedOutcome: resolved.value.outcome,
          closureCausalSeq: resolved.value.causalSeq,
          postClosureObsCausalSeq: postClosureObs.value.causalSeq,
          preClosureObservationRejected: true,
          quarantineReleasedAfterPostClosureReobservation: true,
          uncleanCrashInvalidatedPreCrashOwnership: true,
        };
      } finally {
        await journal.close();
        lease.release();
      }
    } finally {
      fs.rmSync(journalRoot, { recursive: true, force: true });
    }

    // Clean stop + restart to establish a verified clean-checkpoint INTACT session
    const stopPostCrash = await activeServer.stopClean();
    collectedServerLogs.push(stopPostCrash.logs);
    activeServer = null;

    activeServer = startPaper();
    await activeServer.waitReady();
    const tokenSession3 = readSecretFile(tokenPath);
    secrets.tokenSession3 = tokenSession3;
    const intactReconn = await writeAdapter.reconnect();
    assert.equal(intactReconn.ok, true, !intactReconn.ok ? intactReconn.error.message : "");
    assert.equal(intactReconn.value.exclusiveEditingStatus, "INTACT");

    // -------------------------------------------------------------------------
    // Phase 7: Same-BlockId External Edit Protection via Paper Console
    // -------------------------------------------------------------------------
    const opOakExt = {
      operationId: "op-rw-oak-ext-1",
      position: { x: 14, y: 3, z: 10 },
      before: AIR_BLOCK_ID,
      after: "minecraft:oak_planks",
    };
    const rOakExt = await writeAdapter.apply(
      worldId,
      opOakExt,
      allowDispatch,
      new AbortController().signal,
    );
    assert.equal(rOakExt.ok, true, !rOakExt.ok ? rOakExt.error.message : "");
    assert.equal(rOakExt.value.outcome, "APPLIED");
    assert.ok(rOakExt.value.ownershipEvidence?.startsWith("mcown-v2-"));
    secrets.oakExtOwnershipEvidence = rOakExt.value.ownershipEvidence;

    const preOakVo = await writeAdapter.verifyOwnership(
      worldId,
      opOakExt,
      rOakExt.value.ownershipEvidence,
      new AbortController().signal,
    );
    assert.equal(preOakVo.ok, true);
    assert.equal(preOakVo.value.owned, true);

    activeServer.sendConsole("setblock 14 3 10 minecraft:oak_planks");
    await activeServer.waitForLog(/OWNERSHIP_INVALIDATED_ON_TAINT code=BLOCKED_MUTATING_COMMAND/);

    const snapAfterExt = await writeAdapter.read(
      worldId,
      createTestRegion({ x: 14, y: 3, z: 10 }, { x: 14, y: 3, z: 10 }),
      new AbortController().signal,
    );
    assert.equal(snapAfterExt.ok, true);
    assert.equal(snapAfterExt.value.cells[0]?.block, "minecraft:oak_planks");

    const postOakVo = await writeAdapter.verifyOwnership(
      worldId,
      opOakExt,
      rOakExt.value.ownershipEvidence,
      new AbortController().signal,
    );
    assert.equal(postOakVo.ok, true);
    assert.equal(postOakVo.value.owned, false);

    const recAfterExt = await writeAdapter.apply(
      worldId,
      {
        operationId: "op-rec-oak-after-ext",
        position: { x: 14, y: 3, z: 10 },
        before: "minecraft:oak_planks",
        after: AIR_BLOCK_ID,
      },
      allowDispatch,
      new AbortController().signal,
      {
        sourceTaskId: "task-rw-07",
        sourceOperationId: opOakExt.operationId,
        ownershipEvidence: rOakExt.value.ownershipEvidence,
      },
    );
    assert.equal(recAfterExt.ok, false);
    if (!recAfterExt.ok) {
      assert.ok(
        recAfterExt.error.code === "FORBIDDEN" || recAfterExt.error.code === "OWNERSHIP_UNPROVEN",
        `Unexpected error code: ${recAfterExt.error.code}`,
      );
      collectedErrors.push(recAfterExt.error.message);
    }

    const snapStillOak = await writeAdapter.read(
      worldId,
      createTestRegion({ x: 14, y: 3, z: 10 }, { x: 14, y: 3, z: 10 }),
      new AbortController().signal,
    );
    assert.equal(snapStillOak.ok, true);
    assert.equal(snapStillOak.value.cells[0]?.block, "minecraft:oak_planks");

    report.sameBlockIdExternalEdit = {
      ownedBeforeExternalSetblock: true,
      blockValueStillIdentical: "minecraft:oak_planks",
      ownedAfterExternalSetblock: false,
      recoveryBlockedCode: !recAfterExt.ok ? recAfterExt.error.code : "UNEXPECTED_OK",
      externalBlockPreserved: true,
    };

    const stop2 = await activeServer.stopClean();
    collectedServerLogs.push(stop2.logs);
    activeServer = null;

    // -------------------------------------------------------------------------
    // Phase 8: Wrong Server Identity on Reconnect MUST Fail Closed (FORBIDDEN)
    // -------------------------------------------------------------------------
    // Reset DATA_DIR cleanly to simulate connecting an existing adapter to a different
    // healthy Paper server instance (fresh serverInstanceId & canonicalWorldId).
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(DATA_DIR, 0o700);
    activeServer = startPaper();
    await activeServer.waitReady();

    const wrongIdReconnect = await writeAdapter.reconnect();
    assert.equal(wrongIdReconnect.ok, false);
    if (!wrongIdReconnect.ok) {
      assert.equal(wrongIdReconnect.error.code, "FORBIDDEN");
      collectedErrors.push(wrongIdReconnect.error.message);
    }
    writeAdapter.close();
    assert.equal(writeAdapter.getConnectionStats().inFlightCount, 0);

    const stop3 = await activeServer.stopClean();
    collectedServerLogs.push(stop3.logs);
    activeServer = null;

    report.wrongIdentityReconnect = {
      rejectedWithForbidden: true,
      inFlightAfterClose: writeAdapter.getConnectionStats().inFlightCount,
    };

    // -------------------------------------------------------------------------
    // Phase 9: Secret Leak Audit
    // -------------------------------------------------------------------------
    const allErrors = collectedErrors.join("\n");
    const allServerLogs = collectedServerLogs.join("\n");
    const reportJson = JSON.stringify(report);
    assertNoSecretLeak(allErrors, secrets, "collected adapter errors");
    assertNoSecretLeak(allServerLogs, secrets, "Paper server logs");
    assertNoSecretLeak(reportJson, secrets, "integration report JSON");

    report.secretLeakAudit = {
      checkedErrorsCount: collectedErrors.length,
      checkedServerLogChars: allServerLogs.length,
      secretsLeaked: 0,
    };
    report.finishedAt = new Date().toISOString();
    report.verdict = "PASS";

    console.log(JSON.stringify(report, null, 2));
  } finally {
    for (const adapter of openAdapters) {
      try {
        adapter.close();
      } catch {
        // best effort cleanup
      }
    }
    if (activeServer) {
      try {
        await activeServer.killHard();
      } catch {
        // best effort cleanup
      }
    }
  }
}

run().catch((err) => {
  console.error("Stage 07 live Paper integration FAILED:", err);
  process.exitCode = 1;
});
