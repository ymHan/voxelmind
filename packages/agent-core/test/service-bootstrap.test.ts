import {
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  errFrom,
  ok,
  type Result,
  type WorldLockHandle,
  type WorldLockPort,
  type WorldLockStatus,
} from "@voxelmind/shared";
import {
  AgentCoreService,
  WorldRegistry,
  type ManagedJournalHealth,
  type ManagedWorldJournal,
} from "@voxelmind/agent-core";
import { describe, expect, it } from "vitest";

function createFakeWorldLockPort(options?: {
  failForWorld?: string;
  onAcquire?: (worldId: string) => void;
  onRelease?: (worldId: string) => void;
}): {
  port: WorldLockPort;
  loseLock: (worldId: string) => void;
} {
  const heldByWorld = new Map<string, boolean>();

  const port: WorldLockPort = {
    acquire(input): Result<WorldLockHandle> {
      options?.onAcquire?.(input.canonicalWorldId);
      if (options?.failForWorld === input.canonicalWorldId) {
        return errFrom("BUSY", `Lock busy for ${input.canonicalWorldId}`);
      }
      const keyRes = computeWorldKey(input.canonicalWorldId);
      if (!keyRes.ok) return keyRes;
      const worldKey = keyRes.value;
      heldByWorld.set(input.canonicalWorldId, true);
      let status: WorldLockStatus = "HELD";
      const consumers = new Set<object>();

      const verifyHeld = (): Result<true> => {
        if (status !== "HELD" || heldByWorld.get(input.canonicalWorldId) !== true) {
          return errFrom("JOURNAL_ERROR", "Lock lost");
        }
        return ok(true);
      };

      const leaseRes = createBrandedWorldOwnershipLease({
        kind: "OS_WORLD_LOCK",
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-16T00:00:00.000Z",
        verifyHeld,
        attachConsumer: (c) => {
          consumers.add(c);
          return ok(true);
        },
        detachConsumer: (c) => {
          consumers.delete(c);
        },
      });
      if (!leaseRes.ok) return leaseRes;

      return ok({
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-16T00:00:00.000Z",
        getStatus: () => status,
        isHeld: () => verifyHeld().ok,
        assertHeld: () => verifyHeld(),
        toOwnershipLease: () => leaseRes.value,
        getAttachedConsumerCount: () => consumers.size,
        release(): Result<true> {
          if (status === "RELEASED") return ok(true);
          if (consumers.size > 0) {
            return errFrom("JOURNAL_ERROR", "Consumer still attached");
          }
          status = "RELEASED";
          heldByWorld.set(input.canonicalWorldId, false);
          options?.onRelease?.(input.canonicalWorldId);
          return ok(true);
        },
      });
    },
  };

  return {
    port,
    loseLock: (worldId: string) => {
      heldByWorld.set(worldId, false);
    },
  };
}

function createFakeJournal(
  worldId: string,
  worldKey: string,
  opts?: {
    openCorrupted?: boolean;
    quarantinedOps?: readonly string[];
    onOpen?: () => void;
    onClose?: () => void;
  },
): ManagedWorldJournal {
  let health: ManagedJournalHealth = {
    status: "CLOSED",
    canonicalWorldId: worldId,
    worldKey,
    commitSeq: 0,
  };

  return {
    async open() {
      opts?.onOpen?.();
      if (opts?.openCorrupted) {
        health = {
          status: "READ_ONLY_CORRUPTED",
          canonicalWorldId: worldId,
          worldKey,
          commitSeq: 0,
        };
        return errFrom("JOURNAL_ERROR", "Corrupted journal");
      }
      health = { status: "READY", canonicalWorldId: worldId, worldKey, commitSeq: 3 };
      return ok(health);
    },
    async close() {
      opts?.onClose?.();
      health = { ...health, status: "CLOSED" };
      return ok(true);
    },
    getHealth: () => health,
    getCommitSeq: async () => ok(health.commitSeq),
    register: async () => errFrom("UNSUPPORTED", "unused"),
    append: async () => errFrom("UNSUPPORTED", "unused"),
    startExecution: async () => errFrom("UNSUPPORTED", "unused"),
    recordClosureVerified: async () => errFrom("UNSUPPORTED", "unused"),
    listUnfinished: async () => ok([]),
    listQuarantined: async () =>
      ok((opts?.quarantinedOps ?? []).map((op) => ({ taskId: "task-1", operationId: op }))),
    releaseQuarantine: async () => errFrom("UNSUPPORTED", "unused"),
    read: async () => ok([]),
  };
}

describe("@voxelmind/agent-core AgentCoreService lifecycle and initialization order", () => {
  it("enforces lock-before-journal order, supports multi-world init & dynamic attach, and shuts down idempotently in reverse order", async () => {
    const reg = WorldRegistry.create([
      { canonicalWorldId: "world-a", aliases: ["alias-a"] },
      { canonicalWorldId: "world-b", aliases: ["alias-b"] },
      { canonicalWorldId: "world-c" },
    ]);
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const events: string[] = [];
    const { port } = createFakeWorldLockPort({
      onAcquire: (w) => events.push(`lock:${w}`),
      onRelease: (w) => events.push(`unlock:${w}`),
    });

    const service = new AgentCoreService({
      dataDir: "/tmp/agent-core-test-1",
      principalId: "os-uid-1000",
      registry: reg.value,
      initialWorldIds: ["alias-a", "world-b"],
      worldLockPort: port,
      journalFactory: (input) => {
        const keyRes = computeWorldKey(input.canonicalWorldId);
        if (!keyRes.ok) return keyRes;
        return ok(
          createFakeJournal(input.canonicalWorldId, keyRes.value, {
            quarantinedOps: input.canonicalWorldId === "world-b" ? ["op-unk-1"] : [],
            onOpen: () => events.push(`open:${input.canonicalWorldId}`),
            onClose: () => events.push(`close:${input.canonicalWorldId}`),
          }),
        );
      },
      restartRecoverer: async ({ worldId }) => {
        events.push(`recover:${worldId}`);
        const isQ = worldId === "world-b";
        return ok({
          worldId,
          interruptedTaskIds: [],
          remainingUnfinishedTaskIds: [],
          quarantinedWrites: isQ ? [{ taskId: "task-1", operationId: "op-unk-1" }] : [],
          worldQuarantined: isQ,
        });
      },
    });

    const started = await service.start();
    expect(started.ok).toBe(true);
    expect(service.getLifecycleState()).toBe("READY");
    expect(events).toEqual([
      "lock:world-a",
      "open:world-a",
      "recover:world-a",
      "lock:world-b",
      "open:world-b",
      "recover:world-b",
    ]);

    // Status reflects READY for world-a and QUARANTINED for world-b
    const statusA = await service.getWorldStatus("ALIAS-A");
    expect(statusA.ok).toBe(true);
    if (statusA.ok) {
      expect(statusA.value.state).toBe("READY");
      expect(statusA.value.gate.status).toBe("AVAILABLE");
    }

    const statusB = await service.getWorldStatus("alias-b");
    expect(statusB.ok).toBe(true);
    if (statusB.ok) {
      expect(statusB.value.state).toBe("QUARANTINED");
      expect(statusB.value.gate.status).toBe("QUARANTINED");
      expect(statusB.value.quarantinedOperationIds).toEqual(["op-unk-1"]);
    }

    // Dynamic attach of 3rd registered world
    const attachC = await service.attachWorld("world-c");
    expect(attachC.ok).toBe(true);

    // Unimplemented TaskService methods MUST explicitly fail with UNSUPPORTED (never fake ok)
    const ac = new AbortController();
    const prepRes = await service.prepare(
      {
        goal: "house",
        worldId: "world-a",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
      },
      "req-1",
      ac.signal,
    );
    expect(prepRes.ok).toBe(false);
    if (!prepRes.ok) {
      expect(prepRes.error.code).toBe("UNSUPPORTED");
    }

    // Idempotent reverse-order shutdown
    const [s1, s2] = await Promise.all([service.shutdown(), service.shutdown()]);
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(service.getLifecycleState()).toBe("STOPPED");
    expect(events.slice(-6)).toEqual([
      "close:world-c",
      "unlock:world-c",
      "close:world-b",
      "unlock:world-b",
      "close:world-a",
      "unlock:world-a",
    ]);
  });

  it("rolls back previously acquired worlds in reverse order if a later world lock fails, and distinguishes READ_ONLY_CORRUPTED & ownership loss", async () => {
    const reg = WorldRegistry.create([
      { canonicalWorldId: "world-1" },
      { canonicalWorldId: "world-2" },
    ]);
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    // 1. Lock failure on world-2 -> world-1 journal closed & lock released in reverse order!
    const rollbackLog: string[] = [];
    const { port: failPort } = createFakeWorldLockPort({
      failForWorld: "world-2",
      onAcquire: (w) => rollbackLog.push(`lock:${w}`),
      onRelease: (w) => rollbackLog.push(`unlock:${w}`),
    });

    const failingSvc = new AgentCoreService({
      dataDir: "/tmp/agent-core-rollback",
      principalId: "os-uid-1000",
      registry: reg.value,
      worldLockPort: failPort,
      journalFactory: (input) => {
        const keyRes = computeWorldKey(input.canonicalWorldId);
        if (!keyRes.ok) return keyRes;
        return ok(
          createFakeJournal(input.canonicalWorldId, keyRes.value, {
            onOpen: () => rollbackLog.push(`open:${input.canonicalWorldId}`),
            onClose: () => rollbackLog.push(`close:${input.canonicalWorldId}`),
          }),
        );
      },
      restartRecoverer: async ({ worldId }) =>
        ok({
          worldId,
          interruptedTaskIds: [],
          remainingUnfinishedTaskIds: [],
          quarantinedWrites: [],
          worldQuarantined: false,
        }),
    });

    const failStart = await failingSvc.start();
    expect(failStart.ok).toBe(false);
    expect(failingSvc.getLifecycleState()).toBe("FAILED");
    expect(rollbackLog).toEqual([
      "lock:world-1",
      "open:world-1",
      "lock:world-2",
      "close:world-1",
      "unlock:world-1",
    ]);

    // 2. READ_ONLY_CORRUPTED enters DEGRADED_READ_ONLY without running recovery
    const { port: corrPort, loseLock } = createFakeWorldLockPort();
    let lostNotified = 0;
    const corrSvc = new AgentCoreService({
      dataDir: "/tmp/agent-core-corrupt",
      principalId: "os-uid-1000",
      registry: reg.value,
      initialWorldIds: ["world-1"],
      worldLockPort: corrPort,
      onOwnershipLost: () => {
        lostNotified += 1;
      },
      journalFactory: (input) => {
        const keyRes = computeWorldKey(input.canonicalWorldId);
        if (!keyRes.ok) return keyRes;
        return ok(createFakeJournal(input.canonicalWorldId, keyRes.value, { openCorrupted: true }));
      },
      restartRecoverer: async () => {
        throw new Error("Recovery must NOT run on READ_ONLY_CORRUPTED journal");
      },
    });

    const corrStart = await corrSvc.start();
    expect(corrStart.ok).toBe(true);
    expect(corrSvc.getLifecycleState()).toBe("DEGRADED_READ_ONLY");
    const ws = await corrSvc.getWorldStatus("world-1");
    expect(ws.ok).toBe(true);
    if (ws.ok) {
      expect(ws.value.state).toBe("READ_ONLY_CORRUPTED");
    }

    // 3. Ownership loss detected on status query -> triggers onOwnershipLost
    loseLock("world-1");
    const afterLoss = await corrSvc.getWorldStatus("world-1");
    expect(afterLoss.ok).toBe(false);
    expect(lostNotified).toBe(1);
    await corrSvc.shutdown();
  });
});
