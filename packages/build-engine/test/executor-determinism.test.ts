import {
  executeSequentialBuildPlan,
  verifySingleUseWritePermit,
  type ExecutionBudgetView,
  type ExecutionSyncGate,
  type SingleUseWritePermit,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  errFrom,
  ok,
  type BuildPlan,
  type Operation,
  type TaskPhase,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

async function setupDeterminismFixture(worldId: string) {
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
  const plan = planRes.value;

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
      approvalId: "appr_det_1",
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
    approvalId: "appr_det_1",
    principalId,
    expectedRevision: rev,
  });
  if (!start.ok) throw new Error(start.error.message);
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
  let remainingMs = 120_000;

  const syncGate: ExecutionSyncGate = {
    isExecutorOwner: (t, e) => t === taskId && e === start.value.executionId,
    getActiveExecutionId: (t) => (t === taskId ? start.value.executionId : undefined),
    isShuttingDown: () => false,
    getCurrentPhase: (): TaskPhase => "EXECUTING",
    isCancelled: () => false,
    isBudgetExhausted: () => remainingMs <= 0,
    checkCurrentPolicySync: () => ok(true),
    checkCapabilitiesSync: (_op: Operation) => ok(true),
    verifyLockHeldSync: () => ok(true),
    isJournalHealthySync: () => true,
    checkQuarantineAllowingSingleActiveIntentSync: (opId) => {
      if (activePermit === undefined) return errFrom("WORLD_QUARANTINED", "no active permit");
      const v = verifySingleUseWritePermit(activePermit, {
        taskId,
        executionId: start.value.executionId,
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
    remainingMs: () => Math.max(0, remainingMs),
    nextCallTimeoutMs: () => Math.min(10_000, Math.max(0, remainingMs)),
    isExhausted: () => remainingMs <= 0,
  };

  return {
    worldId,
    taskId,
    executionId: start.value.executionId,
    plan,
    world,
    journal,
    revision: rev,
    syncGate,
    budget,
    setActivePermit: (pPermit: SingleUseWritePermit | undefined) => {
      activePermit = pPermit;
    },
    setRemainingMs: (ms: number) => {
      remainingMs = ms;
    },
  };
}

describe("@voxelmind/build-engine executor determinism, ordering integrity, and exact budget deadline boundary", () => {
  it("produces bit-identical operation issue sequences across independent runs and rejects non-canonical (y,x,z) or tampered plans with 0 writes", async () => {
    const f1 = await setupDeterminismFixture("mc:det-run-1");
    const f2 = await setupDeterminismFixture("mc:det-run-2");

    const r1 = await executeSequentialBuildPlan({
      taskId: f1.taskId,
      executionId: f1.executionId,
      canonicalWorldId: f1.worldId,
      plan: f1.plan,
      initialRevision: f1.revision,
      worldPort: f1.world,
      journal: f1.journal,
      syncGate: f1.syncGate,
      budget: f1.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f1.setActivePermit,
    });
    const r2 = await executeSequentialBuildPlan({
      taskId: f2.taskId,
      executionId: f2.executionId,
      canonicalWorldId: f2.worldId,
      plan: f2.plan,
      initialRevision: f2.revision,
      worldPort: f2.world,
      journal: f2.journal,
      syncGate: f2.syncGate,
      budget: f2.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f2.setActivePermit,
    });
    expect(r1.status).toBe("READY_FOR_EVALUATION");
    expect(r2.status).toBe("READY_FOR_EVALUATION");

    const seq1 = f1.world.control
      .getIssuedOperations(f1.worldId)
      .map((o) => `${o.position.y},${o.position.x},${o.position.z}:${o.after}`);
    const seq2 = f2.world.control
      .getIssuedOperations(f2.worldId)
      .map((o) => `${o.position.y},${o.position.x},${o.position.z}:${o.after}`);
    expect(seq1).toEqual(seq2);

    // Reordered plan (even if re-hashed!) is rejected without mutating/re-sorting and 0 writes
    const fBad = await setupDeterminismFixture("mc:det-bad-order");
    const reversedOps = [...fBad.plan.operations].reverse();
    const reorderedBase = {
      schemaVersion: fBad.plan.schemaVersion,
      kind: fBad.plan.kind,
      taskId: fBad.plan.taskId,
      worldId: fBad.plan.worldId,
      region: fBad.plan.region,
      snapshotHash: fBad.plan.snapshotHash,
      policyVersion: fBad.plan.policyVersion,
      target: fBad.plan.target,
      operations: reversedOps,
    };
    const reorderedPlan: BuildPlan = {
      ...reorderedBase,
      hash: computeBuildPlanHash(reorderedBase),
    };
    const rBad = await executeSequentialBuildPlan({
      taskId: fBad.taskId,
      executionId: fBad.executionId,
      canonicalWorldId: fBad.worldId,
      plan: reorderedPlan,
      initialRevision: fBad.revision,
      worldPort: fBad.world,
      journal: fBad.journal,
      syncGate: fBad.syncGate,
      budget: fBad.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: fBad.setActivePermit,
    });
    expect(rBad.status).toBe("STOPPED");
    if (rBad.status === "STOPPED") {
      expect(rBad.error.code).toBe("INVALID_INPUT");
    }
    expect(fBad.world.control.getIssuedCount(fBad.worldId)).toBe(0);
  });

  it("blocks new write issuance at exact execution deadline (remaining === 0) while preserving already-applied writes cleanly", async () => {
    const f = await setupDeterminismFixture("mc:det-budget");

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
        // Right after op 4 finishes, remaining execution budget hits exactly 0ms!
        if (e.kind === "OPERATION_COMPLETED" && e.operationIndex === 4) {
          f.setRemainingMs(0);
        }
      },
    });

    expect(res.status).toBe("STOPPED");
    if (res.status !== "STOPPED") return;
    expect(res.error.code).toBe("TIMEOUT");
    expect(res.terminalStatus).toBe("PARTIAL");
    expect(res.ledger.confirmedApplied.length).toBe(5);
    expect(res.ledger.unknown.length).toBe(0);
    expect(f.world.control.getIssuedCount(f.worldId)).toBe(5);
  });
});
