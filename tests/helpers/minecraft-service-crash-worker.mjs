import fs from "node:fs";
import { createSignedConfirmationBoundary } from "../../packages/agent-core/dist/index.js";
import {
  MinecraftWorldAdapter,
  readSecureHexSecretFile0600,
} from "../../packages/minecraft-adapter/dist/index.js";
import { errFrom, ok } from "../../packages/shared/dist/index.js";
import {
  LocalTaskServiceHost,
  SimulationLlmAdapter,
  createMinecraftPolicyFromConfig,
  loadMinecraftCliConfig,
  readSecureTokenFile0600,
  resolveConfirmSecretPath,
  writeSessionTokenFileAtomic,
} from "../../apps/cli/dist/index.js";
import { randomBytes } from "node:crypto";

/**
 * Test-only deterministic crash worker wrapping the REAL production LocalTaskServiceHost +
 * MinecraftWorldAdapter against a REAL Paper server.
 *
 * Emits `BARRIER_REACHED <point>` on stdout and pauses indefinitely at the requested execution/
 * evaluation trace point so the parent integration harness can deliver a REAL OS `SIGKILL`.
 * NEVER exposed as a CLI flag or product API.
 */
const configPath = process.env.VM_CRASH_CONFIG;
const dataDir = process.env.VM_CRASH_DATA_DIR;
const runtimeDir = process.env.VM_CRASH_RUNTIME_DIR;
const killPoint = process.env.VM_CRASH_POINT || "NONE";

if (!configPath || !dataDir || !runtimeDir) {
  console.error("Missing VM_CRASH_* env vars");
  process.exit(2);
}

const cfgRes = loadMinecraftCliConfig(configPath);
if (!cfgRes.ok) {
  console.error("Config load failed:", cfgRes.error);
  process.exit(2);
}
const config = cfgRes.value;
const watRes = readSecureTokenFile0600(config.writeApprovalTokenFilePath, "writeApprovalToken");
if (!watRes.ok) {
  console.error("WAT load failed:", watRes.error);
  process.exit(2);
}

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
if (!adapterRes.ok) {
  console.error("Adapter create failed:", adapterRes.error);
  process.exit(2);
}
const adapter = adapterRes.value;
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const confirmSecretBytes = randomBytes(32);
const confirmSecretHex = confirmSecretBytes.toString("hex");
const confirmSecretPath = resolveConfirmSecretPath(runtimeDir);
const confirmBoundary = createSignedConfirmationBoundary({
  secret: confirmSecretBytes,
  defaultChannel: "CLI_INTERACTIVE",
});
const policy = createMinecraftPolicyFromConfig(config);

let triggered = false;
function pauseForSigkill(point, extra = {}) {
  if (triggered || killPoint !== point) return;
  triggered = true;
  process.stdout.write(JSON.stringify({ event: "BARRIER_REACHED", point, ...extra }) + "\n");
  // Synchronously block event loop so NO further journal/world writes can happen before OS SIGKILL!
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, 60_000);
}

const host = new LocalTaskServiceHost({
  dataDir,
  runtimeDir,
  worlds: [
    { canonicalWorldId: config.expectedCanonicalWorldId, aliases: [...config.worldAliases] },
  ],
  worldPort: adapter,
  llmPort: new SimulationLlmAdapter(),
  policyProvider: (wId) =>
    wId === config.expectedCanonicalWorldId
      ? ok(policy)
      : errFrom("FORBIDDEN", `Unregistered world ${wId}`),
  userConfirmationVerifier: confirmBoundary.verifier,
  closureProofVerifier: (c) => adapter.getClosureProofVerifier()(c),
  observationProvenanceVerifier: (r) => adapter.getObservationProvenanceVerifier()(r),
  enableSequentialExecution: true,
  enableFinalEvaluation: true,
  onExecutionScopeChanged: (s) => {
    activeExecutionScope = s;
    if (s !== undefined) {
      pauseForSigkill("AFTER_START_EXECUTION", { taskId: s.taskId, executionId: s.executionId });
    }
  },
  onRecoveryVerificationScopeChanged: (s) => {
    activeRecoveryScope = s;
  },
  onExecutionTrace: (ev) => {
    if (ev.kind === "WRITE_INTENT_DURABLE" && ev.operationIndex === 0) {
      pauseForSigkill("AFTER_WRITE_INTENT_PERSIST", {
        taskId: ev.taskId,
        operationId: ev.operationId,
      });
    }
    if (ev.kind === "DISPATCH_CHECK" && ev.operationIndex === 0) {
      pauseForSigkill("BEFORE_DISPATCH_SEND", { taskId: ev.taskId, operationId: ev.operationId });
    }
    if (ev.kind === "SEND_INVOKED" && ev.operationIndex === 0) {
      pauseForSigkill("AFTER_SEND_BEFORE_REPLY", {
        taskId: ev.taskId,
        operationId: ev.operationId,
      });
    }
    if (ev.kind === "RECEIPT_RECEIVED" && ev.operationIndex === 0) {
      pauseForSigkill("AFTER_APPLY_BEFORE_RESULT", {
        taskId: ev.taskId,
        operationId: ev.operationId,
      });
    }
    if (ev.kind === "WRITE_RESULT_DURABLE" && ev.operationIndex === 0) {
      pauseForSigkill("AFTER_WRITE_RESULT_PERSIST", {
        taskId: ev.taskId,
        operationId: ev.operationId,
      });
    }
  },
  onEvaluationTrace: (ev) => {
    if (ev.kind === "EVALUATION_START") {
      pauseForSigkill("AT_EVALUATION_START", { taskId: ev.taskId });
    }
    if (ev.kind === "EVALUATION_COMPUTED") {
      pauseForSigkill("BEFORE_SUMMARY_COMMIT", { taskId: ev.taskId });
    }
  },
  onAfterCoreStarted: async () => adapter.connect().then((r) => (r.ok ? ok(true) : r)),
  enrichServiceStatus: async (baseStatus) => {
    const hs = adapter.getHandshakeInfo();
    const isQuarantined = baseStatus.worlds.some((w) => w.gate.status === "QUARANTINED");
    const connected = adapter.getConnectionState() === "CONNECTED";
    return ok({
      ...baseStatus,
      profile: "minecraft",
      llmMode: "simulation",
      minecraftBridge: {
        connected,
        mode: hs?.mode ?? "bridge-v1",
        canonicalWorldId: config.expectedCanonicalWorldId,
        exclusiveEditingStatus: hs?.exclusiveEditingStatus ?? "INTACT",
        ledgersHealthy: hs?.ledgersHealthy ?? true,
        readable: connected,
        productWriteReady: connected && !isQuarantined,
        ...(hs?.serverInstanceId !== undefined ? { serverInstanceId: hs.serverInstanceId } : {}),
        ...(hs?.worldName !== undefined ? { worldName: hs.worldName } : {}),
        ...(hs?.dimensionKey !== undefined ? { dimensionKey: hs.dimensionKey } : {}),
      },
    });
  },
  installSignalHandlers: false,
});

const started = await host.start();
if (!started.ok) {
  console.error("Host start failed:", started.error);
  process.exit(3);
}
const wRes = writeSessionTokenFileAtomic(confirmSecretPath, confirmSecretHex);
if (!wRes.ok) {
  await host.shutdown();
  process.exit(3);
}
// Touch token read just to ensure redaction path parity
readSecureHexSecretFile0600(config.tokenFilePath, "token");
process.stdout.write(JSON.stringify({ event: "SERVICE_STARTED", killPoint }) + "\n");

// Keep running until SIGKILL or SIGTERM
process.on("SIGTERM", async () => {
  await host.shutdown();
  process.exit(0);
});
setInterval(() => {}, 60_000);
