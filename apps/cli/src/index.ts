export {
  IPC_MAX_MESSAGE_BYTES,
  IPC_PROTOCOL_VERSION,
  encodeNdjsonMessage,
  makeIpcResponse,
  sanitizeIpcError,
} from "./ipc/protocol.js";

export { NdjsonLineDecoder, type NdjsonFrameEvent } from "./ipc/framing.js";

export {
  MAX_LINUX_UDS_PATH_BYTES,
  RUNTIME_DIR_MODE,
  SOCKET_FILE_MODE,
  TOKEN_FILE_MODE,
  ensureSecureRuntimeDirectory,
  resolveRuntimeDir,
  resolveRuntimePaths,
  validateExistingRuntimeDirectory,
  validateExistingSocketFile,
  type RuntimePaths,
} from "./service/runtime-paths.js";

export {
  SESSION_TOKEN_BYTES,
  createSessionToken,
  readSessionTokenFile,
  resolveOsPrincipalId,
  writeSessionTokenFileAtomic,
  type SessionTokenManager,
} from "./service/session.js";

export {
  DEFAULT_IDLE_CONNECTION_TIMEOUT_MS,
  DEFAULT_MAX_IPC_CONNECTIONS,
  UdsIpcServer,
  type IpcServiceHandler,
  type UdsIpcServerOptions,
} from "./service/server.js";

export {
  LocalTaskServiceHost,
  type LocalTaskServiceOptions,
  type LocalTaskServiceStarted,
} from "./service/bootstrap.js";

export {
  dialLocalUdsSocket,
  prepareClientConnectionTarget,
  type ClientConnectionTarget,
  type ConnectUdsOptions,
} from "./client/connection.js";

export { LocalServiceIpcClient, type LocalServiceIpcClientOptions } from "./client/client.js";

export {
  CONFIRM_SECRET_FILENAME,
  DEFAULT_SIMULATION_REGION,
  DEFAULT_SIMULATION_WORLD_ALIASES,
  DEFAULT_SIMULATION_WORLD_ID,
  SimulationLlmAdapter,
  SimulationWorldAdapter,
  buildSimulationSmallHouseDesign,
  createDefaultSimulationPolicy,
  createSimulationServiceHost,
  readLocalConfirmationBoundary,
  resolveConfirmSecretPath,
  resolveDefaultDataDir,
  type CreateSimulationServiceHostInput,
  type SimulationServiceBundle,
  type SimulationWorldAdapterOptions,
} from "./simulation/index.js";

export {
  CLI_EXIT_CODES,
  exitCodeFromErrorCode,
  exitCodeFromExecutionSummary,
  sanitizeCliError,
  sanitizeTerminalText,
  type CliExitCode,
} from "./formatters/exit-codes.js";

export {
  formatApprovalPreview,
  formatCancelOutput,
  formatDomainErrorOutput,
  formatExecutionSummary,
  formatPhaseLabel,
  formatPrepareReceipt,
  formatReconcileOutput,
  formatRegion,
  formatServiceStatus,
  formatTaskView,
  formatVec3,
  summarizeBlockCounts,
} from "./formatters/text.js";

export {
  MINECRAFT_CLI_CONFIG_VERSION,
  createMinecraftPolicyFromConfig,
  createMinecraftServiceHost,
  loadMinecraftCliConfig,
  readSecureTokenFile0600,
  validateSecureSensitiveFile0600,
  type CreateMinecraftServiceHostInput,
  type LoadMinecraftCliConfigOptions,
  type MinecraftCliConfig,
  type MinecraftServiceBundle,
} from "./minecraft/index.js";

export { CLI_VERSION, createNodeCliIo, parseRegionSpec, runCli, type CliIo } from "./cli-runner.js";
