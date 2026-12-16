import fs from "node:fs";
import path from "node:path";
import { errFrom, ok, type Result } from "@voxelmind/shared";

export const RUNTIME_DIR_MODE = 0o700;
export const SOCKET_FILE_MODE = 0o600;
export const TOKEN_FILE_MODE = 0o600;

/**
 * Linux sockaddr_un.sun_path is 108 bytes including the NUL terminator -> max 107 UTF-8 bytes.
 */
export const MAX_LINUX_UDS_PATH_BYTES = 107;

export type RuntimePaths = Readonly<{
  runtimeDir: string;
  socketPath: string;
  tokenPath: string;
  serviceLockPath: string;
}>;

/**
 * Resolves the local runtime directory per ADR-0007 §5 priority:
 * 1. VOXELMIND_RUNTIME_DIR
 * 2. ${XDG_RUNTIME_DIR}/voxelmind
 * 3. /tmp/voxelmind-<uid>
 */
export function resolveRuntimeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number = typeof process.geteuid === "function" ? process.geteuid() : 0,
): Result<string> {
  const explicit = env["VOXELMIND_RUNTIME_DIR"];
  if (explicit !== undefined && explicit.trim().length > 0) {
    return ok(path.resolve(explicit));
  }

  const xdg = env["XDG_RUNTIME_DIR"];
  if (xdg !== undefined && xdg.trim().length > 0) {
    return ok(path.resolve(xdg, "voxelmind"));
  }

  return ok(path.resolve("/tmp", `voxelmind-${uid}`));
}

export function resolveRuntimePaths(runtimeDir: string): Result<RuntimePaths> {
  if (typeof runtimeDir !== "string" || runtimeDir.trim().length === 0) {
    return errFrom("INVALID_INPUT", "runtimeDir must be a non-empty path");
  }
  const resolvedDir = path.resolve(runtimeDir);
  const socketPath = path.join(resolvedDir, "service.sock");
  const tokenPath = path.join(resolvedDir, "session.token");
  const serviceLockPath = path.join(resolvedDir, "service.lock");

  const socketBytes = Buffer.byteLength(socketPath, "utf8");
  if (socketBytes > MAX_LINUX_UDS_PATH_BYTES) {
    return errFrom(
      "INVALID_INPUT",
      `UDS socket path exceeds Linux sun_path limit (${socketBytes} > ${MAX_LINUX_UDS_PATH_BYTES} bytes); choose a shorter VOXELMIND_RUNTIME_DIR`,
    );
  }

  return ok({
    runtimeDir: resolvedDir,
    socketPath,
    tokenPath,
    serviceLockPath,
  });
}

function getSafeCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

function verifyRuntimeDirStats(dirPath: string, expectedUid: number): Result<true> {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    return errFrom("FORBIDDEN", "Runtime directory must not be a symbolic link");
  }
  if (!st.isDirectory()) {
    return errFrom("JOURNAL_ERROR", "Runtime path exists but is not a directory");
  }
  if (st.uid !== expectedUid) {
    return errFrom("FORBIDDEN", "Runtime directory is not owned by the current OS user");
  }
  if ((st.mode & 0o077) !== 0) {
    return errFrom(
      "FORBIDDEN",
      "Runtime directory has insecure group/other permissions (expected 0700)",
    );
  }
  return ok(true);
}

/**
 * Ensures runtimeDir exists with 0700 permissions, current UID ownership, and no symlinks.
 */
export function ensureSecureRuntimeDirectory(runtimeDir: string): Result<true> {
  const resolved = path.resolve(runtimeDir);
  const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;

  try {
    return verifyRuntimeDirStats(resolved, expectedUid);
  } catch (error) {
    if (getSafeCode(error) !== "ENOENT") {
      return errFrom("JOURNAL_ERROR", `Failed to inspect runtime directory: ${getSafeCode(error)}`);
    }
  }

  try {
    fs.mkdirSync(resolved, { mode: RUNTIME_DIR_MODE });
    fs.chmodSync(resolved, RUNTIME_DIR_MODE);
    return ok(true);
  } catch (error) {
    if (getSafeCode(error) === "EEXIST") {
      try {
        return verifyRuntimeDirStats(resolved, expectedUid);
      } catch (recheckErr) {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to verify concurrently created runtime directory: ${getSafeCode(recheckErr)}`,
        );
      }
    }
    return errFrom("JOURNAL_ERROR", `Failed to create runtime directory: ${getSafeCode(error)}`);
  }
}

/**
 * Verifies an existing runtime directory and endpoint files from the client side before connecting.
 */
export function validateExistingRuntimeDirectory(runtimeDir: string): Result<true> {
  const resolved = path.resolve(runtimeDir);
  const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  try {
    return verifyRuntimeDirStats(resolved, expectedUid);
  } catch (error) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      `Runtime directory is unavailable or invalid: ${getSafeCode(error)}`,
    );
  }
}

export function validateExistingSocketFile(socketPath: string): Result<true> {
  const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  try {
    const st = fs.lstatSync(socketPath);
    if (st.isSymbolicLink()) {
      return errFrom("FORBIDDEN", "UDS socket path must not be a symbolic link");
    }
    if (!st.isSocket()) {
      return errFrom("FORBIDDEN", "Expected Unix domain socket at service.sock");
    }
    if (st.uid !== expectedUid) {
      return errFrom("FORBIDDEN", "UDS socket is not owned by the current OS user");
    }
    if ((st.mode & 0o077) !== 0) {
      return errFrom(
        "FORBIDDEN",
        "UDS socket has insecure group/other permissions (expected 0600)",
      );
    }
    return ok(true);
  } catch (error) {
    return errFrom("WORLD_UNAVAILABLE", `Service socket is unavailable: ${getSafeCode(error)}`);
  }
}
