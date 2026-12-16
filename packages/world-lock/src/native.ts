import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errFrom, ok, type Result } from "@voxelmind/shared";

export type NativeOpaqueHandle = Readonly<object>;

export type NativeAcquireSuccess = Readonly<{
  ok: true;
  handle: NativeOpaqueHandle;
  dev: string;
  ino: string;
  uid: number;
  mode: number;
  cloexec: boolean;
}>;

export type NativeErrorResult = Readonly<{
  ok: false;
  code: string;
  errno: number;
  errnoName: string;
  message: string;
}>;

export type NativeAcquireResult = NativeAcquireSuccess | NativeErrorResult;

export type NativeVerifyResult =
  Readonly<{ ok: true; held: true; pathVerified: boolean }> | NativeErrorResult;

export type NativeReleaseResult =
  Readonly<{ ok: true; alreadyReleased: boolean }> | NativeErrorResult;

export type NativeAbiInfo = Readonly<{
  napiVersion: number;
  platform: string;
  euid: number;
}>;

export interface WorldLockNativeAddon {
  acquire(lockPath: string): NativeAcquireResult;
  verifyHeld(handle: NativeOpaqueHandle, expectedPath?: string): NativeVerifyResult;
  release(handle: NativeOpaqueHandle): NativeReleaseResult;
  getAbiInfo(): NativeAbiInfo;
}

const require = createRequire(import.meta.url);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveDefaultNativeAddonPath(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return path.join(pkgRoot, "build", `${platform}-${arch}`, "world_lock.node");
}

const loadedCache = new Map<string, WorldLockNativeAddon>();

export function loadWorldLockNativeAddon(
  options?: Readonly<{ addonPath?: string; platform?: string; arch?: string }>,
): Result<WorldLockNativeAddon> {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;

  if (platform !== "linux") {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported platform "${platform}": direct flock(2) world lock requires Linux/WSL`,
    );
  }

  const addonPath = options?.addonPath ?? resolveDefaultNativeAddonPath(platform, arch);
  const cached = loadedCache.get(addonPath);
  if (cached !== undefined) {
    return ok(cached);
  }

  if (!fs.existsSync(addonPath)) {
    return errFrom(
      "JOURNAL_ERROR",
      `Native world_lock addon binary not found for ${platform}-${arch}; run "pnpm build" with gcc and Node-API headers`,
    );
  }

  try {
    const mod = require(addonPath) as Partial<WorldLockNativeAddon>;
    if (
      typeof mod.acquire !== "function" ||
      typeof mod.verifyHeld !== "function" ||
      typeof mod.release !== "function" ||
      typeof mod.getAbiInfo !== "function"
    ) {
      return errFrom(
        "JOURNAL_ERROR",
        "Loaded native world_lock addon does not expose expected Node-API symbols",
      );
    }
    const addon = mod as WorldLockNativeAddon;
    const abi = addon.getAbiInfo();
    if (abi.napiVersion !== 8 || abi.platform !== "linux") {
      return errFrom(
        "JOURNAL_ERROR",
        `Incompatible native world_lock ABI (napiVersion=${abi.napiVersion}, platform=${abi.platform})`,
      );
    }
    loadedCache.set(addonPath, addon);
    return ok(addon);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to load native addon";
    return errFrom("JOURNAL_ERROR", `Failed to load native world_lock addon: ${msg}`);
  }
}
