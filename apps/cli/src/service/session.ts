import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { TOKEN_FILE_MODE } from "./runtime-paths.js";

export const SESSION_TOKEN_BYTES = 32;

function getSafeCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

/**
 * Derives the trusted OS-bound principalId for the local service.
 * Under the single OS user trust boundary (ADR-0007 / SECURITY.md §1),
 * callers cannot override principalId in IPC request payloads.
 */
export function resolveOsPrincipalId(): string {
  const uid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  return `local-uid-${uid}`;
}

export interface SessionTokenManager {
  readonly tokenDigest: Buffer;
  verify(candidateToken: string): boolean;
  /**
   * Used exclusively by sanitizeIpcError to ensure raw session secret never leaks.
   */
  getSecretForRedaction(): string;
}

export function createSessionToken(): Readonly<{
  rawToken: string;
  manager: SessionTokenManager;
}> {
  const rawToken = randomBytes(SESSION_TOKEN_BYTES).toString("hex");
  const tokenDigest = createHash("sha256").update(rawToken, "utf8").digest();

  const manager: SessionTokenManager = {
    tokenDigest,
    verify(candidateToken: string): boolean {
      if (typeof candidateToken !== "string" || candidateToken.length === 0) {
        return false;
      }
      const candidateDigest = createHash("sha256").update(candidateToken, "utf8").digest();
      return timingSafeEqual(tokenDigest, candidateDigest);
    },
    getSecretForRedaction(): string {
      return rawToken;
    },
  };

  return { rawToken, manager };
}

/**
 * Atomically writes the session token file with strict 0600 permissions, O_NOFOLLOW,
 * fsync, atomic rename, and parent directory fsync.
 */
export function writeSessionTokenFileAtomic(tokenPath: string, rawToken: string): Result<true> {
  const dir = path.dirname(tokenPath);
  const tmpName = `.session.token.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  // Refuse if an existing tokenPath is a symlink or non-regular file
  try {
    const existing = fs.lstatSync(tokenPath);
    if (existing.isSymbolicLink()) {
      return errFrom("FORBIDDEN", "Session token path must not be a symbolic link");
    }
    if (!existing.isFile()) {
      return errFrom("FORBIDDEN", "Session token path exists but is not a regular file");
    }
    const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
    if (existing.uid !== expectedUid) {
      return errFrom("FORBIDDEN", "Existing session token file is not owned by current OS user");
    }
  } catch (error) {
    if (getSafeCode(error) !== "ENOENT") {
      return errFrom(
        "JOURNAL_ERROR",
        `Failed to inspect session token path: ${getSafeCode(error)}`,
      );
    }
  }

  let fd: number | undefined;
  try {
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    fd = fs.openSync(tmpPath, flags, TOKEN_FILE_MODE);
    fs.writeFileSync(fd, `${rawToken}\n`, { encoding: "utf8" });
    fs.fchmodSync(fd, TOKEN_FILE_MODE);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tmpPath, tokenPath);

    const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
    return ok(true);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup unlink error
    }
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to write session token atomically: ${getSafeCode(error)}`,
    );
  }
}

/**
 * Securely reads the session token file from a client process after verifying
 * O_NOFOLLOW, regular file, current UID owner, and 0600 permissions.
 */
export function readSessionTokenFile(tokenPath: string): Result<string> {
  const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return errFrom("FORBIDDEN", "Session token target is not a regular file");
    }
    if (st.uid !== expectedUid) {
      return errFrom("FORBIDDEN", "Session token file is not owned by the current OS user");
    }
    if ((st.mode & 0o077) !== 0) {
      return errFrom(
        "FORBIDDEN",
        "Session token file has insecure group/other permissions (expected 0600)",
      );
    }
    const content = fs.readFileSync(fd, "utf8").trim();
    if (content.length === 0) {
      return errFrom("FORBIDDEN", "Session token file is empty");
    }
    return ok(content);
  } catch (error) {
    const code = getSafeCode(error);
    if (code === "ELOOP") {
      return errFrom("FORBIDDEN", "Session token path must not be a symbolic link");
    }
    return errFrom("WORLD_UNAVAILABLE", `Failed to read session token file: ${code}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}
