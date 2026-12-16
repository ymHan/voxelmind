import fs from "node:fs";
import path from "node:path";
import { errFrom, ok, type Result } from "@voxelmind/shared";

export type LockFilesystemInfo = Readonly<{
  fsType: string;
  mountPoint: string;
}>;

const UNSUPPORTED_FS_TYPES: ReadonlySet<string> = new Set([
  "drvfs",
  "9p",
  "v9fs",
  "fuse.drvfs",
  "drvfs2",
]);

export function isUnsupportedLockFilesystemType(fsType: string): boolean {
  return UNSUPPORTED_FS_TYPES.has(fsType.trim().toLowerCase());
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseLinuxMountInfoForPath(
  mountInfoContent: string,
  resolvedPath: string,
): LockFilesystemInfo | undefined {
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

function getSafeErrnoCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

export function detectLinuxLockFilesystemType(targetPath: string): Result<LockFilesystemInfo> {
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
      `Failed to resolve real path for lock filesystem check: ${getSafeErrnoCode(error)}`,
    );
  }

  try {
    const mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    const matched = parseLinuxMountInfoForPath(mountInfo, resolvedProbe);
    if (matched === undefined) {
      return errFrom("JOURNAL_ERROR", "Unable to determine mount filesystem type from mountinfo");
    }
    return ok(matched);
  } catch (error) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unable to read /proc/self/mountinfo for lock filesystem verification: ${getSafeErrnoCode(error)}`,
    );
  }
}
