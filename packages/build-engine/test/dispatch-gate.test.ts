import {
  createOperationWriteDispatch,
  persistWriteIntent,
  type ExecutionSyncGate,
  type SingleUseWritePermit,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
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

async function setupPermitFixture() {
  const worldId = "mc:dispatch-gate-test";
  const principalId = "local-uid-1000";
  const region = createSmallHouseRegion();
  const policy = createSmallHousePolicy({ worldId });
  const world = new MockWorldAdapter();
  const journal = new InMemoryJournal();

  const reg = await journal.register(
    { kind: "BUILD", request: { goal: "house", worldId, region } },
    principalId,
    "req-dg-1",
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
    design: createSmallHouseDesign(),
    snapshot: snapRes.value,
    policy,
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  const plan: BuildPlan = planRes.value;

  const now = "2026-12-20T10:00:00.000Z";
  let rev = reg.value.revision;
  for (const [fromPhase, toPhase] of [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
  ] as const) {
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-${toPhase.toLowerCase()}`,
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

  const awRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-await",
    at: now,
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "VALIDATING", toPhase: "AWAITING_APPROVAL" },
  });
  if (!awRes.ok) throw new Error(awRes.error.message);
  rev = awRes.value.revision;

  const approvalId = "appr_dg_1234567890";
  const apRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-appr",
    at: now,
    kind: "APPROVAL",
    payload: {
      approvalId,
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
  if (!apRes.ok) throw new Error(apRes.error.message);
  rev = apRes.value.revision;

  const startRes = await journal.startExecution({
    taskId,
    approvalId,
    principalId,
    expectedRevision: rev,
  });
  if (!startRes.ok) throw new Error(startRes.error.message);
  const executionId = startRes.value.executionId;
  rev = startRes.value.revision;

  const execPhaseRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "ev-exec",
    at: now,
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!execPhaseRes.ok) throw new Error(execPhaseRes.error.message);
  rev = execPhaseRes.value.revision;

  const op = plan.operations[0];
  if (op === undefined) throw new Error("Expected op 0");

  const intentRes = await persistWriteIntent({
    journal,
    taskId,
    executionId,
    canonicalWorldId: worldId,
    plan,
    operation: op,
    operationIndex: 0,
    expectedRevision: rev,
    processedOperationIds: new Set(),
    nowIso: () => now,
  });
  if (!intentRes.ok) throw new Error(intentRes.error.message);

  return {
    worldId,
    taskId,
    executionId,
    plan,
    op,
    journal,
    permit: intentRes.value.permit,
    revision: intentRes.value.revision,
  };
}

function makeHealthySyncGate(
  taskId: string,
  executionId: string,
  overrides?: Partial<ExecutionSyncGate>,
): ExecutionSyncGate {
  return {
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
    checkQuarantineAllowingSingleActiveIntentSync: () => ok(true),
    ...overrides,
  };
}

describe("@voxelmind/build-engine WriteDispatch synchronous safety gate & SingleUseWritePermit", () => {
  it("runs all checks synchronously with zero await and consumes permit BEFORE send(), blocking double-calls and re-entrancy", async () => {
    const f = await setupPermitFixture();
    const events: string[] = [];
    let sendCount = 0;

    const handle = createOperationWriteDispatch({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      planHash: f.plan.hash,
      operation: f.op,
      permit: f.permit,
      syncGate: makeHealthySyncGate(f.taskId, f.executionId),
      signal: new AbortController().signal,
      onDispatchCheck: () => events.push("CHECK"),
      onBeforeSend: () => events.push("BEFORE_SEND"),
    });

    // Re-entrant dispatch attempt INSIDE send() must be rejected synchronously without running send twice!
    let reentrantResult: ReturnType<typeof handle.dispatch> | undefined;
    const first = handle.dispatch(() => {
      events.push(`SEND_PERMIT_${f.permit.getState()}`);
      sendCount += 1;
      reentrantResult = handle.dispatch(() => {
        sendCount += 1;
        return undefined;
      });
      return undefined;
    });

    expect(first.ok).toBe(true);
    expect(reentrantResult?.ok).toBe(false);
    if (reentrantResult && !reentrantResult.ok) {
      expect(reentrantResult.error.code).toBe("WRITE_UNKNOWN");
    }
    expect(sendCount).toBe(1);
    expect(events).toEqual(["CHECK", "BEFORE_SEND", "SEND_PERMIT_CONSUMED_FOR_SEND"]);

    // Second external call after first dispatch is also rejected (sendCount remains 1)
    const second = handle.dispatch(() => {
      sendCount += 1;
      return undefined;
    });
    expect(second.ok).toBe(false);
    expect(sendCount).toBe(1);

    // Disposing permanently invalidates stashed dispatch references
    handle.dispose();
    expect(f.permit.getState()).toBe("DISPOSED");
    const afterDispose = handle.dispatch(() => {
      sendCount += 1;
      return undefined;
    });
    expect(afterDispose.ok).toBe(false);
    if (!afterDispose.ok) expect(afterDispose.error.code).toBe("FORBIDDEN");
    expect(sendCount).toBe(1);
  });

  it("blocks forged plain-object permits, cross-operation permit reuse, and idempotent WRITE_INTENT replay permit minting", async () => {
    const f = await setupPermitFixture();
    let sendCount = 0;

    // 1. Forged plain object mimicking SingleUseWritePermit
    const forgedPermit: SingleUseWritePermit = {
      permitId: "wperm_forged_1234",
      taskId: f.taskId,
      executionId: f.executionId,
      worldId: f.worldId,
      operationId: f.op.operationId,
      planHash: f.plan.hash,
      intentRevision: f.revision,
      intentSequence: 1,
      getState: () => "ISSUABLE",
    };

    const forgedHandle = createOperationWriteDispatch({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      planHash: f.plan.hash,
      operation: f.op,
      permit: forgedPermit,
      syncGate: makeHealthySyncGate(f.taskId, f.executionId),
      signal: new AbortController().signal,
    });
    const forgedRes = forgedHandle.dispatch(() => {
      sendCount += 1;
      return undefined;
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.error.code).toBe("FORBIDDEN");
    expect(sendCount).toBe(0);

    // 2. Reusing valid op[0] permit for op[1] is rejected
    const op1 = f.plan.operations[1];
    if (op1 === undefined) throw new Error("Expected op 1");
    const wrongOpHandle = createOperationWriteDispatch({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      planHash: f.plan.hash,
      operation: op1,
      permit: f.permit,
      syncGate: makeHealthySyncGate(f.taskId, f.executionId),
      signal: new AbortController().signal,
    });
    const wrongOpRes = wrongOpHandle.dispatch(() => {
      sendCount += 1;
      return undefined;
    });
    expect(wrongOpRes.ok).toBe(false);
    if (!wrongOpRes.ok) expect(wrongOpRes.error.code).toBe("FORBIDDEN");
    expect(sendCount).toBe(0);

    // 3a. Replaying the exact identical WRITE_INTENT eventId against journal (idempotent append)
    //     MUST NOT mint a new permit!
    const exactReplayIntent = await persistWriteIntent({
      journal: f.journal,
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      plan: f.plan,
      operation: f.op,
      operationIndex: 0,
      expectedRevision: f.revision,
      processedOperationIds: new Set(),
      nowIso: () => "2026-12-20T10:00:00.000Z",
    });
    expect(exactReplayIntent.ok).toBe(false);
    if (!exactReplayIntent.ok) expect(exactReplayIntent.error.code).toBe("WRITE_UNKNOWN");

    // 3b. Replaying same eventId with different payload/timestamp is rejected by journal
    const conflictingReplayIntent = await persistWriteIntent({
      journal: f.journal,
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      plan: f.plan,
      operation: f.op,
      operationIndex: 0,
      expectedRevision: f.revision,
      processedOperationIds: new Set(),
      nowIso: () => "2026-12-20T10:00:01.000Z",
    });
    expect(conflictingReplayIntent.ok).toBe(false);
    if (!conflictingReplayIntent.ok) {
      expect(conflictingReplayIntent.error.code).toBe("JOURNAL_ERROR");
    }
  });

  it("blocks send() on every synchronous failure condition (shutdown, ownership, cancel, phase, budget, journal, lock, quarantine, policy, capabilities)", async () => {
    const cases: readonly {
      name: string;
      expectedCode: string;
      overrides: Partial<ExecutionSyncGate>;
      abortSignal?: boolean;
    }[] = [
      {
        name: "shuttingDown",
        expectedCode: "WORLD_UNAVAILABLE",
        overrides: { isShuttingDown: () => true },
      },
      {
        name: "lostOwnership",
        expectedCode: "FORBIDDEN",
        overrides: { isExecutorOwner: () => false },
      },
      {
        name: "wrongExecId",
        expectedCode: "FORBIDDEN",
        overrides: { getActiveExecutionId: () => "exec-other" },
      },
      { name: "cancelled", expectedCode: "CANCELLED", overrides: { isCancelled: () => true } },
      { name: "signalAborted", expectedCode: "CANCELLED", overrides: {}, abortSignal: true },
      {
        name: "wrongPhaseCancelling",
        expectedCode: "CANCELLED",
        overrides: { getCurrentPhase: () => "CANCELLING" },
      },
      {
        name: "budgetExhausted",
        expectedCode: "TIMEOUT",
        overrides: { isBudgetExhausted: () => true },
      },
      {
        name: "journalUnhealthy",
        expectedCode: "JOURNAL_ERROR",
        overrides: { isJournalHealthySync: () => false },
      },
      {
        name: "lockLost",
        expectedCode: "WORLD_UNAVAILABLE",
        overrides: { verifyLockHeldSync: () => errFrom("WORLD_UNAVAILABLE", "OS lock lost") },
      },
      {
        name: "externalQuarantine",
        expectedCode: "WORLD_QUARANTINED",
        overrides: {
          checkQuarantineAllowingSingleActiveIntentSync: () =>
            errFrom("WORLD_QUARANTINED", "Foreign unresolved intent"),
        },
      },
      {
        name: "policyChanged",
        expectedCode: "POLICY_CHANGED",
        overrides: {
          checkCurrentPolicySync: () => errFrom("POLICY_CHANGED", "Policy mutated during prep"),
        },
      },
      {
        name: "capabilityRemoved",
        expectedCode: "UNSUPPORTED",
        overrides: {
          checkCapabilitiesSync: () => errFrom("UNSUPPORTED", "conditionalWrite removed"),
        },
      },
    ];

    for (const c of cases) {
      const f = await setupPermitFixture();
      let sendCount = 0;
      const ac = new AbortController();
      if (c.abortSignal) ac.abort();

      const handle = createOperationWriteDispatch({
        taskId: f.taskId,
        executionId: f.executionId,
        canonicalWorldId: f.worldId,
        planHash: f.plan.hash,
        operation: f.op,
        permit: f.permit,
        syncGate: makeHealthySyncGate(f.taskId, f.executionId, c.overrides),
        signal: ac.signal,
      });

      const res = handle.dispatch(() => {
        sendCount += 1;
        return undefined;
      });
      expect(res.ok, c.name).toBe(false);
      if (!res.ok) {
        expect(res.error.code, c.name).toBe(c.expectedCode);
      }
      expect(sendCount, c.name).toBe(0);
      expect(handle.getState().status, c.name).toBe("BLOCKED_BEFORE_SEND");
      expect(handle.getState().sendCalled, c.name).toBe(false);
    }
  });

  it("classifies exception thrown inside send() as SEND_THREW (WRITE_UNKNOWN, sendCalled=true, never NOT_ISSUED)", async () => {
    const f = await setupPermitFixture();
    const handle = createOperationWriteDispatch({
      taskId: f.taskId,
      executionId: f.executionId,
      canonicalWorldId: f.worldId,
      planHash: f.plan.hash,
      operation: f.op,
      permit: f.permit,
      syncGate: makeHealthySyncGate(f.taskId, f.executionId),
      signal: new AbortController().signal,
    });

    const res = handle.dispatch(() => {
      throw new Error("socket reset mid-send");
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("WRITE_UNKNOWN");
    const st = handle.getState();
    expect(st.status).toBe("SEND_THREW");
    expect(st.sendCalled).toBe(true);
    expect(st.sendThrew).toBe(true);
    expect(st.sendCompleted).toBe(false);
  });
});
