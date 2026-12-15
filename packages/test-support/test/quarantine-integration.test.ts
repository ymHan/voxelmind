import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  createDomainError,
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

describe("Integrated unknown-write, delayed-apply, and quarantine-release scenario", () => {
  it("reproduces all 10 steps deterministically with exactly 1 total write issuance", async () => {
    const clock = createTestClock("2026-12-15T03:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });

    const worldId = "quarantine-scenario-world";
    const principalId = "local-operator";
    const pos = { x: 0, y: 0, z: 0 };
    const region = createTestRegion(pos, pos);

    // Setup task to EXECUTING state through documented lifecycle
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
      principalId,
      "req-scenario-1",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const { taskId } = reg.value;
    let rev = reg.value.revision;

    const prepPhases: readonly (readonly [
      "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
      "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
    ])[] = [
      ["CREATED", "OBSERVING"],
      ["OBSERVING", "PLANNING"],
      ["PLANNING", "VALIDATING"],
      ["VALIDATING", "AWAITING_APPROVAL"],
    ];
    for (let i = 0; i < prepPhases.length; i += 1) {
      const pair = prepPhases[i];
      if (pair === undefined) continue;
      clock.advanceMs(1_000);
      const step = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: `prep-${i}`,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
      });
      expect(step.ok).toBe(true);
      if (!step.ok) return;
      rev = step.value.revision;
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

    clock.advanceMs(1_000);
    const planAppend = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-plan",
      at: clock.now(),
      kind: "PLAN",
      payload: { plan },
    });
    expect(planAppend.ok).toBe(true);
    if (!planAppend.ok) return;
    rev = planAppend.value.revision;

    const approval = createTestApproval(plan, {
      principalId,
      expiresAt: "2026-12-15T03:10:00.000Z",
    });
    const apprAppend = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-approval",
      at: clock.now(),
      kind: "APPROVAL",
      payload: { approvalId: "appr-scenario-1", approval },
    });
    expect(apprAppend.ok).toBe(true);
    if (!apprAppend.ok) return;
    rev = apprAppend.value.revision;

    const started = await journal.startExecution({
      taskId,
      approvalId: "appr-scenario-1",
      principalId,
      expectedRevision: rev,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    rev = started.value.revision;
    const { executionId } = started.value;

    const toExec = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-executing",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    rev = toExec.value.revision;

    // Step 1: WRITE_INTENT is durably recorded BEFORE issuing write
    clock.advanceMs(1_000);
    const intentRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-write-intent",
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
    expect(intentRes.ok).toBe(true);
    if (!intentRes.ok) return;
    rev = intentRes.value.revision;

    // Step 2 & 3: MockWorldAdapter issues write (DELAYED_APPLY) via WriteDispatch -> UNKNOWN returned
    world.control.injectWriteFault(worldId, op.operationId, { kind: "DELAYED_APPLY" });
    const dispatch: WriteDispatch = (send) => {
      send();
      return ok({ issued: true });
    };
    const writeRes = await world.apply(worldId, op, dispatch, new AbortController().signal);
    expect(writeRes).toEqual(ok({ operationId: op.operationId, outcome: "UNKNOWN" }));
    expect(world.control.getIssuedCount(worldId)).toBe(1);

    // Record WRITE_RESULT = UNKNOWN and terminate task as PARTIAL
    clock.advanceMs(1_000);
    const resultRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-write-result",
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
    if (!resultRes.ok) return;
    rev = resultRes.value.revision;

    const partialRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(partialRes.ok).toBe(true);
    if (!partialRes.ok) return;

    // Step 4: World is QUARANTINED even though task is terminated
    expect(await journal.listUnfinished(worldId)).toEqual(ok([]));
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId, operationId: op.operationId }]),
    );
    const blockedNewTask = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
      principalId,
      "req-blocked-during-quarantine",
    );
    expect(blockedNewTask.ok).toBe(false);
    if (!blockedNewTask.ok) {
      expect(blockedNewTask.error.code).toBe("WORLD_QUARANTINED");
    }

    // Step 5: Re-observation still sees minecraft:air; passing 30s + reading air MUST NOT release quarantine
    clock.advanceMs(30_000);
    const earlyObs = await readObservation(journal, world, worldId, region);
    expect(earlyObs.snapshot.cells[0]?.block).toBe(MOCK_AIR_BLOCK);

    const earlyResolve = await world.resolve(worldId, op.operationId, new AbortController().signal);
    expect(earlyResolve).toEqual(
      ok({ operationId: op.operationId, processing: "PENDING", outcome: "UNKNOWN" }),
    );
    // Forged closure evidence with early air snapshot must fail
    const forgedRelease = await journal.releaseQuarantine({
      worldId,
      closed: [
        {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          worldId,
          operationId: op.operationId,
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: "forged-closure-id",
          closedAt: clock.now(),
        },
      ],
      observations: [earlyObs],
    });
    expect(forgedRelease.ok).toBe(false);
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId, operationId: op.operationId }]),
    );

    // Step 6: Previously issued write applies LATE to the world!
    clock.advanceMs(5_000);
    expect(world.control.applyDelayedWrite(worldId, op.operationId)).toBe(true);
    expect(world.control.getBlock(worldId, pos)).toBe(MOCK_STONE_BLOCK);

    // Step 7: Server processing closes, resolve() returns verifiable CLOSED v2 evidence, and CLOSURE_VERIFIED is persisted
    clock.advanceMs(1_000);
    world.control.closeWrite(worldId, op.operationId, "APPLIED");
    const closedResolution = await world.resolve(
      worldId,
      op.operationId,
      new AbortController().signal,
    );
    expect(closedResolution.ok).toBe(true);
    if (!closedResolution.ok || closedResolution.value.processing !== "CLOSED") {
      throw new Error("expected CLOSED write resolution");
    }

    const closureRec = await journal.recordClosureVerified({
      worldId,
      closed: closedResolution.value,
    });
    expect(closureRec.ok).toBe(true);
    if (!closureRec.ok) return;
    rev = closureRec.value.revision;

    // Step 8: First post-closure re-observation fails -> quarantine stays; second succeeds
    world.control.injectReadFailure(
      worldId,
      createDomainError("WORLD_UNAVAILABLE", "transient read failure", true),
      1,
    );
    const failedReobs = await world.readWithEvidence(worldId, region, new AbortController().signal);
    expect(failedReobs.ok).toBe(false);
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId, operationId: op.operationId }]),
    );

    clock.advanceMs(1_000);
    const postClosureObs = await readObservation(journal, world, worldId, region);
    expect(postClosureObs.snapshot.cells[0]?.block).toBe(MOCK_STONE_BLOCK);

    // Step 9: Record RECONCILIATION
    const reconAppend = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reconciliation",
      at: clock.now(),
      kind: "RECONCILIATION",
      payload: {
        reconciliation: {
          checkedAt: postClosureObs.snapshot.observedAt,
          writes: [
            {
              operationId: closedResolution.value.operationId,
              processing: closedResolution.value.processing,
              outcome: closedResolution.value.outcome,
            },
          ],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [],
          errors: [],
        },
      },
    });
    expect(reconAppend.ok).toBe(true);

    // Step 10: Release quarantine with verified closure evidence + post-closure re-observation
    const releaseRes = await journal.releaseQuarantine({
      worldId,
      closed: [closedResolution.value],
      observations: [postClosureObs],
    });
    expect(releaseRes).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));

    // World is now open for a new task
    const nextTask = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
      principalId,
      "req-after-release",
    );
    expect(nextTask.ok).toBe(true);

    // Total write issuance count across the ENTIRE scenario MUST be exactly 1
    expect(world.control.getIssuedCount(worldId)).toBe(1);
    expect(world.control.getIssuedCount()).toBe(1);
  });
});
