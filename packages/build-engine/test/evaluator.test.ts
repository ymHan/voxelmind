import {
  compareTargetAgainstSnapshot,
  evaluateBuildPlanAfterExecution,
  type EvaluationHandoffPayload,
  type ExecutionBudgetView,
  type ExecutionCallScheduler,
  type ExecutionSyncGate,
} from "@voxelmind/build-engine";
import {
  AIR_BLOCK_ID,
  EVIDENCE_CONTRACT_VERSION,
  errFrom,
  ok,
  type BuildPlan,
  type ObservationReceipt,
  type Snapshot,
  type WorldPort,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

const WORLD_ID = "mc:eval-unit-world";

function createTestScheduler() {
  let monoMs = 1_000_000;
  let nextId = 1;
  const timers = new Map<
    number,
    { id: number; fireAt: number; cb: () => void; cancelled: boolean }
  >();

  const scheduler: ExecutionCallScheduler & {
    nowMonoMs(): number;
    advanceAndFlush(deltaMs: number): Promise<void>;
    getPendingCount(): number;
  } = {
    nowMonoMs: () => monoMs,
    getPendingCount: () => timers.size,
    setTimeout(callback, delayMs) {
      const id = nextId++;
      const entry = {
        id,
        fireAt: monoMs + Math.max(0, Math.floor(delayMs)),
        cb: callback,
        cancelled: false,
      };
      timers.set(id, entry);
      return {
        cancel() {
          entry.cancelled = true;
          timers.delete(id);
        },
      };
    },
    async advanceAndFlush(deltaMs: number) {
      monoMs += deltaMs;
      for (;;) {
        const due = [...timers.values()]
          .filter((t) => !t.cancelled && t.fireAt <= monoMs)
          .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
        if (due.length === 0) break;
        for (const entry of due) {
          if (entry.cancelled) continue;
          timers.delete(entry.id);
          entry.cb();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
    },
  };
  return scheduler;
}

async function compileSmallHouseFixture(world: MockWorldAdapter, taskId = "task-eval-1") {
  const region = createSmallHouseRegion();
  const policy = createSmallHousePolicy({ worldId: WORLD_ID });
  const snapRes = await world.read(WORLD_ID, region, new AbortController().signal);
  if (!snapRes.ok) throw new Error(snapRes.error.message);
  const planRes = compileBuildPlan({
    taskId,
    design: createSmallHouseDesign(),
    snapshot: snapRes.value,
    policy,
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  return { plan: planRes.value, initialSnapshot: snapRes.value, policy, region };
}

function makeBudgetView(
  getNowMono: () => number,
  startedMono: number,
  maxMs = 120_000,
): ExecutionBudgetView {
  const deadline = startedMono + maxMs;
  return {
    remainingMs: () => Math.max(0, deadline - getNowMono()),
    nextCallTimeoutMs: () => Math.min(10_000, Math.max(0, deadline - getNowMono())),
    isExhausted: () => getNowMono() >= deadline,
  };
}

function makeEvalSyncGate(overrides: Partial<ExecutionSyncGate> = {}): ExecutionSyncGate {
  return {
    isExecutorOwner: () => true,
    getActiveExecutionId: () => "exec-eval-1",
    isShuttingDown: () => false,
    getCurrentPhase: () => "EVALUATING",
    isCancelled: () => false,
    isBudgetExhausted: () => false,
    checkCurrentPolicySync: () => ok(true),
    checkCapabilitiesSync: () => ok(true),
    verifyLockHeldSync: () => ok(true),
    isJournalHealthySync: () => true,
    checkQuarantineAllowingSingleActiveIntentSync: () => ok(true),
    ...overrides,
  };
}

function makeHandoff(plan: BuildPlan): EvaluationHandoffPayload {
  return {
    taskId: plan.taskId,
    executionId: "exec-eval-1",
    canonicalWorldId: WORLD_ID,
    revision: 10,
    plan,
    target: plan.target,
    confirmedApplied: plan.operations.map((o) => o.operationId),
    confirmedNotApplied: [],
    notIssued: [],
    unknown: [],
    ownershipEvidenceByOperationId: {},
    remainingExecutionMs: 100_000,
    handedOffAt: "2026-12-20T10:00:00.000Z",
  };
}

describe("@voxelmind/build-engine M2 09 evaluator (FR-09 / AT-01)", () => {
  it("compareTargetAgainstSnapshot: verifies all 100 target cells deterministically, detects pre-matched & explicit-air tampering, and marks untrusted observations fully unverified", async () => {
    const world = new MockWorldAdapter();
    // Pre-populate (0,0,0) with minecraft:stone so it is omitted from operations (79 ops, 100 target cells!)
    world.control.externalEdit(WORLD_ID, { x: 0, y: 0, z: 0 }, "minecraft:stone");
    const { plan, region } = await compileSmallHouseFixture(world);
    expect(plan.operations.length).toBe(79);
    expect(plan.target.length).toBe(100);

    // Apply all 79 planned blocks directly to simulate execution completion
    for (const op of plan.operations) {
      world.control.externalEdit(WORLD_ID, op.position, op.after);
    }

    // 1. Clean 100/100 match (including 1 pre-matched solid + 20 explicit air cells)
    const ev1 = await world.readWithEvidence(WORLD_ID, region, new AbortController().signal);
    expect(ev1.ok).toBe(true);
    if (!ev1.ok) return;
    const receipt1: ObservationReceipt = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: ev1.value.observationId,
      worldId: WORLD_ID,
      region,
      snapshotHash: ev1.value.snapshot.hash,
      startedAt: ev1.value.startedAt,
      observedAt: ev1.value.snapshot.observedAt,
      startedAfterCommitSeq: 5,
      adapterProvenance: ev1.value.adapterProvenance,
      ...(ev1.value.causalSeq !== undefined ? { causalSeq: ev1.value.causalSeq } : {}),
    };

    const okComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: ev1.value.snapshot,
      observationReceipt: receipt1,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      minObservedCommitSeq: 5,
    });
    expect(okComp.observationTrusted).toBe(true);
    expect(okComp.matchedCount).toBe(100);
    expect(okComp.targetMismatches).toEqual([]);
    expect(okComp.targetUnverified).toEqual([]);
    expect(okComp.error).toBeUndefined();

    // 2. Tamper pre-matched block (0,0,0) (omitted from operations!) AND explicit doorway air (2,1,0)
    world.control.externalEdit(WORLD_ID, { x: 0, y: 0, z: 0 }, AIR_BLOCK_ID);
    world.control.externalEdit(WORLD_ID, { x: 2, y: 1, z: 0 }, "minecraft:stone");
    const snapTampered = await world.read(WORLD_ID, region, new AbortController().signal);
    if (!snapTampered.ok) throw new Error(snapTampered.error.message);

    const mismatchComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: snapTampered.value,
    });
    expect(mismatchComp.observationTrusted).toBe(true);
    expect(mismatchComp.matchedCount).toBe(98);
    expect(mismatchComp.targetUnverified).toEqual([]);
    // Canonical (y, x, z) order: (0,0,0) before (2,1,0)
    expect(mismatchComp.targetMismatches).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 1, z: 0 },
    ]);
    expect(mismatchComp.error?.code).toBe("VERIFICATION_FAILED");

    // 3. Untrusted observations (tampered hash, forged provenance, stale commitSeq, missing snapshot) -> 100 unverified, 0 mismatches
    const forgedReceipt: ObservationReceipt = {
      ...receipt1,
      adapterProvenance: "forged-provenance-token",
    };
    const forgedComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: ev1.value.snapshot,
      observationReceipt: forgedReceipt,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(forgedComp.observationTrusted).toBe(false);
    expect(forgedComp.targetMismatches).toEqual([]);
    expect(forgedComp.targetUnverified.length).toBe(100);
    expect(forgedComp.error?.code).toBe("FORBIDDEN");

    const staleSeqComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: ev1.value.snapshot,
      observationReceipt: { ...receipt1, startedAfterCommitSeq: 4 },
      minObservedCommitSeq: 5,
    });
    expect(staleSeqComp.observationTrusted).toBe(false);
    expect(staleSeqComp.targetUnverified.length).toBe(100);

    const badHashSnap: Snapshot = { ...ev1.value.snapshot, hash: "0".repeat(64) };
    const badHashComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: badHashSnap,
    });
    expect(badHashComp.observationTrusted).toBe(false);
    expect(badHashComp.targetUnverified.length).toBe(100);

    const missingComp = compareTargetAgainstSnapshot({
      plan,
      canonicalWorldId: WORLD_ID,
      snapshot: undefined,
      readError: errFrom("WORLD_UNAVAILABLE", "connection lost").error,
    });
    expect(missingComp.observationTrusted).toBe(false);
    expect(missingComp.targetUnverified.length).toBe(100);
    expect(missingComp.error?.code).toBe("WORLD_UNAVAILABLE");
  });

  it("evaluateBuildPlanAfterExecution: enforces deadline - 1ms / deadline / deadline + 1ms, AbortSignal-ignoring timeout, post-compute deadline, policy change, and 0 world writes", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown): void => {
      unhandled.push(r);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const world = new MockWorldAdapter();
      const { plan } = await compileSmallHouseFixture(world);
      for (const op of plan.operations) {
        world.control.externalEdit(WORLD_ID, op.position, op.after);
      }
      const journal = new InMemoryJournal();
      const handoff = makeHandoff(plan);

      // 1. Exact deadline - 1ms -> COMPLETED (0 writes!)
      {
        const sched = createTestScheduler();
        const startMono = sched.nowMonoMs();
        await sched.advanceAndFlush(119_999); // remaining === 1ms
        const budget = makeBudgetView(() => sched.nowMonoMs(), startMono);
        const res = await evaluateBuildPlanAfterExecution({
          handoff,
          worldPort: world,
          journal,
          syncGate: makeEvalSyncGate({ isBudgetExhausted: () => budget.isExhausted() }),
          budget,
          scheduler: sched,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:01:59.999Z",
          observationProvenanceVerifier: world.control.verifyObservationProvenance,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value.terminalStatus).toBe("COMPLETED");
          expect(res.value.summary.status).toBe("COMPLETED");
          expect(res.value.summary.targetMismatches).toEqual([]);
          expect(res.value.summary.targetUnverified).toEqual([]);
          expect(res.value.summary.errors).toEqual([]);
        }
        expect(world.control.getIssuedCount(WORLD_ID)).toBe(0);
        expect(sched.getPendingCount()).toBe(0);
      }

      // 2. Exact deadline (120,000ms) and deadline + 1ms -> TIMEOUT without calling worldPort.read()!
      for (const delta of [120_000, 120_001]) {
        const sched = createTestScheduler();
        const startMono = sched.nowMonoMs();
        await sched.advanceAndFlush(delta);
        const budget = makeBudgetView(() => sched.nowMonoMs(), startMono);
        let readCalls = 0;
        const spyWorld: WorldPort = {
          capabilities: () => world.capabilities(),
          read: (...a) => {
            readCalls += 1;
            return world.read(...a);
          },
          readWithEvidence: (...a) => {
            readCalls += 1;
            return world.readWithEvidence(...a);
          },
          apply: (...a) => world.apply(...a),
          resolve: (...a) => world.resolve(...a),
          verifyOwnership: (...a) => world.verifyOwnership(...a),
        };
        const res = await evaluateBuildPlanAfterExecution({
          handoff,
          worldPort: spyWorld,
          journal,
          syncGate: makeEvalSyncGate({ isBudgetExhausted: () => budget.isExhausted() }),
          budget,
          scheduler: sched,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:02:00.000Z",
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value.terminalStatus).toBe("PARTIAL");
          expect(res.value.summary.errors[0]?.code).toBe("TIMEOUT");
          expect(res.value.summary.targetUnverified.length).toBe(100);
        }
        expect(readCalls).toBe(0);
      }

      // 3. AbortSignal-ignoring read adapter times out at min(10s, remaining) -> PARTIAL(TIMEOUT), 0 unhandled rejections!
      {
        const sched = createTestScheduler();
        const startMono = sched.nowMonoMs();
        await sched.advanceAndFlush(117_000); // 3,000ms remaining (< 10,000ms maxCallMs)
        const budget = makeBudgetView(() => sched.nowMonoMs(), startMono);
        const readEntered = createDeferred();
        let rejectLate: ((e: Error) => void) | undefined;

        const hangWorld: WorldPort = {
          capabilities: () => world.capabilities(),
          read: () => {
            readEntered.resolve();
            return new Promise((_res, rej) => {
              rejectLate = rej;
            });
          },
          readWithEvidence: () => {
            readEntered.resolve();
            return new Promise((_res, rej) => {
              rejectLate = rej;
            });
          },
          apply: (...a) => world.apply(...a),
          resolve: (...a) => world.resolve(...a),
          verifyOwnership: (...a) => world.verifyOwnership(...a),
        };

        const evalPromise = evaluateBuildPlanAfterExecution({
          handoff,
          worldPort: hangWorld,
          journal,
          syncGate: makeEvalSyncGate({ isBudgetExhausted: () => budget.isExhausted() }),
          budget,
          scheduler: sched,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:02:00.000Z",
        });
        await readEntered.promise;
        await sched.advanceAndFlush(3_000);

        const res = await evalPromise;
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value.terminalStatus).toBe("PARTIAL");
          expect(res.value.summary.errors[0]?.code).toBe("TIMEOUT");
          expect(res.value.summary.targetUnverified.length).toBe(100);
        }
        rejectLate?.(new Error("late read socket failure"));
        await new Promise((r) => setTimeout(r, 10));
        expect(unhandled.length).toBe(0);
        expect(sched.getPendingCount()).toBe(0);
      }

      // 4. Policy change during read -> PARTIAL(POLICY_CHANGED), NEVER COMPLETED!
      {
        const sched = createTestScheduler();
        const startMono = sched.nowMonoMs();
        const budget = makeBudgetView(() => sched.nowMonoMs(), startMono);
        let policyChanged = false;
        const mutatingWorld: WorldPort = {
          capabilities: () => world.capabilities(),
          read: (...a) => world.read(...a),
          readWithEvidence: async (...a) => {
            const r = await world.readWithEvidence(...a);
            policyChanged = true;
            return r;
          },
          apply: (...a) => world.apply(...a),
          resolve: (...a) => world.resolve(...a),
          verifyOwnership: (...a) => world.verifyOwnership(...a),
        };

        const res = await evaluateBuildPlanAfterExecution({
          handoff,
          worldPort: mutatingWorld,
          journal,
          syncGate: makeEvalSyncGate({
            checkCurrentPolicySync: () =>
              policyChanged ? errFrom("POLICY_CHANGED", "policy mutated during eval") : ok(true),
          }),
          budget,
          scheduler: sched,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:00:05.000Z",
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value.terminalStatus).toBe("PARTIAL");
          expect(res.value.summary.errors[0]?.code).toBe("POLICY_CHANGED");
        }
      }

      // 5. Deadline arrives during evaluation computation (right after read completes) -> PARTIAL(TIMEOUT)!
      {
        const sched = createTestScheduler();
        const startMono = sched.nowMonoMs();
        const budget = makeBudgetView(() => sched.nowMonoMs(), startMono);
        const res = await evaluateBuildPlanAfterExecution({
          handoff,
          worldPort: world,
          journal,
          syncGate: makeEvalSyncGate({ isBudgetExhausted: () => budget.isExhausted() }),
          budget,
          scheduler: sched,
          signal: new AbortController().signal,
          nowIso: () => "2026-12-20T10:02:00.000Z",
          onTrace: (ev) => {
            if (ev.kind === "EVALUATION_COMPUTED") {
              void sched.advanceAndFlush(120_000);
            }
          },
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value.terminalStatus).toBe("PARTIAL");
          expect(res.value.summary.errors[0]?.code).toBe("TIMEOUT");
        }
      }
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });
});
