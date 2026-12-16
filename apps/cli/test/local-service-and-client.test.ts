import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalServiceIpcClient, LocalTaskServiceHost, readSessionTokenFile } from "@voxelmind/cli";
import { FileJournal } from "@voxelmind/journal-store";
import {
  LinuxFlockWorldLockPort,
  getActiveOsLockCount,
  resolveWorldLockPaths,
} from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-svc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) {
      await h.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("apps/cli LocalTaskServiceHost & multi-client / multi-world / endpoint protection", () => {
  it("manages multiple worlds in a single service, serves concurrent CLI clients, and protects service.sock & session.token from a second service on the same runtimeDir", async () => {
    const dataDir = makeTempDir("vm-d-");
    const runtimeDir = makeTempDir("vm-r-");

    const hostA = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [
        { canonicalWorldId: "mc:world-a", aliases: ["localhost:25565"] },
        { canonicalWorldId: "mc:world-b", aliases: ["localhost:25566"] },
        { canonicalWorldId: "mc:world-c" },
      ],
      initialWorldIds: ["mc:world-a", "mc:world-b"],
    });
    activeHosts.push(hostA);

    const startedA = await hostA.start();
    expect(startedA.ok).toBe(true);
    if (!startedA.ok) return;

    const tokenA = readSessionTokenFile(startedA.value.runtimePaths.tokenPath);
    expect(tokenA.ok).toBe(true);
    if (!tokenA.ok) return;
    const sockInoA = fs.lstatSync(startedA.value.runtimePaths.socketPath).ino;

    // Second service starting for a DIFFERENT world (mc:world-c) on the SAME runtimeDir
    // MUST be blocked by service.lock and MUST NOT remove/overwrite hostA's socket or token!
    const hostB = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: "mc:world-c" }],
    });
    const startedB = await hostB.start();
    expect(startedB.ok).toBe(false);
    if (!startedB.ok) {
      expect(startedB.error.code).toBe("BUSY");
    }

    // hostA's socket inode and token are completely untouched!
    expect(fs.lstatSync(startedA.value.runtimePaths.socketPath).ino).toBe(sockInoA);
    expect(readSessionTokenFile(startedA.value.runtimePaths.tokenPath)).toEqual(tokenA);

    // Dynamically attach mc:world-c inside the single active service hostA
    const attached = await hostA.attachWorld("mc:world-c");
    expect(attached.ok).toBe(true);

    // Connect 4 concurrent CLI clients simultaneously
    const clients = await Promise.all(
      Array.from({ length: 4 }, () => LocalServiceIpcClient.connect({ runtimeDir })),
    );
    for (const c of clients) {
      expect(c.ok).toBe(true);
    }

    const statuses = await Promise.all(
      clients.map((c) => (c.ok ? c.value.getServiceStatus() : Promise.resolve(c))),
    );
    for (const st of statuses) {
      expect(st.ok).toBe(true);
      if (st.ok && "worlds" in st.value) {
        expect(st.value.state).toBe("READY");
        expect(st.value.worlds.map((w) => w.canonicalWorldId)).toEqual([
          "mc:world-a",
          "mc:world-b",
          "mc:world-c",
        ]);
      }
    }

    for (const c of clients) {
      if (c.ok) {
        await c.value.close();
      }
    }

    // Idempotent graceful shutdown cleans socket & token while preserving world lock file inodes
    const lockPathA = resolveWorldLockPaths(dataDir, "mc:world-a");
    expect(lockPathA.ok).toBe(true);
    if (!lockPathA.ok) return;
    const lockInoBefore = fs.lstatSync(lockPathA.value.lockPath).ino;

    const [s1, s2] = await Promise.all([hostA.shutdown(), hostA.shutdown()]);
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(fs.existsSync(startedA.value.runtimePaths.socketPath)).toBe(false);
    expect(fs.existsSync(startedA.value.runtimePaths.tokenPath)).toBe(false);
    expect(fs.existsSync(lockPathA.value.lockPath)).toBe(true);
    expect(fs.lstatSync(lockPathA.value.lockPath).ino).toBe(lockInoBefore);
  });

  it("rotates session token on restart (invalidating previous token) and fails closed if native .node binary is missing", async () => {
    const dataDir = makeTempDir("vm-rot-d-");
    const runtimeDir = makeTempDir("vm-rot-r-");
    const worlds = [{ canonicalWorldId: "mc:rot-world" }];

    // Missing native addon -> fails closed before creating socket/token
    const missingHost = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds,
      worldLockOptions: { addonPath: path.join(dataDir, "missing-addon.node") },
    });
    const missRes = await missingHost.start();
    expect(missRes.ok).toBe(false);
    expect(fs.existsSync(path.join(runtimeDir, "service.sock"))).toBe(false);
    expect(fs.existsSync(path.join(runtimeDir, "session.token"))).toBe(false);

    // First service run
    const host1 = new LocalTaskServiceHost({ dataDir, runtimeDir, worlds });
    activeHosts.push(host1);
    const start1 = await host1.start();
    expect(start1.ok).toBe(true);
    if (!start1.ok) return;
    const token1Res = readSessionTokenFile(start1.value.runtimePaths.tokenPath);
    expect(token1Res.ok).toBe(true);
    if (!token1Res.ok) return;
    const token1 = token1Res.value;
    await host1.shutdown();

    // Restarted service run -> new token generated, old token rejected!
    const host2 = new LocalTaskServiceHost({ dataDir, runtimeDir, worlds });
    activeHosts.push(host2);
    const start2 = await host2.start();
    expect(start2.ok).toBe(true);
    if (!start2.ok) return;
    const token2Res = readSessionTokenFile(start2.value.runtimePaths.tokenPath);
    expect(token2Res.ok).toBe(true);
    if (!token2Res.ok) return;
    expect(token2Res.value).not.toBe(token1);

    const oldTokenClient = await LocalServiceIpcClient.connect({
      runtimeDir,
      tokenOverride: token1,
    });
    expect(oldTokenClient.ok).toBe(false);
    if (!oldTokenClient.ok) {
      expect(oldTokenClient.error.code).toBe("FORBIDDEN");
    }

    const newTokenClient = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(newTokenClient.ok).toBe(true);
    if (newTokenClient.ok) {
      expect((await newTokenClient.value.ping()).ok).toBe(true);
      await newTokenClient.value.close();
    }
  });

  it("allows two independent services on different runtimeDirs to lock different worlds in the same dataDir simultaneously", async () => {
    const dataDir = makeTempDir("vm-ind-d-");
    const rt1 = makeTempDir("vm-ind-r1-");
    const rt2 = makeTempDir("vm-ind-r2-");

    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: rt1,
      worlds: [{ canonicalWorldId: "mc:world-one" }],
    });
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: rt2,
      worlds: [{ canonicalWorldId: "mc:world-two" }],
    });
    activeHosts.push(host1, host2);

    expect((await host1.start()).ok).toBe(true);
    expect((await host2.start()).ok).toBe(true);

    const c1 = await LocalServiceIpcClient.connect({ runtimeDir: rt1 });
    const c2 = await LocalServiceIpcClient.connect({ runtimeDir: rt2 });
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(true);
    if (c1.ok && c2.ok) {
      expect((await c1.value.getWorldStatus("mc:world-one")).ok).toBe(true);
      expect((await c2.value.getWorldStatus("mc:world-two")).ok).toBe(true);
      await c1.value.close();
      await c2.value.close();
    }
  });

  it("enforces FileJournal-before-WorldLock release ordering and leaves 0 active OS lock handles and 0 leaked lock/journal/socket FDs", async () => {
    const dataDir = makeTempDir("vm-leak-d-");
    const runtimeDir = makeTempDir("vm-leak-r-");
    const worldId = "mc:order-and-leak";

    // 1. Direct LinuxFlockWorldLockPort + FileJournal consumer coupling
    const port = new LinuxFlockWorldLockPort();
    const lockRes = port.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lockRes.ok).toBe(true);
    if (!lockRes.ok) return;
    const lock = lockRes.value;

    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lock.toOwnershipLease(),
    });
    expect((await journal.open()).ok).toBe(true);
    expect(lock.getAttachedConsumerCount()).toBe(1);

    // Premature lock.release() while FileJournal is open MUST be rejected!
    const premature = lock.release();
    expect(premature.ok).toBe(false);
    if (!premature.ok) {
      expect(premature.error.code).toBe("JOURNAL_ERROR");
    }

    // Proper order: FileJournal.close() -> detach consumer -> WorldLockHandle.release()
    expect((await journal.close()).ok).toBe(true);
    expect(lock.getAttachedConsumerCount()).toBe(0);
    expect(lock.release().ok).toBe(true);

    // 2. Full service start -> client query -> shutdown leaves 0 active locks & 0 leaked FDs
    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
    });
    expect((await host.start()).ok).toBe(true);
    const clientRes = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(clientRes.ok).toBe(true);
    if (clientRes.ok) {
      expect((await clientRes.value.getWorldStatus(worldId)).ok).toBe(true);
      await clientRes.value.close();
    }
    expect((await host.shutdown()).ok).toBe(true);
    expect(getActiveOsLockCount()).toBe(0);

    const leakedFds = fs
      .readdirSync("/proc/self/fd")
      .map((entry) => {
        try {
          return fs.readlinkSync(path.join("/proc/self/fd", entry));
        } catch {
          return "";
        }
      })
      .filter((t) => t.includes(dataDir) || t.includes(runtimeDir));
    expect(leakedFds).toEqual([]);
  });
});
