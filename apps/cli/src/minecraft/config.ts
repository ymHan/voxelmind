import fs from "node:fs";
import path from "node:path";
import {
  MAX_CALL_TIMEOUT_MS,
  checkBridgePathFilesystem,
  validateUdsSocketPathUtf8Length,
} from "@voxelmind/minecraft-adapter";
import {
  INITIAL_SUPPORTED_BUILD_BLOCKS,
  errFrom,
  isInitialSupportedBuildBlock,
  isNonEmptyId,
  isPlainObject,
  ok,
  validateRegion,
  type BlockId,
  type Region,
  type Result,
} from "@voxelmind/shared";

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export const MINECRAFT_CLI_CONFIG_VERSION = 1 as const;
const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const CANONICAL_MC_WORLD_PREFIX = "mc-paper:";

/**
 * Privileged bypass or inline secret fields explicitly forbidden inside Minecraft CLI config files.
 * Approval, principal, policy limits, and raw inline secrets MUST NEVER be supplied via config.
 */
const FORBIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "approved",
  "autoApprove",
  "skipApproval",
  "bypassApproval",
  "forceRelease",
  "principalId",
  "principal",
  "ownershipEvidence",
  "maxChanges",
  "maxVolume",
  "maxAxis",
  "maxExecutionMs",
  "maxCallMs",
  "maxModelCalls",
  "maxTokens",
  "policyVersion",
  "bridgeToken",
  "bridgeSecret",
  "writeApprovalToken",
]);

const ALLOWED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "version",
  "bridgeSocketPath",
  "tokenFilePath",
  "secretFilePath",
  "expectedCanonicalWorldId",
  "worldAliases",
  "allowedRegion",
  "allowedBlocks",
  "dataDir",
  "runtimeDir",
  "callTimeoutMs",
  "connectTimeoutMs",
  "authorizedPlanId",
  "writeApprovalTokenFilePath",
]);

export type MinecraftCliConfig = Readonly<{
  version: typeof MINECRAFT_CLI_CONFIG_VERSION;
  bridgeSocketPath: string;
  tokenFilePath: string;
  secretFilePath: string;
  expectedCanonicalWorldId: string;
  worldAliases: readonly string[];
  allowedRegion: Region;
  allowedBlocks: readonly BlockId[];
  dataDir?: string;
  runtimeDir?: string;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  authorizedPlanId?: string;
  writeApprovalTokenFilePath?: string;
}>;

export type LoadMinecraftCliConfigOptions = Readonly<{
  mountInfoPath?: string;
  expectedUid?: number;
}>;

function safeErrno(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

function validateNoSymlinkAncestors(targetPath: string, label: string): Result<true> {
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(path.sep);
  let cursor: string = path.sep;
  for (const part of parts) {
    if (part.length === 0) continue;
    cursor = path.join(cursor, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (error) {
      const code = safeErrno(error);
      if (code === "ENOENT") {
        // Non-existent leaf is handled by caller (e.g. dataDir/runtimeDir created later)
        return ok(true);
      }
      return errFrom("FORBIDDEN", `Cannot inspect ${label} path component (${code})`);
    }
    if (st.isSymbolicLink()) {
      return errFrom("FORBIDDEN", `${label} path must not traverse symbolic links`);
    }
  }
  return ok(true);
}

/**
 * Validates that a sensitive file exists, is a regular non-symlink file, is owned by the current
 * OS user, has exact POSIX mode 0600, has a non-group/world-accessible parent directory (0700),
 * and resides on a supported POSIX filesystem (rejects drvfs/9p).
 */
export function validateSecureSensitiveFile0600(
  filePath: string,
  label: string,
  opts?: LoadMinecraftCliConfigOptions,
): Result<string> {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return errFrom("INVALID_INPUT", `${label} path must be a non-empty string`);
  }
  const normalized = path.resolve(filePath);
  const symCheck = validateNoSymlinkAncestors(normalized, label);
  if (!symCheck.ok) {
    return symCheck;
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(normalized);
  } catch (error) {
    const code = safeErrno(error);
    return errFrom(
      code === "ENOENT" ? "WORLD_UNAVAILABLE" : "FORBIDDEN",
      `${label} file cannot be accessed (${code})`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return errFrom("FORBIDDEN", `${label} must be a regular non-symlink file`);
  }

  if (typeof process.getuid === "function") {
    const expectedUid = opts?.expectedUid ?? process.getuid();
    if (st.uid !== expectedUid) {
      return errFrom(
        "FORBIDDEN",
        `${label} file owner UID (${st.uid}) does not match current user UID (${expectedUid})`,
      );
    }
  }

  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    return errFrom("FORBIDDEN", `${label} file must have mode 0600 (actual: 0${mode.toString(8)})`);
  }

  // Verify parent directory has strict 0700 permissions (no group/other access)
  const parentDir = path.dirname(normalized);
  try {
    const parentSt = fs.lstatSync(parentDir);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      return errFrom("FORBIDDEN", `${label} parent directory must be a non-symlink directory`);
    }
    const parentMode = parentSt.mode & 0o777;
    if ((parentMode & 0o077) !== 0) {
      return errFrom(
        "FORBIDDEN",
        `${label} parent directory must restrict group/other access (mode 0700; actual: 0${parentMode.toString(8)})`,
      );
    }
    if (typeof process.getuid === "function") {
      const expectedUid = opts?.expectedUid ?? process.getuid();
      if (parentSt.uid !== expectedUid) {
        return errFrom(
          "FORBIDDEN",
          `${label} parent directory owner UID (${parentSt.uid}) does not match current user UID (${expectedUid})`,
        );
      }
    }
  } catch (error) {
    return errFrom("FORBIDDEN", `Cannot inspect ${label} parent directory (${safeErrno(error)})`);
  }

  const fsCheck = checkBridgePathFilesystem(normalized, opts?.mountInfoPath);
  if (!fsCheck.ok) {
    return fsCheck;
  }

  return ok(normalized);
}

/**
 * Reads a non-empty trimmed secret token from a 0600 regular file owned by the current OS user.
 */
export function readSecureTokenFile0600(
  filePath: string,
  label: string,
  opts?: LoadMinecraftCliConfigOptions,
): Result<string> {
  const validPathRes = validateSecureSensitiveFile0600(filePath, label, opts);
  if (!validPathRes.ok) {
    return validPathRes;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(validPathRes.value, "utf8").trim();
  } catch (error) {
    return errFrom("WORLD_UNAVAILABLE", `Failed reading ${label} file (${safeErrno(error)})`);
  }
  if (raw.length < 32 || /\s/.test(raw)) {
    return errFrom(
      "FORBIDDEN",
      `${label} file must contain a single non-whitespace secret token of at least 32 characters`,
    );
  }
  return ok(raw);
}

function resolveRelativeToConfig(configDir: string, rawPath: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(configDir, rawPath);
}

/**
 * Loads and strictly validates a 0600 Minecraft CLI configuration JSON file.
 * Enforces owner UID, 0600 file mode, 0700 parent dir, no symlinks, POSIX filesystem (no drvfs/9p),
 * 107-byte UDS path ceiling, closed JSON schema, and zero approval/policy-bypass fields.
 */
export function loadMinecraftCliConfig(
  configPath: string,
  opts?: LoadMinecraftCliConfigOptions,
): Result<MinecraftCliConfig> {
  const validCfgPath = validateSecureSensitiveFile0600(configPath, "Minecraft config", opts);
  if (!validCfgPath.ok) {
    return validCfgPath;
  }

  const resolvedConfigPath = validCfgPath.value;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolvedConfigPath);
  } catch (error) {
    return errFrom("FORBIDDEN", `Cannot stat Minecraft config file (${safeErrno(error)})`);
  }
  if (st.size > MAX_CONFIG_FILE_BYTES) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Minecraft config file size (${st.size} bytes) exceeds ${MAX_CONFIG_FILE_BYTES} bytes`,
    );
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(resolvedConfigPath, "utf8");
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return errFrom("INVALID_INPUT", "Minecraft config file is not valid UTF-8 JSON");
  }

  if (!isPlainObject(parsed)) {
    return errFrom("INVALID_INPUT", "Minecraft config root must be a JSON object");
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      return errFrom(
        "FORBIDDEN",
        `Minecraft config MUST NOT contain privileged or inline-secret field "${key}"`,
      );
    }
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      return errFrom("INVALID_INPUT", `Minecraft config contains unknown field "${key}"`);
    }
  }

  if (parsed["version"] !== MINECRAFT_CLI_CONFIG_VERSION) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported Minecraft config version "${String(parsed["version"])}" (expected ${MINECRAFT_CLI_CONFIG_VERSION})`,
    );
  }

  const configDir = path.dirname(resolvedConfigPath);

  if (typeof parsed["bridgeSocketPath"] !== "string" || parsed["bridgeSocketPath"].trim() === "") {
    return errFrom("INVALID_INPUT", "Minecraft config.bridgeSocketPath must be a non-empty string");
  }
  const bridgeSocketPath = resolveRelativeToConfig(configDir, parsed["bridgeSocketPath"].trim());
  const sockLenRes = validateUdsSocketPathUtf8Length(bridgeSocketPath);
  if (!sockLenRes.ok) {
    return sockLenRes;
  }
  const sockSymRes = validateNoSymlinkAncestors(bridgeSocketPath, "bridgeSocketPath");
  if (!sockSymRes.ok) {
    return sockSymRes;
  }
  const sockFsRes = checkBridgePathFilesystem(path.dirname(bridgeSocketPath), opts?.mountInfoPath);
  if (!sockFsRes.ok) {
    return sockFsRes;
  }

  if (typeof parsed["tokenFilePath"] !== "string" || parsed["tokenFilePath"].trim() === "") {
    return errFrom("INVALID_INPUT", "Minecraft config.tokenFilePath must be a non-empty string");
  }
  const tokenFilePath = resolveRelativeToConfig(configDir, parsed["tokenFilePath"].trim());
  const tokSymRes = validateNoSymlinkAncestors(tokenFilePath, "tokenFilePath");
  if (!tokSymRes.ok) {
    return tokSymRes;
  }
  const tokFsRes = checkBridgePathFilesystem(path.dirname(tokenFilePath), opts?.mountInfoPath);
  if (!tokFsRes.ok) {
    return tokFsRes;
  }

  if (typeof parsed["secretFilePath"] !== "string" || parsed["secretFilePath"].trim() === "") {
    return errFrom("INVALID_INPUT", "Minecraft config.secretFilePath must be a non-empty string");
  }
  const secretFilePath = resolveRelativeToConfig(configDir, parsed["secretFilePath"].trim());
  const secSymRes = validateNoSymlinkAncestors(secretFilePath, "secretFilePath");
  if (!secSymRes.ok) {
    return secSymRes;
  }
  const secFsRes = checkBridgePathFilesystem(path.dirname(secretFilePath), opts?.mountInfoPath);
  if (!secFsRes.ok) {
    return secFsRes;
  }

  const expectedCanonicalWorldId = parsed["expectedCanonicalWorldId"];
  if (
    !isNonEmptyId(expectedCanonicalWorldId) ||
    !expectedCanonicalWorldId.startsWith(CANONICAL_MC_WORLD_PREFIX)
  ) {
    return errFrom(
      "INVALID_INPUT",
      `Minecraft config.expectedCanonicalWorldId must start with "${CANONICAL_MC_WORLD_PREFIX}"`,
    );
  }

  const worldAliases: string[] = [];
  if (hasOwn(parsed, "worldAliases") && parsed["worldAliases"] !== undefined) {
    if (!Array.isArray(parsed["worldAliases"])) {
      return errFrom("INVALID_INPUT", "Minecraft config.worldAliases must be an array of strings");
    }
    for (const item of parsed["worldAliases"]) {
      if (!isNonEmptyId(item)) {
        return errFrom("INVALID_INPUT", "Minecraft config.worldAliases entries must be valid IDs");
      }
      if (item.startsWith("sim:")) {
        return errFrom(
          "FORBIDDEN",
          `Minecraft config.worldAliases MUST NOT use simulation prefix ("${item}")`,
        );
      }
      worldAliases.push(item);
    }
  }

  const regionRes = validateRegion(parsed["allowedRegion"], "config.allowedRegion");
  if (!regionRes.ok) {
    return regionRes;
  }

  let allowedBlocks: readonly BlockId[] = [...INITIAL_SUPPORTED_BUILD_BLOCKS];
  if (hasOwn(parsed, "allowedBlocks") && parsed["allowedBlocks"] !== undefined) {
    if (!Array.isArray(parsed["allowedBlocks"]) || parsed["allowedBlocks"].length === 0) {
      return errFrom(
        "INVALID_INPUT",
        "Minecraft config.allowedBlocks must be a non-empty array when specified",
      );
    }
    const dedup = new Set<BlockId>();
    for (const b of parsed["allowedBlocks"]) {
      if (typeof b !== "string" || !isInitialSupportedBuildBlock(b)) {
        return errFrom(
          "UNSUPPORTED",
          `Minecraft config.allowedBlocks contains unsupported block "${String(b)}" (only initial M3 solid build blocks are permitted)`,
        );
      }
      dedup.add(b);
    }
    allowedBlocks = [...dedup];
  }

  let dataDir: string | undefined;
  if (hasOwn(parsed, "dataDir") && parsed["dataDir"] !== undefined) {
    if (typeof parsed["dataDir"] !== "string" || parsed["dataDir"].trim() === "") {
      return errFrom("INVALID_INPUT", "Minecraft config.dataDir must be a non-empty string");
    }
    dataDir = resolveRelativeToConfig(configDir, parsed["dataDir"].trim());
    const dSym = validateNoSymlinkAncestors(dataDir, "dataDir");
    if (!dSym.ok) return dSym;
    const dFs = checkBridgePathFilesystem(dataDir, opts?.mountInfoPath);
    if (!dFs.ok) return dFs;
  }

  let runtimeDir: string | undefined;
  if (hasOwn(parsed, "runtimeDir") && parsed["runtimeDir"] !== undefined) {
    if (typeof parsed["runtimeDir"] !== "string" || parsed["runtimeDir"].trim() === "") {
      return errFrom("INVALID_INPUT", "Minecraft config.runtimeDir must be a non-empty string");
    }
    runtimeDir = resolveRelativeToConfig(configDir, parsed["runtimeDir"].trim());
    const rSym = validateNoSymlinkAncestors(runtimeDir, "runtimeDir");
    if (!rSym.ok) return rSym;
    const rFs = checkBridgePathFilesystem(runtimeDir, opts?.mountInfoPath);
    if (!rFs.ok) return rFs;
  }

  let callTimeoutMs: number | undefined;
  if (hasOwn(parsed, "callTimeoutMs") && parsed["callTimeoutMs"] !== undefined) {
    const v = parsed["callTimeoutMs"];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > MAX_CALL_TIMEOUT_MS) {
      return errFrom(
        "INVALID_INPUT",
        `Minecraft config.callTimeoutMs must be an integer in [1, ${MAX_CALL_TIMEOUT_MS}]`,
      );
    }
    callTimeoutMs = v;
  }

  let connectTimeoutMs: number | undefined;
  if (hasOwn(parsed, "connectTimeoutMs") && parsed["connectTimeoutMs"] !== undefined) {
    const v = parsed["connectTimeoutMs"];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > MAX_CALL_TIMEOUT_MS) {
      return errFrom(
        "INVALID_INPUT",
        `Minecraft config.connectTimeoutMs must be an integer in [1, ${MAX_CALL_TIMEOUT_MS}]`,
      );
    }
    connectTimeoutMs = v;
  }

  const hasPlanId = hasOwn(parsed, "authorizedPlanId") && parsed["authorizedPlanId"] !== undefined;
  const hasTokenPath =
    hasOwn(parsed, "writeApprovalTokenFilePath") &&
    parsed["writeApprovalTokenFilePath"] !== undefined;

  if (hasPlanId !== hasTokenPath) {
    return errFrom(
      "INVALID_INPUT",
      "Minecraft config.authorizedPlanId and writeApprovalTokenFilePath must either both be provided or both be omitted",
    );
  }

  let authorizedPlanId: string | undefined;
  let writeApprovalTokenFilePath: string | undefined;
  if (hasPlanId && hasTokenPath) {
    if (!isNonEmptyId(parsed["authorizedPlanId"])) {
      return errFrom("INVALID_INPUT", "Minecraft config.authorizedPlanId must be a non-empty ID");
    }
    if (
      typeof parsed["writeApprovalTokenFilePath"] !== "string" ||
      parsed["writeApprovalTokenFilePath"].trim() === ""
    ) {
      return errFrom(
        "INVALID_INPUT",
        "Minecraft config.writeApprovalTokenFilePath must be a non-empty string",
      );
    }
    authorizedPlanId = parsed["authorizedPlanId"];
    writeApprovalTokenFilePath = resolveRelativeToConfig(
      configDir,
      parsed["writeApprovalTokenFilePath"].trim(),
    );
    const wSym = validateNoSymlinkAncestors(
      writeApprovalTokenFilePath,
      "writeApprovalTokenFilePath",
    );
    if (!wSym.ok) return wSym;
    const wFs = checkBridgePathFilesystem(
      path.dirname(writeApprovalTokenFilePath),
      opts?.mountInfoPath,
    );
    if (!wFs.ok) return wFs;
  }

  return ok({
    version: MINECRAFT_CLI_CONFIG_VERSION,
    bridgeSocketPath: sockLenRes.value,
    tokenFilePath,
    secretFilePath,
    expectedCanonicalWorldId,
    worldAliases,
    allowedRegion: regionRes.value,
    allowedBlocks,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(runtimeDir !== undefined ? { runtimeDir } : {}),
    ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(authorizedPlanId !== undefined ? { authorizedPlanId } : {}),
    ...(writeApprovalTokenFilePath !== undefined ? { writeApprovalTokenFilePath } : {}),
  });
}
