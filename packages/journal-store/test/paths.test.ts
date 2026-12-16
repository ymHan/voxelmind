import fs from "node:fs";
import path from "node:path";
import {
  DIR_MODE,
  FILE_MODE,
  WORLD_KEY_PATTERN,
  computeWorldKey,
  isUnsupportedFilesystemType,
  parseMountInfoForPath,
  resolveDataDir,
  resolveStorePaths,
} from "@voxelmind/journal-store";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import { createTestClock, createTestTaskRequest } from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDir, createFaultInjectableIo, makeTempDataDir } from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      cleanupTempDir(dir);
    }
  }
});

describe("Storage paths, worldKey hashing, permissions, metadata, and filesystem verification", () => {
  it("resolves default dataDir following ADR-0006 priority order", () => {
    const r1 = resolveDataDir(
      { VOXELMIND_DATA_DIR: "/custom/data", XDG_DATA_HOME: "/xdg/data" },
      "/home/alice",
    );
    expect(r1).toEqual({ ok: true, value: "/custom/data" });

    const r2 = resolveDataDir({ XDG_DATA_HOME: "/xdg/data" }, "/home/alice");
    expect(r2).toEqual({ ok: true, value: "/xdg/data/voxelmind" });

    const r3 = resolveDataDir({}, "/home/alice");
    expect(r3).toEqual({ ok: true, value: "/home/alice/.local/share/voxelmind" });
  });

  it("produces deterministic filesystem-safe worldKey and isolates malicious/unicode/long worldIds", () => {
    expect(computeWorldKey("").ok).toBe(false);
    expect(computeWorldKey("   ").ok).toBe(false);
    expect(computeWorldKey(" padded ").ok).toBe(false);

    const trickyIds = [
      "../escape/world",
      "/etc/passwd",
      "world/with/slashes\\and\\backslashes",
      "한국어-세계-🌍-테스트",
      `very-long-world-${"a".repeat(500)}`,
    ];

    const dataDir = trackDir();
    const seenKeys = new Set<string>();
    for (const id of trickyIds) {
      const k1 = computeWorldKey(id);
      const k2 = computeWorldKey(id);
      expect(k1.ok).toBe(true);
      expect(k1).toEqual(k2);
      if (!k1.ok) continue;

      expect(WORLD_KEY_PATTERN.test(k1.value)).toBe(true);
      seenKeys.add(k1.value);

      const pathsRes = resolveStorePaths(dataDir, id);
      expect(pathsRes.ok).toBe(true);
      if (pathsRes.ok) {
        expect(pathsRes.value.worldDir).toBe(path.join(dataDir, "worlds", k1.value));
        expect(pathsRes.value.journalPath).toBe(
          path.join(dataDir, "worlds", k1.value, "world.journal"),
        );
        expect(pathsRes.value.worldDir.includes("..")).toBe(false);
      }
    }
    expect(seenKeys.size).toBe(trickyIds.length);
  });

  it("enforces 0700 directory and 0600 file permissions and rejects insecure permissions, symlinks, and non-files", async () => {
    const dataDir = trackDir();
    const worldId = "perm-world";
    const lease = createIsolatedTestLease(worldId);
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    const journal = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    const opened = await journal.open();
    expect(opened.ok).toBe(true);

    const pathsRes = resolveStorePaths(dataDir, worldId);
    expect(pathsRes.ok).toBe(true);
    if (!pathsRes.ok) return;

    expect(fs.statSync(pathsRes.value.dataDir).mode & 0o777).toBe(DIR_MODE);
    expect(fs.statSync(pathsRes.value.worldsDir).mode & 0o777).toBe(DIR_MODE);
    expect(fs.statSync(pathsRes.value.worldDir).mode & 0o777).toBe(DIR_MODE);
    expect(fs.statSync(pathsRes.value.storeMetaPath).mode & 0o777).toBe(FILE_MODE);
    expect(fs.statSync(pathsRes.value.worldMetaPath).mode & 0o777).toBe(FILE_MODE);
    expect(fs.statSync(pathsRes.value.journalPath).mode & 0o777).toBe(FILE_MODE);
    await journal.close();

    // 1. Insecure file permissions (0644) -> rejected
    fs.chmodSync(pathsRes.value.journalPath, 0o644);
    const badFilePerm = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    const badFileRes = await badFilePerm.open();
    expect(badFileRes.ok).toBe(false);
    if (!badFileRes.ok) {
      expect(badFileRes.error.code).toBe("JOURNAL_ERROR");
    }
    fs.chmodSync(pathsRes.value.journalPath, FILE_MODE);

    // 2. Insecure directory permissions (0755) -> rejected
    fs.chmodSync(pathsRes.value.worldDir, 0o755);
    const badDirPerm = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    const badDirRes = await badDirPerm.open();
    expect(badDirRes.ok).toBe(false);
    fs.chmodSync(pathsRes.value.worldDir, DIR_MODE);

    // 3. Symlink in storage path -> rejected
    const outsideTarget = trackDir();
    const symDataDir = path.join(trackDir(), "sym-link-data");
    fs.symlinkSync(outsideTarget, symDataDir);
    const symJournal = createIsolatedTestFileJournal({
      dataDir: symDataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    const symRes = await symJournal.open();
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) {
      expect(symRes.error.code).toBe("JOURNAL_ERROR");
    }

    // 4. Non-regular file (directory at world.journal) -> rejected
    const nonFileDir = trackDir();
    const nonFilePaths = resolveStorePaths(nonFileDir, worldId);
    expect(nonFilePaths.ok).toBe(true);
    if (!nonFilePaths.ok) return;
    fs.mkdirSync(nonFilePaths.value.worldDir, { recursive: true, mode: DIR_MODE });
    fs.chmodSync(nonFilePaths.value.worldsDir, DIR_MODE);
    fs.chmodSync(nonFilePaths.value.worldDir, DIR_MODE);
    fs.mkdirSync(nonFilePaths.value.journalPath, { mode: DIR_MODE });
    const nonFileJournal = createIsolatedTestFileJournal({
      dataDir: nonFileDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    const nonFileRes = await nonFileJournal.open();
    expect(nonFileRes.ok).toBe(false);
  });

  it("detects kernel filesystem type from mountinfo and rejects drvfs / 9p regardless of path prefix", async () => {
    const sampleMountInfo = [
      "29 1 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard",
      "65 29 0:46 / /custom/windows-mount rw,noatime - 9p drvfs rw,aname=drvfs",
      "66 29 0:47 / /mnt/c rw,noatime - drvfs C:\\ rw",
      "67 29 0:48 / /tmp rw,nosuid,nodev - tmpfs tmpfs rw",
    ].join("\n");

    expect(parseMountInfoForPath(sampleMountInfo, "/home/user/.local/share/voxelmind")).toEqual({
      fsType: "ext4",
      mountPoint: "/",
    });
    expect(parseMountInfoForPath(sampleMountInfo, "/custom/windows-mount/voxelmind")).toEqual({
      fsType: "9p",
      mountPoint: "/custom/windows-mount",
    });
    expect(parseMountInfoForPath(sampleMountInfo, "/mnt/c/Users/test")).toEqual({
      fsType: "drvfs",
      mountPoint: "/mnt/c",
    });
    expect(isUnsupportedFilesystemType("drvfs")).toBe(true);
    expect(isUnsupportedFilesystemType("9p")).toBe(true);
    expect(isUnsupportedFilesystemType("fuse.drvfs")).toBe(true);
    expect(isUnsupportedFilesystemType("ext4")).toBe(false);

    // Reject opening FileJournal when kernel reports drvfs or 9p (even on a /tmp path!)
    for (const badFs of ["drvfs", "9p", "fuse.drvfs"]) {
      const dataDir = trackDir();
      const faultIo = createFaultInjectableIo();
      faultIo.setFsTypeOverride({ fsType: badFs, mountPoint: "/custom/mount" });
      const lease = createIsolatedTestLease("fs-test-world");
      expect(lease.ok).toBe(true);
      if (!lease.ok) return;

      const journal = createIsolatedTestFileJournal({
        dataDir,
        canonicalWorldId: "fs-test-world",
        ownership: lease.value,
        io: faultIo.io,
        clock: createTestClock(),
      });
      const res = await journal.open();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("JOURNAL_ERROR");
      }
      expect(faultIo.getOpenFdCount()).toBe(0);
    }
  });

  it("handles metadata edge cases: canonicalWorldId mismatch, missing journal, missing meta recovery, lagging meta, corrupt meta", async () => {
    const dataDir = trackDir();
    const worldId = "meta-world-1";
    const lease = createIsolatedTestLease(worldId);
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;
    const pathsRes = resolveStorePaths(dataDir, worldId);
    expect(pathsRes.ok).toBe(true);
    if (!pathsRes.ok) return;

    const clock = createTestClock();
    const j1 = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
    });
    expect((await j1.open()).ok).toBe(true);
    const reg = await j1.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
      "op-1",
      "req-meta-1",
    );
    expect(reg.ok).toBe(true);
    await j1.close();

    // 1. Lagging world.meta.json (highWaterCommitSeq=0 while journal has commitSeq=1) -> catches up cleanly
    const rawMeta = JSON.parse(fs.readFileSync(pathsRes.value.worldMetaPath, "utf8")) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(
      pathsRes.value.worldMetaPath,
      JSON.stringify({ ...rawMeta, highWaterCommitSeq: 0 }),
      { mode: FILE_MODE },
    );
    const jLag = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
    });
    const lagOpen = await jLag.open();
    expect(lagOpen.ok).toBe(true);
    if (lagOpen.ok) {
      expect(lagOpen.value.commitSeq).toBe(1);
    }
    const updatedMeta = JSON.parse(fs.readFileSync(pathsRes.value.worldMetaPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(updatedMeta["highWaterCommitSeq"]).toBe(1);
    await jLag.close();

    // 2. Missing world.meta.json when authoritative world.journal exists -> safely reconstructed
    fs.unlinkSync(pathsRes.value.worldMetaPath);
    const jNoMeta = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
    });
    expect((await jNoMeta.open()).ok).toBe(true);
    expect(fs.existsSync(pathsRes.value.worldMetaPath)).toBe(true);
    await jNoMeta.close();

    // 3. canonicalWorldId mismatch in world.meta.json -> rejected
    fs.writeFileSync(
      pathsRes.value.worldMetaPath,
      JSON.stringify({ ...rawMeta, canonicalWorldId: "different-world" }),
      { mode: FILE_MODE },
    );
    const jMismatch = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
    });
    expect((await jMismatch.open()).ok).toBe(false);
    expect(jMismatch.getHealth().status).toBe("READ_ONLY_CORRUPTED");

    // 4. Corrupt store.meta.json -> rejected
    fs.writeFileSync(
      pathsRes.value.worldMetaPath,
      JSON.stringify({ ...rawMeta, highWaterCommitSeq: 1 }),
      {
        mode: FILE_MODE,
      },
    );
    fs.writeFileSync(pathsRes.value.storeMetaPath, "{not-valid-json", { mode: FILE_MODE });
    const jBadStoreMeta = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
    });
    expect((await jBadStoreMeta.open()).ok).toBe(false);
    expect(jBadStoreMeta.getHealth().status).toBe("READ_ONLY_CORRUPTED");
  });
});
