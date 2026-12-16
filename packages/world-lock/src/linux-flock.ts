import fs from "node:fs";
import path from "node:path";
import {
  computeWorldKey,
  errFrom,
  isNonEmptyString,
  ok,
  type Result,
  type WorldLockAcquireInput,
  type WorldLockHandle,
  type WorldLockPort,
  type WorldLockStatus,
  type WorldLockVerifyOptions,
  type WorldOwnershipLease,
} from "@voxelmind/shared";
import {
  detectLinuxLockFilesystemType,
  isUnsupportedLockFilesystemType,
  type LockFilesystemInfo,
} from "./filesystem.js";
import { issueOsWorldOwnershipLease } from "./lease.js";
import { loadWorldLockNativeAddon, type WorldLockNativeAddon } from "./native.js";

const DIR_MODE = 0o700;

/**
 * Module-level strong reference registry pinning every currently held lock handle so
 * V8 garbage collection can NEVER unexpectedly release a live kernel flock(2) handle.
 */
const ACTIVE_LOCK_HANDLES = new Set<object>();

export function getActiveOsLockCount(): number {
  return ACTIVE_LOCK_HANDLES.size;
}

function getSafeErrnoCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

function ensureNoSymlinksUnder(baseDir: string, targetPath: string): Result<true> {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return errFrom("JOURNAL_ERROR", "Lock path escaped base directory");
  }

  try {
    const baseSt = fs.lstatSync(resolvedBase);
    if (baseSt.isSymbolicLink()) {
      return errFrom("JOURNAL_ERROR", "Lock base directory must not be a symbolic link");
    }
    if (!baseSt.isDirectory()) {
      return errFrom("JOURNAL_ERROR", "Lock base path exists but is not a directory");
    }
  } catch (error) {
    if (getSafeErrnoCode(error) !== "ENOENT") {
      return errFrom(
        "JOURNAL_ERROR",
        `Failed to inspect lock base directory: ${getSafeErrnoCode(error)}`,
      );
    }
  }

  if (rel.length === 0) {
    return ok(true);
  }

  let current = resolvedBase;
  for (const seg of rel.split(path.sep)) {
    current = path.join(current, seg);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        return errFrom("JOURNAL_ERROR", "Symbolic link detected in lock path hierarchy");
      }
    } catch (error) {
      if (getSafeErrnoCode(error) !== "ENOENT") {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to inspect lock path segment: ${getSafeErrnoCode(error)}`,
        );
      }
      break;
    }
  }

  return ok(true);
}

function verifyExistingSecureDirectory(dirPath: string, expectedUid: number): Result<true> {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    return errFrom("JOURNAL_ERROR", "Lock directory must not be a symbolic link");
  }
  if (!st.isDirectory()) {
    return errFrom("JOURNAL_ERROR", "Expected directory for lock storage");
  }
  if (st.uid !== expectedUid) {
    return errFrom("JOURNAL_ERROR", "Lock directory owner UID does not match current OS user");
  }
  if ((st.mode & 0o077) !== 0) {
    return errFrom(
      "JOURNAL_ERROR",
      "Lock directory has insecure group/other permissions (expected 0700)",
    );
  }
  return ok(true);
}

function ensureSecureDirectoryWithEexistRecheck(
  dirPath: string,
  expectedUid: number,
): Result<true> {
  try {
    return verifyExistingSecureDirectory(dirPath, expectedUid);
  } catch (error) {
    if (getSafeErrnoCode(error) !== "ENOENT") {
      return errFrom("JOURNAL_ERROR", `Failed to inspect directory: ${getSafeErrnoCode(error)}`);
    }
  }

  try {
    fs.mkdirSync(dirPath, { mode: DIR_MODE });
    fs.chmodSync(dirPath, DIR_MODE);
    return ok(true);
  } catch (error) {
    // Handle concurrent service startups racing to create the same 0700 directory
    if (getSafeErrnoCode(error) === "EEXIST") {
      try {
        return verifyExistingSecureDirectory(dirPath, expectedUid);
      } catch (recheckError) {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to verify concurrently created directory: ${getSafeErrnoCode(recheckError)}`,
        );
      }
    }
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to create secure directory: ${getSafeErrnoCode(error)}`,
    );
  }
}

export type LinuxFlockWorldLockOptions = Readonly<{
  addonPath?: string;
  platform?: string;
  arch?: string;
  detectFilesystemType?: (targetPath: string) => Result<LockFilesystemInfo>;
  now?: () => string;
}>;

export type ResolvedWorldLockPaths = Readonly<{
  dataDir: string;
  locksDir: string;
  lockPath: string;
  worldKey: string;
}>;

export function resolveWorldLockPaths(
  dataDir: string,
  canonicalWorldId: string,
): Result<ResolvedWorldLockPaths> {
  if (!isNonEmptyString(dataDir)) {
    return errFrom("INVALID_INPUT", "dataDir must be a non-empty path");
  }
  const keyRes = computeWorldKey(canonicalWorldId);
  if (!keyRes.ok) {
    return keyRes;
  }
  const worldKey = keyRes.value;
  const resolvedDataDir = path.resolve(dataDir);
  const locksDir = path.join(resolvedDataDir, "locks");
  const fileName = `${worldKey}.lock`;
  const lockPath = path.join(locksDir, fileName);

  const rel = path.relative(locksDir, lockPath);
  if (rel !== fileName || rel.includes("..") || path.isAbsolute(rel)) {
    return errFrom("JOURNAL_ERROR", "Resolved lock path escaped locks directory");
  }

  return ok({
    dataDir: resolvedDataDir,
    locksDir,
    lockPath,
    worldKey,
  });
}

interface RawFileFlock {
  readonly lockPath: string;
  readonly acquiredAt: string;
  getStatus(): WorldLockStatus;
  assertHeld(options?: WorldLockVerifyOptions): Result<true>;
  release(): Result<true>;
}

function acquireRawFileFlock(params: {
  addon: WorldLockNativeAddon;
  baseDir: string;
  lockDir: string;
  lockPath: string;
  detectFilesystemType: (targetPath: string) => Result<LockFilesystemInfo>;
  now: () => string;
  enforceSupportedFilesystem: boolean;
}): Result<RawFileFlock> {
  if (params.enforceSupportedFilesystem) {
    const fsInfoRes = params.detectFilesystemType(params.baseDir);
    if (!fsInfoRes.ok) {
      return fsInfoRes;
    }
    if (isUnsupportedLockFilesystemType(fsInfoRes.value.fsType)) {
      return errFrom(
        "JOURNAL_ERROR",
        `Unsupported filesystem "${fsInfoRes.value.fsType}" at "${fsInfoRes.value.mountPoint}": kernel flock and fsync durability are rejected`,
      );
    }
  }

  for (const checkPath of [params.baseDir, params.lockDir, params.lockPath]) {
    const symRes = ensureNoSymlinksUnder(params.baseDir, checkPath);
    if (!symRes.ok) {
      return symRes;
    }
  }

  const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  const baseDirRes = ensureSecureDirectoryWithEexistRecheck(params.baseDir, expectedUid);
  if (!baseDirRes.ok) {
    return baseDirRes;
  }
  if (params.lockDir !== params.baseDir) {
    const lockDirRes = ensureSecureDirectoryWithEexistRecheck(params.lockDir, expectedUid);
    if (!lockDirRes.ok) {
      return lockDirRes;
    }
  }

  const nativeRes = params.addon.acquire(params.lockPath);
  if (!nativeRes.ok) {
    if (nativeRes.code === "LOCK_CONTENDED") {
      return errFrom(
        "BUSY",
        `Exclusive OS flock is already held (${nativeRes.errnoName}): ${nativeRes.message}`,
      );
    }
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to acquire OS flock (${nativeRes.code}/${nativeRes.errnoName}): ${nativeRes.message}`,
    );
  }

  const nativeHandle = nativeRes.handle;
  const acquiredAt = params.now();
  let status: WorldLockStatus = "HELD";

  const raw: RawFileFlock = {
    lockPath: params.lockPath,
    acquiredAt,

    getStatus(): WorldLockStatus {
      return status;
    },

    assertHeld(options?: WorldLockVerifyOptions): Result<true> {
      if (status !== "HELD") {
        return errFrom("JOURNAL_ERROR", `OS flock handle is not held (status=${status})`);
      }
      const verifyPath = options?.verifyPathInode !== false ? params.lockPath : undefined;
      const verified =
        verifyPath !== undefined
          ? params.addon.verifyHeld(nativeHandle, verifyPath)
          : params.addon.verifyHeld(nativeHandle);
      if (!verified.ok) {
        if (verified.code !== "PATH_INODE_REPLACED") {
          status = "LOST";
          ACTIVE_LOCK_HANDLES.delete(raw);
        }
        return errFrom(
          "JOURNAL_ERROR",
          `OS flock ownership verification failed (${verified.code}/${verified.errnoName}): ${verified.message}`,
        );
      }
      return ok(true);
    },

    release(): Result<true> {
      if (status === "RELEASED") {
        return ok(true);
      }
      const rel = params.addon.release(nativeHandle);
      status = "RELEASED";
      ACTIVE_LOCK_HANDLES.delete(raw);
      if (!rel.ok) {
        return errFrom(
          "JOURNAL_ERROR",
          `OS flock release failed (${rel.code}/${rel.errnoName}): ${rel.message}`,
        );
      }
      return ok(true);
    },
  };

  ACTIVE_LOCK_HANDLES.add(raw);
  return ok(raw);
}

/**
 * Production Linux/WSL WorldLockPort backed by direct in-process kernel flock(2).
 */
export class LinuxFlockWorldLockPort implements WorldLockPort {
  private readonly options: LinuxFlockWorldLockOptions;
  private readonly detectFilesystemType: (targetPath: string) => Result<LockFilesystemInfo>;
  private readonly now: () => string;

  constructor(options: LinuxFlockWorldLockOptions = {}) {
    this.options = options;
    this.detectFilesystemType = options.detectFilesystemType ?? detectLinuxLockFilesystemType;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  acquire(input: WorldLockAcquireInput): Result<WorldLockHandle> {
    const addonRes = loadWorldLockNativeAddon(this.options);
    if (!addonRes.ok) {
      return addonRes;
    }

    const pathsRes = resolveWorldLockPaths(input.dataDir, input.canonicalWorldId);
    if (!pathsRes.ok) {
      return pathsRes;
    }
    const { dataDir, locksDir, lockPath, worldKey } = pathsRes.value;

    const rawRes = acquireRawFileFlock({
      addon: addonRes.value,
      baseDir: dataDir,
      lockDir: locksDir,
      lockPath,
      detectFilesystemType: this.detectFilesystemType,
      now: this.now,
      enforceSupportedFilesystem: true,
    });
    if (!rawRes.ok) {
      return rawRes;
    }
    const raw = rawRes.value;
    const attachedConsumers = new Set<object>();

    const verifyHeld = (verifyOptions?: WorldLockVerifyOptions): Result<true> =>
      raw.assertHeld(verifyOptions);

    const attachConsumer = (consumer: object): Result<true> => {
      const held = verifyHeld({ verifyPathInode: true });
      if (!held.ok) {
        return held;
      }
      attachedConsumers.add(consumer);
      return ok(true);
    };

    const detachConsumer = (consumer: object): void => {
      attachedConsumers.delete(consumer);
    };

    const leaseRes = issueOsWorldOwnershipLease({
      canonicalWorldId: input.canonicalWorldId,
      worldKey,
      dataDir,
      acquiredAt: raw.acquiredAt,
      verifyHeld,
      attachConsumer,
      detachConsumer,
    });
    if (!leaseRes.ok) {
      raw.release();
      return leaseRes;
    }
    const lease: WorldOwnershipLease = leaseRes.value;

    const handle: WorldLockHandle = {
      canonicalWorldId: input.canonicalWorldId,
      worldKey,
      dataDir,
      acquiredAt: raw.acquiredAt,

      getStatus(): WorldLockStatus {
        return raw.getStatus();
      },

      isHeld(verifyOptions?: WorldLockVerifyOptions): boolean {
        return verifyHeld(verifyOptions).ok;
      },

      assertHeld(verifyOptions?: WorldLockVerifyOptions): Result<true> {
        return verifyHeld(verifyOptions);
      },

      toOwnershipLease(): WorldOwnershipLease {
        return lease;
      },

      getAttachedConsumerCount(): number {
        return attachedConsumers.size;
      },

      release(): Result<true> {
        if (raw.getStatus() === "RELEASED") {
          return ok(true);
        }
        if (attachedConsumers.size > 0) {
          return errFrom(
            "JOURNAL_ERROR",
            `Cannot release OS world lock "${worldKey}" while ${attachedConsumers.size} consumer(s) remain attached; close FileJournal first`,
          );
        }
        return raw.release();
      },
    };

    return ok(handle);
  }
}

export interface ServiceEndpointLockHandle {
  readonly runtimeDir: string;
  readonly lockPath: string;
  readonly acquiredAt: string;
  getStatus(): WorldLockStatus;
  isHeld(options?: WorldLockVerifyOptions): boolean;
  assertHeld(options?: WorldLockVerifyOptions): Result<true>;
  release(): Result<true>;
}

/**
 * Acquires an exclusive in-process kernel flock(2) on <runtimeDir>/service.lock so
 * a second local service process can never unlink/overwrite an active service's
 * UDS service.sock or session.token.
 */
export function acquireServiceEndpointLock(
  input: Readonly<{
    runtimeDir: string;
    lockFileName?: string;
    options?: LinuxFlockWorldLockOptions;
  }>,
): Result<ServiceEndpointLockHandle> {
  if (!isNonEmptyString(input.runtimeDir)) {
    return errFrom("INVALID_INPUT", "runtimeDir must be a non-empty path");
  }
  const opts = input.options ?? {};
  const addonRes = loadWorldLockNativeAddon(opts);
  if (!addonRes.ok) {
    return addonRes;
  }

  const resolvedRuntimeDir = path.resolve(input.runtimeDir);
  const lockFileName = input.lockFileName ?? "service.lock";
  if (
    lockFileName.includes("/") ||
    lockFileName.includes("\\") ||
    lockFileName.includes("..") ||
    lockFileName.trim().length === 0
  ) {
    return errFrom("INVALID_INPUT", "Invalid service lock filename");
  }
  const lockPath = path.join(resolvedRuntimeDir, lockFileName);

  const rawRes = acquireRawFileFlock({
    addon: addonRes.value,
    baseDir: resolvedRuntimeDir,
    lockDir: resolvedRuntimeDir,
    lockPath,
    detectFilesystemType: opts.detectFilesystemType ?? detectLinuxLockFilesystemType,
    now: opts.now ?? (() => new Date().toISOString()),
    enforceSupportedFilesystem: true,
  });
  if (!rawRes.ok) {
    return rawRes;
  }
  const raw = rawRes.value;

  return ok({
    runtimeDir: resolvedRuntimeDir,
    lockPath: raw.lockPath,
    acquiredAt: raw.acquiredAt,
    getStatus: () => raw.getStatus(),
    isHeld: (v) => raw.assertHeld(v).ok,
    assertHeld: (v) => raw.assertHeld(v),
    release: () => raw.release(),
  });
}
