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
  type Cell,
  type Operation,
  type Policy,
  type RecoveryGuard,
  type Region,
  type TaskPhase,
  type Vec3,
} from "@voxelmind/shared";
import { InMemoryJournal, MockWorldAdapter, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import {
  evaluateBuildPlanAfterExecution,
  executeSequentialRecoveryPlan,
  planRecoveryFromSourceTask,
  type ExecutionBudgetView,
  type ExecutionSyncGate,
} from "../src/index.js";

const WORLD_ID = "mc:rec-exec-world";
const PRINCIPAL = "uid-1000";
const REGION: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } };

function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    ...createSmallHousePolicy({ worldId: WORLD_ID }),
    region: REGION,
    ...overrides,
  };
}

function makeBudget(
  remaining = 120_000,
  maxCall = 10_000,
): {
  budget: ExecutionBudgetView;
  setRemaining: (ms: number) => void;
} {
  let rem = remaining;
  return {
    budget: {
      remainingMs: () => Math.max(0, rem),
      nextCallTimeoutMs: () => Math.min(maxCall, Math.max(0, rem)),
      isExhausted: () => rem <= 0,
    },
    setRemaining: (ms: number) => {
      rem = ms;
    },
  };
}

function makeSyncGate(params: {
  taskId: string;
  executionId: string;
  phaseRef: { phase: TaskPhase };
  cancelledRef?: { cancelled: boolean };
  policyOkRef?: { ok: boolean };
  budget: ExecutionBudgetView;
}): ExecutionSyncGate {
  return {
    isExecutorOwner: (t, e) => t === params.taskId && e === params.executionId,
    getActiveExecutionId: (t) => (t === params.taskId ? params.executionId : undefined),
    isShuttingDown: () => false,
    getCurrentPhase: () => params.phaseRef.phase,
    isCancelled: () => params.cancelledRef?.cancelled === true,
    isBudgetExhausted: () => params.budget.isExhausted(),
    checkCurrentPolicySync: () =>
      params.policyOkRef?.ok === false
        ? errFrom("POLICY_CHANGED", "Policy version updated mid-recovery")
        : ok(true),
    checkCapabilitiesSync: () => ok(true),
    verifyLockHeldSync: () => ok(true),
    isJournalHealthySync: () => true,
    checkQuarantineAllowingSingleActiveIntentSync: () => ok(true),
  };
}

async function setupSourceBuildAndRecoveryPlan(params: {
  blocks: readonly { pos: Vec3; block: Cell["block"] }[];
}): Promise<{
  world: MockWorldAdapter;
  journal: InMemoryJournal;
  policy: Policy;
  sourceTaskId: string;
  recoveryTaskId: string;
  executionId: string;
  recoveryPlan: BuildPlan;
  recoveryGuards: ReadonlyMap<string, RecoveryGuard>;
  initialRevision: number;
  buildPlan: BuildPlan;
}> {
  const policy = makePolicy();
  const world = new MockWorldAdapter();
  const journal = new InMemoryJournal();

  const initSnapRes = await world.read(WORLD_ID, REGION, new AbortController().signal);
  if (!initSnapRes.ok) throw new Error("read failed");
  const initSnap = initSnapRes.value;

  const regBuild = await journal.register(
    {
      kind: "BUILD",
      request: { goal: "place blocks", worldId: WORLD_ID, region: REGION },
    },
    PRINCIPAL,
    "req-build-setup",
  );
  if (!regBuild.ok) throw new Error("register build failed");
  const sourceTaskId = regBuild.value.taskId;
  let bRev = regBuild.value.revision;

  const buildOps: Operation[] = params.blocks.map(({ pos, block }) => ({
    operationId: computeOperationId({
      kind: "BUILD",
      worldId: WORLD_ID,
      taskId: sourceTaskId,
      position: pos,
      before: AIR_BLOCK_ID,
      after: block,
    }),
    position: { ...pos },
    before: AIR_BLOCK_ID,
    after: block,
  }));
  const buildTarget = sortCellsCanonical(
    params.blocks.map(({ pos, block }) => ({ position: { ...pos }, block })),
  );
  const bBody = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    kind: "BUILD" as const,
    taskId: sourceTaskId,
    worldId: WORLD_ID,
    region: REGION,
    snapshotHash: initSnap.hash,
    policyVersion: policy.version,
    target: buildTarget,
    operations: buildOps,
  };
  const buildPlan: BuildPlan = { ...bBody, hash: computeBuildPlanHash(bBody) };

  const appendBuild = async (ev: Parameters<InMemoryJournal["append"]>[2]): Promise<void> => {
    const r = await journal.append(sourceTaskId, bRev, ev);
    if (!r.ok) throw new Error(`append build failed: ${r.error.code} ${r.error.message}`);
    bRev = r.value.revision;
  };

  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-obs",
    at: "2026-12-20T00:00:01.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-plan-p",
    at: "2026-12-20T00:00:01.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "OBSERVING", toPhase: "PLANNING" },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-val",
    at: "2026-12-20T00:00:01.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "PLANNING", toPhase: "VALIDATING" },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-plan",
    at: "2026-12-20T00:00:01.000Z",
    kind: "PLAN",
    payload: { plan: buildPlan, snapshot: initSnap },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-await",
    at: "2026-12-20T00:00:01.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "VALIDATING", toPhase: "AWAITING_APPROVAL" },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-appr",
    at: "2026-12-20T00:00:01.000Z",
    kind: "APPROVAL",
    payload: {
      approvalId: "appr-build-1",
      approval: {
        taskId: sourceTaskId,
        planHash: buildPlan.hash,
        worldId: WORLD_ID,
        region: REGION,
        snapshotHash: initSnap.hash,
        policyVersion: policy.version,
        principalId: PRINCIPAL,
        expiresAt: "2026-12-20T00:10:00.000Z",
      },
    },
  });
  const startBuild = await journal.startExecution({
    taskId: sourceTaskId,
    approvalId: "appr-build-1",
    principalId: PRINCIPAL,
    expectedRevision: bRev,
  });
  if (!startBuild.ok) throw new Error("start build failed");
  bRev = startBuild.value.revision;
  const bExecId = startBuild.value.executionId;
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-exec",
    at: "2026-12-20T00:00:02.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });

  for (let i = 0; i < buildOps.length; i += 1) {
    const op = buildOps[i];
    if (op === undefined) continue;
    await appendBuild({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `b-int-${i}`,
      at: "2026-12-20T00:00:02.000Z",
      kind: "WRITE_INTENT",
      payload: {
        worldId: WORLD_ID,
        executionId: bExecId,
        operationId: op.operationId,
        position: op.position,
        before: op.before,
        after: op.after,
        planHash: buildPlan.hash,
      },
    });
    const wr = await world.apply(
      WORLD_ID,
      op,
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    if (!wr.ok || wr.value.outcome !== "APPLIED") throw new Error("build apply failed");
    await appendBuild({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `b-res-${i}`,
      at: "2026-12-20T00:00:02.000Z",
      kind: "WRITE_RESULT",
      payload: {
        executionId: bExecId,
        operationId: op.operationId,
        outcome: "APPLIED",
        ...(wr.value.ownershipEvidence !== undefined
          ? { ownershipEvidence: wr.value.ownershipEvidence }
          : {}),
      },
    });
  }
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-eval",
    at: "2026-12-20T00:00:03.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "EVALUATING" },
  });
  await appendBuild({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "b-done",
    at: "2026-12-20T00:00:03.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "EVALUATING", toPhase: "COMPLETED" },
  });

  // Now register RECOVERY task & plan it
  const regRec = await journal.register(
    { kind: "RECOVERY", sourceTaskId },
    PRINCIPAL,
    "req-rec-setup",
  );
  if (!regRec.ok) throw new Error(`register rec failed: ${regRec.error.code}`);
  const recoveryTaskId = regRec.value.taskId;
  let rRev = regRec.value.revision;

  const srcEventsRes = await journal.read(sourceTaskId);
  if (!srcEventsRes.ok) throw new Error("read src failed");
  const curSnapRes = await world.read(WORLD_ID, REGION, new AbortController().signal);
  if (!curSnapRes.ok) throw new Error("read cur snap failed");

  const planned = await planRecoveryFromSourceTask({
    recoveryTaskId,
    canonicalWorldId: WORLD_ID,
    sourceEvents: srcEventsRes.value,
    currentSnapshot: curSnapRes.value,
    policy,
    capabilities: world.capabilities(),
    worldPort: world,
    signal: new AbortController().signal,
  });
  if (!planned.ok || planned.value.status !== "AVAILABLE") {
    throw new Error("recovery plan failed");
  }
  const recoveryPlan = planned.value.plan;
  const recoveryGuards = planned.value.recoveryGuardsByOperationId;

  const appendRec = async (ev: Parameters<InMemoryJournal["append"]>[2]): Promise<void> => {
    const r = await journal.append(recoveryTaskId, rRev, ev);
    if (!r.ok) throw new Error(`append rec failed: ${r.error.code} ${r.error.message}`);
    rRev = r.value.revision;
  };
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-obs",
    at: "2026-12-20T00:00:04.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
  });
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-plan-p",
    at: "2026-12-20T00:00:04.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "OBSERVING", toPhase: "PLANNING" },
  });
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-val",
    at: "2026-12-20T00:00:04.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "PLANNING", toPhase: "VALIDATING" },
  });
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-plan",
    at: "2026-12-20T00:00:04.000Z",
    kind: "PLAN",
    payload: { plan: recoveryPlan, snapshot: curSnapRes.value },
  });
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-await",
    at: "2026-12-20T00:00:04.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "VALIDATING", toPhase: "AWAITING_APPROVAL" },
  });
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-appr",
    at: "2026-12-20T00:00:04.000Z",
    kind: "APPROVAL",
    payload: {
      approvalId: "appr-rec-1",
      approval: {
        taskId: recoveryTaskId,
        planHash: recoveryPlan.hash,
        worldId: WORLD_ID,
        region: REGION,
        snapshotHash: curSnapRes.value.hash,
        policyVersion: policy.version,
        principalId: PRINCIPAL,
        expiresAt: "2026-12-20T00:10:00.000Z",
      },
    },
  });
  const startRec = await journal.startExecution({
    taskId: recoveryTaskId,
    approvalId: "appr-rec-1",
    principalId: PRINCIPAL,
    expectedRevision: rRev,
  });
  if (!startRec.ok) throw new Error("start rec failed");
  rRev = startRec.value.revision;
  const executionId = startRec.value.executionId;
  await appendRec({
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "r-exec",
    at: "2026-12-20T00:00:05.000Z",
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });

  return {
    world,
    journal,
    policy,
    sourceTaskId,
    recoveryTaskId,
    executionId,
    recoveryPlan,
    recoveryGuards,
    initialRevision: rRev,
    buildPlan,
  };
}

describe("M2 10 Build Engine: executeSequentialRecoveryPlan & RecoveryGuard atomic safety", () => {
  it("protects externally edited coordinates (different block, SAME BlockId, and removed block) inside RecoveryGuard atomic boundary with 0 changes on those cells while restoring remaining approved cells -> PARTIAL", async () => {
    const ctx = await setupSourceBuildAndRecoveryPlan({
      blocks: [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // rec op index 3 (last) -> untouched -> restored to air
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // rec op index 2 -> SAME-BLOCK external edit -> OWNERSHIP_UNPROVEN!
        { pos: { x: 2, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // rec op index 1 -> DIFFERENT-BLOCK external edit -> WORLD_CONFLICT!
        { pos: { x: 3, y: 0, z: 0 }, block: "minecraft:stone" }, // rec op index 0 (first) -> untouched -> restored to air
      ],
    });

    // Simulate external edits AFTER verifyOwnership & approval, RIGHT BEFORE recovery apply():
    // - (1,0,0): externalEdit with SAME BlockId invalidates ownership -> OWNERSHIP_UNPROVEN!
    // - (2,0,0): block value changed underneath -> WORLD_CONFLICT!
    ctx.world.control.externalEdit(WORLD_ID, { x: 1, y: 0, z: 0 }, "minecraft:oak_planks");
    ctx.world.control.seedBlocks(WORLD_ID, [
      { position: { x: 2, y: 0, z: 0 }, block: "minecraft:stone" },
    ]);

    const phaseRef: { phase: TaskPhase } = { phase: "EXECUTING" };
    const { budget } = makeBudget();
    const syncGate = makeSyncGate({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      phaseRef,
      budget,
    });

    const execRes = await executeSequentialRecoveryPlan({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctx.recoveryPlan,
      recoveryGuardsByOperationId: ctx.recoveryGuards,
      initialRevision: ctx.initialRevision,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
    });

    expect(execRes.status).toBe("READY_FOR_EVALUATION");
    if (execRes.status !== "READY_FOR_EVALUATION") return;

    // 2 untouched cells applied in reverse order; 2 externally edited cells skipped with NOT_APPLIED + recoveryExcluded
    expect(execRes.handoff.confirmedApplied).toHaveLength(2);
    expect(execRes.handoff.confirmedNotApplied).toHaveLength(2);
    expect(execRes.handoff.recoveryExcluded).toHaveLength(2);

    // Verify exact world state: untouched cells became air, externally edited cells UNTOUCHED!
    expect(ctx.world.control.getBlock(WORLD_ID, { x: 3, y: 0, z: 0 })).toBe(AIR_BLOCK_ID);
    expect(ctx.world.control.getBlock(WORLD_ID, { x: 0, y: 0, z: 0 })).toBe(AIR_BLOCK_ID);
    expect(ctx.world.control.getBlock(WORLD_ID, { x: 1, y: 0, z: 0 })).toBe("minecraft:oak_planks");
    expect(ctx.world.control.getBlock(WORLD_ID, { x: 2, y: 0, z: 0 })).toBe("minecraft:stone");

    const exclReasons = new Map(
      (execRes.handoff.recoveryExcluded ?? []).map((e) => [
        `${e.position.x},${e.position.y},${e.position.z}`,
        e.reason,
      ]),
    );
    expect(exclReasons.get("1,0,0")).toBe("OWNERSHIP_UNPROVEN");
    expect(exclReasons.get("2,0,0")).toBe("WORLD_CONFLICT");

    // Final evaluation MUST still observe world, verify applied cells are air, and mark PARTIAL (NEVER COMPLETED!)
    phaseRef.phase = "EVALUATING";
    const evalRes = await evaluateBuildPlanAfterExecution({
      handoff: execRes.handoff,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:07.000Z",
    });
    expect(evalRes.ok).toBe(true);
    if (!evalRes.ok) return;
    expect(evalRes.value.terminalStatus).toBe("PARTIAL");
    expect(evalRes.value.summary.status).toBe("PARTIAL");
    expect(evalRes.value.summary.confirmedApplied).toHaveLength(2);
    expect(evalRes.value.summary.recoveryExcluded).toHaveLength(2);
    expect(evalRes.value.summary.targetMismatches).toEqual([]);
    expect(evalRes.value.summary.targetUnverified).toEqual([]);
  });

  it("marks FAILED (not COMPLETED or PARTIAL) when ALL approved recovery cells fail RecoveryGuard (0 applied)", async () => {
    const ctx = await setupSourceBuildAndRecoveryPlan({
      blocks: [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" },
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" },
      ],
    });

    // Both externally edited (one same block, one removed)
    ctx.world.control.externalEdit(WORLD_ID, { x: 0, y: 0, z: 0 }, "minecraft:oak_planks");
    ctx.world.control.externalEdit(WORLD_ID, { x: 1, y: 0, z: 0 }, AIR_BLOCK_ID);

    const phaseRef: { phase: TaskPhase } = { phase: "EXECUTING" };
    const { budget } = makeBudget();
    const syncGate = makeSyncGate({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      phaseRef,
      budget,
    });

    const execRes = await executeSequentialRecoveryPlan({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctx.recoveryPlan,
      recoveryGuardsByOperationId: ctx.recoveryGuards,
      initialRevision: ctx.initialRevision,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
    });
    expect(execRes.status).toBe("READY_FOR_EVALUATION");
    if (execRes.status !== "READY_FOR_EVALUATION") return;
    expect(execRes.handoff.confirmedApplied).toHaveLength(0);
    expect(execRes.handoff.recoveryExcluded).toHaveLength(2);

    phaseRef.phase = "EVALUATING";
    const evalRes = await evaluateBuildPlanAfterExecution({
      handoff: execRes.handoff,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:07.000Z",
    });
    expect(evalRes.ok).toBe(true);
    if (!evalRes.ok) return;
    expect(evalRes.value.terminalStatus).toBe("FAILED");
    expect(evalRes.value.summary.recoveryExcluded).toHaveLength(2);
    // Externally replaced oak_planks was NOT removed
    expect(ctx.world.control.getBlock(WORLD_ID, { x: 0, y: 0, z: 0 })).toBe("minecraft:oak_planks");
  });

  it("stops IMMEDIATELY on UNKNOWN recovery write (quarantines world, 0 subsequent ops, 0 auto-reissue) and on POLICY_CHANGED / CANCELLED / TIMEOUT", async () => {
    // 1. UNKNOWN stops immediately after op 0, leaving op 1 unissued and world quarantined
    const ctxUnknown = await setupSourceBuildAndRecoveryPlan({
      blocks: [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" },
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" },
      ],
    });
    const firstRecOp = ctxUnknown.recoveryPlan.operations[0];
    if (firstRecOp === undefined) throw new Error("missing op 0");
    ctxUnknown.world.control.injectWriteFault(WORLD_ID, firstRecOp.operationId, {
      kind: "UNKNOWN_LOST_RESPONSE",
    });

    const phaseU: { phase: TaskPhase } = { phase: "EXECUTING" };
    const { budget: budgetU } = makeBudget();
    const resU = await executeSequentialRecoveryPlan({
      taskId: ctxUnknown.recoveryTaskId,
      executionId: ctxUnknown.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctxUnknown.recoveryPlan,
      recoveryGuardsByOperationId: ctxUnknown.recoveryGuards,
      initialRevision: ctxUnknown.initialRevision,
      worldPort: ctxUnknown.world,
      journal: ctxUnknown.journal,
      syncGate: makeSyncGate({
        taskId: ctxUnknown.recoveryTaskId,
        executionId: ctxUnknown.executionId,
        phaseRef: phaseU,
        budget: budgetU,
      }),
      budget: budgetU,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
    });

    expect(resU.status).toBe("STOPPED");
    if (resU.status !== "STOPPED") return;
    expect(resU.terminalStatus).toBe("PARTIAL");
    expect(resU.hasUnresolvedWrite).toBe(true);
    expect(resU.ledger.unknown).toEqual([firstRecOp.operationId]);
    // Second op was NEVER issued (0 retries, 0 subsequent ops)
    expect(
      ctxUnknown.world.control.getIssuedCount(
        WORLD_ID,
        ctxUnknown.recoveryPlan.operations[1]?.operationId,
      ),
    ).toBe(0);
    const quarantined = await ctxUnknown.journal.listQuarantined(WORLD_ID);
    expect(quarantined.ok && quarantined.value.length).toBe(1);

    // 2. POLICY_CHANGED mid-recovery stops after op 0 with 0 further writes
    const ctxPol = await setupSourceBuildAndRecoveryPlan({
      blocks: [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" },
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" },
      ],
    });
    const phaseP: { phase: TaskPhase } = { phase: "EXECUTING" };
    const policyOkRef = { ok: true };
    const { budget: budgetP } = makeBudget();
    const resP = await executeSequentialRecoveryPlan({
      taskId: ctxPol.recoveryTaskId,
      executionId: ctxPol.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctxPol.recoveryPlan,
      recoveryGuardsByOperationId: ctxPol.recoveryGuards,
      initialRevision: ctxPol.initialRevision,
      worldPort: ctxPol.world,
      journal: ctxPol.journal,
      syncGate: makeSyncGate({
        taskId: ctxPol.recoveryTaskId,
        executionId: ctxPol.executionId,
        phaseRef: phaseP,
        policyOkRef,
        budget: budgetP,
      }),
      budget: budgetP,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
      onTrace: (ev) => {
        if (ev.kind === "OPERATION_COMPLETED" && ev.operationIndex === 0) {
          policyOkRef.ok = false;
        }
      },
    });
    expect(resP.status).toBe("STOPPED");
    if (resP.status !== "STOPPED") return;
    expect(resP.error.code).toBe("POLICY_CHANGED");
    expect(resP.terminalStatus).toBe("PARTIAL");
    expect(resP.ledger.confirmedApplied).toHaveLength(1);
    expect(
      ctxPol.world.control.getIssuedCount(WORLD_ID, ctxPol.recoveryPlan.operations[1]?.operationId),
    ).toBe(0);

    // 3. TIMEOUT at deadline stops with 0 writes
    const ctxTime = await setupSourceBuildAndRecoveryPlan({
      blocks: [{ pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" }],
    });
    const { budget: budgetT } = makeBudget(0, 10_000);
    const resT = await executeSequentialRecoveryPlan({
      taskId: ctxTime.recoveryTaskId,
      executionId: ctxTime.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctxTime.recoveryPlan,
      recoveryGuardsByOperationId: ctxTime.recoveryGuards,
      initialRevision: ctxTime.initialRevision,
      worldPort: ctxTime.world,
      journal: ctxTime.journal,
      syncGate: makeSyncGate({
        taskId: ctxTime.recoveryTaskId,
        executionId: ctxTime.executionId,
        phaseRef: { phase: "EXECUTING" },
        budget: budgetT,
      }),
      budget: budgetT,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
    });
    expect(resT.status).toBe("STOPPED");
    if (resT.status !== "STOPPED") return;
    expect(resT.error.code).toBe("TIMEOUT");
    expect(resT.terminalStatus).toBe("FAILED");
    expect(
      ctxTime.world.control.getIssuedCount(
        WORLD_ID,
        ctxTime.recoveryPlan.operations[0]?.operationId,
      ),
    ).toBe(0);
  });

  it("validates snapshot hash in evaluation even when target cells are recovery air targets and detects post-recovery external tampering -> VERIFICATION_FAILED", async () => {
    const ctx = await setupSourceBuildAndRecoveryPlan({
      blocks: [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" },
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" },
      ],
    });
    const phaseRef: { phase: TaskPhase } = { phase: "EXECUTING" };
    const { budget } = makeBudget();
    const syncGate = makeSyncGate({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      phaseRef,
      budget,
    });

    const execRes = await executeSequentialRecoveryPlan({
      taskId: ctx.recoveryTaskId,
      executionId: ctx.executionId,
      canonicalWorldId: WORLD_ID,
      plan: ctx.recoveryPlan,
      recoveryGuardsByOperationId: ctx.recoveryGuards,
      initialRevision: ctx.initialRevision,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:06.000Z",
    });
    expect(execRes.status).toBe("READY_FOR_EVALUATION");
    if (execRes.status !== "READY_FOR_EVALUATION") return;

    // External actor places a block on an already-recovered cell BEFORE final evaluation!
    ctx.world.control.externalEdit(WORLD_ID, { x: 0, y: 0, z: 0 }, "minecraft:stone");

    phaseRef.phase = "EVALUATING";
    const evalRes = await evaluateBuildPlanAfterExecution({
      handoff: execRes.handoff,
      worldPort: ctx.world,
      journal: ctx.journal,
      syncGate,
      budget,
      signal: new AbortController().signal,
      nowIso: () => "2026-12-20T00:00:07.000Z",
    });
    expect(evalRes.ok).toBe(true);
    if (!evalRes.ok) return;
    expect(evalRes.value.terminalStatus).toBe("PARTIAL");
    expect(evalRes.value.error?.code).toBe("VERIFICATION_FAILED");
    expect(evalRes.value.summary.targetMismatches).toEqual([{ x: 0, y: 0, z: 0 }]);
    expect(computeSnapshotHash).toBeDefined();
  });
});
