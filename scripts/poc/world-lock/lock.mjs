import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeWorldKey,
  detectLinuxFilesystemType,
  isUnsupportedFilesystemType,
} from "../../../packages/journal-store/dist/index.js";
import { errFrom, ok } from "../../../packages/shared/dist/index.js";

const require = createRequire(import.meta.url);
const pocDir = path.dirname(fileURLToPath(import.meta.url));
const defaultAddonPath = path.join(pocDir, "build", "world_lock.node");

const DIR_MODE = 0o700;
const ACTIVE_LOCK_HANDLES = new Set();

let cachedAddon;

export function loadNativeAddon(addonPath = defaultAddonPath) {
  if (addonPath === defaultAddonPath && cachedAddon !== undefined) {
    return cachedAddon;
  }
  if (!fs.existsSync(addonPath)) {
    throw new Error(
      `Native addon not found at "${addonPath}". Run "node scripts/poc/world-lock/build.mjs" first.`,
    );
  }
  const addon = require(addonPath);
  if (addonPath === defaultAddonPath) {
    cachedAddon = addon;
  }
  return addon;
}

export function getActiveHandleCount() {
  return ACTIVE_LOCK_HANDLES.size;
}

/**
 * Normalizes a raw world identifier using a trusted alias map.
 * Host/port aliases are matched case-insensitively after trimming.
 */
export function normalizeWorldId(rawWorldId, aliasMap = undefined) {
  if (typeof rawWorldId !== "string") {
    return errFrom("INVALID_INPUT", "worldId must be a string");
  }
  const trimmed = rawWorldId.trim();
  if (trimmed.length === 0) {
    return errFrom("INVALID_INPUT", "worldId must be non-empty");
  }
  if (aliasMap !== undefined) {
    const exact = aliasMap.get(trimmed);
    if (exact !== undefined) {
      return ok(exact);
    }
    const lower = aliasMap.get(trimmed.toLowerCase());
    if (lower !== undefined) {
      return ok(lower);
    }
  }
  return ok(trimmed);
}

/**
 * Computes isolated lock file paths using @voxelmind/journal-store's public computeWorldKey().
 * Raw worldId strings are NEVER placed into filesystem paths.
 */
export function resolveLockPaths(dataDir, canonicalWorldId) {
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    return errFrom("INVALID_INPUT", "dataDir must be a non-empty path");
  }
  const keyRes = computeWorldKey(canonicalWorldId);
  if (!keyRes.ok) {
    return keyRes;
  }
  const worldKey = keyRes.value;
  const resolvedDataDir = path.resolve(dataDir);
  const locksDir = path.join(resolvedDataDir, "locks");
  const lockFileName = `${worldKey}.lock`;
  const lockPath = path.join(locksDir, lockFileName);

  const rel = path.relative(locksDir, lockPath);
  if (rel !== lockFileName || rel.includes("..") || path.isAbsolute(rel)) {
    return errFrom("JOURNAL_ERROR", "Resolved lock path escaped locks directory");
  }

  return ok({
    dataDir: resolvedDataDir,
    locksDir,
    lockPath,
    worldKey,
  });
}

function getSafeErrorCode(error) {
  if (typeof error === "object" && error !== null && "code" in error) {
    if (typeof error.code === "string" && error.code.length > 0) {
      return error.code;
    }
  }
  return "IO_ERROR";
}

function ensureNoSymlinksUnder(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return errFrom("JOURNAL_ERROR", "Lock path escapes base data directory");
  }

  try {
    const baseSt = fs.lstatSync(resolvedBase);
    if (baseSt.isSymbolicLink()) {
      return errFrom("JOURNAL_ERROR", "Storage dataDir must not be a symbolic link");
    }
    if (!baseSt.isDirectory()) {
      return errFrom("JOURNAL_ERROR", "Storage dataDir exists but is not a directory");
    }
  } catch (error) {
    if (getSafeErrorCode(error) !== "ENOENT") {
      return errFrom("JOURNAL_ERROR", `Failed to inspect dataDir: ${getSafeErrorCode(error)}`);
    }
  }

  if (rel.length === 0) {
    return ok(true);
  }

  let current = resolvedBase;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        return errFrom("JOURNAL_ERROR", `Symbolic link detected in lock path: ${segment}`);
      }
    } catch (error) {
      if (getSafeErrorCode(error) !== "ENOENT") {
        return errFrom("JOURNAL_ERROR", `Failed to inspect path: ${getSafeErrorCode(error)}`);
      }
      break;
    }
  }
  return ok(true);
}

function verifyExistingDirectory(dirPath, expectedUid) {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    return errFrom("JOURNAL_ERROR", "Lock directory must not be a symbolic link");
  }
  if (!st.isDirectory()) {
    return errFrom("JOURNAL_ERROR", "Expected directory for lock storage");
  }
  if (st.uid !== expectedUid) {
    return errFrom("JOURNAL_ERROR", "Lock directory owner UID does not match current user");
  }
  if ((st.mode & 0o077) !== 0) {
    return errFrom(
      "JOURNAL_ERROR",
      "Lock directory has insecure group/other permissions (expected 0700)",
    );
  }
  return ok({ created: false });
}

function ensureSecureLockDirectory(dirPath, expectedUid) {
  try {
    return verifyExistingDirectory(dirPath, expectedUid);
  } catch (error) {
    if (getSafeErrorCode(error) !== "ENOENT") {
      return errFrom(
        "JOURNAL_ERROR",
        `Failed to inspect lock directory: ${getSafeErrorCode(error)}`,
      );
    }
  }

  try {
    fs.mkdirSync(dirPath, { mode: DIR_MODE });
    fs.chmodSync(dirPath, DIR_MODE);
    return ok({ created: true });
  } catch (error) {
    // Handle concurrent service startup racing to create the same 0700 directory
    if (getSafeErrorCode(error) === "EEXIST") {
      try {
        return verifyExistingDirectory(dirPath, expectedUid);
      } catch (recheckError) {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to verify concurrently created lock directory: ${getSafeErrorCode(recheckError)}`,
        );
      }
    }
    return errFrom("JOURNAL_ERROR", `Failed to create lock directory: ${getSafeErrorCode(error)}`);
  }
}

/**
 * Inspects /proc/self/fd (or /proc/<pid>/fd) to check whether a process directly holds
 * an open file descriptor pointing to the given (dev, ino) or path.
 */
export function inspectProcessFdsForInode(pid, expectedDev, expectedIno) {
  const fdDir = `/proc/${pid}/fd`;
  const entries = fs.readdirSync(fdDir);
  const matching = [];
  for (const entry of entries) {
    const fdPath = path.join(fdDir, entry);
    try {
      const st = fs.statSync(fdPath);
      if (String(st.dev) === String(expectedDev) && String(st.ino) === String(expectedIno)) {
        let linkTarget = "";
        try {
          linkTarget = fs.readlinkSync(fdPath);
        } catch {
          linkTarget = "<unreadable>";
        }
        matching.push({ fdEntry: entry, linkTarget });
      }
    } catch {
      // FD may have closed while scanning /proc/<pid>/fd (e.g., readdir's own FD)
    }
  }
  return {
    totalFds: entries.length,
    matching,
  };
}

/**
 * Acquires a direct in-process Linux kernel flock(2) exclusive lock for a canonical world.
 */
export function acquireWorldLock(options) {
  const {
    dataDir,
    worldId,
    aliasMap = undefined,
    detectFilesystemType = detectLinuxFilesystemType,
    expectedUidOverride = undefined,
  } = options;

  const normRes = normalizeWorldId(worldId, aliasMap);
  if (!normRes.ok) {
    return { ok: false, code: "INVALID_INPUT", error: normRes.error };
  }
  const canonicalWorldId = normRes.value;

  const pathsRes = resolveLockPaths(dataDir, canonicalWorldId);
  if (!pathsRes.ok) {
    return { ok: false, code: pathsRes.error.code, error: pathsRes.error };
  }
  const { dataDir: resolvedDataDir, locksDir, lockPath, worldKey } = pathsRes.value;

  // 1. Validate filesystem BEFORE creating any directory, lock file, or journal
  const fsInfoRes = detectFilesystemType(resolvedDataDir);
  if (!fsInfoRes.ok) {
    return {
      ok: false,
      code: "FILESYSTEM_CHECK_FAILED",
      error: fsInfoRes.error,
    };
  }
  if (isUnsupportedFilesystemType(fsInfoRes.value.fsType)) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILESYSTEM",
      fsType: fsInfoRes.value.fsType,
      mountPoint: fsInfoRes.value.mountPoint,
      error: errFrom(
        "JOURNAL_ERROR",
        `Unsupported filesystem "${fsInfoRes.value.fsType}" at "${fsInfoRes.value.mountPoint}": kernel flock and fsync durability are rejected`,
      ).error,
    };
  }

  // 2. Reject symlinks in existing path prefix
  for (const p of [resolvedDataDir, locksDir, lockPath]) {
    const symRes = ensureNoSymlinksUnder(resolvedDataDir, p);
    if (!symRes.ok) {
      return { ok: false, code: "SYMLINK_REJECTED", error: symRes.error };
    }
  }

  const effectiveUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  const expectedUid = expectedUidOverride !== undefined ? expectedUidOverride : effectiveUid;

  // 3. Ensure 0700 directories exist (owned by expectedUid)
  const rootDirRes = ensureSecureLockDirectory(resolvedDataDir, effectiveUid);
  if (!rootDirRes.ok) {
    return { ok: false, code: "INSECURE_DIRECTORY", error: rootDirRes.error };
  }
  const locksDirRes = ensureSecureLockDirectory(locksDir, effectiveUid);
  if (!locksDirRes.ok) {
    return { ok: false, code: "INSECURE_DIRECTORY", error: locksDirRes.error };
  }

  // 4. Acquire direct kernel flock(LOCK_EX | LOCK_NB) via Node-API C binding
  const addon = loadNativeAddon();
  const nativeRes =
    expectedUidOverride !== undefined
      ? addon.debugAcquireWithExpectedUid(lockPath, expectedUid)
      : addon.acquire(lockPath);

  if (!nativeRes.ok) {
    return {
      ok: false,
      code: nativeRes.code,
      errno: nativeRes.errno,
      errnoName: nativeRes.errnoName,
      error: errFrom(
        nativeRes.code === "LOCK_CONTENDED" ? "BUSY" : "JOURNAL_ERROR",
        `${nativeRes.code} (${nativeRes.errnoName}): ${nativeRes.message}`,
      ).error,
    };
  }

  const nativeHandle = nativeRes.handle;
  const acquiredAt = new Date().toISOString();
  const inode = Object.freeze({
    dev: nativeRes.dev,
    ino: nativeRes.ino,
  });

  let state = "HELD";
  let releasedAt;
  const attachedJournals = new Set();

  const handle = {
    canonicalWorldId,
    worldKey,
    lockPath,
    acquiredAt,
    inode,
    mode: nativeRes.mode,
    cloexec: nativeRes.cloexec,
    filesystem: Object.freeze({ ...fsInfoRes.value }),

    getState() {
      return state;
    },

    getReleasedAt() {
      return releasedAt;
    },

    getAttachedJournalCount() {
      return attachedJournals.size;
    },

    attachJournal(journalRef) {
      const heldCheck = handle.assertHeld();
      if (!heldCheck.ok) {
        return heldCheck;
      }
      attachedJournals.add(journalRef);
      return ok(true);
    },

    detachJournal(journalRef) {
      attachedJournals.delete(journalRef);
      return ok(true);
    },

    assertHeld(verifyOptions = undefined) {
      if (state !== "HELD") {
        return errFrom("JOURNAL_ERROR", `World lock "${worldKey}" is not held (state=${state})`);
      }
      const checkPath =
        verifyOptions !== undefined && verifyOptions.verifyPathInode === true
          ? lockPath
          : undefined;
      const verified =
        checkPath !== undefined
          ? addon.verifyHeld(nativeHandle, checkPath)
          : addon.verifyHeld(nativeHandle);
      if (!verified.ok) {
        if (verified.code !== "PATH_INODE_REPLACED") {
          state = "LOST";
          ACTIVE_LOCK_HANDLES.delete(handle);
        }
        return errFrom(
          "JOURNAL_ERROR",
          `World lock "${worldKey}" verification failed (${verified.code}/${verified.errnoName}): ${verified.message}`,
        );
      }
      return ok(true);
    },

    isHeld(verifyOptions = undefined) {
      return handle.assertHeld(verifyOptions).ok;
    },

    release(releaseOptions = undefined) {
      const force = releaseOptions !== undefined && releaseOptions.force === true;
      if (state === "RELEASED") {
        return ok({ alreadyReleased: true });
      }
      if (!force && attachedJournals.size > 0) {
        return errFrom(
          "JOURNAL_ERROR",
          `Refusing to release world lock "${worldKey}" while ${attachedJournals.size} journal(s) remain attached`,
        );
      }
      const rel = addon.release(nativeHandle);
      state = "RELEASED";
      releasedAt = new Date().toISOString();
      ACTIVE_LOCK_HANDLES.delete(handle);
      if (!rel.ok) {
        return errFrom(
          "JOURNAL_ERROR",
          `World lock "${worldKey}" release warning (${rel.code}/${rel.errnoName}): ${rel.message}`,
        );
      }
      return ok({ alreadyReleased: Boolean(rel.alreadyReleased) });
    },

    close(closeOptions = undefined) {
      return handle.release(closeOptions);
    },

    toWorldOwnershipLease() {
      return Object.freeze({
        kind: "OS_WORLD_LOCK",
        canonicalWorldId,
        worldKey,
        acquiredAt,
        isHeld() {
          return handle.isHeld();
        },
        assertHeld() {
          return handle.assertHeld();
        },
      });
    },

    debugInjectFdLoss() {
      return addon.debugInjectFdLoss(nativeHandle);
    },
  };

  // Pin strong reference while held so GC can never unexpectedly release an active service lock
  ACTIVE_LOCK_HANDLES.add(handle);

  return {
    ok: true,
    handle,
  };
}
