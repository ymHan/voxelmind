#!/usr/bin/env node
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileJournal,
  computeWorldKey,
  createNodeStorageIo,
  detectLinuxFilesystemType,
  isUnsupportedFilesystemType,
  parseMountInfoForPath,
  validateFilesystemSupport,
} from "../../../packages/journal-store/dist/index.js";
import { createIsolatedTestLease } from "../../../packages/journal-store/dist/testing.js";
import { JOURNAL_EVENT_SCHEMA_VERSION, errFrom, ok } from "../../../packages/shared/dist/index.js";
import { buildNativeAddon } from "./build.mjs";
import {
  acquireWorldLock,
  getActiveHandleCount,
  inspectProcessFdsForInode,
  loadNativeAddon,
  resolveLockPaths,
} from "./lock.mjs";

const pocDir = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(pocDir, "worker.mjs");
const repoRoot = path.resolve(pocDir, "..", "..", "..");

const tempDirs = [];
const spawnedChildren = new Set();

function makeTempDir(prefix = "voxelmind-world-lock-poc-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function forkWorker(config) {
  const child = fork(workerPath, [JSON.stringify(config)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  spawnedChildren.add(child);
  child.once("exit", () => {
    spawnedChildren.delete(child);
  });
  return child;
}

function runWorkerSync(config, timeoutMs = 10000) {
  const proc = spawnSync(process.execPath, [workerPath, JSON.stringify(config)], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return proc;
}

function waitForMessage(child, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for worker message after ${timeoutMs}ms`));
    }, timeoutMs);

    function onMessage(msg) {
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    }
    function onExit(code, signal) {
      cleanup();
      reject(
        new Error(`Worker exited unexpectedly before message (code=${code}, signal=${signal})`),
      );
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function cleanup() {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    }

    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function waitForExit(child, timeoutMs = 10000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child pid=${child.pid} exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function snapshotOpenFds() {
  const entries = fs.readdirSync("/proc/self/fd");
  const list = [];
  for (const entry of entries) {
    try {
      const target = fs.readlinkSync(path.join("/proc/self/fd", entry));
      list.push({ fd: entry, target });
    } catch {
      // Ignore readdir's own transient FD
    }
  }
  return list;
}

function countOpenFds() {
  return snapshotOpenFds().length;
}

const results = [];

async function recordCheck(id, title, fn) {
  const startMs = performance.now();
  try {
    const detail = await fn();
    const durationMs = Number((performance.now() - startMs).toFixed(2));
    const status = detail?.status ?? "PASS";
    results.push({ id, title, status, durationMs, detail });
    console.log(`[${status}] ${id} - ${title} (${durationMs}ms)`);
  } catch (error) {
    const durationMs = Number((performance.now() - startMs).toFixed(2));
    const message = error instanceof Error ? error.stack || error.message : String(error);
    results.push({ id, title, status: "FAIL", durationMs, error: message });
    console.error(`[FAIL] ${id} - ${title} (${durationMs}ms)\n${message}`);
  }
}

async function main() {
  const shouldRebuild = !process.argv.includes("--no-build");
  const raceRoundsArg = process.argv.find((a) => a.startsWith("--race-rounds="));
  const raceRounds = raceRoundsArg ? Number(raceRoundsArg.split("=")[1]) : 120;

  let buildSummary = null;
  if (shouldRebuild) {
    buildSummary = buildNativeAddon({ clean: false, quiet: true });
  }

  const addon = loadNativeAddon();
  const initialFds = snapshotOpenFds();
  const initialFdCount = initialFds.length;
  const initialFdKeys = new Set(initialFds.map((f) => `${f.fd}->${f.target}`));

  try {
    // -------------------------------------------------------------------------
    // Group A: Direct flock(2) kernel primitives & FD lifecycle
    // -------------------------------------------------------------------------
    await recordCheck(
      "CORE-01",
      "Direct flock(2) ABI, LOCK_EX/LOCK_NB/LOCK_UN, EWOULDBLOCK & EBADF",
      async () => {
        const abi = addon.getAbiInfo();
        assert.equal(abi.platform, "linux");
        assert.equal(abi.napiVersion, 8);
        assert.ok(abi.lockEx > 0 && abi.lockNb > 0 && abi.lockUn > 0);
        assert.ok(abi.oCloexec > 0 && abi.oNofollow > 0);

        const badFd = addon.debugProbeBadFd();
        assert.equal(badFd.ok, false);
        assert.equal(badFd.errnoName, "EBADF");

        const dataDir = makeTempDir();
        const first = acquireWorldLock({ dataDir, worldId: "world-core-01" });
        assert.equal(first.ok, true);
        assert.equal(first.handle.cloexec, true);
        assert.equal(first.handle.mode, 0o600);
        assert.equal("fd" in first.handle, false, "Raw FD must not be exposed on lock handle");
        assert.equal(first.handle.isHeld({ verifyPathInode: true }), true);

        // Same-process 2nd open FD contention via kernel flock(2)
        const second = acquireWorldLock({ dataDir, worldId: "world-core-01" });
        assert.equal(second.ok, false);
        assert.equal(second.code, "LOCK_CONTENDED");
        assert.equal(second.errnoName, "EWOULDBLOCK");

        // Release, duplicate release, close after release, assertHeld after close
        const rel1 = first.handle.release();
        assert.equal(rel1.ok, true);
        assert.equal(rel1.value.alreadyReleased, false);

        const rel2 = first.handle.release();
        assert.equal(rel2.ok, true);
        assert.equal(rel2.value.alreadyReleased, true);

        const cls = first.handle.close();
        assert.equal(cls.ok, true);
        assert.equal(first.handle.isHeld(), false);
        assert.equal(first.handle.assertHeld().ok, false);

        // Lock file MUST remain on disk (never unlinked on release) and be reused (same inode!)
        assert.equal(fs.existsSync(first.handle.lockPath), true);
        const third = acquireWorldLock({ dataDir, worldId: "world-core-01" });
        assert.equal(third.ok, true);
        assert.equal(
          third.handle.inode.ino,
          first.handle.inode.ino,
          "Existing lock file inode reused",
        );
        third.handle.release();

        return {
          abi,
          badFdErrno: badFd.errnoName,
          reusedSameInode: true,
        };
      },
    );

    await recordCheck(
      "CORE-02",
      "FD reuse safety & in-process 200x acquire/release FD leak check",
      async () => {
        const dataDir = makeTempDir();
        const beforeFds = countOpenFds();

        // Test FD reuse protection: release handle, open another file that may reuse the FD number,
        // then call duplicate release/close on old handle -> must NOT close the new file!
        const lockA = acquireWorldLock({ dataDir, worldId: "world-fd-reuse" });
        assert.equal(lockA.ok, true);
        lockA.handle.release();

        const sentinelPath = path.join(dataDir, "sentinel.txt");
        const sentinelFd = fs.openSync(sentinelPath, "w+", 0o600);
        try {
          // Duplicate release/close on old handle must be a safe no-op
          assert.equal(lockA.handle.release().ok, true);
          assert.equal(lockA.handle.close().ok, true);
          // Sentinel FD must still be completely valid and writable
          fs.writeSync(sentinelFd, "still-open");
          const st = fs.fstatSync(sentinelFd);
          assert.equal(st.size, 10);
        } finally {
          fs.closeSync(sentinelFd);
        }

        // 200x acquire/release loop -> zero FD leak and zero active handle leak
        for (let i = 0; i < 200; i += 1) {
          const res = acquireWorldLock({ dataDir, worldId: "world-loop" });
          assert.equal(res.ok, true);
          assert.equal(res.handle.isHeld(), true);
          const rel = res.handle.release();
          assert.equal(rel.ok, true);
        }

        const afterFds = countOpenFds();
        assert.equal(getActiveHandleCount(), 0);
        assert.equal(
          afterFds,
          beforeFds,
          `FD leak detected: before=${beforeFds}, after=${afterFds}`,
        );

        return { iterations: 200, beforeFds, afterFds, activeHandles: getActiveHandleCount() };
      },
    );

    // -------------------------------------------------------------------------
    // Group B: World ID normalization, path safety, permissions, symlinks, owner
    // -------------------------------------------------------------------------
    await recordCheck(
      "PATH-01",
      "World IDs (absolute, separators, ../, Unicode, aliases) & worldKey consistency",
      async () => {
        const dataDir = makeTempDir();
        const trickyWorldIds = [
          "/etc/passwd",
          "dir/sub\\world:25565",
          "../../../tmp/escape-world",
          "세계-마인크래프트-🏠-테스트",
        ];

        const tested = [];
        for (const wid of trickyWorldIds) {
          const expectedKey = computeWorldKey(wid);
          assert.equal(expectedKey.ok, true);
          const res = acquireWorldLock({ dataDir, worldId: wid });
          assert.equal(res.ok, true, `Failed for worldId=${wid}`);
          assert.equal(res.handle.worldKey, expectedKey.value);
          const expectedLockPath = path.join(dataDir, "locks", `${expectedKey.value}.lock`);
          assert.equal(res.handle.lockPath, expectedLockPath);
          assert.equal(fs.lstatSync(path.join(dataDir, "locks")).mode & 0o777, 0o700);
          assert.equal(fs.lstatSync(res.handle.lockPath).mode & 0o777, 0o600);
          res.handle.release();
          tested.push({ wid, worldKey: expectedKey.value });
        }

        // Same-world alias normalization blocks duplicate acquisition
        const aliasMap = new Map([
          ["localhost:25565", "mc:local-25565"],
          ["127.0.0.1:25565", "mc:local-25565"],
        ]);
        const a1 = acquireWorldLock({ dataDir, worldId: "  LOCALHOST:25565  ", aliasMap });
        assert.equal(a1.ok, true);
        assert.equal(a1.handle.canonicalWorldId, "mc:local-25565");

        const a2 = acquireWorldLock({ dataDir, worldId: "127.0.0.1:25565", aliasMap });
        assert.equal(a2.ok, false);
        assert.equal(a2.code, "LOCK_CONTENDED");
        assert.equal(a2.errnoName, "EWOULDBLOCK");
        a1.handle.release();

        return { testedCount: tested.length, aliasBlocked: true };
      },
    );

    await recordCheck(
      "PATH-02",
      "Reject insecure permissions, symlinks, non-regular files, and untrusted UID",
      async () => {
        const dataDir = makeTempDir();
        const locksDir = path.join(dataDir, "locks");
        fs.mkdirSync(locksDir, { mode: 0o700 });

        // 1. Pre-existing file with insecure mode 0644 -> rejected
        const badPermWorld = "world-bad-perm";
        const badPermPath = resolveLockPaths(dataDir, badPermWorld).value.lockPath;
        fs.writeFileSync(badPermPath, "");
        fs.chmodSync(badPermPath, 0o644);
        const permRes = acquireWorldLock({ dataDir, worldId: badPermWorld });
        assert.equal(permRes.ok, false);
        assert.equal(permRes.code, "INSECURE_PERMISSIONS");

        // 2. Pre-existing directory with insecure mode 0755 -> rejected
        const badDirRoot = makeTempDir();
        fs.chmodSync(badDirRoot, 0o755);
        const dirPermRes = acquireWorldLock({ dataDir: badDirRoot, worldId: "world-bad-dir" });
        assert.equal(dirPermRes.ok, false);
        assert.equal(dirPermRes.code, "INSECURE_DIRECTORY");

        // 3. Symlink at lockPath -> rejected (both JS lstat & native O_NOFOLLOW!)
        const symWorld = "world-symlink-file";
        const symLockPath = resolveLockPaths(dataDir, symWorld).value.lockPath;
        const realTarget = path.join(dataDir, "real-target.txt");
        fs.writeFileSync(realTarget, "", { mode: 0o600 });
        fs.symlinkSync(realTarget, symLockPath);
        const symRes = acquireWorldLock({ dataDir, worldId: symWorld });
        assert.equal(symRes.ok, false);
        assert.equal(symRes.code, "SYMLINK_REJECTED");
        // Also verify native O_NOFOLLOW directly (bypassing JS check!)
        const nativeSymRes = addon.acquire(symLockPath);
        assert.equal(nativeSymRes.ok, false);
        assert.equal(nativeSymRes.code, "SYMLINK_REJECTED");
        assert.equal(nativeSymRes.errnoName, "ELOOP");

        // 4. Symlink at dataDir -> rejected
        const symDataDir = path.join(makeTempDir(), "data-link");
        fs.symlinkSync(dataDir, symDataDir);
        const symDirRes = acquireWorldLock({ dataDir: symDataDir, worldId: "world-sym-dir" });
        assert.equal(symDirRes.ok, false);
        assert.equal(symDirRes.code, "SYMLINK_REJECTED");

        // 5. Non-regular file (directory at lockPath) -> rejected
        const dirAsLockWorld = "world-dir-as-lock";
        const dirAsLockPath = resolveLockPaths(dataDir, dirAsLockWorld).value.lockPath;
        fs.mkdirSync(dirAsLockPath, { mode: 0o700 });
        const dirAsLockRes = acquireWorldLock({ dataDir, worldId: dirAsLockWorld });
        assert.equal(dirAsLockRes.ok, false);
        assert.equal(dirAsLockRes.code, "NOT_REGULAR_FILE");

        // 6. Untrusted owner UID check (simulated expectedUid mismatch without sudo/chown)
        const uidWorld = "world-untrusted-uid";
        const otherUid = process.geteuid() === 0 ? 65534 : 0;
        const uidRes = acquireWorldLock({
          dataDir,
          worldId: uidWorld,
          expectedUidOverride: otherUid,
        });
        assert.equal(uidRes.ok, false);
        assert.equal(uidRes.code, "UNTRUSTED_OWNER");

        return {
          insecureFileRejected: permRes.code,
          insecureDirRejected: dirPermRes.code,
          symlinkNativeErrno: nativeSymRes.errnoName,
          nonRegularRejected: dirAsLockRes.code,
          untrustedOwnerSimulated: uidRes.code,
          note: "Live cross-UID chown not possible without sudo; C fstat(fd).st_uid != expected_uid branch verified via debugAcquireWithExpectedUid",
        };
      },
    );

    // -------------------------------------------------------------------------
    // Group C: Real filesystem & drvfs / 9p verification
    // -------------------------------------------------------------------------
    await recordCheck(
      "FS-01",
      "Real ext4 check, live 9p rejection, drvfs/mountinfo fixtures & fail-closed",
      async () => {
        const io = createNodeStorageIo();

        const repoFs = detectLinuxFilesystemType(repoRoot);
        assert.equal(repoFs.ok, true);
        assert.equal(repoFs.value.fsType, "ext4");
        assert.equal(validateFilesystemSupport(io, repoRoot).ok, true);

        const tmpFs = detectLinuxFilesystemType(os.tmpdir());
        assert.equal(tmpFs.ok, true);
        assert.equal(tmpFs.value.fsType, "ext4");
        assert.equal(validateFilesystemSupport(io, os.tmpdir()).ok, true);

        // Live read-only check on /usr/lib/wsl/drivers if mounted as 9p (NEVER writes there!)
        let live9pChecked = false;
        let live9pInfo = null;
        if (fs.existsSync("/usr/lib/wsl/drivers")) {
          const wslDriversFs = detectLinuxFilesystemType("/usr/lib/wsl/drivers");
          if (wslDriversFs.ok && isUnsupportedFilesystemType(wslDriversFs.value.fsType)) {
            live9pChecked = true;
            live9pInfo = wslDriversFs.value;
            const rej = acquireWorldLock({
              dataDir: "/usr/lib/wsl/drivers/voxelmind-readonly-probe",
              worldId: "world-9p-live",
            });
            assert.equal(rej.ok, false);
            assert.equal(rej.code, "UNSUPPORTED_FILESYSTEM");
          }
        }

        // Fixture tests for drvfs, 9p, v9fs, fuse.drvfs, drvfs2 & Windows /mnt/c mount
        const fixtureMountInfo = [
          "10 1 8:48 / / rw,relatime - ext4 /dev/sdd rw",
          "20 10 0:40 / /mnt/c rw,noatime - drvfs C:\\ rw",
          "21 10 0:41 / /mnt/d rw,noatime - 9p D:\\ rw",
          "22 10 0:42 / /data/win-share rw,noatime - drvfs \\\\server\\share rw",
        ].join("\n");

        assert.equal(parseMountInfoForPath(fixtureMountInfo, "/mnt/c/Users/test")?.fsType, "drvfs");
        assert.equal(parseMountInfoForPath(fixtureMountInfo, "/mnt/d/work")?.fsType, "9p");
        assert.equal(
          parseMountInfoForPath(fixtureMountInfo, "/data/win-share/voxelmind")?.fsType,
          "drvfs",
        );

        for (const fsType of ["drvfs", "9p", "v9fs", "fuse.drvfs", "drvfs2"]) {
          assert.equal(isUnsupportedFilesystemType(fsType), true);
          const probeDir = path.join(makeTempDir(), `should-not-exist-${fsType}`);
          const rej = acquireWorldLock({
            dataDir: probeDir,
            worldId: `world-${fsType}`,
            detectFilesystemType: () => ok({ fsType, mountPoint: "/mnt/c" }),
          });
          assert.equal(rej.ok, false);
          assert.equal(rej.code, "UNSUPPORTED_FILESYSTEM");
          assert.equal(
            fs.existsSync(probeDir),
            false,
            "Must reject BEFORE creating any directory/lock",
          );
        }

        // Path string alone MUST NOT decide FS type:
        // 1) A path named "<tmp>/mnt/c/actually-ext4" on real ext4 MUST succeed
        const fakeMntPath = path.join(makeTempDir(), "mnt", "c", "actually-ext4");
        fs.mkdirSync(path.dirname(fakeMntPath), { recursive: true, mode: 0o700 });
        const ext4NamedMnt = acquireWorldLock({
          dataDir: fakeMntPath,
          worldId: "world-ext4-mntname",
        });
        assert.equal(ext4NamedMnt.ok, true);
        assert.equal(ext4NamedMnt.handle.filesystem.fsType, "ext4");
        ext4NamedMnt.handle.release();

        // 2) Filesystem detection failure -> fail-closed (no lock/dir created)
        const failClosedDir = path.join(makeTempDir(), "fail-closed");
        const failClosed = acquireWorldLock({
          dataDir: failClosedDir,
          worldId: "world-fs-unknown",
          detectFilesystemType: () => errFrom("JOURNAL_ERROR", "Simulated mountinfo failure"),
        });
        assert.equal(failClosed.ok, false);
        assert.equal(failClosed.code, "FILESYSTEM_CHECK_FAILED");
        assert.equal(fs.existsSync(failClosedDir), false);

        return {
          repoFs: repoFs.value,
          tmpFs: tmpFs.value,
          live9pChecked,
          live9pInfo,
          fixturesRejected: ["drvfs", "9p", "v9fs", "fuse.drvfs", "drvfs2"],
          pathStringNotTrusted: true,
          failClosedVerified: true,
        };
      },
    );

    // -------------------------------------------------------------------------
    // Group D: ADR-0007 9 Failure Scenarios
    // -------------------------------------------------------------------------
    await recordCheck(
      "ADR0007-01",
      "Scenario 01: Service SIGKILL -> immediate kernel unlock without deleting stale file",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s01-sigkill";

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        const acqA = await waitForMessage(workerA, (m) => m.type === "ACQUIRED");
        assert.equal(acqA.selfFdMatches, 1);

        // Service B fails while A is alive
        const tryB1 = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
        assert.equal(tryB1.ok, false);
        assert.equal(tryB1.code, "LOCK_CONTENDED");
        assert.equal(tryB1.errnoName, "EWOULDBLOCK");

        // Parent sends SIGKILL to Service A
        const killStart = performance.now();
        workerA.kill("SIGKILL");
        const exitA = await waitForExit(workerA);
        assert.equal(exitA.signal, "SIGKILL");

        // Verify lock file still exists on disk (NO stale file removal!)
        assert.equal(fs.existsSync(acqA.lockPath), true);

        // Service B immediately acquires without deleting the file
        const tryB2 = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
        const reacquireTotalMs = Number((performance.now() - killStart).toFixed(2));
        assert.equal(tryB2.ok, true);
        assert.equal(
          tryB2.inode.ino,
          acqA.inode.ino,
          "Reused existing lock file inode after SIGKILL",
        );

        return {
          serviceAPid: acqA.pid,
          exitSignal: exitA.signal,
          staleFilePreserved: true,
          sameInodeReused: true,
          workerBFlockElapsedMs: tryB2.elapsedMs,
          killToReacquireTotalMs: reacquireTotalMs,
        };
      },
    );

    await recordCheck(
      "ADR0007-02",
      "Scenario 02: Lock helper crash (structurally eliminated - direct service FD proof)",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s02-no-helper";

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        const acqA = await waitForMessage(workerA, (m) => m.type === "ACQUIRED");

        // Verify from outside via /proc/<pidA>/fd and /proc/<pidA>/task/<pidA>/children
        const externalFdAudit = inspectProcessFdsForInode(acqA.pid, acqA.inode.dev, acqA.inode.ino);
        assert.equal(externalFdAudit.matching.length, 1);

        let childPids = [];
        const childrenFile = `/proc/${acqA.pid}/task/${acqA.pid}/children`;
        if (fs.existsSync(childrenFile)) {
          const raw = fs.readFileSync(childrenFile, "utf8").trim();
          childPids = raw.length > 0 ? raw.split(/\s+/) : [];
        }
        assert.equal(childPids.length, 0, "Service must have ZERO lock helper child processes");

        workerA.send({ cmd: "RELEASE" });
        await waitForExit(workerA);

        return {
          status: "NOT_APPLICABLE",
          structurallyEliminated: true,
          servicePid: acqA.pid,
          lockFdDirectlyInServiceProc: externalFdAudit.matching.length === 1,
          helperChildProcessCount: childPids.length,
          note: "Helper crash cannot occur because no helper process exists; direct service FD ownership empirically confirmed via /proc/<pid>/fd",
        };
      },
    );

    await recordCheck(
      "ADR0007-03",
      "Scenario 03: Normal child process exit/SIGKILL does not inherit or release service lock",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s03-child-exit";

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        await waitForMessage(workerA, (m) => m.type === "ACQUIRED");

        // Spawn normal grandchild from Worker A, verify 0 inherited lock FDs, then SIGKILL grandchild
        workerA.send({ cmd: "SPAWN_CHILD_AND_KILL", killSignal: "SIGKILL" });
        const childRes = await waitForMessage(workerA, (m) => m.type === "CHILD_KILLED_RESULT");
        assert.equal(
          childRes.childInheritedLockFds,
          0,
          "O_CLOEXEC must prevent child FD inheritance",
        );
        assert.equal(childRes.childExit.signal, "SIGKILL");
        assert.equal(childRes.parentStillHeld, true);

        // Service B must still fail to acquire
        const tryB = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
        assert.equal(tryB.ok, false);
        assert.equal(tryB.code, "LOCK_CONTENDED");

        workerA.send({ cmd: "RELEASE" });
        await waitForExit(workerA);

        return {
          grandchildPid: childRes.childPid,
          childInheritedLockFds: childRes.childInheritedLockFds,
          parentStillHeldAfterChildSigkill: childRes.parentStillHeld,
          serviceBBlocked: true,
        };
      },
    );

    await recordCheck(
      "ADR0007-04",
      "Scenario 04: Control IPC disconnect does not drop direct in-process lock",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s04-ipc-disconnect";
        const markerPath = path.join(dataDir, "ipc-disconnected.json");

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        await waitForMessage(workerA, (m) => m.type === "ACQUIRED");

        workerA.send({ cmd: "STAY_ALIVE_AFTER_DISCONNECT", maxMs: 5000, markerPath });
        await waitForMessage(workerA, (m) => m.type === "READY_FOR_DISCONNECT");

        // Disconnect control IPC channel while Worker A stays alive
        workerA.disconnect();

        // Wait deterministically for marker file confirming disconnect event fired inside Worker A
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(markerPath) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(fs.existsSync(markerPath), true, "Worker A observed IPC disconnect");

        // While Worker A is alive with disconnected IPC, Service B MUST still be blocked
        const tryBWhileAlive = JSON.parse(
          runWorkerSync({ action: "try-once", dataDir, worldId }).stdout,
        );
        assert.equal(tryBWhileAlive.ok, false);
        assert.equal(tryBWhileAlive.code, "LOCK_CONTENDED");

        // Terminate Worker A -> Service B acquires immediately
        workerA.kill("SIGTERM");
        await waitForExit(workerA);
        const tryBAfterExit = JSON.parse(
          runWorkerSync({ action: "try-once", dataDir, worldId }).stdout,
        );
        assert.equal(tryBAfterExit.ok, true);

        return {
          blockedWhileAliveWithoutIpc: true,
          acquiredAfterTerminate: true,
        };
      },
    );

    await recordCheck(
      "ADR0007-05",
      "Scenario 05: Lock ownership loss (explicit & injected FD loss/reuse) -> assertHeld fails & FileJournal enters STORE_UNCERTAIN",
      async () => {
        // 05a: Explicit forced release while FileJournal is open
        {
          const dataDir = makeTempDir();
          const worldId = "world-s05a-explicit";
          const lockRes = acquireWorldLock({ dataDir, worldId });
          assert.equal(lockRes.ok, true);
          const lock = lockRes.handle;

          const journal = new FileJournal({
            dataDir,
            canonicalWorldId: worldId,
            ownership: lock.toWorldOwnershipLease(),
          });
          assert.equal((await journal.open()).ok, true);
          lock.attachJournal(journal);

          // Guard prevents accidental premature release while journal is attached
          const guardedRelease = lock.release();
          assert.equal(guardedRelease.ok, false);
          assert.equal(lock.isHeld(), true);

          // Register 1 task succeeds while held
          const reg = await journal.register(
            {
              kind: "BUILD",
              request: {
                goal: "s05a",
                worldId,
                region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
              },
            },
            "op-1",
            "req-s05a",
          );
          assert.equal(reg.ok, true);

          // Simulate forced lock release underneath open journal
          assert.equal(lock.release({ force: true }).ok, true);
          assert.equal(lock.assertHeld().ok, false);

          // Subsequent FileJournal write MUST fail and transition journal to STORE_UNCERTAIN!
          const writeAfterLoss = await journal.append(reg.value.taskId, reg.value.revision, {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: "ev-after-loss",
            at: new Date().toISOString(),
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
          });
          assert.equal(writeAfterLoss.ok, false);
          assert.equal(writeAfterLoss.error.code, "JOURNAL_ERROR");
          assert.equal(journal.getHealth().status, "STORE_UNCERTAIN");

          await journal.close();
        }

        // 05b: Unexpected kernel FD loss + FD number reuse detection
        {
          const dataDir = makeTempDir();
          const worldId = "world-s05b-fd-loss";
          const lockRes = acquireWorldLock({ dataDir, worldId });
          assert.equal(lockRes.ok, true);
          const lock = lockRes.handle;

          const journal = new FileJournal({
            dataDir,
            canonicalWorldId: worldId,
            ownership: lock.toWorldOwnershipLease(),
          });
          assert.equal((await journal.open()).ok, true);
          const reg = await journal.register(
            {
              kind: "BUILD",
              request: {
                goal: "s05b",
                worldId,
                region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
              },
            },
            "op-1",
            "req-s05b",
          );
          assert.equal(reg.ok, true);

          // Inject unexpected kernel FD closure & open another file to test FD-number reuse detection!
          const injected = lock.debugInjectFdLoss();
          assert.equal(injected.ok, true);
          const unrelatedPath = path.join(dataDir, "unrelated-reuse.txt");
          const unrelatedFd = fs.openSync(unrelatedPath, "w+", 0o600);
          try {
            const check = lock.assertHeld();
            assert.equal(check.ok, false);
            assert.equal(lock.getState(), "LOST");

            // Subsequent FileJournal write MUST be blocked & enter STORE_UNCERTAIN
            const app = await journal.append(reg.value.taskId, reg.value.revision, {
              schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
              eventId: "ev-after-fd-loss",
              at: new Date().toISOString(),
              kind: "TASK",
              payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
            });
            assert.equal(app.ok, false);
            assert.equal(journal.getHealth().status, "STORE_UNCERTAIN");

            // Verify unrelated file FD was NOT closed by lock verification or release
            lock.release({ force: true });
            fs.writeSync(unrelatedFd, "intact");
            assert.equal(fs.fstatSync(unrelatedFd).size, 6);
          } finally {
            fs.closeSync(unrelatedFd);
            await journal.close();
          }
        }

        return {
          explicitLossBlocksWriteAndEntersStoreUncertain: true,
          injectedFdLossAndReuseDetected: true,
          unrelatedFdProtected: true,
          serviceShutdownWiringNote: "Service-level safe shutdown on STORE_UNCERTAIN is 04-B scope",
        };
      },
    );

    await recordCheck(
      "ADR0007-06",
      `Scenario 06 & Contention Stress: ${raceRounds} rounds of concurrent dual-service startup race`,
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s06-race";
        let totalWinners = 0;
        let totalLosers = 0;
        let winner0Count = 0;
        let winner1Count = 0;
        let loserJournalOpens = 0;
        let duplicateOwnerships = 0;

        const raceStart = performance.now();
        for (let round = 0; round < raceRounds; round += 1) {
          const openJournal = round < 10; // Verify real FileJournal open on first 10 rounds + pure flock on all rounds
          const roundWorldId = openJournal ? `${worldId}-j-${round}` : worldId;
          const w0 = forkWorker({
            action: "race",
            dataDir,
            worldId: roundWorldId,
            workerIndex: 0,
            openJournal,
          });
          const w1 = forkWorker({
            action: "race",
            dataDir,
            worldId: roundWorldId,
            workerIndex: 1,
            openJournal,
          });

          await Promise.all([
            waitForMessage(w0, (m) => m.type === "READY"),
            waitForMessage(w1, (m) => m.type === "READY"),
          ]);

          // Synchronized barrier release
          w0.send({ cmd: "GO" });
          w1.send({ cmd: "GO" });

          const [o0, o1] = await Promise.all([
            waitForMessage(w0, (m) => m.type === "OUTCOME"),
            waitForMessage(w1, (m) => m.type === "OUTCOME"),
          ]);

          const outcomes = [o0, o1];
          const winners = outcomes.filter((o) => o.won);
          const losers = outcomes.filter((o) => !o.won);

          if (winners.length !== 1 || losers.length !== 1) {
            duplicateOwnerships += 1;
          }
          assert.equal(
            winners.length,
            1,
            `Round ${round}: expected 1 winner, got ${winners.length}`,
          );
          assert.equal(losers.length, 1, `Round ${round}: expected 1 loser, got ${losers.length}`);
          assert.equal(losers[0].code, "LOCK_CONTENDED");
          assert.equal(losers[0].errnoName, "EWOULDBLOCK");
          assert.equal(losers[0].journalOpened, 0);
          loserJournalOpens += losers[0].journalOpened;

          totalWinners += winners.length;
          totalLosers += losers.length;
          if (winners[0].workerIndex === 0) {
            winner0Count += 1;
          } else {
            winner1Count += 1;
          }

          const winnerChild = winners[0].workerIndex === 0 ? w0 : w1;
          winnerChild.send({ cmd: "FINISH" });
          await Promise.all([waitForExit(w0), waitForExit(w1)]);
        }
        const totalElapsedMs = Number((performance.now() - raceStart).toFixed(2));

        assert.equal(duplicateOwnerships, 0);
        assert.equal(loserJournalOpens, 0);

        return {
          rounds: raceRounds,
          journalVerifiedRounds: Math.min(10, raceRounds),
          totalWinners,
          totalLosers,
          winner0Count,
          winner1Count,
          duplicateOwnerships,
          loserJournalOpens,
          totalElapsedMs,
          avgRoundMs: Number((totalElapsedMs / raceRounds).toFixed(2)),
        };
      },
    );

    await recordCheck(
      "ADR0007-07",
      "Scenario 07: Immediate SIGKILL right after acquire -> next service reacquires without deleting file",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s07-immediate-die";

        const procA = runWorkerSync({ action: "acquire-and-die", dataDir, worldId });
        assert.equal(procA.signal, "SIGKILL");
        const infoA = JSON.parse(procA.stdout.trim());
        assert.equal(fs.existsSync(infoA.lockPath), true);

        const procB = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
        assert.equal(procB.ok, true);
        assert.equal(procB.inode.ino, infoA.inode.ino);

        return {
          serviceASignal: procA.signal,
          lockFilePreserved: true,
          reacquiredSameInode: true,
        };
      },
    );

    await recordCheck(
      "ADR0007-08",
      "Scenario 08: Block FileJournal open without valid OS ownership (released/wrong world) & record FileJournal boundary findings",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s08-auth";
        const otherWorldId = "world-s08-other";

        // 1. Released OS lock lease -> FileJournal.open() rejected
        const lock1 = acquireWorldLock({ dataDir, worldId });
        assert.equal(lock1.ok, true);
        const lease1 = lock1.handle.toWorldOwnershipLease();
        lock1.handle.release();

        const jReleased = new FileJournal({
          dataDir,
          canonicalWorldId: worldId,
          ownership: lease1,
        });
        const openReleased = await jReleased.open();
        assert.equal(openReleased.ok, false);
        assert.equal(openReleased.error.code, "JOURNAL_ERROR");

        // 2. Wrong world's held OS lock lease -> FileJournal.open() rejected (FORBIDDEN)
        const lockOther = acquireWorldLock({ dataDir, worldId: otherWorldId });
        assert.equal(lockOther.ok, true);
        const jWrongWorld = new FileJournal({
          dataDir,
          canonicalWorldId: worldId,
          ownership: lockOther.handle.toWorldOwnershipLease(),
        });
        const openWrong = await jWrongWorld.open();
        assert.equal(openWrong.ok, false);
        assert.equal(openWrong.error.code, "FORBIDDEN");
        lockOther.handle.release();

        // 3. Audit current FileJournal product boundary gap (for 04-B hardening):
        // FileJournal currently accepts ISOLATED_TEST_LEASE (and plain JS objects) without
        // an unforgeable runtime brand or production-mode guard.
        const testLeaseRes = createIsolatedTestLease(worldId);
        assert.equal(testLeaseRes.ok, true);
        assert.equal(testLeaseRes.value.kind, "ISOLATED_TEST_LEASE");
        assert.equal(lease1.kind, "OS_WORLD_LOCK");

        return {
          releasedLeaseRejected: openReleased.error.code,
          wrongWorldLeaseRejected: openWrong.error.code,
          leaseKindsDistinct: true,
          boundaryGapRecordedFor04B:
            "FileJournal.openInternal() currently checks canonicalWorldId/worldKey/assertHeld() but does not yet enforce kind === 'OS_WORLD_LOCK' or unforgeable runtime brand in production mode",
        };
      },
    );

    await recordCheck(
      "ADR0007-09",
      "Scenario 09: New service startup fails while existing service is alive and writing journal",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-s09-live-owner";

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        await waitForMessage(workerA, (m) => m.type === "ACQUIRED");

        workerA.send({ cmd: "OPEN_JOURNAL_AND_REGISTER", requestId: "req-s09" });
        const regA = await waitForMessage(workerA, (m) => m.type === "JOURNAL_REGISTERED");
        assert.equal(regA.health.status, "READY");

        // Service B tries to start while Service A is live and owns the journal
        const tryB = JSON.parse(
          runWorkerSync({ action: "try-once", dataDir, worldId, openJournal: true }).stdout,
        );
        assert.equal(tryB.ok, false);
        assert.equal(tryB.code, "LOCK_CONTENDED");
        assert.equal(tryB.journalOpened, false);

        // Service A continues writing cleanly with zero disruption
        workerA.send({
          cmd: "JOURNAL_APPEND_PHASE",
          taskId: regA.taskId,
          expectedRevision: regA.revision,
          fromPhase: "CREATED",
          toPhase: "OBSERVING",
          eventId: "ev-s09-after-b-failed",
        });
        const appA = await waitForMessage(workerA, (m) => m.type === "JOURNAL_APPENDED");
        assert.equal(appA.ok, true);
        assert.equal(appA.health.status, "READY");
        assert.equal(appA.health.commitSeq, 2);

        workerA.send({ cmd: "CLOSE_JOURNAL_AND_RELEASE" });
        await waitForExit(workerA);

        return {
          serviceBBlocked: true,
          serviceBJournalOpened: tryB.journalOpened,
          serviceAJournalStillReady: appA.health.status === "READY",
          finalCommitSeq: appA.health.commitSeq,
        };
      },
    );

    // -------------------------------------------------------------------------
    // Group E: Additional required tests (Multi-world, normal exit, CPU/IPC delay, inode replacement)
    // -------------------------------------------------------------------------
    await recordCheck("EXTRA-01", "Independent multi-world locks (World A & World B)", async () => {
      const dataDir = makeTempDir();
      const wA1 = forkWorker({ action: "hold", dataDir, worldId: "world-alpha" });
      const wB1 = forkWorker({ action: "hold", dataDir, worldId: "world-beta" });
      await Promise.all([
        waitForMessage(wA1, (m) => m.type === "ACQUIRED"),
        waitForMessage(wB1, (m) => m.type === "ACQUIRED"),
      ]);

      // Duplicate on A fails, duplicate on B fails
      const dupA = JSON.parse(
        runWorkerSync({ action: "try-once", dataDir, worldId: "world-alpha" }).stdout,
      );
      const dupB = JSON.parse(
        runWorkerSync({ action: "try-once", dataDir, worldId: "world-beta" }).stdout,
      );
      assert.equal(dupA.ok, false);
      assert.equal(dupA.code, "LOCK_CONTENDED");
      assert.equal(dupB.ok, false);
      assert.equal(dupB.code, "LOCK_CONTENDED");

      // Release World A -> World A can be acquired, World B remains locked!
      wA1.send({ cmd: "RELEASE" });
      await waitForExit(wA1);

      const reA = JSON.parse(
        runWorkerSync({ action: "try-once", dataDir, worldId: "world-alpha" }).stdout,
      );
      const stillBlockedB = JSON.parse(
        runWorkerSync({ action: "try-once", dataDir, worldId: "world-beta" }).stdout,
      );
      assert.equal(reA.ok, true);
      assert.equal(stillBlockedB.ok, false);
      assert.equal(stillBlockedB.code, "LOCK_CONTENDED");

      wB1.send({ cmd: "RELEASE" });
      await waitForExit(wB1);

      return { simultaneousDifferentWorlds: true, independentRelease: true };
    });

    await recordCheck(
      "EXTRA-02",
      "Normal process exit auto-releases kernel lock & CPU/event-loop stall does not allow lock theft",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-delay-and-exit";

        const workerA = forkWorker({ action: "hold", dataDir, worldId });
        await waitForMessage(workerA, (m) => m.type === "ACQUIRED");

        // Trigger 180ms synchronous CPU block inside Worker A (event loop completely stalled!)
        workerA.send({ cmd: "CPU_BUSY", durationMs: 180 });
        await waitForMessage(workerA, (m) => m.type === "CPU_BUSY_STARTED");

        // Repeatedly contend from Worker B during the stall -> MUST NEVER steal the lock!
        let blockedDuringStall = 0;
        for (let i = 0; i < 3; i += 1) {
          const res = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
          assert.equal(res.ok, false);
          assert.equal(res.code, "LOCK_CONTENDED");
          blockedDuringStall += 1;
        }

        const busyDone = await waitForMessage(workerA, (m) => m.type === "CPU_BUSY_DONE");
        assert.equal(busyDone.stillHeld, true);

        // Normal exit without calling release() -> kernel auto-releases lock
        workerA.send({ cmd: "EXIT_CLEAN" });
        const exitRes = await waitForExit(workerA);
        assert.equal(exitRes.code, 0);

        const afterCleanExit = JSON.parse(
          runWorkerSync({ action: "try-once", dataDir, worldId }).stdout,
        );
        assert.equal(afterCleanExit.ok, true);

        return {
          blockedDuringStall,
          stillHeldAfterCpuStall: busyDone.stillHeld,
          reacquiredAfterCleanExit: true,
        };
      },
    );

    await recordCheck(
      "EXTRA-03",
      "External lock-file inode replacement detection & kernel flock limitation proof",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-inode-replace";

        const lockA = acquireWorldLock({ dataDir, worldId });
        assert.equal(lockA.ok, true);
        const oldIno = lockA.handle.inode.ino;
        const lockPath = lockA.handle.lockPath;

        // External actor unlinks lockPath and replaces it with a brand new file (new inode)
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, "", { mode: 0o600 });
        const newIno = String(fs.lstatSync(lockPath).ino);
        assert.notEqual(newIno, oldIno);

        // Path-aware assertHeld detects the replacement immediately!
        const pathAwareCheck = lockA.handle.assertHeld({ verifyPathInode: true });
        assert.equal(pathAwareCheck.ok, false);
        assert.match(pathAwareCheck.error.message, /PATH_INODE_REPLACED/);

        // Demonstrate inherent kernel flock limitation: a new process CAN lock the replaced inode!
        const procB = JSON.parse(runWorkerSync({ action: "try-once", dataDir, worldId }).stdout);
        assert.equal(procB.ok, true);
        assert.equal(procB.inode.ino, newIno);

        lockA.handle.release();

        return {
          oldIno,
          newIno,
          pathAwareCheckDetectedReplacement: true,
          kernelLimitationConfirmed:
            "External unlink+recreate produces a new inode that a second process can flock; never unlinking lock files + 0700 dir permissions are mandatory",
        };
      },
    );

    // -------------------------------------------------------------------------
    // Group F: Full FileJournal integration & cross-process SIGKILL restart + quarantine
    // -------------------------------------------------------------------------
    await recordCheck(
      "JOURNAL-01",
      "End-to-end OS lock -> WorldOwnershipLease -> FileJournal open/write/close -> unlock",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-journal-wiring";

        const lockRes = acquireWorldLock({ dataDir, worldId });
        assert.equal(lockRes.ok, true);
        const lock = lockRes.handle;

        const journal = new FileJournal({
          dataDir,
          canonicalWorldId: worldId,
          ownership: lock.toWorldOwnershipLease(),
        });
        const opened = await journal.open();
        assert.equal(opened.ok, true);
        lock.attachJournal(journal);

        const reg = await journal.register(
          {
            kind: "BUILD",
            request: {
              goal: "Build small stone house",
              worldId,
              region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
            },
          },
          "operator-1",
          "req-wiring-1",
        );
        assert.equal(reg.ok, true);

        const app = await journal.append(reg.value.taskId, reg.value.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-wiring-1",
          at: new Date().toISOString(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
        });
        assert.equal(app.ok, true);

        // Premature lock release while journal is open is blocked by attachJournal guard
        assert.equal(lock.release().ok, false);

        // Close journal first, then release OS lock
        assert.equal((await journal.close()).ok, true);
        lock.detachJournal(journal);
        assert.equal(lock.release().ok, true);
        assert.equal(lock.isHeld(), false);

        return {
          leaseKind: "OS_WORLD_LOCK",
          commitSeq: 2,
          prematureReleaseBlocked: true,
          cleanShutdownOrderVerified: true,
        };
      },
    );

    await recordCheck(
      "RESTART-01",
      "Cross-process SIGKILL -> OS lock reacquire -> recoverWorldOnRestart (INTERRUPTED, 0 auto-reexec, quarantine preserved)",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-restart-sigkill";

        // 1. Service A acquires OS lock, opens FileJournal, persists unfinished WRITE_INTENT
        const workerA = forkWorker({
          action: "journal-crash-setup",
          dataDir,
          worldId,
          mode: "MISSING_RESULT",
          requestId: "req-restart-1",
        });
        const setupA = await waitForMessage(workerA, (m) => m.type === "READY_TO_KILL");

        // 2. SIGKILL Service A
        workerA.kill("SIGKILL");
        const exitA = await waitForExit(workerA);
        assert.equal(exitA.signal, "SIGKILL");

        // 3. Service B acquires OS lock, reopens FileJournal, runs recoverWorldOnRestart
        const recB = JSON.parse(
          runWorkerSync({
            action: "journal-recover",
            dataDir,
            worldId,
            expectedTaskId: setupA.taskId,
          }).stdout,
        );
        assert.equal(recB.ok, true);
        assert.deepEqual(recB.recovery.interruptedTaskIds, [setupA.taskId]);
        assert.deepEqual(recB.recovery.remainingUnfinishedTaskIds, []);
        assert.equal(recB.recovery.worldQuarantined, true);
        assert.deepEqual(recB.recovery.quarantinedWrites, [
          { taskId: setupA.taskId, operationId: setupA.operationId },
        ]);
        assert.equal(recB.autoReexecDelta, 0, "Zero auto re-execution allowed");
        assert.equal(recB.autoIntentDelta, 0, "Zero auto WRITE_INTENT reissue allowed");
        assert.equal(recB.lastEvent.payload.toPhase, "INTERRUPTED");
        assert.equal(recB.newRegAttempt.ok, false);
        assert.equal(recB.newRegAttempt.error.code, "WORLD_QUARANTINED");

        return {
          taskId: setupA.taskId,
          operationId: setupA.operationId,
          interruptedTaskIds: recB.recovery.interruptedTaskIds,
          autoReexecDelta: recB.autoReexecDelta,
          autoIntentDelta: recB.autoIntentDelta,
          quarantinePreserved: recB.recovery.worldQuarantined,
          newTaskBlockedCode: recB.newRegAttempt.error.code,
        };
      },
    );

    await recordCheck(
      "RESTART-02",
      "UNKNOWN write quarantine persists even after clean task termination, clean OS lock release, and new service acquisition",
      async () => {
        const dataDir = makeTempDir();
        const worldId = "world-restart-unknown-clean-release";

        // 1. Service A records WRITE_RESULT(UNKNOWN) + PARTIAL terminal phase, closes journal, cleanly releases OS lock!
        const workerA = forkWorker({
          action: "journal-crash-setup",
          dataDir,
          worldId,
          mode: "UNKNOWN_PARTIAL",
          requestId: "req-unknown-clean-1",
          cleanRelease: true,
        });
        const setupA = await waitForMessage(workerA, (m) => m.type === "CLEAN_RELEASE_DONE");
        await waitForExit(workerA);

        // 2. Service B acquires fresh OS lock, reopens FileJournal, runs recoverWorldOnRestart
        const recB = JSON.parse(
          runWorkerSync({
            action: "journal-recover",
            dataDir,
            worldId,
            expectedTaskId: setupA.taskId,
          }).stdout,
        );
        assert.equal(recB.ok, true);
        // Task was already terminal (PARTIAL), so 0 interrupted tasks, 0 unfinished tasks
        assert.deepEqual(recB.recovery.interruptedTaskIds, []);
        assert.deepEqual(recB.recovery.remainingUnfinishedTaskIds, []);
        // Yet durable world quarantine MUST STILL be active!
        assert.equal(recB.recovery.worldQuarantined, true);
        assert.deepEqual(recB.recovery.quarantinedWrites, [
          { taskId: setupA.taskId, operationId: setupA.operationId },
        ]);
        assert.equal(recB.newRegAttempt.ok, false);
        assert.equal(recB.newRegAttempt.error.code, "WORLD_QUARANTINED");

        return {
          osLockCleanlyReleasedAndReacquired: true,
          taskAlreadyTerminalPartial: true,
          quarantineStillActive: recB.recovery.worldQuarantined,
          newTaskBlockedCode: recB.newRegAttempt.error.code,
        };
      },
    );
  } finally {
    // Cleanup any remaining child processes and wait for full OS reap before auditing FDs
    const lingering = [...spawnedChildren];
    for (const child of lingering) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child
      }
    }
    await Promise.all(lingering.map((child) => waitForExit(child, 3000).catch(() => undefined)));
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  const finalFds = snapshotOpenFds();
  const finalFdCount = finalFds.length;
  const addedFds = finalFds.filter((f) => !initialFdKeys.has(`${f.fd}->${f.target}`));
  const leakedPocFds = finalFds.filter(
    (f) =>
      f.target.includes("voxelmind-world-lock-poc-") ||
      f.target.endsWith(".lock") ||
      f.target.endsWith(".journal"),
  );
  const remainingChildren = spawnedChildren.size;
  const remainingHandles = getActiveHandleCount();
  const failed = results.filter((r) => r.status === "FAIL");

  const summary = {
    overall:
      failed.length === 0 &&
      leakedPocFds.length === 0 &&
      remainingChildren === 0 &&
      remainingHandles === 0
        ? "PASS"
        : "FAIL",
    counts: {
      total: results.length,
      pass: results.filter((r) => r.status === "PASS").length,
      notApplicable: results.filter((r) => r.status === "NOT_APPLICABLE").length,
      partial: results.filter((r) => r.status === "PARTIAL").length,
      fail: failed.length,
    },
    resourceAudit: {
      initialFdCount,
      finalFdCount,
      fdDelta: finalFdCount - initialFdCount,
      addedFds,
      leakedPocFds,
      remainingChildren,
      remainingActiveHandles: remainingHandles,
    },
    build: buildSummary,
    results,
  };

  console.log("\n=== POC VERIFICATION SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));

  if (summary.overall !== "PASS") {
    process.exit(1);
  }
}

await main();
