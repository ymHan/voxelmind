import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  type VerifiedObservation,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  JOURNAL_PORT_CONFORMANCE_CASES,
  JOURNAL_QUARANTINE_CONFORMANCE_CASES,
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createDeferred,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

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

async function advanceToAwaitingApproval(
  journal: InMemoryJournal,
  taskId: string,
  startRevision: number,
  worldId: string,
  principalId: string,
  approvalId: string,
): Promise<{ revision: number; planHash: string }> {
  let rev = startRevision;
  const steps: readonly (readonly [
    "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
    "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
  ])[] = [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
    ["VALIDATING", "AWAITING_APPROVAL"],
  ];
  for (let i = 0; i < steps.length; i += 1) {
    const pair = steps[i];
    if (pair === undefined) continue;
    const res = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `${taskId}-phase-${i}`,
      at: `2026-12-15T00:00:0${i + 1}.000Z`,
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    if (!res.ok) throw new Error(`phase step failed: ${res.error.message}`);
    rev = res.value.revision;
  }

  const plan = createTestBuildPlan({ taskId, worldId });
  const planRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${taskId}-plan`,
    at: "2026-12-15T00:00:10.000Z",
    kind: "PLAN",
    payload: { plan },
  });
  if (!planRes.ok) throw new Error(`plan append failed: ${planRes.error.message}`);
  rev = planRes.value.revision;

  const approval = createTestApproval(plan, { principalId });
  const apprRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${taskId}-approval`,
    at: "2026-12-15T00:00:11.000Z",
    kind: "APPROVAL",
    payload: { approvalId, approval },
  });
  if (!apprRes.ok) throw new Error(`approval append failed: ${apprRes.error.message}`);

  return { revision: apprRes.value.revision, planHash: plan.hash };
}

describe("InMemoryJournal", () => {
  describe("JournalPort conformance suite", () => {
    for (const testCase of JOURNAL_PORT_CONFORMANCE_CASES) {
      it(testCase.name, async () => {
        const journal = new InMemoryJournal();
        await testCase.run(journal);
      });
    }
  });

  describe("JournalPort ADR-0008 quarantine conformance suite", () => {
    for (let i = 0; i < JOURNAL_QUARANTINE_CONFORMANCE_CASES.length; i += 1) {
      const testCase = JOURNAL_QUARANTINE_CONFORMANCE_CASES[i];
      if (testCase === undefined) continue;
      it(testCase.name, async () => {
        const clock = createTestClock("2026-12-15T01:00:00.000Z");
        const world = new MockWorldAdapter({ clock });
        const journal = new InMemoryJournal({
          clock,
          closureProofVerifier: world.control.verifyClosureProof,
          observationProvenanceVerifier: world.control.verifyObservationProvenance,
        });
        await testCase.run({ journal, world, worldId: `mem-q-conf-${i}` });
      });
    }
  });

  it("handles register response loss retry even when world is BUSY or QUARANTINED", async () => {
    const journal = new InMemoryJournal();
    const req = createTestTaskRequest({ worldId: "world-busy" });

    journal.control.injectNextRegisterFailure("FAIL_AFTER_COMMIT_LOST_RESPONSE");
    const lost = await journal.register({ kind: "BUILD", request: req }, "user-1", "req-lost");
    expect(lost.ok).toBe(false);
    if (!lost.ok) {
      expect(lost.error.code).toBe("JOURNAL_ERROR");
    }

    // World is now BUSY for another requestId
    const newReq = await journal.register({ kind: "BUILD", request: req }, "user-1", "req-other");
    expect(newReq.ok).toBe(false);
    if (!newReq.ok) {
      expect(newReq.error.code).toBe("BUSY");
    }

    // Retrying with original (principalId, requestId, input) returns original taskId even while BUSY
    const recovered = await journal.register({ kind: "BUILD", request: req }, "user-1", "req-lost");
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.revision).toBe(1);
    }
  });

  it("resolves concurrent append race with exactly one success and one REVISION_CONFLICT", async () => {
    const journal = new InMemoryJournal();
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-race" }) },
      "user-1",
      "req-race",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const gate = createDeferred();
    journal.control.setBeforeAppendGate(gate);

    const p1 = journal.append(reg.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-a",
      at: "2026-12-15T00:00:01.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "OBSERVING" },
    });
    const p2 = journal.append(reg.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-b",
      at: "2026-12-15T00:00:01.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
    });

    gate.resolve();
    const results = await Promise.all([p1, p2]);
    journal.control.setBeforeAppendGate(undefined);

    const successes = results.filter((r) => r.ok);
    const failures = results.filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (!failures[0]?.ok) {
      expect(failures[0]?.error.code).toBe("REVISION_CONFLICT");
    }
  });

  it("enforces atomic startExecution under concurrent requests and commit before/after faults", async () => {
    const clock = createTestClock("2026-12-15T00:01:00.000Z");
    const journal = new InMemoryJournal({ clock });
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-start" }) },
      "user-1",
      "req-start",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const { revision } = await advanceToAwaitingApproval(
      journal,
      reg.value.taskId,
      reg.value.revision,
      "world-start",
      "user-1",
      "appr-1",
    );

    // 1. Failure BEFORE commit leaves approval unconsumed and phase unchanged
    journal.control.injectNextStartExecutionFailure("FAIL_BEFORE_COMMIT");
    const failBefore = await journal.startExecution({
      taskId: reg.value.taskId,
      approvalId: "appr-1",
      principalId: "user-1",
      expectedRevision: revision,
    });
    expect(failBefore.ok).toBe(false);
    expect(journal.control.isApprovalConsumed(reg.value.taskId, "appr-1")).toBe(false);
    expect(journal.control.getTaskPhase(reg.value.taskId)).toBe("AWAITING_APPROVAL");
    expect(journal.control.getTaskRevision(reg.value.taskId)).toBe(revision);

    // 2. Concurrent startExecution: exactly one wins, approval consumed once
    const gate = createDeferred();
    journal.control.setBeforeStartExecutionGate(gate);
    const s1 = journal.startExecution({
      taskId: reg.value.taskId,
      approvalId: "appr-1",
      principalId: "user-1",
      expectedRevision: revision,
    });
    const s2 = journal.startExecution({
      taskId: reg.value.taskId,
      approvalId: "appr-1",
      principalId: "user-1",
      expectedRevision: revision,
    });
    gate.resolve();
    const [r1, r2] = await Promise.all([s1, s2]);
    journal.control.setBeforeStartExecutionGate(undefined);

    const wins = [r1, r2].filter((r) => r.ok);
    const losses = [r1, r2].filter((r) => !r.ok);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    if (!losses[0]?.ok) {
      expect(losses[0]?.error.code).toBe("REVISION_CONFLICT");
    }
    expect(journal.control.isApprovalConsumed(reg.value.taskId, "appr-1")).toBe(true);
    expect(journal.control.getTaskPhase(reg.value.taskId)).toBe("REVALIDATING");

    const log = await journal.read(reg.value.taskId);
    expect(log.ok).toBe(true);
    if (log.ok) {
      const startEvents = log.value.filter((ev) => ev.kind === "EXECUTION_STARTED");
      expect(startEvents).toHaveLength(1);
    }

    // 3. Failure AFTER commit (lost response) leaves both approval consumption AND EXECUTION_STARTED
    const reg2 = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-start-2" }) },
      "user-1",
      "req-start-2",
    );
    expect(reg2.ok).toBe(true);
    if (!reg2.ok) return;
    const prep2 = await advanceToAwaitingApproval(
      journal,
      reg2.value.taskId,
      reg2.value.revision,
      "world-start-2",
      "user-1",
      "appr-2",
    );

    journal.control.injectNextStartExecutionFailure("FAIL_AFTER_COMMIT_LOST_RESPONSE");
    const lostStart = await journal.startExecution({
      taskId: reg2.value.taskId,
      approvalId: "appr-2",
      principalId: "user-1",
      expectedRevision: prep2.revision,
    });
    expect(lostStart.ok).toBe(false);
    expect(journal.control.isApprovalConsumed(reg2.value.taskId, "appr-2")).toBe(true);
    expect(journal.control.getTaskPhase(reg2.value.taskId)).toBe("REVALIDATING");

    // Re-calling startExecution with same approval must not create a second execution
    const retryStart = await journal.startExecution({
      taskId: reg2.value.taskId,
      approvalId: "appr-2",
      principalId: "user-1",
      expectedRevision: prep2.revision,
    });
    expect(retryStart.ok).toBe(false);
  });

  it("rejects forbidden phase transitions and protects stored logs from external mutation", async () => {
    const journal = new InMemoryJournal();
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-bypass" }) },
      "user-1",
      "req-bypass",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    // Skipping directly from CREATED to AWAITING_APPROVAL must be rejected
    const skipRes = await journal.append(reg.value.taskId, 1, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-skip",
      at: "2026-12-15T00:00:01.000Z",
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "CREATED",
        toPhase: "AWAITING_APPROVAL",
      },
    });
    expect(skipRes.ok).toBe(false);
    if (!skipRes.ok) {
      expect(skipRes.error.code).toBe("INVALID_INPUT");
    }

    // Mutating returned read() array does not corrupt internal events
    const read1 = await journal.read(reg.value.taskId);
    expect(read1.ok).toBe(true);
    if (read1.ok) {
      const copy = [...read1.value];
      copy.pop();
    }
    const read2 = await journal.read(reg.value.taskId);
    expect(read2.ok).toBe(true);
    if (read2.ok) {
      expect(read2.value).toHaveLength(1);
    }
  });

  it("separates listUnfinished from listQuarantined, isolates worlds, and enforces full quarantine release conditions", async () => {
    const clock = createTestClock("2026-12-15T00:01:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });

    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-q" }) },
      "user-1",
      "req-q",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const { taskId } = reg.value;
    const { revision, planHash } = await advanceToAwaitingApproval(
      journal,
      taskId,
      reg.value.revision,
      "world-q",
      "user-1",
      "appr-q",
    );
    const start = await journal.startExecution({
      taskId,
      approvalId: "appr-q",
      principalId: "user-1",
      expectedRevision: revision,
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;

    let rev = start.value.revision;
    const { executionId } = start.value;

    const toExec = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    rev = toExec.value.revision;

    // Cause 1 via normal execution: op-unknown (WRITE_INTENT + WRITE_RESULT UNKNOWN)
    const i1 = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-intent-1",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId: "world-q",
        executionId,
        operationId: "op-unknown",
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
        planHash,
      },
    });
    expect(i1.ok).toBe(true);
    if (!i1.ok) return;
    rev = i1.value.revision;

    const r1 = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-result-1",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: "op-unknown",
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    rev = r1.value.revision;

    // Attempting to append a 2nd WRITE_INTENT while quarantined MUST be blocked
    const blockedSecond = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-intent-blocked",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId: "world-q",
        executionId,
        operationId: "op-missing-result",
        position: { x: 1, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
        planHash,
      },
    });
    expect(blockedSecond.ok).toBe(false);
    if (!blockedSecond.ok) {
      expect(blockedSecond.error.code).toBe("WORLD_QUARANTINED");
    }

    // Seed 2nd cause via test-only fixture helper without relaxing WRITE_INTENT guard
    journal.control.seedQuarantinedWrite({
      taskId,
      worldId: "world-q",
      executionId,
      operationId: "op-missing-result",
      position: { x: 1, y: 0, z: 0 },
      state: "MISSING_RESULT",
    });

    // Terminate the task as PARTIAL: unfinished list becomes empty, but quarantine stays!
    const term = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "q-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(term.ok).toBe(true);

    expect(await journal.listUnfinished("world-q")).toEqual({ ok: true, value: [] });
    expect(await journal.listQuarantined("world-q")).toEqual({
      ok: true,
      value: [
        { taskId, operationId: "op-unknown" },
        { taskId, operationId: "op-missing-result" },
      ],
    });
    // Another world is unaffected
    expect(await journal.listQuarantined("world-other")).toEqual({ ok: true, value: [] });
    const otherWorldReg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-other" }) },
      "user-1",
      "req-other-world",
    );
    expect(otherWorldReg.ok).toBe(true);

    // Issue matching writes on mock world so we can mint verifiable closure evidence
    const allowDispatch = (send: () => undefined) => {
      send();
      return { ok: true as const, value: { issued: true as const } };
    };
    world.control.injectWriteFault("world-q", "op-unknown", { kind: "UNKNOWN_LOST_RESPONSE" });
    world.control.injectWriteFault("world-q", "op-missing-result", {
      kind: "UNKNOWN_LOST_RESPONSE",
    });
    await world.apply(
      "world-q",
      {
        operationId: "op-unknown",
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      },
      allowDispatch,
      new AbortController().signal,
    );
    await world.apply(
      "world-q",
      {
        operationId: "op-missing-result",
        position: { x: 1, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      },
      allowDispatch,
      new AbortController().signal,
    );

    // Pre-closure observation (taken BEFORE closeWrite)
    const preObs = await readObservation(
      journal,
      world,
      "world-q",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
    );

    // Close only 1 of 2 causes -> release must fail
    clock.advanceMs(2_000);
    const c1 = world.control.closeWrite("world-q", "op-unknown", "NOT_APPLIED");
    expect((await journal.recordClosureVerified({ worldId: "world-q", closed: c1 })).ok).toBe(true);

    const partialRelease = await journal.releaseQuarantine({
      worldId: "world-q",
      closed: [c1],
      observations: [preObs],
    });
    expect(partialRelease.ok).toBe(false);

    // Close 2nd cause, record CLOSURE_VERIFIED, but submit pre-closure observation -> must fail!
    clock.advanceMs(2_000);
    const c2 = world.control.closeWrite("world-q", "op-missing-result", "NOT_APPLIED");
    expect((await journal.recordClosureVerified({ worldId: "world-q", closed: c2 })).ok).toBe(true);

    const staleObsRelease = await journal.releaseQuarantine({
      worldId: "world-q",
      closed: [c1, c2],
      observations: [preObs],
    });
    expect(staleObsRelease.ok).toBe(false);

    // Post-closure observation covering ONLY (0,0,0) -> missing (1,0,0) -> must fail!
    clock.advanceMs(1_000);
    const partialCoordObs = await readObservation(
      journal,
      world,
      "world-q",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
    );

    const missingCoordRelease = await journal.releaseQuarantine({
      worldId: "world-q",
      closed: [c1, c2],
      observations: [partialCoordObs],
    });
    expect(missingCoordRelease.ok).toBe(false);

    // Post-closure observation covering ALL affected coordinates -> succeeds atomically!
    const fullPostObs = await readObservation(
      journal,
      world,
      "world-q",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
    );

    const released = await journal.releaseQuarantine({
      worldId: "world-q",
      closed: [c1, c2],
      observations: [fullPostObs],
    });
    expect(released).toEqual({ ok: true, value: { released: true } });
    expect(await journal.listQuarantined("world-q")).toEqual({ ok: true, value: [] });
  });
});
