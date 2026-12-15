import {
  SCHEMA_VERSION,
  computeSnapshotHash,
  ok,
  type Snapshot,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

async function setupQuarantinedWrites(
  world: MockWorldAdapter,
  journal: InMemoryJournal,
  worldId: string,
  operationIds: readonly string[],
): Promise<{ taskId: string; executionId: string }> {
  const clock = world.control.clock;
  const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: operationIds.length - 1, y: 0, z: 0 });
  const reg = await journal.register(
    { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
    "operator-1",
    `req-${worldId}`,
  );
  if (!reg.ok) throw new Error(reg.error.message);
  const { taskId } = reg.value;
  let rev = reg.value.revision;

  const transitions: readonly (readonly [
    "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
    "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
  ])[] = [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
    ["VALIDATING", "AWAITING_APPROVAL"],
  ];
  for (let i = 0; i < transitions.length; i += 1) {
    const pair = transitions[i];
    if (pair === undefined) continue;
    const step = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: `${taskId}-prep-${i}`,
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    if (!step.ok) throw new Error(step.error.message);
    rev = step.value.revision;
  }

  const ops = operationIds.map((operationId, index) =>
    createTestOperation({
      operationId,
      position: { x: index, y: 0, z: 0 },
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    }),
  );
  const plan = createTestBuildPlan({
    taskId,
    worldId,
    region,
    target: ops.map((op) => ({ position: op.position, block: MOCK_STONE_BLOCK })),
    operations: ops,
  });

  const planRes = await journal.append(taskId, rev, {
    schemaVersion: SCHEMA_VERSION,
    eventId: `${taskId}-plan`,
    at: clock.now(),
    kind: "PLAN",
    payload: { plan },
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  rev = planRes.value.revision;

  const appr = createTestApproval(plan, {
    principalId: "operator-1",
    expiresAt: "2026-12-15T12:00:00.000Z",
  });
  const apprRes = await journal.append(taskId, rev, {
    schemaVersion: SCHEMA_VERSION,
    eventId: `${taskId}-appr`,
    at: clock.now(),
    kind: "APPROVAL",
    payload: { approvalId: `${taskId}-appr-1`, approval: appr },
  });
  if (!apprRes.ok) throw new Error(apprRes.error.message);
  rev = apprRes.value.revision;

  const started = await journal.startExecution({
    taskId,
    approvalId: `${taskId}-appr-1`,
    principalId: "operator-1",
    expectedRevision: rev,
  });
  if (!started.ok) throw new Error(started.error.message);
  rev = started.value.revision;
  const { executionId } = started.value;

  const toExec = await journal.append(taskId, rev, {
    schemaVersion: SCHEMA_VERSION,
    eventId: `${taskId}-exec`,
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!toExec.ok) throw new Error(toExec.error.message);
  rev = toExec.value.revision;

  for (const op of ops) {
    world.control.injectWriteFault(worldId, op.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    const intent = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: `${op.operationId}-intent`,
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op.operationId,
        position: op.position,
        before: op.before,
        after: op.after,
        planHash: plan.hash,
      },
    });
    if (!intent.ok) throw new Error(intent.error.message);
    rev = intent.value.revision;

    const writeRes = await world.apply(worldId, op, allowDispatch, new AbortController().signal);
    if (!writeRes.ok || writeRes.value.outcome !== "UNKNOWN") {
      throw new Error("expected UNKNOWN receipt");
    }

    const resEvent = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: `${op.operationId}-result`,
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!resEvent.ok) throw new Error(resEvent.error.message);
    rev = resEvent.value.revision;
  }

  return { taskId, executionId };
}

describe("Step 04 regression: quarantine release ordering and trusted observation proofs", () => {
  it("rejects same-millisecond pre-closure observation (read BEFORE closeWrite at identical timestamp)", async () => {
    const clock = createTestClock("2026-12-15T04:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureEvidenceVerifier: world.control.verifyClosureEvidence,
      observationVerifier: world.control.verifyObservation,
    });
    const worldId = "same-ms-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-same-ms"]);
    expect(world.control.getIssuedCount(worldId)).toBe(1);

    // At exact timestamp T: read() occurs FIRST, then closeWrite() occurs SECOND at the SAME millisecond T!
    const preClosureSnap = await world.read(worldId, region, new AbortController().signal);
    expect(preClosureSnap.ok).toBe(true);
    if (!preClosureSnap.ok) return;

    const closed = world.control.closeWrite(worldId, "op-same-ms", "NOT_APPLIED");
    expect(preClosureSnap.value.observedAt).toBe(closed.closedAt);

    // Attempting release with the same-ms pre-closure observation MUST be rejected
    const rejectSameMsBefore = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-same-ms",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: closed.closureEvidence,
        },
      ],
      observations: [preClosureSnap.value],
    });
    expect(rejectSameMsBefore.ok).toBe(false);
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId: "task-1", operationId: "op-same-ms" }]),
    );

    // A genuine post-closure observation at the SAME millisecond T (read AFTER closeWrite -> observedSeq > closedSeq) succeeds!
    const postClosureSnap = await world.read(worldId, region, new AbortController().signal);
    expect(postClosureSnap.ok).toBe(true);
    if (!postClosureSnap.ok) return;
    expect(postClosureSnap.value.observedAt).toBe(closed.closedAt);

    const released = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-same-ms",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: closed.closureEvidence,
        },
      ],
      observations: [postClosureSnap.value],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    // Zero additional writes issued
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });

  it("conservatively rejects same-millisecond observation when causal sequence order is NOT proven", async () => {
    const clock = createTestClock("2026-12-15T05:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const worldId = "timestamp-only-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    // Timestamp-only verifiers (without sequence numbers): order at identical timestamp cannot be proven!
    const journal = new InMemoryJournal({
      clock,
      closureEvidenceVerifier: (wId, opId, evidence) => {
        const res = world.control.verifyClosureEvidence(wId, opId, evidence);
        if (!res.valid) return res;
        return {
          valid: true,
          closedAt: res.closedAt,
          worldId: res.worldId,
          operationId: res.operationId,
        };
      },
      observationVerifier: (snap) => {
        const res = world.control.verifyObservation(snap);
        if (!res.valid) return res;
        return {
          valid: true,
          worldId: res.worldId,
          region: res.region,
          observedAt: res.observedAt,
        };
      },
    });

    await setupQuarantinedWrites(world, journal, worldId, ["op-ts-only"]);
    const closed = world.control.closeWrite(worldId, "op-ts-only", "NOT_APPLIED");

    // Observation at identical timestamp without sequence proof -> conservatively REJECTED
    const sameMsSnap = await world.read(worldId, region, new AbortController().signal);
    expect(sameMsSnap.ok).toBe(true);
    if (!sameMsSnap.ok) return;
    expect(sameMsSnap.value.observedAt).toBe(closed.closedAt);

    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-ts-only",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: closed.closureEvidence,
        },
      ],
      observations: [sameMsSnap.value],
    });
    expect(rejected.ok).toBe(false);

    // Strictly later timestamp (clock advances by 1ms) -> ACCEPTED
    clock.advanceMs(1);
    const laterSnap = await world.read(worldId, region, new AbortController().signal);
    expect(laterSnap.ok).toBe(true);
    if (!laterSnap.ok) return;

    const accepted = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-ts-only",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: closed.closureEvidence,
        },
      ],
      observations: [laterSnap.value],
    });
    expect(accepted).toEqual(ok({ released: true }));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });

  it("rejects forged observation even when its SHA-256 hash is mathematically valid", async () => {
    const clock = createTestClock("2026-12-15T06:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureEvidenceVerifier: world.control.verifyClosureEvidence,
      observationVerifier: world.control.verifyObservation,
    });
    const worldId = "forged-obs-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-forged-obs"]);
    const closed = world.control.closeWrite(worldId, "op-forged-obs", "NOT_APPLIED");
    clock.advanceMs(5_000);

    // Caller fabricates a Snapshot with a valid canonical SHA-256 hash WITHOUT calling world.read()
    const cells = [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }];
    const forgedSnapshot: Snapshot = {
      worldId,
      region,
      cells,
      hash: computeSnapshotHash({ worldId, region, cells }),
      observedAt: clock.now(),
    };

    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-forged-obs",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: closed.closureEvidence,
        },
      ],
      observations: [forgedSnapshot],
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("FORBIDDEN");
    }
    const q = await journal.listQuarantined(worldId);
    expect(q.ok && q.value.length).toBe(1);
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });

  it("keeps world quarantined when one of multiple causes lacks post-closure observation", async () => {
    const clock = createTestClock("2026-12-15T07:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureEvidenceVerifier: world.control.verifyClosureEvidence,
      observationVerifier: world.control.verifyObservation,
    });
    const worldId = "multi-cause-order-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-c1", "op-c2"]);
    expect(world.control.getIssuedCount(worldId)).toBe(2);

    // Close cause 1 -> observe full region -> THEN close cause 2!
    // The observation happened AFTER c1 closed, but BEFORE c2 closed!
    const c1 = world.control.closeWrite(worldId, "op-c1", "NOT_APPLIED");
    const midSnap = await world.read(worldId, region, new AbortController().signal);
    expect(midSnap.ok).toBe(true);
    if (!midSnap.ok) return;

    const c2 = world.control.closeWrite(worldId, "op-c2", "NOT_APPLIED");

    // Must fail because midSnap precedes c2's closure!
    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-c1",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: c1.closureEvidence,
        },
        {
          operationId: "op-c2",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: c2.closureEvidence,
        },
      ],
      observations: [midSnap.value],
    });
    expect(rejected.ok).toBe(false);
    const q = await journal.listQuarantined(worldId);
    expect(q.ok && q.value.length).toBe(2);

    // Now re-observe AFTER both c1 and c2 are closed -> succeeds!
    const finalSnap = await world.read(worldId, region, new AbortController().signal);
    expect(finalSnap.ok).toBe(true);
    if (!finalSnap.ok) return;

    const released = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          operationId: "op-c1",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: c1.closureEvidence,
        },
        {
          operationId: "op-c2",
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: c2.closureEvidence,
        },
      ],
      observations: [finalSnap.value],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    // Zero additional write issuances beyond initial 2
    expect(world.control.getIssuedCount(worldId)).toBe(2);
  });
});
