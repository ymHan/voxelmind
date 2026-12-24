import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createSignedConfirmationBoundary,
  type ActiveExecutionScope,
  type ActiveRecoveryVerificationScope,
  type TaskAuditSink,
} from "@voxelmind/agent-core";
import {
  MinecraftWorldAdapter,
  checkBridgePathFilesystem,
  readSecureHexSecretFile0600,
  type MinecraftAdapterWriteScope,
} from "@voxelmind/minecraft-adapter";
import {
  NFR01_DEFAULT_MAX_AXIS,
  NFR01_DEFAULT_MAX_CHANGES,
  NFR01_DEFAULT_MAX_VOLUME,
  errFrom,
  ok,
  type ClosureProofVerifier,
  type IpcMinecraftBridgeStatus,
  type ObservationProvenanceVerifier,
  type Policy,
  type Result,
} from "@voxelmind/shared";
import { simulationStatus } from "../llm/status.js";
import { LocalTaskServiceHost } from "../service/bootstrap.js";
import { resolveRuntimeDir, resolveRuntimePaths } from "../service/runtime-paths.js";
import { writeSessionTokenFileAtomic } from "../service/session.js";
import { resolveConfirmSecretPath, resolveDefaultDataDir } from "../simulation/profile.js";
import { SimulationLlmAdapter } from "../simulation/sim-llm.js";
import {
  loadMinecraftCliConfig,
  readSecureTokenFile0600,
  type LoadMinecraftCliConfigOptions,
  type MinecraftCliConfig,
} from "./config.js";

export type CreateMinecraftServiceHostInput = Readonly<{
  configPath: string;
  dataDir?: string;
  runtimeDir?: string;
  installSignalHandlers?: boolean;
  onStopRequested?: () => void;
  onAuditLog?: TaskAuditSink;
  configOptions?: LoadMinecraftCliConfigOptions;
}>;

export type MinecraftServiceBundle = Readonly<{
  host: LocalTaskServiceHost;
  adapter: MinecraftWorldAdapter;
  config: MinecraftCliConfig;
  worldId: string;
  dataDir: string;
  runtimeDir: string;
  confirmSecretPath: string;
  cleanupConfirmSecret: () => void;
}>;

export function createMinecraftPolicyFromConfig(config: MinecraftCliConfig): Policy {
  return {
    version: "minecraft-policy-v1",
    worldId: config.expectedCanonicalWorldId,
    region: config.allowedRegion,
    allowedBlocks: [...config.allowedBlocks],
    maxAxis: NFR01_DEFAULT_MAX_AXIS,
    maxVolume: NFR01_DEFAULT_MAX_VOLUME,
    maxChanges: NFR01_DEFAULT_MAX_CHANGES,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
  };
}

/**
 * Assembles the production local task service host for `--profile minecraft`:
 * - Strictly validates 0600 config & secret files (rejects drvfs/9p, symlinks, unknown/bypass keys)
 * - Acquires service.lock + per-world OS flock + opens FileJournal BEFORE touching Paper UDS bridge
 *   so duplicate services NEVER disturb an active Paper bridge session
 * - Connects MinecraftWorldAdapter with `requireDynamicExecutionContext: true` so every write MUST
 *   belong to an active, journal-committed EXECUTING scope with matching operationId
 * - Binds `resolveSourceTaskId` dynamically from `prepareRecovery`'s journal-verified scope
 * - Uses SimulationLlmAdapter (explicitly advertised as `llmMode: "simulation"` in M3)
 * - NEVER falls back to simulation on Paper connection failure
 */
export function createMinecraftServiceHost(
  input: CreateMinecraftServiceHostInput,
): Result<MinecraftServiceBundle> {
  const cfgRes = loadMinecraftCliConfig(input.configPath, input.configOptions);
  if (!cfgRes.ok) {
    return cfgRes;
  }
  const config = cfgRes.value;

  const dataDir = resolveDefaultDataDir(input.dataDir ?? config.dataDir);
  const rtDirRes =
    input.runtimeDir !== undefined
      ? ok(path.resolve(input.runtimeDir))
      : config.runtimeDir !== undefined
        ? ok(path.resolve(config.runtimeDir))
        : resolveRuntimeDir();
  if (!rtDirRes.ok) {
    return rtDirRes;
  }
  const runtimeDir = rtDirRes.value;

  const dataFsCheck = checkBridgePathFilesystem(dataDir, input.configOptions?.mountInfoPath);
  if (!dataFsCheck.ok) {
    return dataFsCheck;
  }
  const rtFsCheck = checkBridgePathFilesystem(runtimeDir, input.configOptions?.mountInfoPath);
  if (!rtFsCheck.ok) {
    return rtFsCheck;
  }
  const rtPathsRes = resolveRuntimePaths(runtimeDir);
  if (!rtPathsRes.ok) {
    return rtPathsRes;
  }

  // Pre-read sensitive bridge files (if present now) solely for proactive secret redaction
  const secretValuesToRedact: string[] = [];
  const secretHexRes = readSecureHexSecretFile0600(
    config.secretFilePath,
    "secret",
    input.configOptions?.mountInfoPath,
  );
  if (secretHexRes.ok) {
    secretValuesToRedact.push(secretHexRes.value);
  }
  const tokenHexRes = readSecureHexSecretFile0600(
    config.tokenFilePath,
    "token",
    input.configOptions?.mountInfoPath,
  );
  if (tokenHexRes.ok) {
    secretValuesToRedact.push(tokenHexRes.value);
  }

  let writeApprovalToken: string | undefined;
  if (config.authorizedPlanId !== undefined && config.writeApprovalTokenFilePath !== undefined) {
    const watRes = readSecureTokenFile0600(
      config.writeApprovalTokenFilePath,
      "writeApprovalToken",
      input.configOptions,
    );
    if (!watRes.ok) {
      return watRes;
    }
    writeApprovalToken = watRes.value;
    secretValuesToRedact.push(writeApprovalToken);
  }

  // Dynamic service-owned execution & recovery verification scopes (strictly cleared in finally!)
  let activeExecutionScope: ActiveExecutionScope | undefined;
  let activeRecoveryScope: ActiveRecoveryVerificationScope | undefined;

  let writeScope: MinecraftAdapterWriteScope | undefined;
  if (config.authorizedPlanId !== undefined && writeApprovalToken !== undefined) {
    const planId = config.authorizedPlanId;
    const wat = writeApprovalToken;
    writeScope = {
      authorizedPlanId: planId,
      writeApprovalToken: wat,
      requireDynamicExecutionContext: true,
      getExecutionContext: () => {
        if (activeExecutionScope === undefined) {
          return undefined;
        }
        if (activeExecutionScope.canonicalWorldId !== config.expectedCanonicalWorldId) {
          return undefined;
        }
        return {
          taskId: activeExecutionScope.taskId,
          executionId: activeExecutionScope.executionId,
          canonicalWorldId: activeExecutionScope.canonicalWorldId,
          planHash: activeExecutionScope.planHash,
          approvalId: activeExecutionScope.approvalId,
          policyVersion: activeExecutionScope.policyVersion,
          allowedOperationIds: activeExecutionScope.allowedOperationIds,
        };
      },
    };
  }

  const adapterRes = MinecraftWorldAdapter.create({
    socketPath: config.bridgeSocketPath,
    tokenFilePath: config.tokenFilePath,
    secretFilePath: config.secretFilePath,
    expectedCanonicalWorldId: config.expectedCanonicalWorldId,
    ...(config.worldAliases.length > 0 ? { worldIdAliases: config.worldAliases } : {}),
    ...(config.callTimeoutMs !== undefined ? { callTimeoutMs: config.callTimeoutMs } : {}),
    ...(config.connectTimeoutMs !== undefined ? { connectTimeoutMs: config.connectTimeoutMs } : {}),
    clientSessionIdPrefix: "voxelmind-cli-service",
    ...(writeScope !== undefined ? { writeScope } : {}),
    cliApprovalIntegrated: writeScope !== undefined,
    resolveSourceTaskId: (sourceOperationId) => {
      if (
        activeRecoveryScope !== undefined &&
        activeRecoveryScope.sourceOperationIds.has(sourceOperationId)
      ) {
        return activeRecoveryScope.sourceTaskId;
      }
      return undefined;
    },
    ...(input.configOptions?.mountInfoPath !== undefined
      ? { mountInfoPath: input.configOptions.mountInfoPath }
      : {}),
  });
  if (!adapterRes.ok) {
    return adapterRes;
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
  secretValuesToRedact.push(confirmSecretHex);

  const cleanupConfirmSecret = (): void => {
    try {
      const st = fs.lstatSync(confirmSecretPath);
      if (st.isFile()) {
        fs.unlinkSync(confirmSecretPath);
      }
    } catch {
      // Ignore ENOENT during shutdown cleanup
    }
  };

  // Delegating fail-closed cryptographic verifiers backed by authenticated MinecraftWorldAdapter
  const closureProofVerifier: ClosureProofVerifier = (closed) => {
    const inner = adapter.getClosureProofVerifier();
    if (inner === undefined) {
      return { valid: false, reason: "Minecraft bridge closure verifier is not initialized" };
    }
    return inner(closed);
  };
  const observationProvenanceVerifier: ObservationProvenanceVerifier = (receipt) => {
    const inner = adapter.getObservationProvenanceVerifier();
    if (inner === undefined) {
      return { valid: false, reason: "Minecraft bridge observation verifier is not initialized" };
    }
    return inner(receipt);
  };

  const policy = createMinecraftPolicyFromConfig(config);
  const simLlm = new SimulationLlmAdapter();

  const host = new LocalTaskServiceHost({
    dataDir,
    runtimeDir,
    worlds: [
      {
        canonicalWorldId: config.expectedCanonicalWorldId,
        aliases: [...config.worldAliases],
      },
    ],
    worldPort: adapter,
    llmPort: simLlm,
    policyProvider: (wId) =>
      wId === config.expectedCanonicalWorldId
        ? ok(policy)
        : errFrom("FORBIDDEN", `No trusted Minecraft policy registered for world "${wId}"`),
    userConfirmationVerifier: confirmBoundary.verifier,
    closureProofVerifier,
    observationProvenanceVerifier,
    enableSequentialExecution: true,
    enableFinalEvaluation: true,
    onExecutionScopeChanged: (scope) => {
      activeExecutionScope = scope;
    },
    onRecoveryVerificationScopeChanged: (scope) => {
      activeRecoveryScope = scope;
    },
    // Lock-before-handshake: runs ONLY AFTER service.lock + world.lock + FileJournal succeed!
    onAfterCoreStarted: async () => {
      const connRes = await adapter.connect();
      if (!connRes.ok) {
        return connRes;
      }
      // Also capture rotated live bridge.token into redaction if it changed since create()
      const freshToken = readSecureHexSecretFile0600(
        config.tokenFilePath,
        "token",
        input.configOptions?.mountInfoPath,
      );
      if (freshToken.ok && !secretValuesToRedact.includes(freshToken.value)) {
        secretValuesToRedact.push(freshToken.value);
      }
      return ok(true as const);
    },
    enrichServiceStatus: async (baseStatus) => {
      const worldSummary = baseStatus.worlds.find(
        (w) => w.canonicalWorldId === config.expectedCanonicalWorldId,
      );
      const isQuarantined = worldSummary?.gate.status === "QUARANTINED";

      const healthController = new AbortController();
      const timer = setTimeout(() => healthController.abort(), 2_000);
      let healthOk = false;
      let exclusiveEditingStatus = "UNKNOWN";
      let ledgersHealthy = false;
      let mode = "bridge-v1";
      let worldName: string | undefined;
      let dimensionKey: string | undefined;
      let serverInstanceId: string | undefined;

      try {
        const hs = adapter.getHandshakeInfo();
        if (hs !== undefined) {
          mode = hs.mode;
          worldName = hs.worldName;
          dimensionKey = hs.dimensionKey;
          serverInstanceId = hs.serverInstanceId;
          exclusiveEditingStatus = hs.exclusiveEditingStatus;
          ledgersHealthy = hs.ledgersHealthy;
        }
        const hRes = await adapter.health(healthController.signal);
        if (hRes.ok) {
          healthOk = hRes.value.ready;
          mode = hRes.value.mode;
          dimensionKey = hRes.value.dimensionKey;
          exclusiveEditingStatus =
            hRes.value.exclusiveEditingStatus ??
            (hRes.value.exclusiveEditing ? "INTACT" : "TAINTED");
          ledgersHealthy = hRes.value.ledgersHealthy ?? ledgersHealthy;
          const refreshedHs = adapter.getHandshakeInfo();
          if (refreshedHs !== undefined) {
            worldName = refreshedHs.worldName;
            serverInstanceId = refreshedHs.serverInstanceId;
          }
        }
      } finally {
        clearTimeout(timer);
      }

      const connected = healthOk && adapter.getConnectionState() === "CONNECTED";
      const readiness = adapter.getBridgeReadiness();
      const productWriteReady =
        connected &&
        readiness.productWriteReady &&
        exclusiveEditingStatus === "INTACT" &&
        ledgersHealthy &&
        !isQuarantined;

      let writeBlockReason: string | undefined;
      if (!connected) {
        writeBlockReason = "BRIDGE_DISCONNECTED";
      } else if (writeScope === undefined) {
        writeBlockReason = "READ_ONLY_CONFIG";
      } else if (isQuarantined) {
        writeBlockReason = "WORLD_QUARANTINED";
      } else if (!ledgersHealthy) {
        writeBlockReason = "LEDGERS_UNHEALTHY";
      } else if (exclusiveEditingStatus !== "INTACT") {
        writeBlockReason = `EXCLUSIVE_EDITING_${exclusiveEditingStatus}`;
      } else if (!readiness.productWriteReady) {
        writeBlockReason = "BRIDGE_NOT_WRITE_READY";
      }

      const minecraftBridge: IpcMinecraftBridgeStatus = {
        connected,
        mode,
        canonicalWorldId: config.expectedCanonicalWorldId,
        exclusiveEditingStatus,
        ledgersHealthy,
        readable: connected,
        productWriteReady,
        ...(serverInstanceId !== undefined ? { serverInstanceId } : {}),
        ...(worldName !== undefined ? { worldName } : {}),
        ...(dimensionKey !== undefined ? { dimensionKey } : {}),
        ...(writeBlockReason !== undefined ? { writeBlockReason } : {}),
      };

      return ok({
        ...baseStatus,
        profile: "minecraft" as const,
        llmMode: "simulation" as const,
        llmProvider: simulationStatus,
        minecraftBridge,
      });
    },
    ...(input.onAuditLog !== undefined ? { onAuditLog: input.onAuditLog } : {}),
    secretValuesToRedact,
    ...(input.installSignalHandlers !== undefined
      ? { installSignalHandlers: input.installSignalHandlers }
      : {}),
    onStopRequested: () => {
      activeExecutionScope = undefined;
      activeRecoveryScope = undefined;
      adapter.close();
      cleanupConfirmSecret();
      input.onStopRequested?.();
    },
  });

  const origStart = host.start.bind(host);
  const origShutdown = host.shutdown.bind(host);

  host.start = async () => {
    const res = await origStart();
    if (!res.ok) {
      activeExecutionScope = undefined;
      activeRecoveryScope = undefined;
      adapter.close();
      cleanupConfirmSecret();
      return res;
    }
    const writeRes = writeSessionTokenFileAtomic(confirmSecretPath, confirmSecretHex);
    if (!writeRes.ok) {
      await origShutdown();
      activeExecutionScope = undefined;
      activeRecoveryScope = undefined;
      adapter.close();
      cleanupConfirmSecret();
      return writeRes;
    }
    return res;
  };

  host.shutdown = async () => {
    activeExecutionScope = undefined;
    activeRecoveryScope = undefined;
    cleanupConfirmSecret();
    try {
      return await origShutdown();
    } finally {
      adapter.close();
    }
  };

  return ok({
    host,
    adapter,
    config,
    worldId: config.expectedCanonicalWorldId,
    dataDir,
    runtimeDir,
    confirmSecretPath,
    cleanupConfirmSecret,
  });
}
