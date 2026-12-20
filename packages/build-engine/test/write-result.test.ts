import {
  classifyWriteOutcome,
  persistWriteIntent,
  persistWriteResult,
  type DispatchObservationState,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  type Operation,
  type WriteReceipt,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

const SAMPLE_OP: Operation = {
  operationId: "op-sample-0001",
  position: { x: 0, y: 0, z: 0 },
  before: MOCK_AIR_BLOCK,
  after: MOCK_STONE_BLOCK,
};

const SENT_STATE: DispatchObservationState = {
  status: "SEND_INVOKED",
  sendCalled: true,
  sendCompleted: true,
  sendThrew: false,
  dispatchCallCount: 1,
};

const NOT_CALLED_STATE: DispatchObservationState = {
  status: "NOT_CALLED",
  sendCalled: false,
  sendCompleted: false,
  sendThrew: false,
  dispatchCallCount: 0,
};

describe("@voxelmind/build-engine write outcome 4-way classification & WRITE_RESULT durability", () => {
  it("accurately classifies all 4 outcomes (APPLIED, NOT_APPLIED, NOT_ISSUED, UNKNOWN) and never downgrades post-send failures to NOT_ISSUED", () => {
    // 1. APPLIED with ownershipEvidence
    const applied = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: ok({
        operationId: SAMPLE_OP.operationId,
        outcome: "APPLIED",
        ownershipEvidence: "own-v2-1",
      }),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(applied.outcome).toBe("APPLIED");
    expect(applied.payload.outcome).toBe("APPLIED");
    if (applied.outcome === "APPLIED") {
      expect(applied.ownershipEvidence).toBe("own-v2-1");
    }

    // 2. NOT_APPLIED via WORLD_CONFLICT error after send()
    const conflictNotApplied = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: errFrom("WORLD_CONFLICT", "before condition failed"),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(conflictNotApplied.outcome).toBe("NOT_APPLIED");
    if (conflictNotApplied.outcome === "NOT_APPLIED") {
      expect(conflictNotApplied.payload.reason).toBe("WORLD_CONFLICT");
    }

    // 3. NOT_APPLIED via receipt outcome
    const receiptNotApplied = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: ok({ operationId: SAMPLE_OP.operationId, outcome: "NOT_APPLIED" }),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(receiptNotApplied.outcome).toBe("NOT_APPLIED");

    // 4. NOT_ISSUED when blocked by WriteDispatch before send()
    const blockedCancel = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: {
        status: "BLOCKED_BEFORE_SEND",
        sendCalled: false,
        sendCompleted: false,
        sendThrew: false,
        dispatchCallCount: 1,
        blockError: errFrom("CANCELLED", "Cancelled in dispatch").error,
      },
      applyResult: errFrom("CANCELLED", "Cancelled in dispatch"),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(blockedCancel.outcome).toBe("NOT_ISSUED");
    if (blockedCancel.outcome === "NOT_ISSUED") {
      expect(blockedCancel.payload.reason).toBe("CANCELLED");
    }

    // 5. NOT_ISSUED on structured pre-dispatch failure (FAIL_BEFORE_DISPATCH)
    const preDispatchFail = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: NOT_CALLED_STATE,
      applyResult: errFrom("WORLD_UNAVAILABLE", "Connection closed before dispatch"),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(preDispatchFail.outcome).toBe("NOT_ISSUED");
    if (preDispatchFail.outcome === "NOT_ISSUED") {
      expect(preDispatchFail.payload.reason).toBe("WORLD_UNAVAILABLE");
    }

    // 6. Rogue adapter returning ok(APPLIED) WITHOUT calling WriteDispatch -> UNKNOWN!
    const bypassedDispatch = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: NOT_CALLED_STATE,
      applyResult: ok({ operationId: SAMPLE_OP.operationId, outcome: "APPLIED" }),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(bypassedDispatch.outcome).toBe("UNKNOWN");

    // 7. Mismatched operationId in WriteReceipt after send() -> UNKNOWN!
    const wrongOpId = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: ok({ operationId: "op-different-9999", outcome: "APPLIED" }),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(wrongOpId.outcome).toBe("UNKNOWN");

    // 8. Malformed WriteReceipt after send() -> UNKNOWN!
    const badReceipt = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: ok({
        operationId: SAMPLE_OP.operationId,
        outcome: "NOT_ISSUED",
      } as unknown as WriteReceipt),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(badReceipt.outcome).toBe("UNKNOWN");

    // 9. Post-send cancellation or timeout -> MUST stay UNKNOWN (never downgraded to NOT_ISSUED!)
    const cancelledAfterSend = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: errFrom("CANCELLED", "Aborted while waiting for ack"),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(cancelledAfterSend.outcome).toBe("UNKNOWN");

    const timedOutAfterSend = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: SENT_STATE,
      applyResult: errFrom("TIMEOUT", "Call timed out waiting for ack"),
      applyThrew: false,
      callTimedOut: true,
    });
    expect(timedOutAfterSend.outcome).toBe("UNKNOWN");
    if (timedOutAfterSend.outcome === "UNKNOWN") {
      expect(timedOutAfterSend.payload.reason).toBe("TIMEOUT");
    }

    // 10. Unhandled adapter exception before or after send -> UNKNOWN!
    const threwBeforeSend = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: NOT_CALLED_STATE,
      applyResult: undefined,
      applyThrew: true,
      callTimedOut: false,
    });
    expect(threwBeforeSend.outcome).toBe("UNKNOWN");

    const sendThrew = classifyWriteOutcome({
      executionId: "exec-1",
      operation: SAMPLE_OP,
      dispatchState: {
        status: "SEND_THREW",
        sendCalled: true,
        sendCompleted: false,
        sendThrew: true,
        dispatchCallCount: 1,
      },
      applyResult: errFrom("WRITE_UNKNOWN", "send threw"),
      applyThrew: false,
      callTimedOut: false,
    });
    expect(sendThrew.outcome).toBe("UNKNOWN");
  });

  it("persists WRITE_RESULT across concurrent CANCELLING revision bump (retry on REVISION_CONFLICT) and rejects conflicting duplicate results", async () => {
    const worldId = "mc:write-result-test";
    const principalId = "local-uid-1000";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const world = new MockWorldAdapter();
    const journal = new InMemoryJournal();

    const reg = await journal.register(
      { kind: "BUILD", request: { goal: "house", worldId, region } },
      principalId,
      "req-wr-1",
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
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "VALIDATING",
        toPhase: "AWAITING_APPROVAL",
      },
    });
    if (!aw.ok) throw new Error(aw.error.message);
    rev = aw.value.revision;
    const ap = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-ap",
      at: now,
      kind: "APPROVAL",
      payload: {
        approvalId: "appr_wr_1",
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
      approvalId: "appr_wr_1",
      principalId,
      expectedRevision: rev,
    });
    if (!start.ok) throw new Error(start.error.message);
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

    const op = plan.operations[0];
    if (op === undefined) throw new Error("op0 missing");
    const intent = await persistWriteIntent({
      journal,
      taskId,
      executionId: start.value.executionId,
      canonicalWorldId: worldId,
      plan,
      operation: op,
      operationIndex: 0,
      expectedRevision: rev,
      processedOperationIds: new Set(),
      nowIso: () => now,
    });
    if (!intent.ok) throw new Error(intent.error.message);
    const staleRevBeforeCancel = intent.value.revision;

    // Concurrent cancel() bumps revision to CANCELLING while WorldPort.apply() is in flight!
    const cancelEv = await journal.append(taskId, staleRevBeforeCancel, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-cancel-bump",
      at: now,
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "CANCELLING",
        reason: "CANCELLED",
      },
    });
    expect(cancelEv.ok).toBe(true);

    // persistWriteResult uses stale expectedRevision, detects REVISION_CONFLICT, re-reads, and commits safely!
    const appliedClassified = classifyWriteOutcome({
      executionId: start.value.executionId,
      operation: op,
      dispatchState: SENT_STATE,
      applyResult: ok({ operationId: op.operationId, outcome: "APPLIED" }),
      applyThrew: false,
      callTimedOut: false,
    });

    const persisted = await persistWriteResult({
      journal,
      taskId,
      executionId: start.value.executionId,
      operationId: op.operationId,
      operationIndex: 0,
      expectedRevision: staleRevBeforeCancel,
      classified: appliedClassified,
      nowIso: () => now,
    });
    expect(persisted.ok).toBe(true);
    if (persisted.ok) {
      expect(persisted.value.outcome).toBe("APPLIED");
      expect(persisted.value.revision).toBe(staleRevBeforeCancel + 2);
    }

    // Quarantine cause cleared for APPLIED outcome!
    const qAfter = await journal.listQuarantined(worldId);
    expect(qAfter.ok && qAfter.value.length).toBe(0);

    // Submitting a conflicting outcome with the same deterministic eventId is rejected by journal
    const conflictingClassified = classifyWriteOutcome({
      executionId: start.value.executionId,
      operation: op,
      dispatchState: SENT_STATE,
      applyResult: errFrom("WORLD_CONFLICT", "conflict"),
      applyThrew: false,
      callTimedOut: false,
    });
    const conflictPersist = await persistWriteResult({
      journal,
      taskId,
      executionId: start.value.executionId,
      operationId: op.operationId,
      operationIndex: 0,
      expectedRevision: staleRevBeforeCancel + 2,
      classified: conflictingClassified,
      nowIso: () => now,
    });
    expect(conflictPersist.ok).toBe(false);
    if (!conflictPersist.ok) {
      expect(conflictPersist.error.code).toBe("JOURNAL_ERROR");
    }
  });
});
