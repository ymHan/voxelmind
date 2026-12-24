import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSignedConfirmationBoundary,
  type SignedConfirmationBoundary,
} from "@voxelmind/agent-core";
import {
  INITIAL_SUPPORTED_BUILD_BLOCKS,
  NFR01_DEFAULT_MAX_AXIS,
  NFR01_DEFAULT_MAX_CHANGES,
  NFR01_DEFAULT_MAX_VOLUME,
  errFrom,
  ok,
  type Policy,
  type Region,
  type Result,
} from "@voxelmind/shared";
import { simulationStatus } from "../llm/status.js";
import { LocalTaskServiceHost, type ServiceModel } from "../service/bootstrap.js";
import { resolveRuntimeDir, resolveRuntimePaths } from "../service/runtime-paths.js";
import { readSessionTokenFile, writeSessionTokenFileAtomic } from "../service/session.js";
import { SimulationLlmAdapter } from "./sim-llm.js";
import { SimulationWorldAdapter } from "./sim-world.js";

export const DEFAULT_SIMULATION_WORLD_ID = "sim:local-house" as const;
export const DEFAULT_SIMULATION_WORLD_ALIASES: readonly string[] = [
  "default",
  "local-house",
  "sim-house",
];
export const DEFAULT_SIMULATION_REGION: Region = {
  min: { x: 0, y: 0, z: 0 },
  max: { x: 4, y: 3, z: 4 },
};
export const CONFIRM_SECRET_FILENAME = "confirm.secret" as const;

/**
 * Resolves default persistent journal & simulation data directory per ADR-0006:
 * 1. explicit override
 * 2. VOXELMIND_DATA_DIR
 * 3. ${XDG_DATA_HOME}/voxelmind
 * 4. ~/.local/share/voxelmind
 */
export function resolveDefaultDataDir(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (explicit !== undefined && explicit.trim().length > 0) {
    return path.resolve(explicit);
  }
  const envDir = env["VOXELMIND_DATA_DIR"];
  if (envDir !== undefined && envDir.trim().length > 0) {
    return path.resolve(envDir);
  }
  const xdg = env["XDG_DATA_HOME"];
  if (xdg !== undefined && xdg.trim().length > 0) {
    return path.resolve(xdg, "voxelmind");
  }
  return path.resolve(os.homedir(), ".local", "share", "voxelmind");
}

export function resolveConfirmSecretPath(runtimeDir: string): string {
  return path.join(path.resolve(runtimeDir), CONFIRM_SECRET_FILENAME);
}

/**
 * Reads the local 0600 trusted confirmation secret used exclusively by `voxelmind approve`
 * after explicit user confirmation of the verified plan preview.
 */
export function readLocalConfirmationBoundary(
  runtimeDir: string,
): Result<SignedConfirmationBoundary> {
  const secretPath = resolveConfirmSecretPath(runtimeDir);
  const rawRes = readSessionTokenFile(secretPath);
  if (!rawRes.ok) {
    return errFrom(
      rawRes.error.code,
      `Failed to read local confirmation secret: ${rawRes.error.message}`,
    );
  }
  const secretBuf = Buffer.from(rawRes.value, "hex");
  if (secretBuf.length < 16) {
    return errFrom("FORBIDDEN", "Local confirmation secret file is malformed");
  }
  return ok(
    createSignedConfirmationBoundary({ secret: secretBuf, defaultChannel: "CLI_INTERACTIVE" }),
  );
}

export function createDefaultSimulationPolicy(
  worldId: string = DEFAULT_SIMULATION_WORLD_ID,
): Policy {
  return {
    version: "sim-policy-v1",
    worldId,
    region: {
      min: { x: -32, y: -16, z: -32 },
      max: { x: 32, y: 32, z: 32 },
    },
    allowedBlocks: [...INITIAL_SUPPORTED_BUILD_BLOCKS],
    maxAxis: NFR01_DEFAULT_MAX_AXIS,
    maxVolume: NFR01_DEFAULT_MAX_VOLUME,
    maxChanges: NFR01_DEFAULT_MAX_CHANGES,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
  };
}

export type CreateSimulationServiceHostInput = Readonly<{
  dataDir?: string;
  runtimeDir?: string;
  worldId?: string;
  openModel?: () => Result<ServiceModel>;
  installSignalHandlers?: boolean;
  onStopRequested?: () => void;
}>;

export type SimulationServiceBundle = Readonly<{
  host: LocalTaskServiceHost;
  worldId: string;
  dataDir: string;
  runtimeDir: string;
  worldStatePath: string;
  confirmSecretPath: string;
  cleanupConfirmSecret: () => void;
}>;

/**
 * Assembles the production local simulation service host using strictly production
 * SimulationWorldAdapter + SimulationLlmAdapter + FileJournal + LinuxFlock + UDS IPC.
 */
export function createSimulationServiceHost(
  input: CreateSimulationServiceHostInput = {},
): Result<SimulationServiceBundle> {
  const worldId = input.worldId?.trim() || DEFAULT_SIMULATION_WORLD_ID;
  const dataDir = resolveDefaultDataDir(input.dataDir);
  const rtDirRes =
    input.runtimeDir !== undefined ? ok(path.resolve(input.runtimeDir)) : resolveRuntimeDir();
  if (!rtDirRes.ok) {
    return rtDirRes;
  }
  const runtimeDir = rtDirRes.value;
  const rtPathsRes = resolveRuntimePaths(runtimeDir);
  if (!rtPathsRes.ok) {
    return rtPathsRes;
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const worldStatePath = path.join(dataDir, "simulation-world.json");
  const simWorld = new SimulationWorldAdapter({ stateFilePath: worldStatePath });
  const policy = createDefaultSimulationPolicy(worldId);

  const confirmSecretBytes = randomBytes(32);
  const confirmSecretHex = confirmSecretBytes.toString("hex");
  const confirmSecretPath = resolveConfirmSecretPath(runtimeDir);
  const confirmBoundary = createSignedConfirmationBoundary({
    secret: confirmSecretBytes,
    defaultChannel: "CLI_INTERACTIVE",
  });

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

  const aliases = worldId === DEFAULT_SIMULATION_WORLD_ID ? DEFAULT_SIMULATION_WORLD_ALIASES : [];

  const host = new LocalTaskServiceHost({
    dataDir,
    runtimeDir,
    worlds: [{ canonicalWorldId: worldId, aliases }],
    worldPort: simWorld,
    ...(input.openModel ? { openModel: input.openModel } : { llmPort: new SimulationLlmAdapter() }),
    policyProvider: (wId) =>
      wId === worldId
        ? ok(policy)
        : errFrom("FORBIDDEN", `No trusted policy registered for world "${wId}"`),
    userConfirmationVerifier: confirmBoundary.verifier,
    closureProofVerifier: simWorld.createClosureProofVerifier(),
    observationProvenanceVerifier: simWorld.createObservationProvenanceVerifier(),
    enableSequentialExecution: true,
    enableFinalEvaluation: true,
    enrichServiceStatus: (status) =>
      ok({
        ...status,
        profile: "simulation",
        ...(input.openModel
          ? {}
          : { llmMode: "simulation" as const, llmProvider: simulationStatus }),
      }),
    secretValuesToRedact: [confirmSecretHex],
    ...(input.installSignalHandlers !== undefined
      ? { installSignalHandlers: input.installSignalHandlers }
      : {}),
    onStopRequested: () => {
      cleanupConfirmSecret();
      input.onStopRequested?.();
    },
  });

  // Wrap host.start() so confirm.secret is written atomically (0600) ONLY after service.lock & core.start() succeed,
  // and cleaned up automatically on shutdown!
  const origStart = host.start.bind(host);
  const origShutdown = host.shutdown.bind(host);

  host.start = async () => {
    const res = await origStart();
    if (!res.ok) {
      return res;
    }
    const writeRes = writeSessionTokenFileAtomic(confirmSecretPath, confirmSecretHex);
    if (!writeRes.ok) {
      await origShutdown();
      return writeRes;
    }
    return res;
  };

  host.shutdown = async () => {
    cleanupConfirmSecret();
    return origShutdown();
  };

  return ok({
    host,
    worldId,
    dataDir,
    runtimeDir,
    worldStatePath,
    confirmSecretPath,
    cleanupConfirmSecret,
  });
}
