import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attachWorldLeaseConsumer, detachWorldLeaseConsumer, ok } from "@voxelmind/shared";
import {
  LinuxFlockWorldLockPort,
  acquireServiceEndpointLock,
  getActiveOsLockCount,
  loadWorldLockNativeAddon,
  resolveWorldLockPaths,
} from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "voxelmind-wl-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("@voxelmind/world-lock production Node-API flock(2) adapter", () => {
  it("loads the compiled Node-API v8 Linux addon without debug exports or raw FD exposure", () => {
    const addonRes = loadWorldLockNativeAddon();
    expect(addonRes.ok).toBe(true);
    if (!addonRes.ok) return;

    const abi = addonRes.value.getAbiInfo();
    expect(abi.napiVersion).toBe(8);
    expect(abi.platform).toBe("linux");
    expect("debugProbeBadFd" in addonRes.value).toBe(false);
    expect("debugInjectFdLoss" in addonRes.value).toBe(false);
    expect("debugAcquireWithExpectedUid" in addonRes.value).toBe(false);
  });

  it("fails closed when native binary is missing or platform is unsupported (no lockless fallback)", () => {
    const dataDir = makeTempDir();

    const missingPort = new LinuxFlockWorldLockPort({
      addonPath: path.join(dataDir, "nonexistent-world_lock.node"),
    });
    const missingRes = missingPort.acquire({ dataDir, canonicalWorldId: "w-missing" });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe("JOURNAL_ERROR");
    }

    const wrongPlatformPort = new LinuxFlockWorldLockPort({ platform: "win32" });
    const winRes = wrongPlatformPort.acquire({ dataDir, canonicalWorldId: "w-win" });
    expect(winRes.ok).toBe(false);
    if (!winRes.ok) {
      expect(winRes.error.code).toBe("UNSUPPORTED");
    }
  });

  it("acquires direct flock(2), blocks duplicate acquire, guards attached consumers, detects inode replacement, and preserves inode on release", () => {
    const dataDir = makeTempDir();
    const worldId = "mc:local-25565";
    const port = new LinuxFlockWorldLockPort();

    const first = port.acquire({ dataDir, canonicalWorldId: worldId });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const handle = first.value;

    expect("fd" in handle).toBe(false);
    expect(handle.getStatus()).toBe("HELD");
    expect(handle.isHeld({ verifyPathInode: true })).toBe(true);
    expect(getActiveOsLockCount()).toBeGreaterThanOrEqual(1);

    // Same-process 2nd acquire -> BUSY (EWOULDBLOCK)
    const dup = port.acquire({ dataDir, canonicalWorldId: worldId });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe("BUSY");
    }

    // Consumer attachment blocks premature release
    const consumer = {};
    const lease = handle.toOwnershipLease();
    expect(attachWorldLeaseConsumer(lease, consumer).ok).toBe(true);
    expect(handle.getAttachedConsumerCount()).toBe(1);

    const premature = handle.release();
    expect(premature.ok).toBe(false);
    if (!premature.ok) {
      expect(premature.error.code).toBe("JOURNAL_ERROR");
    }

    // Path inode replacement is detected synchronously by assertHeld({ verifyPathInode: true })
    const pathsRes = resolveWorldLockPaths(dataDir, worldId);
    expect(pathsRes.ok).toBe(true);
    if (!pathsRes.ok) return;
    const origIno = fs.lstatSync(pathsRes.value.lockPath).ino;
    fs.unlinkSync(pathsRes.value.lockPath);
    fs.writeFileSync(pathsRes.value.lockPath, "", { mode: 0o600 });
    expect(handle.assertHeld({ verifyPathInode: true }).ok).toBe(false);

    // Detach consumer, release, verify idempotent duplicate release
    detachWorldLeaseConsumer(lease, consumer);
    expect(handle.release().ok).toBe(true);
    expect(handle.release().ok).toBe(true);
    expect(handle.getStatus()).toBe("RELEASED");
    expect(handle.isHeld()).toBe(false);

    // Normal acquire & release preserves lock file inode (never unlinks)
    const cleanDir = makeTempDir();
    const cleanA = port.acquire({ dataDir: cleanDir, canonicalWorldId: worldId });
    expect(cleanA.ok).toBe(true);
    if (!cleanA.ok) return;
    const cleanPaths = resolveWorldLockPaths(cleanDir, worldId);
    expect(cleanPaths.ok).toBe(true);
    if (!cleanPaths.ok) return;
    const cleanIno = fs.lstatSync(cleanPaths.value.lockPath).ino;
    expect(cleanA.value.release().ok).toBe(true);
    expect(fs.existsSync(cleanPaths.value.lockPath)).toBe(true);
    expect(fs.lstatSync(cleanPaths.value.lockPath).ino).toBe(cleanIno);
    expect(origIno).not.toBe(fs.lstatSync(pathsRes.value.lockPath).ino);
  });

  it("rejects drvfs/9p filesystems, symlinks, insecure 0644/0755 permissions, and non-regular lock targets", () => {
    // 1. drvfs & 9p rejected before creating directory
    for (const fsType of ["drvfs", "9p", "fuse.drvfs"]) {
      const base = makeTempDir();
      const targetDir = path.join(base, `sub-${fsType}`);
      const port = new LinuxFlockWorldLockPort({
        detectFilesystemType: () => ok({ fsType, mountPoint: "/mnt/c" }),
      });
      const res = port.acquire({ dataDir: targetDir, canonicalWorldId: "w-fs" });
      expect(res.ok).toBe(false);
      expect(fs.existsSync(targetDir)).toBe(false);
    }

    // 2. Symlink at lock file -> rejected
    const dataDir = makeTempDir();
    const port = new LinuxFlockWorldLockPort();
    const pathsRes = resolveWorldLockPaths(dataDir, "w-sym");
    expect(pathsRes.ok).toBe(true);
    if (!pathsRes.ok) return;
    fs.mkdirSync(pathsRes.value.locksDir, { mode: 0o700 });
    const targetFile = path.join(dataDir, "target.txt");
    fs.writeFileSync(targetFile, "", { mode: 0o600 });
    fs.symlinkSync(targetFile, pathsRes.value.lockPath);
    expect(port.acquire({ dataDir, canonicalWorldId: "w-sym" }).ok).toBe(false);

    // 3. Insecure 0644 lock file -> rejected
    const permPaths = resolveWorldLockPaths(dataDir, "w-perm");
    expect(permPaths.ok).toBe(true);
    if (!permPaths.ok) return;
    fs.writeFileSync(permPaths.value.lockPath, "");
    fs.chmodSync(permPaths.value.lockPath, 0o644);
    expect(port.acquire({ dataDir, canonicalWorldId: "w-perm" }).ok).toBe(false);

    // 4. Directory at lockPath -> rejected
    const dirPaths = resolveWorldLockPaths(dataDir, "w-dir");
    expect(dirPaths.ok).toBe(true);
    if (!dirPaths.ok) return;
    fs.mkdirSync(dirPaths.value.lockPath, { mode: 0o700 });
    expect(port.acquire({ dataDir, canonicalWorldId: "w-dir" }).ok).toBe(false);
  });

  it("enforces O_CLOEXEC (0 inherited lock FDs in child) and acquires exclusive service endpoint locks", () => {
    const dataDir = makeTempDir();
    const runtimeDir = makeTempDir();
    const port = new LinuxFlockWorldLockPort();

    const wl = port.acquire({ dataDir, canonicalWorldId: "w-cloexec" });
    expect(wl.ok).toBe(true);
    if (!wl.ok) return;

    const svcLock1 = acquireServiceEndpointLock({ runtimeDir });
    expect(svcLock1.ok).toBe(true);
    if (!svcLock1.ok) return;

    const svcLock2 = acquireServiceEndpointLock({ runtimeDir });
    expect(svcLock2.ok).toBe(false);
    if (!svcLock2.ok) {
      expect(svcLock2.error.code).toBe("BUSY");
    }

    const pathsRes = resolveWorldLockPaths(dataDir, "w-cloexec");
    expect(pathsRes.ok).toBe(true);
    if (!pathsRes.ok) return;
    const lockSt = fs.lstatSync(pathsRes.value.lockPath);

    // Spawn child process and confirm ZERO inherited FDs point to lock inode
    const probe = spawnSync(
      process.execPath,
      [
        "-e",
        `
        const fs = require("node:fs");
        const path = require("node:path");
        const dev = process.argv[1];
        const ino = process.argv[2];
        let matched = 0;
        for (const e of fs.readdirSync("/proc/self/fd")) {
          try {
            const st = fs.statSync(path.join("/proc/self/fd", e));
            if (String(st.dev) === dev && String(st.ino) === ino) matched += 1;
          } catch {}
        }
        process.stdout.write(String(matched));
        `,
        String(lockSt.dev),
        String(lockSt.ino),
      ],
      { encoding: "utf8" },
    );
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim()).toBe("0");

    expect(wl.value.release().ok).toBe(true);
    expect(svcLock1.value.release().ok).toBe(true);
  });
});
