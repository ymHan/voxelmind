import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
  ok,
  type VerifiedObservation,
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

async function readObservation(
  journal: InMemoryJournal,
  world: MockWorldAdapter,
  worldId: string,
  region: ReturnType<typeof createTestRegion>,
): Promise<VerifiedObservation> {
  const seqRes = await journal.getCommitSeq(worldId);
  if (!seqRes.ok) throw new Error(seqRes.error.message);
  const readRes = await world.readWithEvidence(worldId, region, new AbortController().signal);
  if (!readRes.ok) throw new Error(readRes.error.message);
  const raw = readRes.value;
  return {
    snapshot: raw.snapshot,
    receipt: {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: raw.observationId,
      worldId: raw.snapshot.worldId,
      region: raw.snapshot.region,
      snapshotHash: raw.snapshot.hash,
      startedAt: raw.startedAt,
      observedAt: raw.snapshot.observedAt,
      startedAfterCommitSeq: seqRes.value,
      adapterProvenance: raw.adapterProvenance,
      ...(raw.causalSeq !== undefined ? { causalSeq: raw.causalSeq } : {}),
    },
  };
}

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
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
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
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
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
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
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
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${taskId}-exec`,
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!toExec.ok) throw new Error(toExec.error.message);
  rev = toExec.value.revision;

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    if (op === undefined) continue;
    world.control.injectWriteFault(worldId, op.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });

    if (i === 0) {
      const intent = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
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
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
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
    } else {
      // Additional quarantined causes are seeded via test-only fixture helper without weakening WRITE_INTENT guard
      const writeRes = await world.apply(worldId, op, allowDispatch, new AbortController().signal);
      if (!writeRes.ok || writeRes.value.outcome !== "UNKNOWN") {
        throw new Error("expected UNKNOWN receipt");
      }
      journal.control.seedQuarantinedWrite({
        taskId,
        worldId,
        executionId,
        operationId: op.operationId,
        position: op.position,
        state: "UNKNOWN",
      });
    }
  }

  return { taskId, executionId };
}

describe("ADR-0008 regression: quarantine release causal ordering and value-based proofs", () => {
  it("rejects same-millisecond pre-closure observation (read BEFORE closeWrite at identical timestamp)", async () => {
    const clock = createTestClock("2026-12-15T04:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const worldId = "same-ms-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-same-ms"]);
    expect(world.control.getIssuedCount(worldId)).toBe(1);

    // At exact timestamp T: read() occurs FIRST, then closeWrite() + CLOSURE_VERIFIED occur SECOND at the SAME millisecond T!
    const preClosureObs = await readObservation(journal, world, worldId, region);
    const closed = world.control.closeWrite(worldId, "op-same-ms", "NOT_APPLIED");
    expect(preClosureObs.snapshot.observedAt).toBe(closed.closedAt);

    const closureRec = await journal.recordClosureVerified({ worldId, closed });
    expect(closureRec.ok).toBe(true);

    // Attempting release with the same-ms pre-closure observation MUST be rejected
    const rejectSameMsBefore = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [preClosureObs],
    });
    expect(rejectSameMsBefore.ok).toBe(false);
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId: "task-1", operationId: "op-same-ms" }]),
    );

    // A genuine post-closure observation at the SAME millisecond T (startedAfterCommitSeq >= C_i & causalSeq > closed.causalSeq) succeeds!
    const postClosureObs = await readObservation(journal, world, worldId, region);
    expect(postClosureObs.snapshot.observedAt).toBe(closed.closedAt);

    const released = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [postClosureObs],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });

  it("enforces startedAfterCommitSeq >= closureCommitSeq even when adapter does not emit causalSeq", async () => {
    const clock = createTestClock("2026-12-15T05:00:00.000Z");
    const world = new MockWorldAdapter({ clock, emitCausalSeq: false });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const worldId = "commit-seq-only-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-seq-only"]);
    const closed = world.control.closeWrite(worldId, "op-seq-only", "NOT_APPLIED");
    expect(closed.causalSeq).toBeUndefined();

    // Observation taken BEFORE recordClosureVerified -> startedAfterCommitSeq < closureCommitSeq -> REJECTED even if clock advances!
    clock.advanceMs(10_000);
    const preCommitObs = await readObservation(journal, world, worldId, region);
    expect(preCommitObs.receipt.causalSeq).toBeUndefined();

    const closureRec = await journal.recordClosureVerified({ worldId, closed });
    expect(closureRec.ok).toBe(true);

    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [preCommitObs],
    });
    expect(rejected.ok).toBe(false);

    // Observation started AFTER recordClosureVerified -> startedAfterCommitSeq >= closureCommitSeq -> ACCEPTED!
    const postCommitObs = await readObservation(journal, world, worldId, region);
    const accepted = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [postCommitObs],
    });
    expect(accepted).toEqual(ok({ released: true }));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });

  it("rejects forged observation even when its SHA-256 hash is mathematically valid", async () => {
    const clock = createTestClock("2026-12-15T06:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const worldId = "forged-obs-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-forged-obs"]);
    const closed = world.control.closeWrite(worldId, "op-forged-obs", "NOT_APPLIED");
    const closureRec = await journal.recordClosureVerified({ worldId, closed });
    expect(closureRec.ok).toBe(true);
    if (!closureRec.ok) return;

    clock.advanceMs(5_000);

    // Caller fabricates a VerifiedObservation with a valid canonical SHA-256 hash WITHOUT calling world.readWithEvidence()
    const cells = [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }];
    const hash = computeSnapshotHash({ worldId, region, cells });
    const now = clock.now();
    const forgedObs: VerifiedObservation = {
      snapshot: { worldId, region, cells, hash, observedAt: now },
      receipt: {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        observationId: "obs-forged-1",
        worldId,
        region,
        snapshotHash: hash,
        startedAt: now,
        observedAt: now,
        startedAfterCommitSeq: closureRec.value.closureCommitSeq,
        adapterProvenance: "mock-obs-v2:" + "f".repeat(64),
      },
    };

    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [forgedObs],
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
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const worldId = "multi-cause-order-world";
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

    await setupQuarantinedWrites(world, journal, worldId, ["op-c1", "op-c2"]);
    expect(world.control.getIssuedCount(worldId)).toBe(2);

    // Close cause 1 & commit CLOSURE_VERIFIED -> observe full region -> THEN close cause 2 & commit CLOSURE_VERIFIED!
    // The observation happened AFTER c1 closed, but BEFORE c2 closed!
    const c1 = world.control.closeWrite(worldId, "op-c1", "NOT_APPLIED");
    expect((await journal.recordClosureVerified({ worldId, closed: c1 })).ok).toBe(true);

    const midObs = await readObservation(journal, world, worldId, region);

    const c2 = world.control.closeWrite(worldId, "op-c2", "NOT_APPLIED");
    expect((await journal.recordClosureVerified({ worldId, closed: c2 })).ok).toBe(true);

    // Must fail because midObs precedes c2's closureCommitSeq and causalSeq!
    const rejected = await journal.releaseQuarantine({
      worldId,
      closed: [c1, c2],
      observations: [midObs],
    });
    expect(rejected.ok).toBe(false);
    const q = await journal.listQuarantined(worldId);
    expect(q.ok && q.value.length).toBe(2);

    // Now re-observe AFTER both c1 and c2 are closed -> succeeds!
    const finalObs = await readObservation(journal, world, worldId, region);

    const released = await journal.releaseQuarantine({
      worldId,
      closed: [c1, c2],
      observations: [finalObs],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    expect(world.control.getIssuedCount(worldId)).toBe(2);
  });
});
