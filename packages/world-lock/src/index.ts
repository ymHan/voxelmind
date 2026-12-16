export {
  detectLinuxLockFilesystemType,
  isUnsupportedLockFilesystemType,
  parseLinuxMountInfoForPath,
  type LockFilesystemInfo,
} from "./filesystem.js";

export {
  loadWorldLockNativeAddon,
  resolveDefaultNativeAddonPath,
  type NativeAbiInfo,
  type WorldLockNativeAddon,
} from "./native.js";

export {
  LinuxFlockWorldLockPort,
  acquireServiceEndpointLock,
  getActiveOsLockCount,
  resolveWorldLockPaths,
  type LinuxFlockWorldLockOptions,
  type ResolvedWorldLockPaths,
  type ServiceEndpointLockHandle,
} from "./linux-flock.js";
