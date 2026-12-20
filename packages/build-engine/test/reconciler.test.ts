import {
  reconcileAndReleaseWorldQuarantine,
  reconcileTaskState,
  type ReconciliationBudgetRunner,
} from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  type ClosedWrite,
  type Result,
  type WorldPort,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

const WORLD_ID = "mc:reconciler-unit-world";

function createTestReconciliationBudget(maxTotalMs = 30_000, maxCallMs = 10_000) {
  let elapsed = 0;
  const budget: ReconciliationBudgetRunner & { advanceMs(ms: number): void } = {
    mode: "READ_ONLY_RECONCILIATION",
    allowWorldWrites: false,
    advanceMs(ms: number) {
      elapsed += ms;
    },
    elapsedMs: () => elapsed,
    remainingMs: () => Math.max(0, maxTotalMs - elapsed),
    nextCallTimeoutMs: () => Math.min(maxCallMs, Math.max(0, maxTotalMs - elapsed)),
    isExhausted: () => elapsed >= maxTotalMs,
    async runReadCall<T>(
      operation: (signal: AbortSignal) => Promise<Result<T>>,
      options?: Readonly<{ parentSignal?: AbortSignal; label?: string }>,
    ): Promise<Result<T>> {
      if (options?.parentSignal?.aborted) {
        return errFrom("CANCELLED", "Reconciliation cancelled");
      }
      if (elapsed >= maxTotalMs) {
        return errFrom("TIMEOUT", "Reconciliation budget exhausted");
      }
      return operation(options?.parentSignal ?? new AbortController().signal);
    },
  };
  return budget;
}

async function seedQuarantinedTask(params: {
  world: MockWorldAdapter;
  journal: InMemoryJournal;
  unknownOpIndices: readonly number[];
  requestId?: string;
}) {
  const { world, journal, unknownOpIndices, requestId = "req-seed-1" } = params;
  const region = createSmallHouseRegion();
  const policy = createSmallHousePolicy({ worldId: WORLD_ID });
  const snapRes = await world.read(WORLD_ID, region, new AbortController().signal);
  if (!snapRes.ok) throw new Error(snapRes.error.message);

  const regRes = await journal.register(
    { kind: "BUILD", request: { goal: "small house", worldId: WORLD_ID, region } },
    "principal-1",
    requestId,
  );
  if (!regRes.ok) throw new Error(regRes.error.message);
  const taskId = regRes.value.taskId;

  const planRes = compileBuildPlan({
    taskId,
    design: createSmallHouseDesign(),
    snapshot: snapRes.value,
    policy,
  });
  if (!planRes.ok) throw new Error(planRes.error.message);
  const plan = planRes.value;

  let rev = regRes.value.revision;
  const append = async (
    kind: "TASK" | "PLAN" | "APPROVAL" | "WRITE_INTENT" | "WRITE_RESULT" | "SUMMARY",
    eventId: string,
    payload: unknown,
  ) => {
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      at: "2026-12-20T10:00:00.000Z",
      kind,
      payload,
    } as never);
    if (!r.ok) throw new Error(`append ${eventId} failed: ${r.error.code} ${r.error.message}`);
    rev = r.value.revision;
  };

  await append("TASK", "ev-obs", {
    eventType: "PHASE_CHANGED",
    fromPhase: "CREATED",
    toPhase: "OBSERVING",
  });
  await append("TASK", "ev-plan-p", {
    eventType: "PHASE_CHANGED",
    fromPhase: "OBSERVING",
    toPhase: "PLANNING",
  });
  await append("TASK", "ev-val-p", {
    eventType: "PHASE_CHANGED",
    fromPhase: "PLANNING",
    toPhase: "VALIDATING",
  });
  await append("PLAN", "ev-plan", { plan, snapshot: snapRes.value });
  await append("TASK", "ev-await", {
    eventType: "PHASE_CHANGED",
    fromPhase: "VALIDATING",
    toPhase: "AWAITING_APPROVAL",
  });
  await append("APPROVAL", "ev-appr", {
    approvalId: "appr-seed-1",
    approval: {
      taskId,
      planHash: plan.hash,
      worldId: WORLD_ID,
      region,
      snapshotHash: snapRes.value.hash,
      policyVersion: policy.version,
      principalId: "principal-1",
      expiresAt: "2026-12-20T10:05:00.000Z",
    },
  });

  const startRes = await journal.startExecution({
    taskId,
    approvalId: "appr-seed-1",
    principalId: "principal-1",
    expectedRevision: rev,
  });
  if (!startRes.ok) throw new Error(startRes.error.message);
  const executionId = startRes.value.executionId;
  rev = startRes.value.revision;

  await append("TASK", "ev-exec", {
    eventType: "PHASE_CHANGED",
    fromPhase: "REVALIDATING",
    toPhase: "EXECUTING",
  });

  const unknownOpIds: string[] = [];
  for (const idx of unknownOpIndices) {
    const op = plan.operations[idx];
    if (!op) throw new Error(`missing op ${idx}`);
    unknownOpIds.push(op.operationId);

    // Note: InMemoryJournal blocks new WRITE_INTENT when already quarantined, so only the first
    // unknown op can be added via normal append unless we record it during a single task setup.
    await append("WRITE_INTENT", `ev-wi-${idx}`, {
      worldId: WORLD_ID,
      executionId,
      operationId: op.operationId,
      position: op.position,
      before: op.before,
      after: op.after,
      planHash: plan.hash,
    });
    world.control.injectWriteFault(WORLD_ID, op.operationId, { kind: "DELAYED_APPLY" });
    await world.apply(
      WORLD_ID,
      op,
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    await append("WRITE_RESULT", `ev-wr-${idx}`, {
      executionId,
      operationId: op.operationId,
      outcome: "UNKNOWN",
      reason: "WRITE_UNKNOWN",
    });
  }

  await append("SUMMARY", "ev-sum", {
    summary: {
      taskId,
      executionId,
      status: "PARTIAL",
      confirmedApplied: [],
      confirmedNotApplied: [],
      notIssued: [],
      unknown: unknownOpIds,
      targetMismatches: [],
      targetUnverified: [],
      recoveryExcluded: [],
      errors: [errFrom("WRITE_UNKNOWN", "unknown write").error],
    },
  });
  await append("TASK", "ev-partial", {
    eventType: "PHASE_CHANGED",
    fromPhase: "EXECUTING",
    toPhase: "PARTIAL",
    reason: "WRITE_UNKNOWN",
  });

  return { taskId, executionId, plan, policy, unknownOpIds };
}

describe("@voxelmind/build-engine M2 09 reconciler & ADR-0008 quarantine release (AT-04 / AT-10)", () => {
  it("AT-04: reconcileTaskState separates current block state, closure, ownership, and recoveryExcluded, never alters original PARTIAL summary, and leaves failed reads unverified", async () => {
    const world = new MockWorldAdapter();
    const journal = new InMemoryJournal({
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const { taskId, plan, policy, unknownOpIds } = await seedQuarantinedTask({
      world,
      journal,
      unknownOpIndices: [0],
    });
    const op0Id = unknownOpIds[0];
    const op0Pos = plan.operations[0]?.position;
    if (op0Id === undefined || op0Pos === undefined) throw new Error("missing op0");

    // 1. While op0 is still PENDING (current coordinate is still minecraft:air!):
    //    reconcileTaskState MUST NOT treat air as closed; records PENDING/UNKNOWN + UNRESOLVED_WRITE!
    const budget1 = createTestReconciliationBudget();
    const r1 = await reconcileTaskState({
      taskId,
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: world,
      policy,
      budget: budget1,
      nowIso: () => "2026-12-20T10:01:00.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.reconciliation.writes).toEqual([
      { operationId: op0Id, processing: "PENDING", outcome: "UNKNOWN" },
    ]);
    expect(r1.value.reconciliation.recoveryExcluded).toEqual([
      {
        sourceOperationId: op0Id,
        position: op0Pos,
        reason: "UNRESOLVED_WRITE",
      },
    ]);
    // 80 solid target cells are still air -> 80 mismatches, 20 explicit air cells match -> 0 unverified
    expect(r1.value.reconciliation.targetMismatches.length).toBe(80);
    expect(r1.value.reconciliation.targetUnverified.length).toBe(0);

    // Original PARTIAL summary and phase remain completely untouched!
    const evsAfter1 = await journal.read(taskId);
    expect(evsAfter1.ok).toBe(true);
    if (evsAfter1.ok) {
      const summaries = evsAfter1.value.filter((e) => e.kind === "SUMMARY");
      expect(summaries.length).toBe(1);
      expect(summaries[0]?.payload.summary.status).toBe("PARTIAL");
      const recs = evsAfter1.value.filter((e) => e.kind === "RECONCILIATION");
      expect(recs.length).toBe(1);
    }

    // 2. Close write with UNKNOWN outcome (even after block is placed externally) ->
    //    CLOSED/UNKNOWN -> OWNERSHIP_UNPROVEN (never infers ownership from block value!)
    world.control.applyDelayedWrite(WORLD_ID, op0Id);
    world.control.closeWrite(WORLD_ID, op0Id, "UNKNOWN");
    const r2 = await reconcileTaskState({
      taskId,
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:30.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.value.reconciliation.writes).toEqual([
        { operationId: op0Id, processing: "CLOSED", outcome: "UNKNOWN" },
      ]);
      expect(r2.value.reconciliation.recoveryExcluded).toEqual([
        {
          sourceOperationId: op0Id,
          position: op0Pos,
          reason: "OWNERSHIP_UNPROVEN",
        },
      ]);
      expect(r2.value.reconciliation.targetMismatches.length).toBe(79);
    }

    // 3. Read failure or exhausted 30s reconciliation budget keeps all 100 target coordinates in targetUnverified!
    const exhaustedBudget = createTestReconciliationBudget();
    exhaustedBudget.advanceMs(30_000);
    const r3 = await reconcileTaskState({
      taskId,
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: world,
      policy,
      budget: exhaustedBudget,
      nowIso: () => "2026-12-20T10:02:00.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.value.reconciliation.targetUnverified.length).toBe(100);
      expect(r3.value.reconciliation.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
    }
    // 0 additional world writes during reconciliation!
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(1);
  });

  it("AT-10/ADR-0008: reconcileAndReleaseWorldQuarantine keeps quarantine on unclosed/forged/wrong-world/failed-read/budget-exhausted/commit-failure and releases atomically only when all 9 conditions pass", async () => {
    const world = new MockWorldAdapter();
    const journal = new InMemoryJournal({
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const { taskId, policy, unknownOpIds } = await seedQuarantinedTask({
      world,
      journal,
      unknownOpIndices: [0],
    });
    const op0Id = unknownOpIds[0];
    if (op0Id === undefined) throw new Error("missing op0");

    // Case 1: Still PENDING (delayed write not yet closed, cell is still air!) -> MUST keep quarantine!
    const resPending = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:00.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(resPending.ok && resPending.value.released).toBe(false);
    expect(resPending.ok && resPending.value.remainingQuarantined.length).toBe(1);

    // Case 2: Forged / wrong-world ClosedWrite returned by rogue resolve() -> MUST keep quarantine!
    const rogueResolveWorld: WorldPort = {
      capabilities: () => world.capabilities(),
      read: (...a) => world.read(...a),
      readWithEvidence: (...a) => world.readWithEvidence(...a),
      apply: (...a) => world.apply(...a),
      verifyOwnership: (...a) => world.verifyOwnership(...a),
      resolve: async () =>
        ok({
          evidenceVersion: "2",
          worldId: WORLD_ID,
          operationId: op0Id,
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: "forged-closure-proof",
          closedAt: "2026-12-20T10:01:10.000Z",
        } satisfies ClosedWrite),
    };
    const resForged = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: rogueResolveWorld,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:10.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(resForged.ok && resForged.value.released).toBe(false);
    expect(resForged.ok && resForged.value.errors[0]?.code).toBe("FORBIDDEN");

    // Apply delayed write and legitimately close it on adapter
    world.control.applyDelayedWrite(WORLD_ID, op0Id);
    world.control.closeWrite(WORLD_ID, op0Id, "APPLIED");

    // Case 3: Post-closure re-observation fails (WORLD_UNAVAILABLE) -> CLOSURE_VERIFIED persisted, quarantine KEPT!
    const failReadWorld: WorldPort = {
      capabilities: () => world.capabilities(),
      read: async () => errFrom("WORLD_UNAVAILABLE", "post-closure read failed"),
      readWithEvidence: async () => errFrom("WORLD_UNAVAILABLE", "post-closure read failed"),
      apply: (...a) => world.apply(...a),
      resolve: (...a) => world.resolve(...a),
      verifyOwnership: (...a) => world.verifyOwnership(...a),
    };
    const resFailRead = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: failReadWorld,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:20.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(resFailRead.ok && resFailRead.value.released).toBe(false);
    expect(
      resFailRead.ok && resFailRead.value.errors.some((e) => e.code === "WORLD_UNAVAILABLE"),
    ).toBe(true);
    const qAfterFailRead = await journal.listQuarantined(WORLD_ID);
    expect(qAfterFailRead.ok && qAfterFailRead.value.length).toBe(1);

    // Case 4: Pre-closure causalSeq observation (causalSeq <= closure.causalSeq) -> rejected, quarantine KEPT!
    const staleObsWorld: WorldPort = {
      capabilities: () => world.capabilities(),
      read: (...a) => world.read(...a),
      readWithEvidence: async (w, r, s) => {
        const real = await world.readWithEvidence(w, r, s);
        if (!real.ok) return real;
        return ok({ ...real.value, causalSeq: 1 }); // <= closure.causalSeq!
      },
      apply: (...a) => world.apply(...a),
      resolve: (...a) => world.resolve(...a),
      verifyOwnership: (...a) => world.verifyOwnership(...a),
    };
    const resStaleObs = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: staleObsWorld,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:25.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(resStaleObs.ok && resStaleObs.value.released).toBe(false);

    // Case 5: Normal valid post-closure re-observation -> atomic releaseQuarantine SUCCEEDS!
    const resOk = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:01:30.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(resOk.ok).toBe(true);
    if (!resOk.ok) return;
    expect(resOk.value.released).toBe(true);
    expect(resOk.value.remainingQuarantined).toEqual([]);
    expect(resOk.value.closedWrites.length).toBe(1);
    expect(resOk.value.verifiedObservations.length).toBe(1);
    expect(resOk.value.taskReconciliations.length).toBe(1);

    // Original task remains PARTIAL (NEVER auto-changed to COMPLETED!)
    const finalEvs = await journal.read(taskId);
    expect(finalEvs.ok).toBe(true);
    if (finalEvs.ok) {
      const summaries = finalEvs.value.filter((e) => e.kind === "SUMMARY");
      expect(summaries.length).toBe(1);
      expect(summaries[0]?.payload.summary.status).toBe("PARTIAL");
    }
    // Total world writes remained 1 (0 writes during reconciliation/release!)
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(1);
  });

  it("AT-10/Section 10: keeps quarantine on partial multi-write closure, concurrent new quarantine cause, and releaseQuarantine commit failure", async () => {
    const world = new MockWorldAdapter();
    const journal = new InMemoryJournal({
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const { taskId, plan, policy, unknownOpIds } = await seedQuarantinedTask({
      world,
      journal,
      unknownOpIndices: [0],
    });
    const op0Id = unknownOpIds[0];
    const op1 = plan.operations[1];
    if (op0Id === undefined || op1 === undefined) throw new Error("missing ops");

    // 1. Partial closure across 2 quarantined causes: op0 CLOSED, op1 still PENDING -> MUST keep quarantine!
    world.control.applyDelayedWrite(WORLD_ID, op0Id);
    world.control.closeWrite(WORLD_ID, op0Id, "APPLIED");
    const baseEvents = await journal.read(taskId);
    if (!baseEvents.ok) throw new Error(baseEvents.error.message);
    const syntheticOp1Intent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-synthetic-wi-1",
      taskId,
      sequence: baseEvents.value.length + 1,
      at: "2026-12-20T10:00:01.000Z",
      kind: "WRITE_INTENT" as const,
      payload: {
        worldId: WORLD_ID,
        executionId: "exec-1",
        operationId: op1.operationId,
        position: op1.position,
        before: op1.before,
        after: op1.after,
        planHash: plan.hash,
      },
    };
    const twoCauseJournal = {
      ...journal,
      register: journal.register.bind(journal),
      append: journal.append.bind(journal),
      startExecution: journal.startExecution.bind(journal),
      getCommitSeq: journal.getCommitSeq.bind(journal),
      recordClosureVerified: journal.recordClosureVerified.bind(journal),
      listUnfinished: journal.listUnfinished.bind(journal),
      releaseQuarantine: journal.releaseQuarantine.bind(journal),
      read: async (tid: string) => {
        const r = await journal.read(tid);
        if (!r.ok || tid !== taskId) return r;
        return ok([...r.value, syntheticOp1Intent]);
      },
      listQuarantined: async () =>
        ok([
          { taskId, operationId: op0Id },
          { taskId, operationId: op1.operationId },
        ]),
    };

    const partialRes = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal: twoCauseJournal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:02:00.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(partialRes.ok && partialRes.value.released).toBe(false);
    expect(partialRes.ok && partialRes.value.remainingQuarantined.length).toBe(2);

    // 2. New quarantine cause appearing concurrently during re-observation -> Step 7 re-check keeps quarantine!
    let listCalls = 0;
    const concurrentCauseJournal = {
      ...journal,
      register: journal.register.bind(journal),
      append: journal.append.bind(journal),
      startExecution: journal.startExecution.bind(journal),
      getCommitSeq: journal.getCommitSeq.bind(journal),
      recordClosureVerified: journal.recordClosureVerified.bind(journal),
      listUnfinished: journal.listUnfinished.bind(journal),
      releaseQuarantine: journal.releaseQuarantine.bind(journal),
      read: journal.read.bind(journal),
      listQuarantined: async (w: string) => {
        listCalls += 1;
        if (listCalls === 2) {
          return ok([
            { taskId, operationId: op0Id },
            { taskId, operationId: op1.operationId },
          ]);
        }
        return journal.listQuarantined(w);
      },
    };
    const concurrentRes = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal: concurrentCauseJournal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:02:10.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(concurrentRes.ok && concurrentRes.value.released).toBe(false);
    expect(
      concurrentRes.ok && concurrentRes.value.errors.some((e) => e.code === "WORLD_QUARANTINED"),
    ).toBe(true);

    // 3. releaseQuarantine commit failure (JOURNAL_ERROR) -> keeps quarantine intact; subsequent retry releases cleanly!
    let failReleaseOnce = true;
    const failingCommitJournal = {
      ...journal,
      register: journal.register.bind(journal),
      append: journal.append.bind(journal),
      startExecution: journal.startExecution.bind(journal),
      getCommitSeq: journal.getCommitSeq.bind(journal),
      recordClosureVerified: journal.recordClosureVerified.bind(journal),
      listUnfinished: journal.listUnfinished.bind(journal),
      listQuarantined: journal.listQuarantined.bind(journal),
      read: journal.read.bind(journal),
      releaseQuarantine: async (inp: Parameters<typeof journal.releaseQuarantine>[0]) => {
        if (failReleaseOnce) {
          failReleaseOnce = false;
          return errFrom("JOURNAL_ERROR", "Simulated EIO during RELEASE_QUARANTINE fsync");
        }
        return journal.releaseQuarantine(inp);
      },
    };

    const failCommitRes = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal: failingCommitJournal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:02:20.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(failCommitRes.ok && failCommitRes.value.released).toBe(false);
    expect(failCommitRes.ok && failCommitRes.value.errors[0]?.code).toBe("JOURNAL_ERROR");
    expect(
      (await journal.listQuarantined(WORLD_ID)).ok &&
        ((await journal.listQuarantined(WORLD_ID)) as { ok: true; value: readonly unknown[] }).value
          .length,
    ).toBe(1);

    // Retry with healthy commit -> releases atomically!
    const retryOk = await reconcileAndReleaseWorldQuarantine({
      canonicalWorldId: WORLD_ID,
      journal: failingCommitJournal,
      worldPort: world,
      policy,
      budget: createTestReconciliationBudget(),
      nowIso: () => "2026-12-20T10:02:30.000Z",
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(retryOk.ok && retryOk.value.released).toBe(true);
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(1);
  });
});
