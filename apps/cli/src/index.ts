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
