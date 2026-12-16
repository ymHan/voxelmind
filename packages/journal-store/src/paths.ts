import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WORLD_KEY_PATTERN,
  WORLD_KEY_PREFIX,
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  errFrom,
  ok,
  type Result,
  type WorldOwnershipLease,
} from "@voxelmind/shared";
import { type FilesystemTypeInfo, type StorageIo, type StorePaths } from "./types.js";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
export { WORLD_KEY_PATTERN, WORLD_KEY_PREFIX, computeWorldKey };

const UNSUPPORTED_FS_TYPES: ReadonlySet<string> = new Set([
  "drvfs",
  "9p",
  "v9fs",
  "fuse.drvfs",
  "drvfs2",
]);

/**
 * Resolves the default journal data directory per ADR-0006 priority:
 * 1. VOXELMIND_DATA_DIR
 * 2. ${XDG_DATA_HOME}/voxelmind
 * 3. ~/.local/share/voxelmind
 */
export function resolveDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): Result<string> {
  const explicit = env["VOXELMIND_DATA_DIR"];
  if (explicit !== undefined && explicit.trim().length > 0) {
    return ok(path.resolve(explicit));
  }

  const xdg = env["XDG_DATA_HOME"];
  if (xdg !== undefined && xdg.trim().length > 0) {
    return ok(path.resolve(xdg, "voxelmind"));
  }

  if (homeDir.trim().length === 0) {
    return errFrom(
      "JOURNAL_ERROR",
      "Cannot resolve default data directory: home directory is empty",
    );
  }

  return ok(path.resolve(homeDir, ".local", "share", "voxelmind"));
}

/**
 * Resolves all storage paths for a given dataDir and canonicalWorldId without touching the disk.
 */
export function resolveStorePaths(dataDir: string, canonicalWorldId: string): Result<StorePaths> {
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    return errFrom("INVALID_INPUT", "dataDir must be a non-empty path");
  }
  const keyResult = computeWorldKey(canonicalWorldId);
  if (!keyResult.ok) {
    return keyResult;
  }
  const worldKey = keyResult.value;
  const resolvedRoot = path.resolve(dataDir);
  const worldsDir = path.join(resolvedRoot, "worlds");
  const worldDir = path.join(worldsDir, worldKey);

  // Defensive containment check: worldDir MUST remain strictly beneath worldsDir
  const relative = path.relative(worldsDir, worldDir);
  if (relative !== worldKey || relative.includes("..") || path.isAbsolute(relative)) {
    return errFrom("JOURNAL_ERROR", "Resolved world directory escaped worldsDir");
  }

  return ok({
    dataDir: resolvedRoot,
    storeMetaPath: path.join(resolvedRoot, "store.meta.json"),
    worldsDir,
    worldDir,
    worldMetaPath: path.join(worldDir, "world.meta.json"),
    journalPath: path.join(worldDir, "world.journal"),
    worldKey,
  });
}

export function isUnsupportedFilesystemType(fsType: string): boolean {
  return UNSUPPORTED_FS_TYPES.has(fsType.trim().toLowerCase());
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/**
 * Parses Linux /proc/self/mountinfo content to determine the actual kernel filesystem type
 * for a resolved path using longest-mountpoint-prefix matching (never string path prefixes).
 */
export function parseMountInfoForPath(
  mountInfoContent: string,
  resolvedPath: string,
): FilesystemTypeInfo | undefined {
  let bestMountPoint = "";
  let bestFsType = "";

  const lines = mountInfoContent.split("\n");
  for (const line of lines) {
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

/**
 * Detects the actual OS filesystem type for targetPath (or its nearest existing ancestor)
 * via /proc/self/mountinfo on Linux/WSL.
 */
export function detectLinuxFilesystemType(targetPath: string): Result<FilesystemTypeInfo> {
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
      "JOURNAL_ERROR",
      `Failed to resolve real path for filesystem check: ${getSafeErrorCode(error)}`,
    );
  }

  try {
    const mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    const matched = parseMountInfoForPath(mountInfo, resolvedProbe);
    if (matched === undefined) {
      return errFrom("JOURNAL_ERROR", "Unable to determine mount filesystem type from mountinfo");
    }
    return ok(matched);
  } catch (error) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unable to read /proc/self/mountinfo for filesystem verification: ${getSafeErrorCode(error)}`,
    );
  }
}

export function validateFilesystemSupport(
  io: StorageIo,
  targetPath: string,
): Result<FilesystemTypeInfo> {
  const fsInfo = io.detectFilesystemType(targetPath);
  if (!fsInfo.ok) {
    return fsInfo;
  }
  if (isUnsupportedFilesystemType(fsInfo.value.fsType)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unsupported filesystem "${fsInfo.value.fsType}": POSIX fsync durability and kernel flock are not verified on this filesystem`,
    );
  }
  return fsInfo;
}

export function getSafeErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

function isEnoent(error: unknown): boolean {
  return getSafeErrorCode(error) === "ENOENT";
}

export function validateNoSymlinkPath(
  io: StorageIo,
  baseDir: string,
  targetPath: string,
): Result<true> {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return errFrom("JOURNAL_ERROR", "Target path escapes base storage directory");
  }

  // Check baseDir itself for symlink if it exists
  try {
    const baseStat = io.lstat(resolvedBase);
    if (baseStat.isSymbolicLink()) {
      return errFrom("JOURNAL_ERROR", "Storage dataDir must not be a symbolic link");
    }
    if (!baseStat.isDirectory()) {
      return errFrom("JOURNAL_ERROR", "Storage dataDir exists but is not a directory");
    }
  } catch (error) {
    if (!isEnoent(error)) {
      return errFrom("JOURNAL_ERROR", `Failed to stat storage dataDir: ${getSafeErrorCode(error)}`);
    }
  }

  if (rel.length === 0) {
    return ok(true);
  }

  const segments = rel.split(path.sep);
  let current = resolvedBase;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const st = io.lstat(current);
      if (st.isSymbolicLink()) {
        return errFrom("JOURNAL_ERROR", "Symbolic link detected inside journal storage path");
      }
    } catch (error) {
      if (!isEnoent(error)) {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to inspect storage path: ${getSafeErrorCode(error)}`,
        );
      }
      break;
    }
  }

  return ok(true);
}

function verifyExistingSecureDirectory(io: StorageIo, dirPath: string): Result<true> {
  const st = io.lstat(dirPath);
  if (st.isSymbolicLink()) {
    return errFrom("JOURNAL_ERROR", "Journal directory must not be a symbolic link");
  }
  if (!st.isDirectory()) {
    return errFrom("JOURNAL_ERROR", "Expected directory but found non-directory entry");
  }
  if (
    typeof st.uid === "number" &&
    typeof process.geteuid === "function" &&
    st.uid !== process.geteuid()
  ) {
    return errFrom("JOURNAL_ERROR", "Existing journal directory is not owned by current OS user");
  }
  if ((st.mode & 0o077) !== 0) {
    return errFrom(
      "JOURNAL_ERROR",
      "Existing journal directory has insecure group/other permissions (expected 0700)",
    );
  }
  return ok(true);
}

/**
 * Ensures a directory exists with strict 0700 permissions (no symlink, current UID owner,
 * no group/world access) and safely re-verifies on concurrent mkdir EEXIST.
 * Returns whether the directory was newly created.
 */
export function ensureSecureDirectory(
  io: StorageIo,
  dirPath: string,
): Result<Readonly<{ created: boolean }>> {
  let exists = false;
  try {
    const check = verifyExistingSecureDirectory(io, dirPath);
    if (!check.ok) {
      return check;
    }
    exists = true;
  } catch (error) {
    if (!isEnoent(error)) {
      return errFrom("JOURNAL_ERROR", `Failed to inspect directory: ${getSafeErrorCode(error)}`);
    }
  }

  if (exists) {
    return ok({ created: false });
  }

  try {
    io.mkdir(dirPath, DIR_MODE);
    io.chmod(dirPath, DIR_MODE);
    return ok({ created: true });
  } catch (error) {
    if (getSafeErrorCode(error) === "EEXIST") {
      try {
        const recheck = verifyExistingSecureDirectory(io, dirPath);
        if (!recheck.ok) {
          return recheck;
        }
        return ok({ created: false });
      } catch (recheckError) {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to verify concurrently created directory: ${getSafeErrorCode(recheckError)}`,
        );
      }
    }
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to create secure directory: ${getSafeErrorCode(error)}`,
    );
  }
}

/**
 * Validates that an existing regular file is not a symlink, is a regular file, is owned by
 * the current OS user, and has 0600 permissions.
 */
export function validateExistingRegularFile(
  io: StorageIo,
  filePath: string,
): Result<Readonly<{ exists: boolean; size: number }>> {
  try {
    const st = io.lstat(filePath);
    if (st.isSymbolicLink()) {
      return errFrom("JOURNAL_ERROR", "Journal file must not be a symbolic link");
    }
    if (!st.isFile()) {
      return errFrom("JOURNAL_ERROR", "Expected regular file in journal store");
    }
    if (
      typeof st.uid === "number" &&
      typeof process.geteuid === "function" &&
      st.uid !== process.geteuid()
    ) {
      return errFrom("JOURNAL_ERROR", "Existing journal file is not owned by current OS user");
    }
    if ((st.mode & 0o077) !== 0) {
      return errFrom(
        "JOURNAL_ERROR",
        "Existing journal file has insecure group/other permissions (expected 0600)",
      );
    }
    return ok({ exists: true, size: st.size });
  } catch (error) {
    if (isEnoent(error)) {
      return ok({ exists: false, size: 0 });
    }
    return errFrom("JOURNAL_ERROR", `Failed to inspect file: ${getSafeErrorCode(error)}`);
  }
}

/**
 * Creates a runtime-branded test-only ownership lease for isolated temporary-directory tests.
 * WARNING: Does NOT provide cross-process mutual exclusion and is rejected by default in
 * production FileJournal paths.
 */
export function createIsolatedTestLease(
  canonicalWorldId: string,
  acquiredAt: string = new Date().toISOString(),
): Result<WorldOwnershipLease & Readonly<{ release: () => void }>> {
  const keyResult = computeWorldKey(canonicalWorldId);
  if (!keyResult.ok) {
    return keyResult;
  }
  const worldKey = keyResult.value;
  let held = true;

  const branded = createBrandedWorldOwnershipLease({
    kind: "ISOLATED_TEST_LEASE",
    canonicalWorldId,
    worldKey,
    acquiredAt,
    verifyHeld(): Result<true> {
      if (!held) {
        return errFrom("JOURNAL_ERROR", `Ownership lease for "${worldKey}" has been released`);
      }
      return ok(true);
    },
    isolatedTestRelease(): void {
      held = false;
    },
  });
  if (!branded.ok) {
    return branded;
  }

  return ok(branded.value as WorldOwnershipLease & Readonly<{ release: () => void }>);
}
