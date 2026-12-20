import {
  executeSequentialBuildPlan,
  verifySingleUseWritePermit,
  type ExecutionBudgetView,
  type ExecutionSyncGate,
  type SingleUseWritePermit,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  type BuildPlan,
  type JournalAppend,
  type JournalPort,
  type Operation,
  type TaskPhase,
  type WorldPort,
  type WriteReceipt,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

async function createFaultFixture(worldId = "mc:faults") {
  const principalId = "local-uid-1000";
  const region = createSmallHouseRegion();
  const policy = createSmallHousePolicy({ worldId });
  const world = new MockWorldAdapter();
  const journal = new InMemoryJournal();

  const reg = await journal.register(
    { kind: "BUILD", request: { goal: "house", worldId, region } },
    principalId,
    `req-${worldId}`,
  );
  if (!reg.ok) throw new Error(reg.error.message);
  const taskId = reg.value.taskId;

  const snap = await observeWorld({
    world,
    worldId,
    region,
    policy,
    signal: new AbortController().signal,
  });
  if (!snap.ok) throw new Error(snap.error.message);
  const planRes = compileBuildPlan({
    taskId,
    design: createSmallHouseDesign(),
    snapshot: snap.value,
    policy,
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  const plan: BuildPlan = planRes.value;

  const now = "2026-12-20T10:00:00.000Z";
  let rev = reg.value.revision;
  for (const [f, t] of [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
  ] as const) {
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-${t}`,
      at: now,
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: f, toPhase: t },
    });
    if (!r.ok) throw new Error(r.error.message);
    rev = r.value.revision;
  }
  const p = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-plan",
    at: now,
    kind: "PLAN",
    payload: { plan, snapshot: snap.value },
  });
  if (!p.ok) throw new Error(p.error.message);
  rev = p.value.revision;
  const aw = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-aw",
    at: now,
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "VALIDATING", toPhase: "AWAITING_APPROVAL" },
  });
  if (!aw.ok) throw new Error(aw.error.message);
  rev = aw.value.revision;
  const ap = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-ap",
    at: now,
    kind: "APPROVAL",
    payload: {
      approvalId: "appr_fault_1",
      approval: {
        taskId,
        planHash: plan.hash,
        worldId,
        region,
        snapshotHash: snap.value.hash,
        policyVersion: policy.version,
        principalId,
        expiresAt: "2026-12-20T10:05:00.000Z",
      },
    },
  });
  if (!ap.ok) throw new Error(ap.error.message);
  rev = ap.value.revision;
  const start = await journal.startExecution({
    taskId,
    approvalId: "appr_fault_1",
    principalId,
    expectedRevision: rev,
  });
  if (!start.ok) throw new Error(start.error.message);
  const executionId = start.value.executionId;
  rev = start.value.revision;
  const ex = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-exec",
    at: now,
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!ex.ok) throw new Error(ex.error.message);
  rev = ex.value.revision;

  let activePermit: SingleUseWritePermit | undefined;
  let cancelled = false;
  let policyOk = true;
  let lockOk = true;
  let journalHealthy = true;
  let remainingBudgetMs = 120_000;

  const syncGate: ExecutionSyncGate = {
    isExecutorOwner: (t, e) => t === taskId && e === executionId,
    getActiveExecutionId: (t) => (t === taskId ? executionId : undefined),
    isShuttingDown: () => false,
    getCurrentPhase: (): TaskPhase => (cancelled ? "CANCELLING" : "EXECUTING"),
    isCancelled: () => cancelled,
    isBudgetExhausted: () => remainingBudgetMs <= 0,
    checkCurrentPolicySync: () =>
      policyOk ? ok(true) : errFrom("POLICY_CHANGED", "Trusted policy changed"),
    checkCapabilitiesSync: (_op: Operation) => ok(true),
    verifyLockHeldSync: () =>
      lockOk ? ok(true) : errFrom("WORLD_UNAVAILABLE", "OS world lock lost"),
    isJournalHealthySync: () => journalHealthy,
    checkQuarantineAllowingSingleActiveIntentSync: (opId) => {
      if (activePermit === undefined) return errFrom("WORLD_QUARANTINED", "no permit");
      const v = verifySingleUseWritePermit(activePermit, {
        taskId,
        executionId,
        worldId,
        operationId: opId,
        planHash: plan.hash,
      });
      if (!v.ok) return v;
      return v.value.state === "ISSUABLE"
        ? ok(true)
        : errFrom("WORLD_QUARANTINED", "permit state invalid");
    },
  };

  const budget: ExecutionBudgetView = {
    remainingMs: () => Math.max(0, remainingBudgetMs),
    nextCallTimeoutMs: () => Math.min(10_000, Math.max(0, remainingBudgetMs)),
    isExhausted: () => remainingBudgetMs <= 0,
  };

  return {
    worldId,
    taskId,
    executionId,
    plan,
    world,
    journal,
    revision: rev,
    syncGate,
    budget,
    setActivePermit: (p: SingleUseWritePermit | undefined) => {
      activePermit = p;
    },
    setCancelled: (v: boolean) => {
      cancelled = v;
    },
    setPolicyOk: (v: boolean) => {
      policyOk = v;
    },
    setLockOk: (v: boolean) => {
      lockOk = v;
    },
    setJournalHealthy: (v: boolean) => {
      journalHealthy = v;
    },
    setRemainingBudgetMs: (ms: number) => {
      remainingBudgetMs = ms;
    },
  };
}

describe("@voxelmind/build-engine sequential execution fault injection matrix (Section 14 & 20)", () => {
  it("injects FAIL_BEFORE_DISPATCH, RETURN_NOT_APPLIED, UNKNOWN_LOST_RESPONSE, UNKNOWN_APPLIED_SILENTLY, DELAYED_APPLY at first (0), middle (40), and last (79) operations with 0 subsequent issues", async () => {
    const positions = [0, 40, 79] as const;

    for (const idx of positions) {
      // 1. FAIL_BEFORE_DISPATCH -> NOT_ISSUED, 0 quarantine, stops immediately
      {
        const f = await createFaultFixture(`mc:fbd-${idx}`);
        const targetOp = f.plan.operations[idx];
        if (!targetOp) throw new Error("missing op");
        f.world.control.injectWriteFault(f.worldId, targetOp.operationId, {
          kind: "FAIL_BEFORE_DISPATCH",
          error: errFrom("WORLD_UNAVAILABLE", "Connection lost before dispatch").error,
        });
        const res = await executeSequentialBuildPlan({
          taskId: f.taskId,
          executionId: f.executionId,
          canonicalWorldId: f.worldId,
          plan: f.plan,
          initialRevision: f.revision,
          worldPort: f.world,
          journal: f.journal,
          syncGate: f.syncGate,
          budget: f.budget,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
          onActiveIntentChanged: f.setActivePermit,
        });
        expect(res.status).toBe("STOPPED");
        if (res.status === "STOPPED") {
          expect(res.ledger.confirmedApplied.length).toBe(idx);
          expect(res.ledger.notIssued).toEqual([targetOp.operationId]);
          expect(res.ledger.unknown.length).toBe(0);
          expect(res.terminalStatus).toBe(idx === 0 ? "FAILED" : "PARTIAL");
          expect(f.world.control.getIssuedCount(f.worldId)).toBe(idx);
          const q = await f.journal.listQuarantined(f.worldId);
          expect(q.ok && q.value.length).toBe(0);
        }
      }

      // 2. RETURN_NOT_APPLIED -> NOT_APPLIED, 0 quarantine, stops immediately
      {
        const f = await createFaultFixture(`mc:rna-${idx}`);
        const targetOp = f.plan.operations[idx];
        if (!targetOp) throw new Error("missing op");
        f.world.control.injectWriteFault(f.worldId, targetOp.operationId, {
          kind: "RETURN_NOT_APPLIED",
        });
        const res = await executeSequentialBuildPlan({
          taskId: f.taskId,
          executionId: f.executionId,
          canonicalWorldId: f.worldId,
          plan: f.plan,
          initialRevision: f.revision,
          worldPort: f.world,
          journal: f.journal,
          syncGate: f.syncGate,
          budget: f.budget,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
          onActiveIntentChanged: f.setActivePermit,
        });
        expect(res.status).toBe("STOPPED");
        if (res.status === "STOPPED") {
          expect(res.ledger.confirmedApplied.length).toBe(idx);
          expect(res.ledger.confirmedNotApplied).toEqual([targetOp.operationId]);
          expect(res.terminalStatus).toBe(idx === 0 ? "FAILED" : "PARTIAL");
          expect(f.world.control.getIssuedCount(f.worldId)).toBe(idx + 1);
          const q = await f.journal.listQuarantined(f.worldId);
          expect(q.ok && q.value.length).toBe(0);
        }
      }

      // 3. UNKNOWN_LOST_RESPONSE -> UNKNOWN, PARTIAL even at idx=0, world quarantined!
      {
        const f = await createFaultFixture(`mc:ulr-${idx}`);
        const targetOp = f.plan.operations[idx];
        if (!targetOp) throw new Error("missing op");
        f.world.control.injectWriteFault(f.worldId, targetOp.operationId, {
          kind: "UNKNOWN_LOST_RESPONSE",
        });
        const res = await executeSequentialBuildPlan({
          taskId: f.taskId,
          executionId: f.executionId,
          canonicalWorldId: f.worldId,
          plan: f.plan,
          initialRevision: f.revision,
          worldPort: f.world,
          journal: f.journal,
          syncGate: f.syncGate,
          budget: f.budget,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
          onActiveIntentChanged: f.setActivePermit,
        });
        expect(res.status).toBe("STOPPED");
        if (res.status === "STOPPED") {
          expect(res.ledger.confirmedApplied.length).toBe(idx);
          expect(res.ledger.unknown).toEqual([targetOp.operationId]);
          expect(res.terminalStatus).toBe("PARTIAL");
          expect(f.world.control.getIssuedCount(f.worldId)).toBe(idx + 1);
          const q = await f.journal.listQuarantined(f.worldId);
          expect(q.ok && q.value.map((x) => x.operationId)).toEqual([targetOp.operationId]);
        }
      }

      // 4. UNKNOWN_APPLIED_SILENTLY -> UNKNOWN, block changed in world, quarantined, 0 further ops
      {
        const f = await createFaultFixture(`mc:uas-${idx}`);
        const targetOp = f.plan.operations[idx];
        if (!targetOp) throw new Error("missing op");
        f.world.control.injectWriteFault(f.worldId, targetOp.operationId, {
          kind: "UNKNOWN_APPLIED_SILENTLY",
        });
        const res = await executeSequentialBuildPlan({
          taskId: f.taskId,
          executionId: f.executionId,
          canonicalWorldId: f.worldId,
          plan: f.plan,
          initialRevision: f.revision,
          worldPort: f.world,
          journal: f.journal,
          syncGate: f.syncGate,
          budget: f.budget,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
          onActiveIntentChanged: f.setActivePermit,
        });
        expect(res.status).toBe("STOPPED");
        if (res.status === "STOPPED") {
          expect(res.ledger.unknown).toEqual([targetOp.operationId]);
          expect(res.terminalStatus).toBe("PARTIAL");
          expect(f.world.control.getBlock(f.worldId, targetOp.position)).toBe(targetOp.after);
          expect(f.world.control.getIssuedCount(f.worldId)).toBe(idx + 1);
        }
      }

      // 5. DELAYED_APPLY -> UNKNOWN, still air until delayed write fires, quarantined, 0 further ops
      {
        const f = await createFaultFixture(`mc:da-${idx}`);
        const targetOp = f.plan.operations[idx];
        if (!targetOp) throw new Error("missing op");
        f.world.control.injectWriteFault(f.worldId, targetOp.operationId, {
          kind: "DELAYED_APPLY",
        });
        const res = await executeSequentialBuildPlan({
          taskId: f.taskId,
          executionId: f.executionId,
          canonicalWorldId: f.worldId,
          plan: f.plan,
          initialRevision: f.revision,
          worldPort: f.world,
          journal: f.journal,
          syncGate: f.syncGate,
          budget: f.budget,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
          onActiveIntentChanged: f.setActivePermit,
        });
        expect(res.status).toBe("STOPPED");
        if (res.status === "STOPPED") {
          expect(res.ledger.unknown).toEqual([targetOp.operationId]);
          expect(res.terminalStatus).toBe("PARTIAL");
          expect(f.world.control.getBlock(f.worldId, targetOp.position)).toBe(MOCK_AIR_BLOCK);
          expect(f.world.control.getIssuedCount(f.worldId)).toBe(idx + 1);
        }
      }
    }
  });

  it("stops immediately on conditional write WORLD_CONFLICT from external mid-execution edit without overwriting the foreign block", async () => {
    const f = await createFaultFixture("mc:ext-conflict");
    const op10 = f.plan.operations[10];
    if (!op10) throw new Error("missing op 10");

    // External actor mutates op10's coordinate after op9 completes!
    const res = await executeSequentialBuildPlan({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      plan: f.plan,
      initialRevision: f.revision,
      worldPort: f.world,
      journal: f.journal,
      syncGate: f.syncGate,
      budget: f.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f.setActivePermit,
      onTrace: (e) => {
        if (e.kind === "OPERATION_COMPLETED" && e.operationIndex === 9) {
          f.world.control.externalEdit(f.worldId, op10.position, MOCK_OAK_PLANKS_BLOCK);
        }
      },
    });

    expect(res.status).toBe("STOPPED");
    if (res.status !== "STOPPED") return;
    expect(res.error.code).toBe("WORLD_CONFLICT");
    expect(res.terminalStatus).toBe("PARTIAL");
    expect(res.ledger.confirmedApplied.length).toBe(10);
    expect(res.ledger.confirmedNotApplied).toEqual([op10.operationId]);
    // Foreign block was NEVER overwritten!
    expect(f.world.control.getBlock(f.worldId, op10.position)).toBe(MOCK_OAK_PLANKS_BLOCK);
    // Subsequent op11..79 were NEVER issued!
    expect(f.world.control.getIssuedCount(f.worldId)).toBe(11);
    const q = await f.journal.listQuarantined(f.worldId);
    expect(q.ok && q.value.length).toBe(0);
  });

  it("handles rogue/faulty adapters (wrong opId, malformed receipt, bypassed dispatch, adapter throw, hanging timeout) and mid-flight policy/lock/journal failures safely", async () => {
    // A. Wrong operationId receipt after send() -> UNKNOWN + quarantined + immediate stop
    {
      const f = await createFaultFixture("mc:wrong-opid");
      const faultyWorld: WorldPort = {
        capabilities: () => f.world.capabilities(),
        read: (...a) => f.world.read(...a),
        resolve: (...a) => f.world.resolve(...a),
        verifyOwnership: (...a) => f.world.verifyOwnership(...a),
        async apply(w, op, dispatch, sig) {
          const r = await f.world.apply(w, op, dispatch, sig);
          if (r.ok) {
            return ok({ operationId: "op-mismatched-other", outcome: "APPLIED" });
          }
          return r;
        },
      };
      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: faultyWorld,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.ledger.unknown.length).toBe(1);
        expect(res.terminalStatus).toBe("PARTIAL");
        expect(f.world.control.getIssuedCount(f.worldId)).toBe(1);
      }
    }

    // B. Rogue adapter returning ok(APPLIED) WITHOUT calling dispatch -> UNKNOWN + quarantined + 0 sends!
    {
      const f = await createFaultFixture("mc:bypass-dispatch");
      const rogueWorld: WorldPort = {
        capabilities: () => f.world.capabilities(),
        read: (...a) => f.world.read(...a),
        resolve: (...a) => f.world.resolve(...a),
        verifyOwnership: (...a) => f.world.verifyOwnership(...a),
        async apply(_w, op) {
          return ok({ operationId: op.operationId, outcome: "APPLIED" } as WriteReceipt);
        },
      };
      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: rogueWorld,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.ledger.unknown.length).toBe(1);
        expect(res.ledger.confirmedApplied.length).toBe(0);
      }
    }

    // C. Adapter throws unhandled exception -> UNKNOWN + quarantined
    {
      const f = await createFaultFixture("mc:adapter-throw");
      const throwWorld: WorldPort = {
        capabilities: () => f.world.capabilities(),
        read: (...a) => f.world.read(...a),
        resolve: (...a) => f.world.resolve(...a),
        verifyOwnership: (...a) => f.world.verifyOwnership(...a),
        async apply() {
          throw new Error("adapter crash");
        },
      };
      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: throwWorld,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.ledger.unknown.length).toBe(1);
      }
    }

    // D. Hanging adapter that ignores AbortSignal -> call timeout fires, disposes dispatch before send, records NOT_ISSUED(TIMEOUT)
    {
      const f = await createFaultFixture("mc:hang-timeout");
      let stashedDispatch: Parameters<WorldPort["apply"]>[2] | undefined;
      const hangWorld: WorldPort = {
        capabilities: () => f.world.capabilities(),
        read: (...a) => f.world.read(...a),
        resolve: (...a) => f.world.resolve(...a),
        verifyOwnership: (...a) => f.world.verifyOwnership(...a),
        async apply(_w, _op, dispatch) {
          stashedDispatch = dispatch;
          return new Promise<never>(() => {
            // Never resolves and ignores AbortSignal
          });
        },
      };

      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: hangWorld,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: {
          remainingMs: () => 50,
          nextCallTimeoutMs: () => 15,
          isExhausted: () => false,
        },
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.error.code).toBe("TIMEOUT");
        expect(res.ledger.notIssued.length).toBe(1);
        expect(res.ledger.confirmedApplied.length).toBe(0);
      }
      // Even if hanging adapter later tries to invoke the stashed dispatch, it is permanently blocked!
      let lateSendCalled = false;
      const lateRes = stashedDispatch?.(() => {
        lateSendCalled = true;
        return undefined;
      });
      expect(lateRes?.ok).toBe(false);
      expect(lateSendCalled).toBe(false);
    }

    // E. Policy change / lock loss during PREPARE_GATE -> NOT_ISSUED, 0 sends on target op
    {
      const f = await createFaultFixture("mc:gate-policy");
      const op3 = f.plan.operations[3];
      if (!op3) throw new Error("missing op 3");
      const gate = createDeferred();
      const applyStarted = createDeferred();
      f.world.control.injectWriteFault(f.worldId, op3.operationId, { kind: "PREPARE_GATE", gate });

      const execPromise = executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: f.world,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
        onTrace: (e) => {
          if (e.kind === "APPLY_START" && e.operationIndex === 3) {
            applyStarted.resolve();
          }
        },
      });

      await applyStarted.promise;
      f.setPolicyOk(false);
      gate.resolve();

      const res = await execPromise;
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.error.code).toBe("POLICY_CHANGED");
        expect(res.ledger.confirmedApplied.length).toBe(3);
        expect(res.ledger.notIssued).toEqual([op3.operationId]);
        expect(f.world.control.getIssuedCount(f.worldId)).toBe(3);
      }
    }

    // F. OS lock loss during execution -> stops immediately before next op
    {
      const f = await createFaultFixture("mc:lock-loss");
      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: f.world,
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
        onTrace: (e) => {
          if (e.kind === "OPERATION_COMPLETED" && e.operationIndex === 4) {
            f.setLockOk(false);
          }
        },
      });
      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.error.code).toBe("WORLD_UNAVAILABLE");
        expect(res.ledger.confirmedApplied.length).toBe(5);
        expect(f.world.control.getIssuedCount(f.worldId)).toBe(5);
      }
    }

    // G. WRITE_RESULT journal append fails after actual write applied -> stops immediately (0 further ops),
    // does NOT count op as confirmedApplied, preserves WRITE_INTENT quarantine!
    {
      const f = await createFaultFixture("mc:wr-fail");
      const failingJournal: JournalPort = new Proxy(f.journal, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (taskId: string, expectedRevision: number, event: JournalAppend) => {
              if (
                event.kind === "WRITE_RESULT" &&
                event.payload.operationId === f.plan.operations[2]?.operationId
              ) {
                return errFrom("JOURNAL_ERROR", "Simulated fsync EIO on WRITE_RESULT");
              }
              return target.append(taskId, expectedRevision, event);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const res = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: f.world,
        journal: failingJournal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T10:00:05.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });

      expect(res.status).toBe("STOPPED");
      if (res.status === "STOPPED") {
        expect(res.storeUncertain).toBe(true);
        expect(res.hasUnresolvedWrite).toBe(true);
        expect(res.error.code).toBe("JOURNAL_ERROR");
        // Only ops 0 & 1 have durable WRITE_RESULT -> op 2 MUST NOT be counted as confirmedApplied!
        expect(res.ledger.confirmedApplied.length).toBe(2);
        expect(res.ledger.hasWriteResultPersistenceFailure).toBe(true);
        // Op 3..79 were NEVER issued!
        expect(f.world.control.getIssuedCount(f.worldId)).toBe(3);
        // Durable WRITE_INTENT for op 2 keeps world quarantined!
        const q = await f.journal.listQuarantined(f.worldId);
        expect(q.ok && q.value.map((x) => x.operationId)).toEqual([
          f.plan.operations[2]?.operationId,
        ]);
      }
    }

    // Ensure MOCK_STONE_BLOCK reference used cleanly
    expect(MOCK_STONE_BLOCK).toBe("minecraft:stone");
  });
});
