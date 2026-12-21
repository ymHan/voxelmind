import fs from "node:fs";
import path from "node:path";
import { errFrom, isNonEmptyId, ok, type Result } from "@voxelmind/shared";
import { safeErrnoCode } from "./errors.js";

export const MAX_UDS_PATH_UTF8_BYTES = 107;
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;
export const MAX_CALL_TIMEOUT_MS = 10_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_IN_FLIGHT = 32;

const UNSUPPORTED_FS_TYPES: ReadonlySet<string> = new Set([
  "drvfs",
  "9p",
  "v9fs",
  "fuse.drvfs",
  "drvfs2",
]);

const HEX_64_REGEX = /^[0-9a-f]{64}$/;
const CANONICAL_MC_WORLD_PREFIX = "mc-paper:";

export type BridgeFilesystemInfo = Readonly<{
  fsType: string;
  mountPoint: string;
}>;

export type MinecraftWriteExecutionContext = Readonly<{
  taskId: string;
  executionId: string;
  canonicalWorldId?: string;
  planHash?: string;
  approvalId?: string;
  policyVersion?: string;
  allowedOperationIds?: ReadonlySet<string>;
  authorizedPlanId?: string;
  writeApprovalToken?: string;
}>;

/**
 * Trusted local-service write scope supplied externally by the approved task runner or
 * isolated test harness. The adapter NEVER approves plans on its own; without this scope
 * it remains strictly read-only and rejects `apply()` before dispatch.
 *
 * In production CLI/TaskService mode (`requireDynamicExecutionContext: true`), `apply()`
 * fails closed with `APPROVAL_REQUIRED` (0 bytes transmitted) whenever no active approved
 * execution context is bound or when an operationId is not in `allowedOperationIds`.
 */
export type MinecraftAdapterWriteScope = Readonly<{
  authorizedPlanId: string;
  writeApprovalToken: string;
  defaultTaskId?: string;
  defaultExecutionId?: string;
  requireDynamicExecutionContext?: boolean;
  getExecutionContext?: () => MinecraftWriteExecutionContext | undefined;
}>;

export type MinecraftWorldAdapterOptions = Readonly<{
  socketPath: string;
  tokenFilePath: string;
  expectedCanonicalWorldId: string;
  /**
   * Optional explicit alias worldIds accepted by this adapter (e.g. from WorldRegistry
   * or conformance fixture). Any worldId not matching expectedCanonicalWorldId or an
   * explicitly registered alias is rejected with FORBIDDEN.
   */
  worldIdAliases?: readonly string[];
  /**
   * Optional path to server's `0600` `bridge.secret` for cryptographic `mcobs-v2` and
   * `mccls-v2` verification inside adapter responses.
   */
  secretFilePath?: string;
  /**
   * Optional pre-loaded 64-hex bridge secret (alternative to secretFilePath).
   */
  bridgeSecret?: string;
  /**
   * Optional client session prefix used during `bridge.handshake`.
   */
  clientSessionIdPrefix?: string;
  /**
   * Per-call timeout ceiling in milliseconds (clamped strictly to <= 10,000 ms per NFR-02).
   */
  callTimeoutMs?: number;
  /**
   * Connection + handshake timeout in milliseconds (clamped to <= 10,000 ms).
   */
  connectTimeoutMs?: number;
  /**
   * Maximum concurrent in-flight requests per adapter connection (default 32).
   */
  maxInFlightRequests?: number;
  /**
   * Optional trusted write scope (omitted by default -> strictly read-only adapter).
   */
  writeScope?: MinecraftAdapterWriteScope;
  /**
   * Set to `true` ONLY when assembled inside the production CLI + LocalTaskServiceHost
   * approval boundary (`AgentCoreService` + `UserConfirmationVerifier` + `FileJournal` +
   * `LinuxFlockWorldLockPort` + `requireDynamicExecutionContext: true`).
   * Defaults to `false` so standalone adapter instances report `productWriteReady: false`.
   */
  cliApprovalIntegrated?: boolean;
  /**
   * Optional resolver mapping a sourceOperationId to its authoritative sourceTaskId
   * when `WorldPort.verifyOwnership` is called through the standard 4-arg port method.
   */
  resolveSourceTaskId?: (sourceOperationId: string) => string | undefined;
  /**
   * Whether `resolve()` sets `fencePriorSessions: true` when querying the server
   * (default: `true` per ADR-0011 §4).
   */
  fencePriorSessionsOnResolve?: boolean;
  /**
   * Optional override for `/proc/self/mountinfo` path (unit testing only).
   */
  mountInfoPath?: string;
}>;

export function isUnsupportedBridgeFilesystemType(fsType: string): boolean {
  return UNSUPPORTED_FS_TYPES.has(fsType.trim().toLowerCase());
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseLinuxMountInfoForPath(
  mountInfoContent: string,
  resolvedPath: string,
): BridgeFilesystemInfo | undefined {
  let bestMountPoint = "";
  let bestFsType = "";

  for (const line of mountInfoContent.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const sepIndex = line.indexOf(" - ");
    if (sepIndex === -1) {
      continue;
    }
    const leftParts = line.slice(0, sepIndex).split(" ");
    const rightParts = line.slice(sepIndex + 3).split(" ");
    const rawMountPoint = leftParts[4];
    const fsType = rightParts[0];
    if (rawMountPoint === undefined || fsType === undefined) {
      continue;
    }
    const mountPoint = unescapeMountPath(rawMountPoint);
    const matches =
      mountPoint === "/" ||
      resolvedPath === mountPoint ||
      resolvedPath.startsWith(`${mountPoint}/`);
    if (matches && mountPoint.length > bestMountPoint.length) {
      bestMountPoint = mountPoint;
      bestFsType = fsType;
    }
  }

  if (bestMountPoint.length === 0 || bestFsType.length === 0) {
    return undefined;
  }
  return { fsType: bestFsType, mountPoint: bestMountPoint };
}

export function checkBridgePathFilesystem(
  targetPath: string,
  mountInfoPath = "/proc/self/mountinfo",
): Result<BridgeFilesystemInfo> {
  if (process.platform !== "linux") {
    return ok({ fsType: process.platform, mountPoint: "/" });
  }
  let probe = path.resolve(targetPath);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }

  let resolvedProbe: string;
  try {
    resolvedProbe = fs.realpathSync(probe);
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Failed to resolve path for filesystem verification: ${safeErrnoCode(error)}`,
    );
  }

  let mountInfo: string;
  try {
    mountInfo = fs.readFileSync(mountInfoPath, "utf8");
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Failed to read mountinfo for filesystem verification: ${safeErrnoCode(error)}`,
    );
  }

  const matched = parseLinuxMountInfoForPath(mountInfo, resolvedProbe);
  if (matched === undefined) {
    return errFrom("WORLD_UNAVAILABLE", "Unable to determine filesystem type for bridge path");
  }
  if (isUnsupportedBridgeFilesystemType(matched.fsType)) {
    return errFrom(
      "FORBIDDEN",
      `Unsupported bridge filesystem "${matched.fsType}" (drvfs/9p is forbidden for UDS and secret files)`,
    );
  }
  return ok(matched);
}

export function validateUdsSocketPathUtf8Length(socketPath: string): Result<string> {
  if (typeof socketPath !== "string" || socketPath.trim().length === 0) {
    return errFrom("INVALID_INPUT", "socketPath must be a non-empty string");
  }
  if (socketPath.includes("\0")) {
    return errFrom("INVALID_INPUT", "socketPath must not contain null bytes");
  }
  const normalized = path.resolve(socketPath);
  const byteLength = Buffer.byteLength(normalized, "utf8");
  if (byteLength > MAX_UDS_PATH_UTF8_BYTES) {
    return errFrom(
      "INVALID_INPUT",
      `UDS socketPath UTF-8 length (${byteLength} bytes) exceeds ${MAX_UDS_PATH_UTF8_BYTES}-byte POSIX sun_path limit`,
    );
  }
  return ok(normalized);
}

export function validateSecureDirectory0700(
  dirPath: string,
  mountInfoPath?: string,
): Result<string> {
  const resolved = path.resolve(dirPath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Bridge runtime directory is inaccessible: ${safeErrnoCode(error)}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return errFrom("FORBIDDEN", "Bridge runtime directory must be a non-symlink directory");
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o700) {
    return errFrom(
      "FORBIDDEN",
      `Bridge runtime directory permissions must be 0700 (actual 0${mode.toString(8)})`,
    );
  }
  const fsCheck = checkBridgePathFilesystem(resolved, mountInfoPath);
  if (!fsCheck.ok) {
    return fsCheck;
  }
  return ok(resolved);
}

export function validateSecureSocketFile0600(
  socketPath: string,
  mountInfoPath?: string,
): Result<string> {
  const lenCheck = validateUdsSocketPathUtf8Length(socketPath);
  if (!lenCheck.ok) {
    return lenCheck;
  }
  const normalized = lenCheck.value;
  const dirCheck = validateSecureDirectory0700(path.dirname(normalized), mountInfoPath);
  if (!dirCheck.ok) {
    return dirCheck;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(normalized);
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Bridge UDS socket is not available: ${safeErrnoCode(error)}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isSocket()) {
    return errFrom("FORBIDDEN", "Bridge socketPath must be a non-symlink Unix domain socket");
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o600) {
    return errFrom(
      "FORBIDDEN",
      `Bridge UDS socket permissions must be 0600 (actual 0${mode.toString(8)})`,
    );
  }
  return ok(normalized);
}

export function readSecureHexSecretFile0600(
  filePath: string,
  label: string,
  mountInfoPath?: string,
): Result<string> {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return errFrom("INVALID_INPUT", `${label} path must be a non-empty string`);
  }
  const normalized = path.resolve(filePath);
  const dirCheck = validateSecureDirectory0700(path.dirname(normalized), mountInfoPath);
  if (!dirCheck.ok) {
    return dirCheck;
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(normalized);
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Bridge ${label} file is inaccessible: ${safeErrnoCode(error)}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return errFrom("FORBIDDEN", `Bridge ${label} file must be a regular non-symlink file`);
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o600) {
    return errFrom(
      "FORBIDDEN",
      `Bridge ${label} file permissions must be 0600 (actual 0${mode.toString(8)})`,
    );
  }

  let raw: string;
  try {
    raw = fs.readFileSync(normalized, "utf8").trim();
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Failed reading bridge ${label} file: ${safeErrnoCode(error)}`,
    );
  }
  if (!HEX_64_REGEX.test(raw)) {
    return errFrom(
      "FORBIDDEN",
      `Bridge ${label} file must contain a valid 64-character lowercase hex secret`,
    );
  }
  return ok(raw);
}

export function validateAdapterOptions(options: MinecraftWorldAdapterOptions): Result<
  Readonly<{
    socketPath: string;
    tokenFilePath: string;
    expectedCanonicalWorldId: string;
    acceptedWorldIds: ReadonlySet<string>;
    secretFilePath?: string;
    bridgeSecret?: string;
    clientSessionIdPrefix: string;
    callTimeoutMs: number;
    connectTimeoutMs: number;
    maxInFlightRequests: number;
    writeScope?: MinecraftAdapterWriteScope;
    cliApprovalIntegrated: boolean;
    resolveSourceTaskId?: (sourceOperationId: string) => string | undefined;
    fencePriorSessionsOnResolve: boolean;
    mountInfoPath?: string;
  }>
> {
  const sockLen = validateUdsSocketPathUtf8Length(options.socketPath);
  if (!sockLen.ok) {
    return sockLen;
  }
  if (typeof options.tokenFilePath !== "string" || options.tokenFilePath.trim().length === 0) {
    return errFrom("INVALID_INPUT", "tokenFilePath must be a non-empty string");
  }
  if (
    !isNonEmptyId(options.expectedCanonicalWorldId) ||
    !options.expectedCanonicalWorldId.startsWith(CANONICAL_MC_WORLD_PREFIX)
  ) {
    return errFrom(
      "INVALID_INPUT",
      `expectedCanonicalWorldId must be a valid "${CANONICAL_MC_WORLD_PREFIX}..." canonical world ID`,
    );
  }

  const acceptedWorldIds = new Set<string>([options.expectedCanonicalWorldId]);
  if (options.worldIdAliases !== undefined) {
    for (const alias of options.worldIdAliases) {
      if (!isNonEmptyId(alias)) {
        return errFrom("INVALID_INPUT", "worldIdAliases entries must be non-empty IDs");
      }
      acceptedWorldIds.add(alias);
    }
  }

  let bridgeSecret: string | undefined;
  if (options.bridgeSecret !== undefined) {
    if (!HEX_64_REGEX.test(options.bridgeSecret)) {
      return errFrom("INVALID_INPUT", "bridgeSecret must be 64 lowercase hex characters");
    }
    bridgeSecret = options.bridgeSecret;
  }

  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(callTimeoutMs) ||
    callTimeoutMs <= 0 ||
    callTimeoutMs > MAX_CALL_TIMEOUT_MS
  ) {
    return errFrom(
      "INVALID_INPUT",
      `callTimeoutMs must be an integer in [1, ${MAX_CALL_TIMEOUT_MS}]`,
    );
  }

  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(connectTimeoutMs) ||
    connectTimeoutMs <= 0 ||
    connectTimeoutMs > MAX_CALL_TIMEOUT_MS
  ) {
    return errFrom(
      "INVALID_INPUT",
      `connectTimeoutMs must be an integer in [1, ${MAX_CALL_TIMEOUT_MS}]`,
    );
  }

  const maxInFlightRequests = options.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT;
  if (
    !Number.isSafeInteger(maxInFlightRequests) ||
    maxInFlightRequests <= 0 ||
    maxInFlightRequests > 256
  ) {
    return errFrom("INVALID_INPUT", "maxInFlightRequests must be an integer in [1, 256]");
  }

  const clientSessionIdPrefix = options.clientSessionIdPrefix ?? "voxelmind-adapter";
  if (!isNonEmptyId(clientSessionIdPrefix)) {
    return errFrom("INVALID_INPUT", "clientSessionIdPrefix must be a non-empty ID");
  }

  if (options.writeScope !== undefined) {
    const ws = options.writeScope;
    if (!isNonEmptyId(ws.authorizedPlanId) || !isNonEmptyId(ws.writeApprovalToken)) {
      return errFrom(
        "INVALID_INPUT",
        "writeScope fields (authorizedPlanId, writeApprovalToken) must be non-empty IDs",
      );
    }
    if (ws.requireDynamicExecutionContext === true) {
      if (typeof ws.getExecutionContext !== "function") {
        return errFrom(
          "INVALID_INPUT",
          "writeScope with requireDynamicExecutionContext=true requires getExecutionContext()",
        );
      }
    } else if (!isNonEmptyId(ws.defaultTaskId) || !isNonEmptyId(ws.defaultExecutionId)) {
      return errFrom(
        "INVALID_INPUT",
        "writeScope fields (defaultTaskId, defaultExecutionId) must be non-empty IDs when requireDynamicExecutionContext is not enabled",
      );
    }
  }

  const cliApprovalIntegrated = options.cliApprovalIntegrated === true;
  if (
    cliApprovalIntegrated &&
    options.writeScope !== undefined &&
    options.writeScope.requireDynamicExecutionContext !== true
  ) {
    return errFrom(
      "INVALID_INPUT",
      "cliApprovalIntegrated=true with writeScope requires requireDynamicExecutionContext=true",
    );
  }

  return ok({
    socketPath: sockLen.value,
    tokenFilePath: path.resolve(options.tokenFilePath),
    expectedCanonicalWorldId: options.expectedCanonicalWorldId,
    acceptedWorldIds,
    ...(options.secretFilePath !== undefined
      ? { secretFilePath: path.resolve(options.secretFilePath) }
      : {}),
    ...(bridgeSecret !== undefined ? { bridgeSecret } : {}),
    clientSessionIdPrefix,
    callTimeoutMs,
    connectTimeoutMs,
    maxInFlightRequests,
    ...(options.writeScope !== undefined ? { writeScope: options.writeScope } : {}),
    cliApprovalIntegrated,
    ...(options.resolveSourceTaskId !== undefined
      ? { resolveSourceTaskId: options.resolveSourceTaskId }
      : {}),
    fencePriorSessionsOnResolve: options.fencePriorSessionsOnResolve ?? true,
    ...(options.mountInfoPath !== undefined ? { mountInfoPath: options.mountInfoPath } : {}),
  });
}
