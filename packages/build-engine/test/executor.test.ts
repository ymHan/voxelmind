import {
  executeSequentialBuildPlan,
  validateBuildPlanForPolicy,
  verifySingleUseWritePermit,
  type ExecutionBudgetView,
  type ExecutionSyncGate,
  type ExecutionTraceEvent,
  type SingleUseWritePermit,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  type Cell,
  type Design,
  type Operation,
  type Policy,
  type Region,
  type TaskPhase,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestPolicy,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

async function prepareExecutingFixture(options?: {
  worldId?: string;
  region?: Region;
  design?: Design;
  policy?: Policy;
  initialCells?: readonly Cell[];
}) {
  const worldId = options?.worldId ?? "mc:exec-unit";
  const principalId = "local-uid-1000";
  const region = options?.region ?? createSmallHouseRegion();
  const design = options?.design ?? createSmallHouseDesign(region.min);
  const policy = options?.policy ?? createSmallHousePolicy({ worldId });

  const world = new MockWorldAdapter();
  if (options?.initialCells !== undefined && options.initialCells.length > 0) {
    world.control.seedBlocks(worldId, options.initialCells);
  }
  const journal = new InMemoryJournal();

  const reg = await journal.register(
    { kind: "BUILD", request: { goal: "build", worldId, region } },
    principalId,
    `req-${worldId}`,
  );
  if (!reg.ok) throw new Error(reg.error.message);
  const taskId = reg.value.taskId;

  const snapRes = await observeWorld({
    world,
    worldId,
    region,
    policy,
    signal: new AbortController().signal,
  });
  if (!snapRes.ok) throw new Error(snapRes.error.message);

  const planRes = compileBuildPlan({
    taskId,
    design,
    snapshot: snapRes.value,
    policy,
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  const plan = planRes.value;

  const now = "2026-12-20T10:00:00.000Z";
  let rev = reg.value.revision;
  for (const [fromPhase, toPhase] of [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
  ] as const) {
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-${toPhase}`,
      at: now,
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase, toPhase },
    });
    if (!r.ok) throw new Error(r.error.message);
    rev = r.value.revision;
  }

  const pRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-plan",
    at: now,
    kind: "PLAN",
    payload: { plan, snapshot: snapRes.value },
  });
  if (!pRes.ok) throw new Error(pRes.error.message);
  rev = pRes.value.revision;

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
      approvalId: "appr_exec_1",
      approval: {
        taskId,
        planHash: plan.hash,
        worldId,
        region,
        snapshotHash: snapRes.value.hash,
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
    approvalId: "appr_exec_1",
    principalId,
    expectedRevision: rev,
  });
  if (!start.ok) throw new Error(start.error.message);
  const executionId = start.value.executionId;
  rev = start.value.revision;

  const execEv = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-exec",
    at: now,
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!execEv.ok) throw new Error(execEv.error.message);
  rev = execEv.value.revision;

  let activePermit: SingleUseWritePermit | undefined;
  const syncGate: ExecutionSyncGate = {
    isExecutorOwner: (t, e) => t === taskId && e === executionId,
    getActiveExecutionId: (t) => (t === taskId ? executionId : undefined),
    isShuttingDown: () => false,
    getCurrentPhase: (): TaskPhase => "EXECUTING",
    isCancelled: () => false,
    isBudgetExhausted: () => false,
    checkCurrentPolicySync: () => ok(true),
    checkCapabilitiesSync: (_op: Operation) => ok(true),
    verifyLockHeldSync: () => ok(true),
    isJournalHealthySync: () => true,
    checkQuarantineAllowingSingleActiveIntentSync: (opId) => {
      if (activePermit === undefined) return errFrom("WORLD_QUARANTINED", "no active permit");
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
        : errFrom("WORLD_QUARANTINED", "permit not issuable");
    },
  };

  const budget: ExecutionBudgetView = {
    remainingMs: () => 120_000,
    nextCallTimeoutMs: () => 10_000,
    isExhausted: () => false,
  };

  return {
    worldId,
    taskId,
    executionId,
    region,
    design,
    policy,
    plan,
    world,
    journal,
    revision: rev,
    syncGate,
    budget,
    setActivePermit: (p: SingleUseWritePermit | undefined) => {
      activePermit = p;
    },
  };
}

function createSolidBlockDesign(region: Region, blockCount: number): Design {
  const target: Cell[] = [];
  let placed = 0;
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const block = placed < blockCount ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK;
        if (block !== MOCK_AIR_BLOCK) placed += 1;
        target.push({ position: { x, y, z }, block });
      }
    }
  }
  return { schemaVersion: "1", region, target };
}

describe("@voxelmind/build-engine executeSequentialBuildPlan", () => {
  it("places all 80 reference house blocks strictly sequentially in (y,x,z) order, preserves strict causal event order, matches all 100 target cells, and hands off to EVALUATING (never COMPLETED)", async () => {
    const f = await prepareExecutingFixture();
    const trace: ExecutionTraceEvent[] = [];
    let currentInFlight = 0;
    let maxInFlight = 0;

    // Wrap WorldPort.apply to assert max concurrency = 1
    const trackedWorld = new Proxy(f.world, {
      get(target, prop, receiver) {
        if (prop === "apply") {
          return async (...args: Parameters<MockWorldAdapter["apply"]>) => {
            currentInFlight += 1;
            maxInFlight = Math.max(maxInFlight, currentInFlight);
            try {
              return await target.apply(...args);
            } finally {
              currentInFlight -= 1;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const originalPlanSnapshot = JSON.stringify(f.plan);

    const res = await executeSequentialBuildPlan({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      plan: f.plan,
      initialRevision: f.revision,
      worldPort: trackedWorld,
      journal: f.journal,
      syncGate: f.syncGate,
      budget: f.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f.setActivePermit,
      onTrace: (e) => trace.push(e),
    });

    expect(res.status).toBe("READY_FOR_EVALUATION");
    if (res.status !== "READY_FOR_EVALUATION") return;

    expect(maxInFlight).toBe(1);
    expect(res.handoff.confirmedApplied.length).toBe(80);
    expect(res.handoff.confirmedNotApplied.length).toBe(0);
    expect(res.handoff.notIssued.length).toBe(0);
    expect(res.handoff.unknown.length).toBe(0);
    expect(res.handoff.target.length).toBe(100);
    expect(JSON.stringify(f.plan)).toBe(originalPlanSnapshot);

    // Verify exact 80 issued writes with 0 duplicates and exact plan operation order
    const issued = f.world.control.getIssuedOperations(f.worldId);
    expect(issued.length).toBe(80);
    expect(issued.map((r) => r.operationId)).toEqual(f.plan.operations.map((o) => o.operationId));
    expect(new Set(issued.map((r) => r.operationId)).size).toBe(80);

    // Verify strict causal order per operation across all 80 operations:
    // WRITE_INTENT_START -> WRITE_INTENT_DURABLE -> APPLY_START -> DISPATCH_CHECK -> SEND_INVOKED -> RECEIPT_RECEIVED -> WRITE_RESULT_START -> WRITE_RESULT_DURABLE -> OPERATION_COMPLETED
    const expectedPerOp = [
      "WRITE_INTENT_START",
      "WRITE_INTENT_DURABLE",
      "APPLY_START",
      "DISPATCH_CHECK",
      "SEND_INVOKED",
      "RECEIPT_RECEIVED",
      "WRITE_RESULT_START",
      "WRITE_RESULT_DURABLE",
      "OPERATION_COMPLETED",
    ];
    expect(trace.length).toBe(80 * expectedPerOp.length);
    for (let i = 0; i < 80; i += 1) {
      const slice = trace.slice(i * expectedPerOp.length, (i + 1) * expectedPerOp.length);
      expect(slice.map((e) => e.kind)).toEqual(expectedPerOp);
      expect(slice.every((e) => e.operationIndex === i)).toBe(true);
      expect(slice.every((e) => e.operationId === f.plan.operations[i]?.operationId)).toBe(true);
    }

    // Verify journal event interleaving: WRITE_INTENT(i) -> WRITE_RESULT(i) -> WRITE_INTENT(i+1)
    const evsRes = await f.journal.read(f.taskId);
    expect(evsRes.ok).toBe(true);
    if (!evsRes.ok) return;
    const writeEvs = evsRes.value.filter(
      (e) => e.kind === "WRITE_INTENT" || e.kind === "WRITE_RESULT",
    );
    expect(writeEvs.length).toBe(160);
    for (let i = 0; i < 80; i += 1) {
      const intentEv = writeEvs[i * 2];
      const resultEv = writeEvs[i * 2 + 1];
      expect(intentEv?.kind).toBe("WRITE_INTENT");
      expect(resultEv?.kind).toBe("WRITE_RESULT");
      if (intentEv?.kind === "WRITE_INTENT" && resultEv?.kind === "WRITE_RESULT") {
        expect(intentEv.payload.operationId).toBe(f.plan.operations[i]?.operationId);
        expect(resultEv.payload.operationId).toBe(f.plan.operations[i]?.operationId);
        expect(resultEv.payload.outcome).toBe("APPLIED");
      }
    }

    // 0 quarantine causes remain
    const q = await f.journal.listQuarantined(f.worldId);
    expect(q.ok && q.value.length).toBe(0);

    // Independent full 100-cell world comparison against reference small house design
    for (const expectedCell of f.design.target) {
      expect(f.world.control.getBlock(f.worldId, expectedCell.position)).toBe(expectedCell.block);
    }
    // Outside-region block untouched
    expect(f.world.control.getBlock(f.worldId, { x: -1, y: 0, z: 0 })).toBe(MOCK_AIR_BLOCK);
  });

  it("handles pre-matched blocks (1 matched -> 79 writes, 40 matched -> 40 writes, 80 already complete -> 0 writes & EVALUATING handoff)", async () => {
    const baseDesign = createSmallHouseDesign();
    const solidTargets = baseDesign.target.filter((c) => c.block !== MOCK_AIR_BLOCK);
    expect(solidTargets.length).toBe(80);

    // 1 matched -> 79 writes
    const f1 = await prepareExecutingFixture({
      worldId: "mc:match-1",
      initialCells: solidTargets.slice(0, 1),
    });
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
    expect(r1.status).toBe("READY_FOR_EVALUATION");
    expect(f1.world.control.getIssuedCount(f1.worldId)).toBe(79);
    for (const c of baseDesign.target) {
      expect(f1.world.control.getBlock(f1.worldId, c.position)).toBe(c.block);
    }

    // 40 matched -> 40 writes
    const f40 = await prepareExecutingFixture({
      worldId: "mc:match-40",
      initialCells: solidTargets.slice(0, 40),
    });
    const r40 = await executeSequentialBuildPlan({
      taskId: f40.taskId,
      executionId: f40.executionId,
      canonicalWorldId: f40.worldId,
      plan: f40.plan,
      initialRevision: f40.revision,
      worldPort: f40.world,
      journal: f40.journal,
      syncGate: f40.syncGate,
      budget: f40.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f40.setActivePermit,
    });
    expect(r40.status).toBe("READY_FOR_EVALUATION");
    expect(f40.world.control.getIssuedCount(f40.worldId)).toBe(40);
    for (const c of baseDesign.target) {
      expect(f40.world.control.getBlock(f40.worldId, c.position)).toBe(c.block);
    }

    // 80 already complete -> 0 writes, 0 WRITE_INTENT, 0 WRITE_RESULT, handed off with all 100 targets!
    const f80 = await prepareExecutingFixture({
      worldId: "mc:match-80",
      initialCells: solidTargets,
    });
    const r80 = await executeSequentialBuildPlan({
      taskId: f80.taskId,
      executionId: f80.executionId,
      canonicalWorldId: f80.worldId,
      plan: f80.plan,
      initialRevision: f80.revision,
      worldPort: f80.world,
      journal: f80.journal,
      syncGate: f80.syncGate,
      budget: f80.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f80.setActivePermit,
    });
    expect(r80.status).toBe("READY_FOR_EVALUATION");
    if (r80.status === "READY_FOR_EVALUATION") {
      expect(r80.handoff.confirmedApplied.length).toBe(0);
      expect(r80.handoff.target.length).toBe(100);
    }
    expect(f80.world.control.getIssuedCount(f80.worldId)).toBe(0);
    const evs80 = await f80.journal.read(f80.taskId);
    expect(
      evs80.ok &&
        evs80.value.filter((e) => e.kind === "WRITE_INTENT" || e.kind === "WRITE_RESULT").length,
    ).toBe(0);
  });

  it("handles negative origin, shifted origin with outside-region preservation, max 512 operations, and rejects 513 operations in validation with 0 writes", async () => {
    // Negative origin (-10, -5, -20)
    const negRegion: Region = { min: { x: -10, y: -5, z: -20 }, max: { x: -6, y: -2, z: -16 } };
    const negDesign = createSmallHouseDesign(negRegion.min);
    const fNeg = await prepareExecutingFixture({
      worldId: "mc:neg-origin",
      region: negRegion,
      design: negDesign,
      policy: createTestPolicy({ worldId: "mc:neg-origin", region: negRegion }),
    });
    const rNeg = await executeSequentialBuildPlan({
      taskId: fNeg.taskId,
      executionId: fNeg.executionId,
      canonicalWorldId: fNeg.worldId,
      plan: fNeg.plan,
      initialRevision: fNeg.revision,
      worldPort: fNeg.world,
      journal: fNeg.journal,
      syncGate: fNeg.syncGate,
      budget: fNeg.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: fNeg.setActivePermit,
    });
    expect(rNeg.status).toBe("READY_FOR_EVALUATION");
    expect(fNeg.world.control.getIssuedCount(fNeg.worldId)).toBe(80);
    for (const c of negDesign.target) {
      expect(fNeg.world.control.getBlock(fNeg.worldId, c.position)).toBe(c.block);
    }

    // Shifted origin (100, 64, -50) with outside-region sentinel blocks preserved
    const shiftedRegion: Region = {
      min: { x: 100, y: 64, z: -50 },
      max: { x: 104, y: 67, z: -46 },
    };
    const shiftedDesign = createSmallHouseDesign(shiftedRegion.min);
    const outsideSentinel = { position: { x: 99, y: 64, z: -50 }, block: MOCK_OAK_PLANKS_BLOCK };
    const fShift = await prepareExecutingFixture({
      worldId: "mc:shifted-origin",
      region: shiftedRegion,
      design: shiftedDesign,
      policy: createTestPolicy({ worldId: "mc:shifted-origin", region: shiftedRegion }),
      initialCells: [outsideSentinel],
    });
    const rShift = await executeSequentialBuildPlan({
      taskId: fShift.taskId,
      executionId: fShift.executionId,
      canonicalWorldId: fShift.worldId,
      plan: fShift.plan,
      initialRevision: fShift.revision,
      worldPort: fShift.world,
      journal: fShift.journal,
      syncGate: fShift.syncGate,
      budget: fShift.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: fShift.setActivePermit,
    });
    expect(rShift.status).toBe("READY_FOR_EVALUATION");
    expect(fShift.world.control.getIssuedCount(fShift.worldId)).toBe(80);
    expect(fShift.world.control.getBlock(fShift.worldId, outsideSentinel.position)).toBe(
      MOCK_OAK_PLANKS_BLOCK,
    );

    // Max 512 operations (8x8x8 = 512)
    const maxRegion: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } };
    const design512 = createSolidBlockDesign(maxRegion, 512);
    const policy512 = createTestPolicy({
      worldId: "mc:max-512",
      region: maxRegion,
      maxChanges: 512,
    });
    const f512 = await prepareExecutingFixture({
      worldId: "mc:max-512",
      region: maxRegion,
      design: design512,
      policy: policy512,
    });
    expect(f512.plan.operations.length).toBe(512);
    const r512 = await executeSequentialBuildPlan({
      taskId: f512.taskId,
      executionId: f512.executionId,
      canonicalWorldId: f512.worldId,
      plan: f512.plan,
      initialRevision: f512.revision,
      worldPort: f512.world,
      journal: f512.journal,
      syncGate: f512.syncGate,
      budget: f512.budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T10:00:05.000Z",
      onActiveIntentChanged: f512.setActivePermit,
    });
    expect(r512.status).toBe("READY_FOR_EVALUATION");
    expect(f512.world.control.getIssuedCount(f512.worldId)).toBe(512);
    expect(
      new Set(f512.world.control.getIssuedOperations(f512.worldId).map((o) => o.operationId)).size,
    ).toBe(512);

    // 513 operations rejected during compile/policy validation -> 0 writes!
    const region513: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 8, y: 7, z: 7 } };
    const design513 = createSolidBlockDesign(region513, 513);
    const world513 = new MockWorldAdapter();
    const policy513 = createTestPolicy({
      worldId: "mc:over-513",
      region: region513,
      maxChanges: 512,
    });
    const snap513 = await observeWorld({
      world: world513,
      worldId: "mc:over-513",
      region: region513,
      policy: policy513,
      signal: new AbortController().signal,
    });
    expect(snap513.ok).toBe(true);
    if (snap513.ok) {
      const compiled513 = compileBuildPlan({
        taskId: "task-513",
        design: design513,
        snapshot: snap513.value,
        policy: { ...policy513, maxChanges: 600 },
      });
      if (compiled513.ok) {
        const val513 = validateBuildPlanForPolicy({
          expectedTaskId: "task-513",
          request: { goal: "513", worldId: "mc:over-513", region: region513 },
          design: design513,
          snapshot: snap513.value,
          plan: compiled513.value,
          policy: policy513,
          capabilities: world513.capabilities(),
        });
        expect(val513.ok).toBe(false);
        if (!val513.ok) expect(val513.error.code).toBe("LIMIT_EXCEEDED");
      }
      expect(world513.control.getIssuedCount()).toBe(0);
    }
  });
});
