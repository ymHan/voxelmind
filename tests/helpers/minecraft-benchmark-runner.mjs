import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
} from "../../packages/agent-core/dist/index.js";
import { MinecraftWorldAdapter } from "../../packages/minecraft-adapter/dist/index.js";
import {
  DESIGN_SCHEMA_VERSION,
  errFrom,
  getRegionSize,
  ok,
  sortCellsCanonical,
} from "../../packages/shared/dist/index.js";
import {
  LocalServiceIpcClient,
  LocalTaskServiceHost,
  SimulationLlmAdapter,
  createMinecraftPolicyFromConfig,
  loadMinecraftCliConfig,
  readSecureTokenFile0600,
  resolveConfirmSecretPath,
  writeSessionTokenFileAtomic,
} from "../../apps/cli/dist/index.js";
import {
  computeStats,
  createPassiveUdsTimingTap,
  parsePaperTpsMspt,
  sampleHostMemory,
  sampleJvmGcStats,
  sampleLinuxProcessStats,
} from "./minecraft-benchmark-metrics.mjs";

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
export const BENCH_ROOT = path.join(REPO_ROOT, ".local-mc-test", "benchmark-11");

/**
 * Test-only deterministic LlmPort for 256-block (8x4x8) and 512-block (8x8x8) benchmark scales.
 *
 * - Used ONLY for 256 & 512 benchmarks because production SimulationLlmAdapter is intentionally
 *   bounded to the 5x4x5 (80-block) reference house and 1..4-block marker goals.
 * - Strictly honors remainingCalls, remainingTokens, allowedBlocks, and canonical (y, x, z) order.
 * - NEVER bypasses Policy, BuildPlan compilation, approval, REVALIDATING, FileJournal, or evaluation.
 */
export class BenchmarkFixedDesignLlmPort {
  async generateDesign(input) {
    if (input.signal.aborted) {
      return errFrom("CANCELLED", "Benchmark design generation cancelled");
    }
    if (input.remainingCalls < 1) {
      return errFrom("LIMIT_EXCEEDED", "Model call budget exhausted");
    }
    const size = getRegionSize(input.worldState.region);
    const volume = size.x * size.y * size.z;
    const usage = {
      inputTokens: 180 + input.worldState.exceptions.length * 4,
      outputTokens: Math.min(2000, 120 + volume * 2),
    };
    if (usage.inputTokens + usage.outputTokens > input.remainingTokens) {
      return errFrom("LIMIT_EXCEEDED", "Token budget exhausted");
    }

    const allowed = new Set(input.allowedBlocks);
    const floorBlock = allowed.has("minecraft:stone") ? "minecraft:stone" : input.allowedBlocks[0];
    const upperBlock = allowed.has("minecraft:oak_planks") ? "minecraft:oak_planks" : floorBlock;
    if (!floorBlock || !upperBlock) {
      return errFrom("UNSUPPORTED", "No allowed solid blocks available");
    }

    const { min, max } = input.worldState.region;
    const cells = [];
    for (let y = min.y; y <= max.y; y += 1) {
      for (let x = min.x; x <= max.x; x += 1) {
        for (let z = min.z; z <= max.z; z += 1) {
          cells.push({
            position: { x, y, z },
            block: y === min.y ? floorBlock : upperBlock,
          });
        }
      }
    }

    return ok({
      design: {
        schemaVersion: DESIGN_SCHEMA_VERSION,
        region: { min: { ...min }, max: { ...max } },
        target: sortCellsCanonical(cells),
      },
      usage,
    });
  }
}

export function createBenchEnv(name, port, worldName) {
  const root = path.join(BENCH_ROOT, name);
  return {
    name,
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
    authorizedPlanId: `m3-stage11-bench-${name}`,
    writeApprovalToken: crypto.randomBytes(32).toString("hex"),
  };
}

function readWorldUidHex(worldDir) {
  const hex = fs.readFileSync(path.join(worldDir, "uid.dat")).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function writeServerProperties(env) {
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
      "view-distance=6",
      "simulation-distance=6",
    ].join("\n") + "\n",
  );
}

function writePluginCfg(env, mode, allowedWriteBounds = "-64,-64,-64:96,319,96") {
  const dir = path.join(env.pluginsDir, "VoxelMindBridge");
  fs.mkdirSync(dir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${env.brt}`);
    lines.push(`dataDir=${env.bdata}`);
    lines.push(`worldName=${env.worldName}`);
    lines.push(`authorizedPlanId=${env.authorizedPlanId}`);
    lines.push(`writeApprovalToken=${env.writeApprovalToken}`);
    lines.push(`allowedWriteBounds=${allowedWriteBounds}`);
    lines.push("checkpointRegion=-2,-2,-2:4,4,4");
  }
  const p = path.join(dir, "bridge-bootstrap.properties");
  fs.writeFileSync(p, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

export function startPaperServer(env) {
  const t0 = performance.now();
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: env.serverDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (c) => {
    logs += c.toString("utf8");
  });
  child.stderr.on("data", (c) => {
    logs += c.toString("utf8");
  });

  const waitReady = (expectBridgeFiles = false, timeoutMs = 90_000) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        if (logs.includes("INIT_FAILED")) {
          reject(new Error(`Paper VoxelMindBridge INIT_FAILED:\n${logs.slice(-1500)}`));
          return;
        }
        const pluginReady = /Done \([^)]+\)! For help, type "help"/.test(logs);
        const filesReady =
          !expectBridgeFiles ||
          (fs.existsSync(path.join(env.brt, "bridge.sock")) &&
            fs.existsSync(path.join(env.brt, "bridge.token")) &&
            fs.existsSync(path.join(env.bdata, "bridge.secret")) &&
            fs.existsSync(path.join(env.bdata, "server-identity.json")));
        if (pluginReady && filesReady) {
          resolve(Number((performance.now() - t0).toFixed(2)));
          return;
        }
        if (child.exitCode !== null) {
          reject(new Error(`Paper exited early (${child.exitCode}):\n${logs.slice(-1500)}`));
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error(`Paper ready timeout:\n${logs.slice(-1500)}`));
          return;
        }
        setTimeout(tick, 100);
      };
      tick();
    });

  const queryTpsMspt = async () => {
    const startLen = logs.length;
    if (!child.stdin.destroyed) {
      child.stdin.write("tps\n");
      child.stdin.write("mspt\n");
    }
    await new Promise((r) => setTimeout(r, 350));
    return parsePaperTpsMspt(logs.slice(startLen));
  };

  const stopClean = () =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null) {
        resolve(child.exitCode);
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Paper clean stop timeout"));
      }, 30_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      if (!child.stdin.destroyed) child.stdin.write("stop\n");
    });

  const killHard = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
      child.kill("SIGKILL");
    });

  const sendConsole = (cmd) => {
    if (!child.stdin.destroyed) child.stdin.write(`${cmd}\n`);
  };

  return {
    pid: child.pid,
    waitReady,
    sendConsole,
    queryTpsMspt,
    stopClean,
    killHard,
    getLogs: () => logs,
  };
}

export async function bootstrapBenchServer(env, opts = {}) {
  const { cleanReset = true, allowedWriteBounds = "-64,-64,-64:96,319,96" } = opts;
  if (cleanReset) {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  for (const d of [
    env.serverDir,
    env.pluginsDir,
    env.brt,
    env.bdata,
    env.cfgDir,
    env.sdata,
    env.srt,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.copyFileSync(
    path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar"),
    path.join(env.serverDir, "paper-1.21.11-133.jar"),
  );
  fs.copyFileSync(path.join(STAGE02_SERVER_DIR, "eula.txt"), path.join(env.serverDir, "eula.txt"));
  for (const sub of ["cache", "libraries", "versions"]) {
    const src = path.join(STAGE02_SERVER_DIR, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(env.serverDir, sub), { recursive: true });
    }
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(env.pluginsDir, "voxelmind-bridge-0.1.0.jar"));
  writeServerProperties(env);

  // First boot bootstrap-only to initialize Superflat world, pre-generate test chunks (-32..64), and flush uid.dat
  writePluginCfg(env, "bootstrap-only", allowedWriteBounds);
  const p1 = startPaperServer(env);
  const initialWorldBootMs = await p1.waitReady(false);
  p1.sendConsole("forceload add -32 -32 64 64");
  await new Promise((r) => setTimeout(r, 1200));
  p1.sendConsole("forceload remove all");
  p1.sendConsole("save-all flush");
  await new Promise((r) => setTimeout(r, 800));
  await p1.stopClean();

  // Second boot bridge-v1
  writePluginCfg(env, "bridge-v1", allowedWriteBounds);
  const paper = startPaperServer(env);
  const bridgeBootMs = await paper.waitReady(true);

  const idJson = JSON.parse(fs.readFileSync(path.join(env.bdata, "server-identity.json"), "utf8"));
  const worldUid = readWorldUidHex(path.join(env.serverDir, env.worldName));
  const canonicalWorldId = `mc-paper:${idJson.serverInstanceId}:${worldUid}:minecraft:overworld`;

  const tapSockPath = path.join(env.brt, "tap.sock");
  const tap = await createPassiveUdsTimingTap(path.join(env.brt, "bridge.sock"), tapSockPath);

  const writeTokenPath = path.join(env.cfgDir, "write-approval.token");
  fs.writeFileSync(writeTokenPath, `${env.writeApprovalToken}\n`, { mode: 0o600 });
  fs.chmodSync(writeTokenPath, 0o600);

  const cfgPath = path.join(env.cfgDir, "mc-config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        version: 1,
        bridgeSocketPath: tapSockPath,
        tokenFilePath: path.join(env.brt, "bridge.token"),
        secretFilePath: path.join(env.bdata, "bridge.secret"),
        expectedCanonicalWorldId: canonicalWorldId,
        worldAliases: [`mc-${env.worldName}`],
        allowedRegion: { min: { x: -64, y: -64, z: -64 }, max: { x: 96, y: 319, z: 96 } },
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

  return {
    paper,
    tap,
    cfgPath,
    canonicalWorldId,
    serverInstanceId: idJson.serverInstanceId,
    worldUid,
    initialWorldBootMs,
    bridgeBootMs,
  };
}

/**
 * Starts the REAL production LocalTaskServiceHost + MinecraftWorldAdapter in-process
 * with passive trace observers (zero product code modification) so we can measure all
 * 21 execution stages with performance.now() alongside real FileJournal, LinuxFlock,
 * UDS IPC client, and real Paper server.
 */
export async function startInstrumentedService(env, cfgPath, useFixedBenchmarkLlm = false) {
  const cfgRes = loadMinecraftCliConfig(cfgPath);
  assert.equal(cfgRes.ok, true, "Config load failed");
  const config = cfgRes.value;
  const watRes = readSecureTokenFile0600(config.writeApprovalTokenFilePath, "writeApprovalToken");
  assert.equal(watRes.ok, true, "WAT load failed");

  let activeExecutionScope;
  let activeRecoveryScope;

  const adapterRes = MinecraftWorldAdapter.create({
    socketPath: config.bridgeSocketPath,
    tokenFilePath: config.tokenFilePath,
    secretFilePath: config.secretFilePath,
    expectedCanonicalWorldId: config.expectedCanonicalWorldId,
    worldIdAliases: config.worldAliases,
    cliApprovalIntegrated: true,
    writeScope: {
      authorizedPlanId: config.authorizedPlanId,
      writeApprovalToken: watRes.value,
      requireDynamicExecutionContext: true,
      getExecutionContext: () =>
        activeExecutionScope
          ? {
              taskId: activeExecutionScope.taskId,
              executionId: activeExecutionScope.executionId,
              canonicalWorldId: activeExecutionScope.canonicalWorldId,
              planHash: activeExecutionScope.planHash,
              approvalId: activeExecutionScope.approvalId,
              policyVersion: activeExecutionScope.policyVersion,
              allowedOperationIds: activeExecutionScope.allowedOperationIds,
            }
          : undefined,
    },
    resolveSourceTaskId: (opId) =>
      activeRecoveryScope?.sourceOperationIds.has(opId)
        ? activeRecoveryScope.sourceTaskId
        : undefined,
  });
  assert.equal(adapterRes.ok, true);
  const adapter = adapterRes.value;

  const confirmSecretBytes = crypto.randomBytes(32);
  const confirmSecretHex = confirmSecretBytes.toString("hex");
  const confirmBoundary = createSignedConfirmationBoundary({
    secret: confirmSecretBytes,
    defaultChannel: "CLI_INTERACTIVE",
  });
  const policy = createMinecraftPolicyFromConfig(config);

  let traceState = {
    scopeEnteredAtMs: null,
    opTraces: new Map(),
    evalStartMs: null,
    evalComputedMs: null,
  };

  const resetTrace = () => {
    traceState = {
      scopeEnteredAtMs: null,
      opTraces: new Map(),
      evalStartMs: null,
      evalComputedMs: null,
    };
  };

  const host = new LocalTaskServiceHost({
    dataDir: env.sdata,
    runtimeDir: env.srt,
    worlds: [
      { canonicalWorldId: config.expectedCanonicalWorldId, aliases: [...config.worldAliases] },
    ],
    worldPort: adapter,
    llmPort: useFixedBenchmarkLlm ? new BenchmarkFixedDesignLlmPort() : new SimulationLlmAdapter(),
    policyProvider: (wId) =>
      wId === config.expectedCanonicalWorldId ? ok(policy) : errFrom("FORBIDDEN", "Unknown world"),
    userConfirmationVerifier: confirmBoundary.verifier,
    closureProofVerifier: (c) => adapter.getClosureProofVerifier()(c),
    observationProvenanceVerifier: (r) => adapter.getObservationProvenanceVerifier()(r),
    enableSequentialExecution: true,
    enableFinalEvaluation: true,
    onExecutionScopeChanged: (s) => {
      activeExecutionScope = s;
      if (s !== undefined && traceState.scopeEnteredAtMs === null) {
        traceState.scopeEnteredAtMs = performance.now();
      }
    },
    onRecoveryVerificationScopeChanged: (s) => {
      activeRecoveryScope = s;
    },
    onExecutionTrace: (ev) => {
      const now = performance.now();
      let entry = traceState.opTraces.get(ev.operationId);
      if (!entry) {
        entry = { index: ev.operationIndex };
        traceState.opTraces.set(ev.operationId, entry);
      }
      entry[ev.kind] = now;
    },
    onEvaluationTrace: (ev) => {
      const now = performance.now();
      if (ev.kind === "EVALUATION_START") traceState.evalStartMs = now;
      if (ev.kind === "EVALUATION_COMPUTED") traceState.evalComputedMs = now;
    },
    onAfterCoreStarted: async () => adapter.connect().then((r) => (r.ok ? ok(true) : r)),
    enrichServiceStatus: async (baseStatus) => {
      const hs = adapter.getHandshakeInfo();
      return ok({
        ...baseStatus,
        profile: "minecraft",
        llmMode: "simulation",
        minecraftBridge: {
          connected: adapter.getConnectionState() === "CONNECTED",
          mode: hs?.mode ?? "bridge-v1",
          canonicalWorldId: config.expectedCanonicalWorldId,
          exclusiveEditingStatus: hs?.exclusiveEditingStatus ?? "INTACT",
          ledgersHealthy: hs?.ledgersHealthy ?? true,
          readable: true,
          productWriteReady: true,
        },
      });
    },
    installSignalHandlers: false,
  });

  const tStart0 = performance.now();
  const started = await host.start();
  assert.equal(started.ok, true, `Host start failed: ${JSON.stringify(started)}`);
  const svcStartMs = Number((performance.now() - tStart0).toFixed(2));
  assert.equal(
    writeSessionTokenFileAtomic(resolveConfirmSecretPath(env.srt), confirmSecretHex).ok,
    true,
  );

  const conn = await LocalServiceIpcClient.connect({
    runtimeDir: env.srt,
    requestTimeoutMs: 130_000,
  });
  assert.equal(conn.ok, true);
  const client = conn.value;

  return {
    host,
    adapter,
    client,
    confirmBoundary,
    config,
    principalId: started.value.principalId,
    svcStartMs,
    resetTrace,
    getTraceState: () => traceState,
    async close() {
      await client.close();
      adapter.close();
      await host.shutdown();
    },
  };
}

export function getStorageSizes(env) {
  const safeSize = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
  let journalBytes = 0;
  const worldsDir = path.join(env.sdata, "worlds");
  if (fs.existsSync(worldsDir)) {
    for (const d of fs.readdirSync(worldsDir)) {
      journalBytes += safeSize(path.join(worldsDir, d, "world.journal"));
    }
  }
  return {
    fileJournalBytes: journalBytes,
    bridgeLedgerBytes: safeSize(path.join(env.bdata, "bridge-ledger.log")),
    ownershipLedgerBytes: safeSize(path.join(env.bdata, "ownership-ledger.log")),
    causalSeqBytes: safeSize(path.join(env.bdata, "causal-seq.json")),
  };
}

export async function waitTaskPhase(client, taskId, targets, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.getTask(taskId);
    if (res.ok && targets.includes(res.value.phase)) {
      return res.value;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timeout waiting for ${taskId} to reach ${targets.join("|")}`);
}

/**
 * Executes a single full product-path BUILD or RECOVERY run via UDS IPC with explicit
 * signed user confirmation, collecting full 21-stage timing metrics, tap Java timings,
 * memory/GC samples, and storage deltas.
 */
export async function runSingleMeasuredTask({
  env,
  svc,
  tap,
  paper,
  kind,
  goal,
  region,
  sourceTaskId,
  requestId,
  expectedOps,
}) {
  const storageBefore = getStorageSizes(env);
  const nodeMemBefore = process.memoryUsage();
  const jvmBefore = sampleJvmGcStats(paper.pid);
  tap.reset();
  svc.resetTrace();

  // 1. Register / Prepare (BUILD or RECOVERY)
  const tPrep0 = performance.now();
  let taskId;
  let prepareRegisterMs;
  if (kind === "BUILD") {
    const pRes = await svc.client.prepare(
      { goal, worldId: svc.config.expectedCanonicalWorldId, region },
      requestId,
    );
    prepareRegisterMs = performance.now() - tPrep0;
    assert.equal(pRes.ok, true, `prepare failed: ${JSON.stringify(pRes)}`);
    taskId = pRes.value.taskId;
  } else {
    const pRes = await svc.client.prepareRecovery(sourceTaskId, requestId);
    prepareRegisterMs = performance.now() - tPrep0;
    assert.equal(pRes.ok, true, `prepareRecovery failed: ${JSON.stringify(pRes)}`);
    taskId = pRes.value.taskId;
  }

  const view = await waitTaskPhase(svc.client, taskId, ["AWAITING_APPROVAL", "FAILED", "REJECTED"]);
  const prepareTotalMs = performance.now() - tPrep0;
  assert.equal(
    view.phase,
    "AWAITING_APPROVAL",
    `Unexpected phase ${view.phase}: ${JSON.stringify(view.latestError)}`,
  );
  assert.equal(
    view.plan.operations.length,
    expectedOps,
    `Expected ${expectedOps} ops, got ${view.plan.operations.length}`,
  );
  const prepareTap = tap.snapshot();

  // 2. Explicit approval (separate from execution budget!)
  const tAppr0 = performance.now();
  const prevRes = buildVerifiedPlanPreview(view);
  assert.equal(prevRes.ok, true, `buildVerifiedPlanPreview failed: ${JSON.stringify(prevRes)}`);
  const principalId = svc.client.getPrincipalId() ?? svc.principalId;
  const confirmation = svc.confirmBoundary.confirmPreview({
    principalId,
    preview: prevRes.value,
    confirmedAt: new Date().toISOString(),
    channel: "CLI_INTERACTIVE",
  });
  const apprRes = await svc.client.approveTask({
    taskId,
    planHash: prevRes.value.planHash,
    expectedRevision: prevRes.value.revision,
    confirmation,
  });
  const approveMs = performance.now() - tAppr0;
  assert.equal(apprRes.ok, true, `approve failed: ${JSON.stringify(apprRes)}`);
  const approvalId = apprRes.value.approvalId;

  // 3. Execute (reset tap & trace right before execute so execution metrics are 100% pure!)
  tap.reset();
  svc.resetTrace();
  const tExec0 = performance.now();
  const execRes = await svc.client.executeTask(taskId, approvalId);
  const execTotalMs = performance.now() - tExec0;
  assert.equal(execRes.ok, true, `execute failed: ${JSON.stringify(execRes)}`);
  const summary = "confirmedApplied" in execRes.value ? execRes.value : execRes.value.result;
  assert.equal(
    summary.status,
    "COMPLETED",
    `Expected COMPLETED, got ${summary.status}: ${JSON.stringify(summary.errors)}`,
  );
  assert.equal(summary.confirmedApplied.length, expectedOps);
  assert.equal(summary.targetMismatches.length, 0);
  assert.equal(summary.targetUnverified.length, 0);
  assert.equal(summary.unknown.length, 0);

  const execTap = tap.snapshot();
  const trace = svc.getTraceState();
  const storageAfter = getStorageSizes(env);
  const nodeMemAfter = process.memoryUsage();
  const jvmAfter = sampleJvmGcStats(paper.pid);
  const paperOsAfter = sampleLinuxProcessStats(paper.pid);
  const nodeOsAfter = sampleLinuxProcessStats(process.pid);

  // Extract per-block monotonic breakdowns from trace + passive UDS tap
  const opEntries = [...trace.opTraces.values()].sort((a, b) => a.index - b.index);
  const writeIntentMsArr = [];
  const serializeDispatchMsArr = [];
  const applyRpcMsArr = [];
  const writeResultMsArr = [];
  const totalOpMsArr = [];

  for (const e of opEntries) {
    if (e.WRITE_INTENT_START !== undefined && e.WRITE_INTENT_DURABLE !== undefined) {
      writeIntentMsArr.push(e.WRITE_INTENT_DURABLE - e.WRITE_INTENT_START);
    }
    if (e.APPLY_START !== undefined && e.SEND_INVOKED !== undefined) {
      serializeDispatchMsArr.push(e.SEND_INVOKED - e.APPLY_START);
    }
    if (e.SEND_INVOKED !== undefined && e.RECEIPT_RECEIVED !== undefined) {
      applyRpcMsArr.push(e.RECEIPT_RECEIVED - e.SEND_INVOKED);
    }
    if (e.WRITE_RESULT_START !== undefined && e.WRITE_RESULT_DURABLE !== undefined) {
      writeResultMsArr.push(e.WRITE_RESULT_DURABLE - e.WRITE_RESULT_START);
    }
    if (e.WRITE_INTENT_START !== undefined && e.OPERATION_COMPLETED !== undefined) {
      totalOpMsArr.push(e.OPERATION_COMPLETED - e.WRITE_INTENT_START);
    }
  }

  const firstOpStart = opEntries[0]?.WRITE_INTENT_START ?? tExec0;
  const lastOpEnd = opEntries[opEntries.length - 1]?.OPERATION_COMPLETED ?? performance.now();
  const sequentialLoopMs = Math.max(0, lastOpEnd - firstOpStart);
  const startCommitAndRevalMs = Math.max(0, firstOpStart - tExec0);
  const evalReadAndComputeMs =
    trace.evalStartMs !== null && trace.evalComputedMs !== null
      ? Math.max(0, trace.evalComputedMs - trace.evalStartMs)
      : 0;
  const finalCommitAndReplyMs =
    trace.evalComputedMs !== null ? Math.max(0, tExec0 + execTotalMs - trace.evalComputedMs) : 0;

  // Compute tick deltas between consecutive applied blocks
  const ticks = execTap.applyEvents.map((a) => a.worldTick).filter((t) => typeof t === "number");
  const tickDeltas = [];
  for (let i = 1; i < ticks.length; i += 1) {
    tickDeltas.push(ticks[i] - ticks[i - 1]);
  }

  const r = (n) => Number(n.toFixed(3));
  return {
    taskId,
    executionId: summary.executionId,
    planHash: view.plan.hash,
    kind,
    plannedOps: expectedOps,
    confirmedApplied: summary.confirmedApplied.length,
    status: summary.status,
    timingsMs: {
      prepareRegisterMs: r(prepareRegisterMs),
      prepareTotalMs: r(prepareTotalMs),
      prepareInitialReadMs: r(prepareTap.readEvents[0]?.rttMs ?? 0),
      prepareVerifyOwnershipCount: prepareTap.verifyEvents.length,
      prepareVerifyOwnershipTotalMs: r(
        prepareTap.verifyEvents.reduce((acc, v) => acc + v.rttMs, 0),
      ),
      approveMs: r(approveMs),
      execTotalMs: r(execTotalMs),
      startCommitAndRevalMs: r(startCommitAndRevalMs),
      revalReadMs: r(execTap.readEvents[0]?.rttMs ?? 0),
      sequentialLoopMs: r(sequentialLoopMs),
      finalReobserveMs: r(execTap.readEvents[execTap.readEvents.length - 1]?.rttMs ?? 0),
      evalReadAndComputeMs: r(evalReadAndComputeMs),
      finalCommitAndReplyMs: r(finalCommitAndReplyMs),
    },
    perBlockArrays: {
      totalOpMs: totalOpMsArr,
      writeIntentMs: writeIntentMsArr,
      serializeDispatchMs: serializeDispatchMsArr,
      applyRpcMs: applyRpcMsArr,
      writeResultMs: writeResultMsArr,
      queueWaitMs: execTap.applyEvents.map((a) => a.queueWaitMs),
      readMs: execTap.applyEvents.map((a) => a.readMs),
      validateMs: execTap.applyEvents.map((a) => a.validateMs),
      setTypeMs: execTap.applyEvents.map((a) => a.setTypeMs),
      verifyMs: execTap.applyEvents.map((a) => a.verifyMs),
      mainThreadMs: execTap.applyEvents.map((a) => a.mainThreadMs),
      serverLedgerIpcMs: execTap.applyEvents.map((a) => a.serverLedgerAndIpcOverheadMs),
      tickDeltas,
    },
    maxSingleCallMs: r(
      Math.max(
        0,
        ...execTap.applyEvents.map((a) => a.rttMs),
        ...execTap.readEvents.map((rd) => rd.rttMs),
      ),
    ),
    storageDeltaBytes: {
      fileJournalBytes: Math.max(0, storageAfter.fileJournalBytes - storageBefore.fileJournalBytes),
      bridgeLedgerBytes: Math.max(
        0,
        storageAfter.bridgeLedgerBytes - storageBefore.bridgeLedgerBytes,
      ),
      ownershipLedgerBytes: Math.max(
        0,
        storageAfter.ownershipLedgerBytes - storageBefore.ownershipLedgerBytes,
      ),
    },
    memorySnapshot: {
      nodeRssMiB: Number((nodeMemAfter.rss / (1024 * 1024)).toFixed(2)),
      nodeHeapUsedMiB: Number((nodeMemAfter.heapUsed / (1024 * 1024)).toFixed(2)),
      nodeHeapDeltaMiB: Number(
        ((nodeMemAfter.heapUsed - nodeMemBefore.heapUsed) / (1024 * 1024)).toFixed(2),
      ),
      nodeHeapTotalMiB: Number((nodeMemAfter.heapTotal / (1024 * 1024)).toFixed(2)),
      nodeExternalMiB: Number((nodeMemAfter.external / (1024 * 1024)).toFixed(2)),
      nodeOpenFds: nodeOsAfter?.openFds ?? -1,
      paperRssMiB: paperOsAfter ? Number((paperOsAfter.rssBytes / (1024 * 1024)).toFixed(2)) : null,
      paperThreads: paperOsAfter?.threads ?? null,
      paperOpenFds: paperOsAfter?.openFds ?? null,
      jvmBefore,
      jvmAfter,
      hostMem: sampleHostMemory(),
    },
  };
}

export function aggregateScaleRuns(runs, plannedBlocksPerRun) {
  const execArr = runs.map((r) => r.timingsMs.execTotalMs);
  const allOpMs = runs.flatMap((r) => r.perBlockArrays.totalOpMs);
  const allIntentMs = runs.flatMap((r) => r.perBlockArrays.writeIntentMs);
  const allSerMs = runs.flatMap((r) => r.perBlockArrays.serializeDispatchMs);
  const allRpcMs = runs.flatMap((r) => r.perBlockArrays.applyRpcMs);
  const allResultMs = runs.flatMap((r) => r.perBlockArrays.writeResultMs);
  const allQueueMs = runs.flatMap((r) => r.perBlockArrays.queueWaitMs);
  const allMainMs = runs.flatMap((r) => r.perBlockArrays.mainThreadMs);
  const allSetMs = runs.flatMap((r) => r.perBlockArrays.setTypeMs);
  const allSrvLedgerMs = runs.flatMap((r) => r.perBlockArrays.serverLedgerIpcMs);
  const allTickDeltas = runs.flatMap((r) => r.perBlockArrays.tickDeltas);

  const execStats = computeStats(execArr);
  const perBlockStats = computeStats(allOpMs);
  const totalConfirmed = runs.reduce((acc, r) => acc + r.confirmedApplied, 0);
  const totalExecSec = execStats.sum / 1000;
  const throughputBlocksPerSec =
    totalExecSec > 0 ? Number((totalConfirmed / totalExecSec).toFixed(2)) : 0;
  const maxSingleCallMs = Number(Math.max(0, ...runs.map((r) => r.maxSingleCallMs)).toFixed(3));
  const maxBudgetOccupancyPct = Number(((execStats.max / 120_000) * 100).toFixed(2));
  const minBudgetRemainingMs = Number(Math.max(0, 120_000 - execStats.max).toFixed(2));

  const meanDelta = (k) =>
    Math.round(runs.reduce((acc, r) => acc + r.storageDeltaBytes[k], 0) / Math.max(1, runs.length));

  return {
    summary: {
      runs: runs.length,
      passed: runs.filter((r) => r.status === "COMPLETED").length,
      failed: runs.filter((r) => r.status !== "COMPLETED").length,
      plannedBlocksPerRun,
      confirmedAppliedTotal: totalConfirmed,
      execMs: execStats,
      perBlockMs: perBlockStats,
      throughputBlocksPerSec,
      maxBudgetOccupancyPct,
      minBudgetRemainingMs,
      maxSingleCallMs,
      within120sBudgetAllRuns: execStats.max < 120_000,
      within10sCallBudgetAllCalls: maxSingleCallMs < 10_000,
      tickDeltaStats: computeStats(allTickDeltas),
      pctOpsAt1Tick:
        allTickDeltas.length > 0
          ? Number(
              ((allTickDeltas.filter((d) => d === 1).length / allTickDeltas.length) * 100).toFixed(
                1,
              ),
            )
          : 0,
    },
    perBlockBreakdownMs: {
      writeIntentMs: computeStats(allIntentMs).mean,
      serializeDispatchMs: computeStats(allSerMs).mean,
      applyRpcMs: computeStats(allRpcMs).mean,
      queueWaitMs: computeStats(allQueueMs).mean,
      mainThreadMs: computeStats(allMainMs).mean,
      setTypeMs: computeStats(allSetMs).mean,
      serverLedgerIpcMs: computeStats(allSrvLedgerMs).mean,
      writeResultMs: computeStats(allResultMs).mean,
    },
    detailedStats: {
      writeIntentMs: computeStats(allIntentMs),
      writeResultMs: computeStats(allResultMs),
      queueWaitMs: computeStats(allQueueMs),
      mainThreadMs: computeStats(allMainMs),
      setTypeMs: computeStats(allSetMs),
      serverLedgerIpcMs: computeStats(allSrvLedgerMs),
      prepareTotalMs: computeStats(runs.map((r) => r.timingsMs.prepareTotalMs)),
      prepareInitialReadMs: computeStats(runs.map((r) => r.timingsMs.prepareInitialReadMs)),
      prepareVerifyOwnershipTotalMs: computeStats(
        runs.map((r) => r.timingsMs.prepareVerifyOwnershipTotalMs),
      ),
      approveMs: computeStats(runs.map((r) => r.timingsMs.approveMs)),
      startCommitAndRevalMs: computeStats(runs.map((r) => r.timingsMs.startCommitAndRevalMs)),
      revalReadMs: computeStats(runs.map((r) => r.timingsMs.revalReadMs)),
      sequentialLoopMs: computeStats(runs.map((r) => r.timingsMs.sequentialLoopMs)),
      finalReobserveMs: computeStats(runs.map((r) => r.timingsMs.finalReobserveMs)),
      evalReadAndComputeMs: computeStats(runs.map((r) => r.timingsMs.evalReadAndComputeMs)),
      finalCommitAndReplyMs: computeStats(runs.map((r) => r.timingsMs.finalCommitAndReplyMs)),
    },
    storagePerRunBytes: {
      fileJournalBytes: meanDelta("fileJournalBytes"),
      bridgeLedgerBytes: meanDelta("bridgeLedgerBytes"),
      ownershipLedgerBytes: meanDelta("ownershipLedgerBytes"),
      totalBytesPerBlock: Number(
        (
          (meanDelta("fileJournalBytes") +
            meanDelta("bridgeLedgerBytes") +
            meanDelta("ownershipLedgerBytes")) /
          Math.max(1, plannedBlocksPerRun)
        ).toFixed(1),
      ),
    },
    runsCompact: runs.map((r) => ({
      taskId: r.taskId,
      executionId: r.executionId,
      status: r.status,
      confirmedApplied: r.confirmedApplied,
      timingsMs: r.timingsMs,
      maxSingleCallMs: r.maxSingleCallMs,
      storageDeltaBytes: r.storageDeltaBytes,
      memorySnapshot: r.memorySnapshot,
    })),
  };
}
