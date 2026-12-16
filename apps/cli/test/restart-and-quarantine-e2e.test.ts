import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import { FileJournal } from "@voxelmind/journal-store";
import { LinuxFlockWorldLockPort } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(here, "helpers", "service-worker.mjs");

const tempDirs: string[] = [];
const spawned: ChildProcess[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function waitForMsg<T extends Record<string, unknown>>(
  child: ChildProcess,
  predicate: (m: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Worker message timeout")), timeoutMs);
    child.on("message", (m: unknown) => {
      if (typeof m === "object" && m !== null && predicate(m as Record<string, unknown>)) {
        clearTimeout(timer);
        resolve(m as T);
      }
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited early code=${code} sig=${sig}`));
    });
  });
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) await h.shutdown();
  }
  while (spawned.length > 0) {
    const c = spawned.pop();
    if (c !== undefined && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {
        // Ignore
      }
      await waitForExit(c);
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("End-to-end service restart recovery & persistent world quarantine across OS processes", () => {
  it("recovers unfinished WRITE_INTENT task to INTERRUPTED after SIGKILL, preserves terminal task/plan/approval, issues 0 auto-reexec, and preserves WORLD_QUARANTINED", async () => {
    const dataDir = makeTempDir("vm-rst-d-");
    const runtimeDir = makeTempDir("vm-rst-r-");
    const worldId = "mc:restart-e2e";

    // 1. Separate OS process acquires OS flock, opens FileJournal, persists terminal task + unfinished WRITE_INTENT
    const seeder = fork(
      workerScript,
      [
        JSON.stringify({
          action: "seed-journal-and-crash",
          dataDir,
          worldId,
          mode: "MISSING_RESULT",
        }),
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    spawned.push(seeder);

    const seeded = await waitForMsg<{
      termTaskId: string;
      taskId: string;
      operationId: string;
      planHash: string;
      revision: number;
    }>(seeder, (m) => m["type"] === "READY_TO_SIGKILL");

    // 2. SIGKILL Service A
    seeder.kill("SIGKILL");
    const exitRes = await waitForExit(seeder);
    expect(exitRes.signal).toBe("SIGKILL");

    // 3. Service B starts via LocalTaskServiceHost -> reacquires flock -> opens FileJournal -> recoverWorldOnRestart()
    const hostB = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId, aliases: ["localhost:25565"] }],
    });
    activeHosts.push(hostB);

    const startedB = await hostB.start();
    expect(startedB.ok).toBe(true);
    if (!startedB.ok) return;

    const worldReport = startedB.value.report.worlds[0];
    expect(worldReport?.state).toBe("QUARANTINED");
    expect(worldReport?.recovery?.interruptedTaskIds).toEqual([seeded.taskId]);
    expect(worldReport?.recovery?.remainingUnfinishedTaskIds).toEqual([]);
    expect(worldReport?.recovery?.worldQuarantined).toBe(true);
    expect(worldReport?.recovery?.quarantinedWrites).toEqual([
      { taskId: seeded.taskId, operationId: seeded.operationId },
    ]);

    // 4. Query via UDS IPC client using alias
    const client = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(client.ok).toBe(true);
    if (client.ok) {
      const ws = await client.value.getWorldStatus("LOCALHOST:25565");
      expect(ws.ok).toBe(true);
      if (ws.ok) {
        expect(ws.value.canonicalWorldId).toBe(worldId);
        expect(ws.value.state).toBe("QUARANTINED");
        expect(ws.value.gate.status).toBe("QUARANTINED");
        expect(ws.value.unfinishedTaskIds).toEqual([]);
        expect(ws.value.quarantinedOperationIds).toEqual([seeded.operationId]);
      }
      await client.value.close();
    }

    await hostB.shutdown();

    // 5. Inspect journal with fresh OS_WORLD_LOCK to verify exact task events, sequence/revision, plan/approval preservation, and 0 auto-reexec!
    const lockPort = new LinuxFlockWorldLockPort();
    const lockRes = lockPort.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lockRes.ok).toBe(true);
    if (!lockRes.ok) return;

    const verifyJournal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lockRes.value.toOwnershipLease(),
    });
    expect((await verifyJournal.open()).ok).toBe(true);

    // Terminal task #1 remains CANCELLED (untouched!)
    const termEvents = await verifyJournal.read(seeded.termTaskId);
    expect(termEvents.ok).toBe(true);
    if (termEvents.ok) {
      const last = termEvents.value[termEvents.value.length - 1];
      expect(last?.kind).toBe("TASK");
      if (last?.kind === "TASK" && last.payload.eventType === "PHASE_CHANGED") {
        expect(last.payload.toPhase).toBe("CANCELLED");
      }
    }

    // Active task #2 preserved taskId, PLAN, APPROVAL, exact 1 EXECUTION_STARTED, exact 1 WRITE_INTENT, and ended in INTERRUPTED!
    const activeEvents = await verifyJournal.read(seeded.taskId);
    expect(activeEvents.ok).toBe(true);
    if (activeEvents.ok) {
      expect(activeEvents.value.length).toBe(seeded.revision + 1);
      expect(activeEvents.value.filter((e) => e.kind === "PLAN")).toHaveLength(1);
      expect(activeEvents.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(1);
      expect(activeEvents.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
      expect(activeEvents.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(1);
      const last = activeEvents.value[activeEvents.value.length - 1];
      expect(last?.kind).toBe("TASK");
      if (last?.kind === "TASK" && last.payload.eventType === "PHASE_CHANGED") {
        expect(last.payload.toPhase).toBe("INTERRUPTED");
      }
    }

    // New registration MUST still be blocked with WORLD_QUARANTINED
    const regAfter = await verifyJournal.register(
      {
        kind: "BUILD",
        request: {
          goal: "Blocked while quarantined",
          worldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        },
      },
      "local-uid-1000",
      "req-blocked-after-restart",
    );
    expect(regAfter.ok).toBe(false);
    if (!regAfter.ok) {
      expect(regAfter.error.code).toBe("WORLD_QUARANTINED");
    }

    await verifyJournal.close();
    expect(lockRes.value.release().ok).toBe(true);
  });

  it("keeps WORLD_QUARANTINED active even after UNKNOWN task terminates PARTIAL, OS lock cleanly releases, and a new service acquires ownership", async () => {
    const dataDir = makeTempDir("vm-unk-d-");
    const runtimeDir = makeTempDir("vm-unk-r-");
    const worldId = "mc:unknown-quarantine";

    const seeder = fork(
      workerScript,
      [
        JSON.stringify({
          action: "seed-journal-and-crash",
          dataDir,
          worldId,
          mode: "UNKNOWN_CLEAN_RELEASE",
        }),
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    spawned.push(seeder);

    const seeded = await waitForMsg<{ taskId: string; operationId: string }>(
      seeder,
      (m) => m["type"] === "SEEDED_CLEAN_RELEASE",
    );
    await waitForExit(seeder);

    // Fresh service starts, acquires OS lock cleanly -> world MUST remain QUARANTINED!
    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
    });
    activeHosts.push(host);

    const started = await host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const worldReport = started.value.report.worlds[0];
    expect(worldReport?.state).toBe("QUARANTINED");
    expect(worldReport?.recovery?.interruptedTaskIds).toEqual([]);
    expect(worldReport?.recovery?.worldQuarantined).toBe(true);
    expect(worldReport?.recovery?.quarantinedWrites).toEqual([
      { taskId: seeded.taskId, operationId: seeded.operationId },
    ]);

    const client = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(client.ok).toBe(true);
    if (client.ok) {
      const ws = await client.value.getWorldStatus(worldId);
      expect(ws.ok).toBe(true);
      if (ws.ok) {
        expect(ws.value.state).toBe("QUARANTINED");
        expect(ws.value.gate.status).toBe("QUARANTINED");
        expect(ws.value.quarantinedOperationIds).toEqual([seeded.operationId]);
      }
      await client.value.close();
    }
  });
});
