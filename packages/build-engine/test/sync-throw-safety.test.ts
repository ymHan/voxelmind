import {
  AIR_BLOCK_ID,
  BUILD_PLAN_SCHEMA_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  computeOperationId,
  computeSnapshotHash,
  errFrom,
  ok,
  sortCellsCanonical,
  type BuildPlan,
  type Operation,
  type RecoveryGuard,
  type Region,
  type Result,
  type TaskPhase,
  type WorldPort,
  type WriteDispatch,
  type WriteReceipt,
} from "@voxelmind/shared";
import { InMemoryJournal, MockWorldAdapter, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import {
  executeSequentialBuildPlan,
  executeSequentialRecoveryPlan,
  verifySingleUseWritePermit,
  type ExecutionBudgetView,
  type ExecutionSyncGate,
  type SingleUseWritePermit,
} from "../src/index.js";

const WORLD_ID = "mc:sync-throw-world";
const PRINCIPAL = "local-uid-1000";
const REGION: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } };

function makeSyncThrowWorld(mode: "BEFORE_DISPATCH" | "AFTER_DISPATCH"): WorldPort {
  const base = new MockWorldAdapter();
  return {
    capabilities: () => base.capabilities(),
    read: (w, r, s) => base.read(w, r, s),
    resolve: (w, opId, s) => base.resolve(w, opId, s),
    verifyOwnership: (w, op, ev, s) => base.verifyOwnership(w, op, ev, s),
    apply(
      _worldId: string,
      _operation: Operation,
      dispatch: WriteDispatch,
      _signal: AbortSignal,
      _recovery?: RecoveryGuard,
    ): Promise<Result<WriteReceipt>> {
      if (mode === "BEFORE_DISPATCH") {
        throw new Error("Simulated synchronous throw BEFORE dispatch");
      }
      const dRes = dispatch(() => undefined);
      if (!dRes.ok) {
        return Promise.resolve(dRes);
      }
      throw new Error("Simulated synchronous throw AFTER dispatch");
    },
  };
}

async function setupJournalTask(plan: BuildPlan) {
  const journal = new InMemoryJournal();
  let sourceTaskId = plan.sourceTaskId;
  if (plan.kind === "RECOVERY") {
    const srcReg = await journal.register(
      { kind: "BUILD", request: { goal: "source build", worldId: WORLD_ID, region: REGION } },
      PRINCIPAL,
      `req-src-${Math.random().toString(36).slice(2)}`,
    );
    if (!srcReg.ok) throw new Error(srcReg.error.message);
    sourceTaskId = srcReg.value.taskId;
    const srcCancelling = await journal.append(sourceTaskId, srcReg.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-src-cancelling-${sourceTaskId}`,
      at: "2026-12-20T11:59:00.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
    });
    if (!srcCancelling.ok) throw new Error(srcCancelling.error.message);
    const srcDone = await journal.append(sourceTaskId, srcCancelling.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-src-term-${sourceTaskId}`,
      at: "2026-12-20T11:59:01.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CANCELLING", toPhase: "CANCELLED" },
    });
    if (!srcDone.ok) throw new Error(srcDone.error.message);
  }

  const reg = await journal.register(
    plan.kind === "BUILD"
      ? { kind: "BUILD", request: { goal: "sync throw test", worldId: WORLD_ID, region: REGION } }
      : { kind: "RECOVERY", sourceTaskId: sourceTaskId ?? "src-task-1" },
    PRINCIPAL,
    `req-${plan.kind}-${Math.random().toString(36).slice(2)}`,
  );
  if (!reg.ok) throw new Error(reg.error.message);

  // Align plan.taskId & hash with registered taskId
  const taskId = reg.value.taskId;
  const fixedOps: Operation[] = plan.operations.map((op) => ({
    ...op,
    operationId:
      plan.kind === "RECOVERY"
        ? computeOperationId({
            kind: "RECOVERY",
            taskId,
            worldId: WORLD_ID,
            sourceOperationId: op.sourceOperationId ?? "src-op-1",
            position: op.position,
            before: op.before,
            after: op.after,
          })
        : computeOperationId({
            kind: "BUILD",
            taskId,
            worldId: WORLD_ID,
            position: op.position,
            before: op.before,
            after: op.after,
          }),
  }));
  const basePlan = {
    schemaVersion: plan.schemaVersion,
    kind: plan.kind,
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
    taskId,
    worldId: WORLD_ID,
    region: REGION,
    snapshotHash: plan.snapshotHash,
    policyVersion: plan.policyVersion,
    target: plan.target,
    operations: fixedOps,
  };
  const finalPlan: BuildPlan = {
    ...basePlan,
    hash: computeBuildPlanHash(basePlan),
  };

  const now = "2026-12-20T12:00:00.000Z";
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

  const snapCells = sortCellsCanonical([
    { position: { x: 0, y: 0, z: 0 }, block: finalPlan.operations[0]?.before ?? AIR_BLOCK_ID },
    { position: { x: 1, y: 0, z: 0 }, block: AIR_BLOCK_ID },
  ]);
  const snapshot = {
    worldId: WORLD_ID,
    region: REGION,
    cells: snapCells,
    observedAt: now,
    hash: computeSnapshotHash({ worldId: WORLD_ID, region: REGION, cells: snapCells }),
  };
  const planWithSnapHashBase = { ...basePlan, snapshotHash: snapshot.hash };
  const readyPlan: BuildPlan = {
    ...planWithSnapHashBase,
    hash: computeBuildPlanHash(planWithSnapHashBase),
  };

  const p = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-plan",
    at: now,
    kind: "PLAN",
    payload: { plan: readyPlan, snapshot },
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

  const approvalId = `appr-${taskId}`;
  const ap = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-ap",
    at: now,
    kind: "APPROVAL",
    payload: {
      approvalId,
      approval: {
        taskId,
        planHash: readyPlan.hash,
        worldId: WORLD_ID,
        region: REGION,
        snapshotHash: snapshot.hash,
        policyVersion: readyPlan.policyVersion,
        principalId: PRINCIPAL,
        expiresAt: "2026-12-20T12:05:00.000Z",
      },
    },
  });
  if (!ap.ok) throw new Error(ap.error.message);
  rev = ap.value.revision;

  const start = await journal.startExecution({
    taskId,
    approvalId,
    principalId: PRINCIPAL,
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
  const syncGate: ExecutionSyncGate = {
    isExecutorOwner: (t, e) => t === taskId && e === start.value.executionId,
    getActiveExecutionId: (t) => (t === taskId ? start.value.executionId : undefined),
    isShuttingDown: () => false,
    getCurrentPhase: (): TaskPhase => "EXECUTING",
    isCancelled: () => false,
    isBudgetExhausted: () => false,
    checkCurrentPolicySync: () => ok(true),
    checkCapabilitiesSync: () => ok(true),
    verifyLockHeldSync: () => ok(true),
    isJournalHealthySync: () => true,
    checkQuarantineAllowingSingleActiveIntentSync: (opId) => {
      if (activePermit === undefined) return errFrom("WORLD_QUARANTINED", "no permit");
      const v = verifySingleUseWritePermit(activePermit, {
        taskId,
        executionId: start.value.executionId,
        worldId: WORLD_ID,
        operationId: opId,
        planHash: readyPlan.hash,
      });
      if (!v.ok) return v;
      return v.value.state === "ISSUABLE"
        ? ok(true)
        : errFrom("WORLD_QUARANTINED", "permit state invalid");
    },
  };
  const budget: ExecutionBudgetView = {
    remainingMs: () => 120_000,
    nextCallTimeoutMs: () => 10_000,
    isExhausted: () => false,
  };

  return {
    journal,
    taskId,
    executionId: start.value.executionId,
    revision: rev,
    plan: readyPlan,
    syncGate,
    budget,
    setActivePermit: (pPermit: SingleUseWritePermit | undefined) => {
      activePermit = pPermit;
    },
  };
}

describe("M2 12 audit regression: synchronous WorldPort.apply() throws classify & persist cleanly", () => {
  it("BUILD executor catches sync throw BEFORE and AFTER dispatch without uncaught exception, conservatively persists WRITE_RESULT(UNKNOWN), and quarantines world", async () => {
    const policy = createSmallHousePolicy({ worldId: WORLD_ID });
    const dummyCells = sortCellsCanonical([
      { position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" },
      { position: { x: 1, y: 0, z: 0 }, block: AIR_BLOCK_ID },
    ]);
    const template: BuildPlan = {
      schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
      kind: "BUILD",
      taskId: "placeholder",
      worldId: WORLD_ID,
      region: REGION,
      snapshotHash: "0".repeat(64),
      policyVersion: policy.version,
      target: dummyCells,
      operations: [
        {
          operationId: "placeholder-op",
          position: { x: 0, y: 0, z: 0 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
      ],
      hash: "0".repeat(64),
    };

    for (const mode of ["BEFORE_DISPATCH", "AFTER_DISPATCH"] as const) {
      const f = await setupJournalTask(template);
      const r = await executeSequentialBuildPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: WORLD_ID,
        plan: f.plan,
        initialRevision: f.revision,
        worldPort: makeSyncThrowWorld(mode),
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T12:00:01.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(r.status).toBe("STOPPED");
      if (r.status !== "STOPPED") return;
      expect(r.terminalStatus).toBe("PARTIAL");
      expect(r.ledger.unknown).toHaveLength(1);
      expect(r.ledger.hasWriteResultPersistenceFailure).toBe(false);

      // Verify WRITE_RESULT(UNKNOWN) was durably persisted (no orphaned WRITE_INTENT)
      const events = await f.journal.read(f.taskId);
      expect(events.ok).toBe(true);
      if (events.ok) {
        const writeResults = events.value.filter((e) => e.kind === "WRITE_RESULT");
        expect(writeResults).toHaveLength(1);
        expect(writeResults[0]?.kind === "WRITE_RESULT" && writeResults[0].payload.outcome).toBe(
          "UNKNOWN",
        );
      }

      const q = await f.journal.listQuarantined(WORLD_ID);
      expect(q.ok && q.value.length === 1).toBe(true);
    }
  });

  it("RECOVERY executor catches sync throw BEFORE and AFTER dispatch without uncaught exception, conservatively persists WRITE_RESULT(UNKNOWN), and quarantines world", async () => {
    const policy = createSmallHousePolicy({ worldId: WORLD_ID });
    const dummyCells = sortCellsCanonical([
      { position: { x: 0, y: 0, z: 0 }, block: AIR_BLOCK_ID },
      { position: { x: 1, y: 0, z: 0 }, block: AIR_BLOCK_ID },
    ]);
    const template: BuildPlan = {
      schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
      kind: "RECOVERY",
      sourceTaskId: "task-src-build-1",
      taskId: "placeholder",
      worldId: WORLD_ID,
      region: REGION,
      snapshotHash: "0".repeat(64),
      policyVersion: policy.version,
      target: dummyCells,
      operations: [
        {
          operationId: "placeholder-rec-op",
          sourceOperationId: "src-op-1",
          position: { x: 0, y: 0, z: 0 },
          before: "minecraft:stone",
          after: AIR_BLOCK_ID,
        },
      ],
      hash: "0".repeat(64),
    };

    const makeGuardMap = (plan: BuildPlan): ReadonlyMap<string, RecoveryGuard> => {
      const op0 = plan.operations[0];
      if (op0 === undefined) throw new Error("missing op0");
      return new Map([
        [
          op0.operationId,
          {
            sourceTaskId: plan.sourceTaskId ?? "task-src-build-1",
            sourceOperationId: "src-op-1",
            ownershipEvidence: "own-ev-sync-throw-test",
          },
        ],
      ]);
    };

    for (const mode of ["BEFORE_DISPATCH", "AFTER_DISPATCH"] as const) {
      const f = await setupJournalTask(template);
      const r = await executeSequentialRecoveryPlan({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: WORLD_ID,
        plan: f.plan,
        recoveryGuardsByOperationId: makeGuardMap(f.plan),
        initialRevision: f.revision,
        worldPort: makeSyncThrowWorld(mode),
        journal: f.journal,
        syncGate: f.syncGate,
        budget: f.budget,
        signal: new AbortController().signal,
        nowIso: () => "2026-12-20T12:00:03.000Z",
        onActiveIntentChanged: f.setActivePermit,
      });
      expect(r.status).toBe("STOPPED");
      if (r.status !== "STOPPED") return;
      expect(r.terminalStatus).toBe("PARTIAL");
      expect(r.ledger.unknown).toHaveLength(1);
      expect(r.ledger.hasWriteResultPersistenceFailure).toBe(false);

      const events = await f.journal.read(f.taskId);
      expect(events.ok).toBe(true);
      if (events.ok) {
        const writeResults = events.value.filter((e) => e.kind === "WRITE_RESULT");
        expect(writeResults).toHaveLength(1);
        expect(writeResults[0]?.kind === "WRITE_RESULT" && writeResults[0].payload.outcome).toBe(
          "UNKNOWN",
        );
      }

      const q = await f.journal.listQuarantined(WORLD_ID);
      expect(q.ok && q.value.length === 1).toBe(true);
    }
  });
});
