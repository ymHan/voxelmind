import { fork, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalServiceIpcClient, LocalTaskServiceHost, readSessionTokenFile } from "@voxelmind/cli";
import { FileJournal } from "@voxelmind/journal-store";
import { createIsolatedTestLease } from "@voxelmind/journal-store/testing";
import { computeWorldKey, ok, type WorldOwnershipLease } from "@voxelmind/shared";
import { resolveWorldLockPaths } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(here, "helpers", "service-worker.mjs");

const tempDirs: string[] = [];
const spawned: ChildProcess[] = [];

function makeTempDir(prefix = "vm-mp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function forkServiceWorker(config: Record<string, unknown>): ChildProcess {
  const child = fork(workerScript, [JSON.stringify(config)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  spawned.push(child);
  return child;
}

function waitForMsg<T extends Record<string, unknown>>(
  child: ChildProcess,
  predicate: (m: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for worker message (${timeoutMs}ms)`));
    }, timeoutMs);
    const onMsg = (m: unknown): void => {
      if (typeof m === "object" && m !== null && predicate(m as Record<string, unknown>)) {
        cleanup();
        resolve(m as T);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(new Error(`Worker exited before expected message (code=${code}, sig=${signal})`));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("message", onMsg);
      child.off("exit", onExit);
    };
    child.on("message", onMsg);
    child.once("exit", onExit);
  });
}

function waitForExit(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for exit")), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

afterEach(async () => {
  while (spawned.length > 0) {
    const c = spawned.pop();
    if (c !== undefined && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {
        // Ignore already-dead process
      }
      await waitForExit(c, 3_000).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("ADR-0007 9 failure scenarios & multi-process production verification", () => {
  it("Scenarios 01, 02, 03, 04, 09: SIGKILL reacquire, no helper process (/proc audit), child exit isolation, IPC disconnect isolation, live owner protection & alias blocking", async () => {
    const dataDir = makeTempDir("vm-s19-d-");
    const runtimeDirA = makeTempDir("vm-s19-rA-");
    const runtimeDirB = makeTempDir("vm-s19-rB-");
    const worlds = [
      { canonicalWorldId: "mc:prod-world", aliases: ["localhost:25565", "127.0.0.1:25565"] },
    ];

    // Start Service A in separate OS process
    const svcA = forkServiceWorker({
      action: "run-service",
      dataDir,
      runtimeDir: runtimeDirA,
      worlds,
    });
    const startedA = await waitForMsg<{
      pid: number;
      fdInfo: { lockPath: string; matches: number; dev: string; ino: string };
      runtimePaths: { socketPath: string; tokenPath: string };
    }>(svcA, (m) => m["type"] === "STARTED");

    // [02] Structural proof: lock FD directly in Service A's own PID, 0 helper child processes
    expect(startedA.fdInfo.matches).toBe(1);
    const childrenPath = `/proc/${startedA.pid}/task/${startedA.pid}/children`;
    if (fs.existsSync(childrenPath)) {
      expect(fs.readFileSync(childrenPath, "utf8").trim()).toBe("");
    }

    // [03] Spawn normal grandchild inside Service A -> 0 inherited lock FDs, SIGKILL grandchild -> Service A stays healthy
    svcA.send({ cmd: "SPAWN_CHILD_AND_KILL" });
    const childRes = await waitForMsg<{ inherited: number; locksOk: boolean }>(
      svcA,
      (m) => m["type"] === "CHILD_RESULT",
    );
    expect(childRes.inherited).toBe(0);
    expect(childRes.locksOk).toBe(true);

    // [09] & alias duplicate blocking: Service B on different runtimeDir using an ALIAS ("127.0.0.1:25565") fails with BUSY!
    const svcB = forkServiceWorker({
      action: "run-service",
      dataDir,
      runtimeDir: runtimeDirB,
      worlds: [{ canonicalWorldId: "mc:prod-world", aliases: ["127.0.0.1:25565"] }],
      initialWorldIds: ["127.0.0.1:25565"],
    });
    const failedB = await waitForMsg<{ error: { code: string } }>(
      svcB,
      (m) => m["type"] === "START_FAILED",
    );
    expect(failedB.error.code).toBe("BUSY");
    await waitForExit(svcB);

    // Service A still responds to CLI clients unaffected!
    const clientA = await LocalServiceIpcClient.connect({ runtimeDir: runtimeDirA });
    expect(clientA.ok).toBe(true);
    if (clientA.ok) {
      const ws = await clientA.value.getWorldStatus("LOCALHOST:25565");
      expect(ws.ok).toBe(true);
      await clientA.value.close();
    }

    // [04] Disconnect parent-child control IPC while Service A stays alive -> lock remains held!
    const disconnectMarker = path.join(dataDir, "disconnected.marker");
    svcA.send({ cmd: "STAY_ALIVE_ON_DISCONNECT", markerPath: disconnectMarker });
    await waitForMsg(svcA, (m) => m["type"] === "READY_DISCONNECT");
    svcA.disconnect();
    const deadline = Date.now() + 3_000;
    while (!fs.existsSync(disconnectMarker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(disconnectMarker)).toBe(true);

    // While Service A is alive with disconnected IPC, Service C MUST still fail with BUSY
    const svcC = forkServiceWorker({
      action: "run-service",
      dataDir,
      runtimeDir: runtimeDirB,
      worlds,
    });
    const failedC = await waitForMsg<{ error: { code: string } }>(
      svcC,
      (m) => m["type"] === "START_FAILED",
    );
    expect(failedC.error.code).toBe("BUSY");
    await waitForExit(svcC);

    // [01] SIGKILL Service A -> stale service.sock & lock file remain -> Service D immediately reacquires SAME runtimeDir & world!
    svcA.kill("SIGKILL");
    const exitA = await waitForExit(svcA);
    expect(exitA.signal).toBe("SIGKILL");
    expect(fs.existsSync(startedA.fdInfo.lockPath)).toBe(true);
    expect(fs.existsSync(startedA.runtimePaths.socketPath)).toBe(true);

    const svcD = forkServiceWorker({
      action: "run-service",
      dataDir,
      runtimeDir: runtimeDirA,
      worlds,
      exitOnSigterm: true,
    });
    const startedD = await waitForMsg<{ fdInfo: { ino: string } }>(
      svcD,
      (m) => m["type"] === "STARTED",
    );
    // Lock file was NOT deleted — same inode reused!
    expect(startedD.fdInfo.ino).toBe(startedA.fdInfo.ino);

    const clientD = await LocalServiceIpcClient.connect({ runtimeDir: runtimeDirA });
    expect(clientD.ok).toBe(true);
    if (clientD.ok) {
      expect((await clientD.value.ping()).ok).toBe(true);
      await clientD.value.close();
    }

    // SIGTERM graceful shutdown cleans socket & token while preserving lock file
    svcD.kill("SIGTERM");
    const exitD = await waitForExit(svcD);
    expect(exitD.code).toBe(0);
    expect(fs.existsSync(startedA.runtimePaths.socketPath)).toBe(false);
    expect(fs.existsSync(startedA.runtimePaths.tokenPath)).toBe(false);
    expect(fs.existsSync(startedA.fdInfo.lockPath)).toBe(true);
  });

  it("Scenarios 05, 07, 08: ownership loss triggers STORE_UNCERTAIN + safe shutdown, immediate SIGKILL after lock reacquire, and blocking unauthorized journal open", async () => {
    const dataDir = makeTempDir("vm-s578-d-");
    const runtimeDir = makeTempDir("vm-s578-r-");
    const worldId = "mc:s578-world";

    // [07] Immediate SIGKILL right after acquiring lock -> next acquire succeeds without deleting lock file
    const dieProc = spawnSync(
      process.execPath,
      [workerScript, JSON.stringify({ action: "acquire-lock-and-sigkill", dataDir, worldId })],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(dieProc.signal).toBe("SIGKILL");
    const dieInfo = JSON.parse(dieProc.stdout.trim()) as { lockPath: string; ino: string };
    expect(fs.existsSync(dieInfo.lockPath)).toBe(true);

    // [08] Block FileJournal.open() with forged object, ISOLATED_TEST_LEASE, released lock, wrong world
    const keyRes = computeWorldKey(worldId);
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const forged: WorldOwnershipLease = {
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey: keyRes.value,
      dataDir,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      isHeld: () => true,
      assertHeld: () => ok(true),
    };
    expect(
      (await new FileJournal({ dataDir, canonicalWorldId: worldId, ownership: forged }).open()).ok,
    ).toBe(false);
    const iso = createIsolatedTestLease(worldId);
    expect(iso.ok).toBe(true);
    if (iso.ok) {
      expect(
        (await new FileJournal({ dataDir, canonicalWorldId: worldId, ownership: iso.value }).open())
          .ok,
      ).toBe(false);
    }

    // [05] Start LocalTaskServiceHost -> replace lock file inode externally -> query detects PATH_INODE_REPLACED, blocks read, and triggers safe shutdown!
    let emergencyTriggered = false;
    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
      onEmergencyShutdown: () => {
        emergencyTriggered = true;
      },
    });
    const started = await host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Same inode reused after Scenario 07!
    const lp = resolveWorldLockPaths(dataDir, worldId);
    expect(lp.ok).toBe(true);
    if (!lp.ok) return;
    expect(String(fs.lstatSync(lp.value.lockPath).ino)).toBe(dieInfo.ino);

    // Simulate external inode replacement (ownership loss)
    fs.unlinkSync(lp.value.lockPath);
    fs.writeFileSync(lp.value.lockPath, "", { mode: 0o600 });

    const client = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(client.ok).toBe(true);
    if (client.ok) {
      const ws = await client.value.getWorldStatus(worldId);
      expect(ws.ok).toBe(false);
      if (!ws.ok) {
        expect(ws.error.code).toBe("JOURNAL_ERROR");
      }
      client.value.destroy();
    }

    expect(emergencyTriggered).toBe(true);
    await host.shutdown();
  });

  it("Scenario 06: 20 rounds of synchronized dual-service concurrent startup race (including fresh-dir mkdir EEXIST) yield exact 1 winner, 0 duplicate ownership, and intact winner socket/token", async () => {
    const ROUNDS = 20;
    let totalWinners = 0;
    let totalLosers = 0;

    for (let round = 0; round < ROUNDS; round += 1) {
      const dataDir = makeTempDir(`vm-race-d-${round}-`);
      const runtimeDir = makeTempDir(`vm-race-r-${round}-`);
      // Use a fresh subdirectory inside dataDir so both workers also race on mkdir(0700)!
      const freshDataDir = path.join(dataDir, "store");
      const worlds = [{ canonicalWorldId: "mc:race-world" }];

      const w0 = forkServiceWorker({
        action: "run-service",
        dataDir: freshDataDir,
        runtimeDir,
        worlds,
        workerIndex: 0,
        waitForGo: true,
      });
      const w1 = forkServiceWorker({
        action: "run-service",
        dataDir: freshDataDir,
        runtimeDir,
        worlds,
        workerIndex: 1,
        waitForGo: true,
      });

      await Promise.all([
        waitForMsg(w0, (m) => m["type"] === "READY"),
        waitForMsg(w1, (m) => m["type"] === "READY"),
      ]);

      w0.send({ cmd: "GO" });
      w1.send({ cmd: "GO" });

      const [o0, o1] = await Promise.all([
        waitForMsg<{ type: string; workerIndex: number }>(
          w0,
          (m) => m["type"] === "STARTED" || m["type"] === "START_FAILED",
        ),
        waitForMsg<{ type: string; workerIndex: number }>(
          w1,
          (m) => m["type"] === "STARTED" || m["type"] === "START_FAILED",
        ),
      ]);

      const winners = [o0, o1].filter((o) => o.type === "STARTED");
      const losers = [o0, o1].filter((o) => o.type === "START_FAILED");
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      totalWinners += winners.length;
      totalLosers += losers.length;

      // Verify winner's socket & token work cleanly via IPC client!
      const tokenCheck = readSessionTokenFile(path.join(runtimeDir, "session.token"));
      expect(tokenCheck.ok).toBe(true);
      const client = await LocalServiceIpcClient.connect({ runtimeDir });
      expect(client.ok).toBe(true);
      if (client.ok) {
        expect((await client.value.ping()).ok).toBe(true);
        await client.value.close();
      }

      const winnerChild = winners[0]?.workerIndex === 0 ? w0 : w1;
      winnerChild.send({ cmd: "SHUTDOWN" });
      await Promise.all([waitForExit(w0), waitForExit(w1)]);
    }

    expect(totalWinners).toBe(ROUNDS);
    expect(totalLosers).toBe(ROUNDS);
  }, 30_000);
});
