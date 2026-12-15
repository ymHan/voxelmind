import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
  ok,
  type ClosedWrite,
  type VerifiedObservation,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createMockClosureProofVerifier,
  createMockObservationProvenanceVerifier,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestOperation,
  createTestPolicy,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { observeWorldWithEvidence, verifyObservationEvidence } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

describe("ADR-0008 integration boundary: value-based observeWorldWithEvidence() across defensive copy and JSON serialization", () => {
  it("verifies and releases quarantine through observeWorldWithEvidence() after defensive copy and JSON round-trip without WeakMap", async () => {
    const clock = createTestClock("2026-12-15T10:00:00.000Z");
    const world = new MockWorldAdapter({ clock, provenanceSecret: "shared-boundary-secret-v2" });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: createMockClosureProofVerifier("shared-boundary-secret-v2"),
      observationProvenanceVerifier: createMockObservationProvenanceVerifier(
        "shared-boundary-secret-v2",
      ),
    });

    const worldId = "boundary-world";
    const pos = { x: 0, y: 0, z: 0 };
    const region = createTestRegion(pos, pos);
    const policy = createTestPolicy({ worldId });

    // Prepare quarantined UNKNOWN write
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
      "operator-1",
      "req-boundary-1",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const { taskId } = reg.value;
    let rev = reg.value.revision;

    const phases: readonly (readonly [
      "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
      "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
    ])[] = [
      ["CREATED", "OBSERVING"],
      ["OBSERVING", "PLANNING"],
      ["PLANNING", "VALIDATING"],
      ["VALIDATING", "AWAITING_APPROVAL"],
    ];
    for (let i = 0; i < phases.length; i += 1) {
      const pair = phases[i];
      if (pair === undefined) continue;
      const r = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `b-phase-${i}`,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      rev = r.value.revision;
    }

    const op = createTestOperation({
      operationId: `${taskId}:op-0`,
      position: pos,
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    });
    const plan = createTestBuildPlan({
      taskId,
      worldId,
      region,
      target: [{ position: pos, block: MOCK_STONE_BLOCK }],
      operations: [op],
    });
    const planRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-plan",
      at: clock.now(),
      kind: "PLAN",
      payload: { plan },
    });
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    rev = planRes.value.revision;

    const apprRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-appr",
      at: clock.now(),
      kind: "APPROVAL",
      payload: {
        approvalId: "appr-b1",
        approval: createTestApproval(plan, {
          principalId: "operator-1",
          expiresAt: "2026-12-15T12:00:00.000Z",
        }),
      },
    });
    expect(apprRes.ok).toBe(true);
    if (!apprRes.ok) return;
    rev = apprRes.value.revision;

    const startRes = await journal.startExecution({
      taskId,
      approvalId: "appr-b1",
      principalId: "operator-1",
      expectedRevision: rev,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;
    rev = startRes.value.revision;
    const { executionId } = startRes.value;

    const execPhase = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(execPhase.ok).toBe(true);
    if (!execPhase.ok) return;
    rev = execPhase.value.revision;

    const intentRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op.operationId,
        position: pos,
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
        planHash: plan.hash,
      },
    });
    expect(intentRes.ok).toBe(true);
    if (!intentRes.ok) return;
    rev = intentRes.value.revision;

    world.control.injectWriteFault(worldId, op.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    const applied = await world.apply(worldId, op, allowDispatch, new AbortController().signal);
    expect(applied).toEqual(ok({ operationId: op.operationId, outcome: "UNKNOWN" }));

    const resultRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-res",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(resultRes.ok).toBe(true);

    // Close write and persist CLOSURE_VERIFIED
    const closed = world.control.closeWrite(worldId, op.operationId, "NOT_APPLIED");
    const closureRec = await journal.recordClosureVerified({ worldId, closed });
    expect(closureRec.ok).toBe(true);
    if (!closureRec.ok) return;

    // 1. Forged VerifiedObservation with matching canonical SHA-256 hash is STILL rejected
    const forgedCells = [{ position: pos, block: MOCK_AIR_BLOCK }];
    const forgedHash = computeSnapshotHash({ worldId, region, cells: forgedCells });
    const forgedObs: VerifiedObservation = {
      snapshot: {
        worldId,
        region,
        cells: forgedCells,
        hash: forgedHash,
        observedAt: clock.now(),
      },
      receipt: {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        observationId: "obs-forged",
        worldId,
        region,
        snapshotHash: forgedHash,
        startedAt: clock.now(),
        observedAt: clock.now(),
        startedAfterCommitSeq: closureRec.value.closureCommitSeq,
        adapterProvenance: "mock-obs-v2:" + "0".repeat(64),
      },
    };
    const forgedRelease = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [forgedObs],
    });
    expect(forgedRelease.ok).toBe(false);
    if (!forgedRelease.ok) {
      expect(forgedRelease.error.code).toBe("FORBIDDEN");
    }

    // 2. Official value-based world-engine pipeline: observeWorldWithEvidence -> JSON round-trip -> verifyObservationEvidence -> releaseQuarantine
    const commitSeqRes = await journal.getCommitSeq(worldId);
    expect(commitSeqRes.ok).toBe(true);
    if (!commitSeqRes.ok) return;

    const observed = await observeWorldWithEvidence({
      world,
      worldId,
      region,
      policy,
      startedAfterCommitSeq: commitSeqRes.value,
      signal: new AbortController().signal,
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    // Serialize and deserialize both ClosedWrite and VerifiedObservation (destroying all object identity)
    const serializedClosed = JSON.parse(JSON.stringify(closed)) as ClosedWrite;
    const serializedObs = JSON.parse(JSON.stringify(observed.value)) as VerifiedObservation;
    expect(serializedObs).not.toBe(observed.value);
    expect(serializedObs.snapshot).not.toBe(observed.value.snapshot);

    // Re-verify deserialized observation through world-engine
    const reVerified = verifyObservationEvidence(serializedObs, {
      worldId,
      region,
      expectedStartedAfterCommitSeq: commitSeqRes.value,
    });
    expect(reVerified.ok).toBe(true);
    if (!reVerified.ok) return;

    // Release quarantine directly with the deserialized value-based evidence (no WeakMap bridge!)
    const released = await journal.releaseQuarantine({
      worldId,
      closed: [serializedClosed],
      observations: [reVerified.value],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });
});
