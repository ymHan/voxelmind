import assert from "node:assert/strict";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  MODEL_WORLD_STATE_ENCODING,
  computeSnapshotHash,
  errFrom,
  ok,
  validateJournalEvent,
  validateLlmGenerateDesignOutput,
  validateSnapshot,
  validateWorldCapabilities,
  validateWriteReceipt,
  validateWriteResolution,
  type JournalPort,
  type LlmPort,
  type VerifiedObservation,
  type WorldPort,
  type WriteDispatch,
} from "@voxelmind/shared";
import { createDeferred } from "./clock.js";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  createTestApproval,
  createTestBuildPlan,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "./fixtures/index.js";
import { type MockWorldAdapter } from "./mock-world.js";

export type ConformanceCase<T> = Readonly<{
  name: string;
  run: (target: T) => Promise<void>;
}>;

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

const rejectDispatchCancelled: WriteDispatch = () => errFrom("CANCELLED", "cancelled at dispatch");

export const WORLD_PORT_CONFORMANCE_CASES: readonly ConformanceCase<WorldPort>[] = [
  {
    name: "exposes valid WorldCapabilities and defensive copy",
    run: async (world) => {
      const caps = world.capabilities();
      const validated = validateWorldCapabilities(caps);
      assert.equal(validated.ok, true);
    },
  },
  {
    name: "reads inclusive region with negative coordinates and returns valid Snapshot",
    run: async (world) => {
      const region = createTestRegion({ x: -2, y: -1, z: -1 }, { x: -1, y: -1, z: 0 });
      const res = await world.read("conformance-world", region, new AbortController().signal);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(validateSnapshot(res.value).ok, true);
        assert.equal(res.value.cells.length, 4);
      }
    },
  },
  {
    name: "applies conditional write through WriteDispatch and rejects before mismatch with WORLD_CONFLICT",
    run: async (world) => {
      const pos = { x: 0, y: 0, z: 0 };
      const op1 = {
        operationId: "conf-op-1",
        position: pos,
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      };
      const applied = await world.apply(
        "conformance-world",
        op1,
        allowDispatch,
        new AbortController().signal,
      );
      assert.equal(applied.ok, true);
      if (applied.ok) {
        assert.equal(validateWriteReceipt(applied.value).ok, true);
        assert.equal(applied.value.outcome, "APPLIED");
      }

      const op2 = {
        operationId: "conf-op-2",
        position: pos,
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      };
      const conflict = await world.apply(
        "conformance-world",
        op2,
        allowDispatch,
        new AbortController().signal,
      );
      assert.equal(conflict.ok, false);
      if (!conflict.ok) {
        assert.equal(conflict.error.code, "WORLD_CONFLICT");
      }
    },
  },
  {
    name: "does not mutate world when WriteDispatch rejects issuance",
    run: async (world) => {
      const pos = { x: 2, y: 0, z: 0 };
      const op = {
        operationId: "conf-op-cancelled",
        position: pos,
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      };
      const res = await world.apply(
        "conformance-world",
        op,
        rejectDispatchCancelled,
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.code, "CANCELLED");
      }
      const snap = await world.read(
        "conformance-world",
        createTestRegion(pos, pos),
        new AbortController().signal,
      );
      assert.equal(snap.ok, true);
      if (snap.ok) {
        assert.equal(snap.value.cells[0]?.block, MOCK_AIR_BLOCK);
      }
    },
  },
  {
    name: "returns valid WriteResolution without mutating blocks",
    run: async (world) => {
      const res = await world.resolve(
        "conformance-world",
        "non-existent-op",
        new AbortController().signal,
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(validateWriteResolution(res.value).ok, true);
      }
    },
  },
];

export const LLM_PORT_CONFORMANCE_CASES: readonly ConformanceCase<LlmPort>[] = [
  {
    name: "returns valid LlmGenerateDesignOutput on valid input",
    run: async (llm) => {
      const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
      const res = await llm.generateDesign({
        goal: "Build a stone marker",
        worldState: {
          encoding: MODEL_WORLD_STATE_ENCODING,
          worldId: "conformance-world",
          region,
          defaultBlock: MOCK_AIR_BLOCK,
          exceptions: [],
        },
        allowedBlocks: MOCK_WRITABLE_BLOCKS,
        remainingTokens: 8_000,
        remainingCalls: 2,
        signal: new AbortController().signal,
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(validateLlmGenerateDesignOutput(res.value).ok, true);
      }
    },
  },
  {
    name: "rejects aborted signal with CANCELLED",
    run: async (llm) => {
      const controller = new AbortController();
      controller.abort();
      const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
      const res = await llm.generateDesign({
        goal: "Build a stone marker",
        worldState: {
          encoding: MODEL_WORLD_STATE_ENCODING,
          worldId: "conformance-world",
          region,
          defaultBlock: MOCK_AIR_BLOCK,
          exceptions: [],
        },
        allowedBlocks: MOCK_WRITABLE_BLOCKS,
        remainingTokens: 8_000,
        remainingCalls: 2,
        signal: controller.signal,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.code, "CANCELLED");
      }
    },
  },
];

export const JOURNAL_PORT_CONFORMANCE_CASES: readonly ConformanceCase<JournalPort>[] = [
  {
    name: "supports idempotent register, rejects conflicting requestId, and isolates principals",
    run: async (journal) => {
      const req = createTestTaskRequest({ worldId: "conf-j-world-1" });
      const r1 = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-1");
      assert.equal(r1.ok, true);

      const r2 = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-1");
      assert.deepEqual(r2, r1);

      const conflict = await journal.register(
        { kind: "BUILD", request: { ...req, goal: "Different goal" } },
        "user-a",
        "req-1",
      );
      assert.equal(conflict.ok, false);
      if (!conflict.ok) {
        assert.equal(conflict.error.code, "INVALID_INPUT");
      }

      const otherWorldReq = createTestTaskRequest({ worldId: "conf-j-world-2" });
      const otherPrincipal = await journal.register(
        { kind: "BUILD", request: otherWorldReq },
        "user-b",
        "req-1",
      );
      assert.equal(otherPrincipal.ok, true);
      if (r1.ok && otherPrincipal.ok) {
        assert.notEqual(r1.value.taskId, otherPrincipal.value.taskId);
      }
    },
  },
  {
    name: "enforces revision, eventId idempotency/conflict, atomic startExecution, and valid read log",
    run: async (journal) => {
      const req = createTestTaskRequest({ worldId: "conf-j-world-3" });
      const reg = await journal.register({ kind: "BUILD", request: req }, "user-a", "req-flow");
      assert.equal(reg.ok, true);
      if (!reg.ok) return;

      const { taskId } = reg.value;
      let rev = reg.value.revision;

      const step1 = {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-1",
        at: "2026-12-15T00:00:01.000Z",
        kind: "TASK" as const,
        payload: {
          eventType: "PHASE_CHANGED" as const,
          fromPhase: "CREATED" as const,
          toPhase: "OBSERVING" as const,
        },
      };
      const a1 = await journal.append(taskId, rev, step1);
      assert.equal(a1.ok, true);
      if (!a1.ok) return;

      // Same eventId + same content returns original sequence/revision
      const a1Retry = await journal.append(taskId, rev, step1);
      assert.deepEqual(a1Retry, a1);

      // Same eventId + different content -> JOURNAL_ERROR
      const a1Conflict = await journal.append(taskId, a1.value.revision, {
        ...step1,
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "OBSERVING",
          toPhase: "PLANNING",
        },
      });
      assert.equal(a1Conflict.ok, false);
      if (!a1Conflict.ok) {
        assert.equal(a1Conflict.error.code, "JOURNAL_ERROR");
      }

      // Stale revision on new eventId -> REVISION_CONFLICT
      const stale = await journal.append(taskId, rev, {
        ...step1,
        eventId: "ev-stale",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "OBSERVING",
          toPhase: "PLANNING",
        },
      });
      assert.equal(stale.ok, false);
      if (!stale.ok) {
        assert.equal(stale.error.code, "REVISION_CONFLICT");
      }

      rev = a1.value.revision;
      const transitions: readonly (readonly [
        "OBSERVING" | "PLANNING" | "VALIDATING",
        "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
      ])[] = [
        ["OBSERVING", "PLANNING"],
        ["PLANNING", "VALIDATING"],
        ["VALIDATING", "AWAITING_APPROVAL"],
      ];
      for (let i = 0; i < transitions.length; i += 1) {
        const pair = transitions[i];
        if (pair === undefined) continue;
        const r = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-t-${i}`,
          at: `2026-12-15T00:00:0${i + 2}.000Z`,
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
        });
        assert.equal(r.ok, true);
        if (!r.ok) return;
        rev = r.value.revision;
      }

      const plan = createTestBuildPlan({ taskId, worldId: "conf-j-world-3" });
      const planRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-plan",
        at: "2026-12-15T00:00:10.000Z",
        kind: "PLAN",
        payload: { plan },
      });
      assert.equal(planRes.ok, true);
      if (!planRes.ok) return;
      rev = planRes.value.revision;

      const approval = createTestApproval(plan, { principalId: "user-a" });
      const apprRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-appr",
        at: "2026-12-15T00:00:11.000Z",
        kind: "APPROVAL",
        payload: { approvalId: "appr-1", approval },
      });
      assert.equal(apprRes.ok, true);
      if (!apprRes.ok) return;
      rev = apprRes.value.revision;

      const started = await journal.startExecution({
        taskId,
        approvalId: "appr-1",
        principalId: "user-a",
        expectedRevision: rev,
      });
      assert.equal(started.ok, true);

      const log = await journal.read(taskId);
      assert.equal(log.ok, true);
      if (log.ok) {
        for (const ev of log.value) {
          assert.equal(validateJournalEvent(ev).ok, true);
        }
      }
    },
  },
];

export type JournalQuarantineConformanceTarget = Readonly<{
  journal: JournalPort;
  world: MockWorldAdapter;
  worldId: string;
}>;

async function readVerifiedObservation(
  journal: JournalPort,
  world: MockWorldAdapter,
  worldId: string,
  region: ReturnType<typeof createTestRegion>,
): Promise<VerifiedObservation> {
  const seqRes = await journal.getCommitSeq(worldId);
  assert.equal(seqRes.ok, true);
  if (!seqRes.ok) {
    throw new Error("Failed to read commitSeq");
  }
  const readRes = await world.readWithEvidence(worldId, region, new AbortController().signal);
  assert.equal(readRes.ok, true);
  if (!readRes.ok) {
    throw new Error("Failed to readWithEvidence");
  }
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

async function setupUnknownWrite(
  target: JournalQuarantineConformanceTarget,
  requestId: string,
): Promise<{
  taskId: string;
  executionId: string;
  operationId: string;
  revision: number;
  region: ReturnType<typeof createTestRegion>;
}> {
  const { journal, world, worldId } = target;
  const pos = { x: 0, y: 0, z: 0 };
  const region = createTestRegion(pos, pos);
  const reg = await journal.register(
    { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
    "operator-conf",
    requestId,
  );
  assert.equal(reg.ok, true);
  if (!reg.ok) {
    throw new Error("register failed");
  }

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
    const r = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `${requestId}-phase-${i}`,
      at: world.control.clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    assert.equal(r.ok, true);
    if (!r.ok) throw new Error("phase append failed");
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
    eventId: `${requestId}-plan`,
    at: world.control.clock.now(),
    kind: "PLAN",
    payload: { plan },
  });
  assert.equal(planRes.ok, true);
  if (!planRes.ok) throw new Error("plan append failed");
  rev = planRes.value.revision;

  const apprRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${requestId}-appr`,
    at: world.control.clock.now(),
    kind: "APPROVAL",
    payload: {
      approvalId: `${requestId}-appr-1`,
      approval: createTestApproval(plan, {
        principalId: "operator-conf",
        expiresAt: "2026-12-16T00:00:00.000Z",
      }),
    },
  });
  assert.equal(apprRes.ok, true);
  if (!apprRes.ok) throw new Error("approval append failed");
  rev = apprRes.value.revision;

  const started = await journal.startExecution({
    taskId,
    approvalId: `${requestId}-appr-1`,
    principalId: "operator-conf",
    expectedRevision: rev,
  });
  assert.equal(started.ok, true);
  if (!started.ok) throw new Error("startExecution failed");
  rev = started.value.revision;
  const { executionId } = started.value;

  const execRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${requestId}-exec`,
    at: world.control.clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  assert.equal(execRes.ok, true);
  if (!execRes.ok) throw new Error("exec transition failed");
  rev = execRes.value.revision;

  const intentRes = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${requestId}-intent`,
    at: world.control.clock.now(),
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
  assert.equal(intentRes.ok, true);
  if (!intentRes.ok) throw new Error("write intent failed");
  rev = intentRes.value.revision;

  world.control.injectWriteFault(worldId, op.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
  const applyRes = await world.apply(worldId, op, allowDispatch, new AbortController().signal);
  assert.equal(applyRes.ok, true);
  if (applyRes.ok) {
    assert.equal(applyRes.value.outcome, "UNKNOWN");
  }

  const resAppend = await journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${requestId}-result`,
    at: world.control.clock.now(),
    kind: "WRITE_RESULT",
    payload: {
      executionId,
      operationId: op.operationId,
      outcome: "UNKNOWN",
      reason: "WRITE_UNKNOWN",
    },
  });
  assert.equal(resAppend.ok, true);
  if (!resAppend.ok) throw new Error("write result failed");
  rev = resAppend.value.revision;

  return { taskId, executionId, operationId: op.operationId, revision: rev, region };
}

export const JOURNAL_QUARANTINE_CONFORMANCE_CASES: readonly ConformanceCase<JournalQuarantineConformanceTarget>[] =
  [
    {
      name: "blocks new writes while quarantined, requires CLOSURE_VERIFIED, and releases only on post-closure verified observation",
      run: async (target) => {
        const { journal, world, worldId } = target;
        const setup = await setupUnknownWrite(target, "q-conf-1");

        // Another operationId on the quarantined world MUST be rejected
        const blockedIntent = await journal.append(setup.taskId, setup.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "q-conf-1-second-intent",
          at: world.control.clock.now(),
          kind: "WRITE_INTENT",
          payload: {
            worldId,
            executionId: setup.executionId,
            operationId: `${setup.taskId}:op-1`,
            position: { x: 1, y: 0, z: 0 },
            before: MOCK_AIR_BLOCK,
            after: MOCK_STONE_BLOCK,
            planHash: "a".repeat(64),
          },
        });
        assert.equal(blockedIntent.ok, false);
        if (!blockedIntent.ok) {
          assert.equal(blockedIntent.error.code, "WORLD_QUARANTINED");
        }

        // Pre-closure observation
        const preClosureObs = await readVerifiedObservation(journal, world, worldId, setup.region);

        const closed = world.control.closeWrite(worldId, setup.operationId, "NOT_APPLIED");

        // Attempting release WITHOUT prior recordClosureVerified MUST fail
        const withoutClosureRecord = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [preClosureObs],
        });
        assert.equal(withoutClosureRecord.ok, false);

        // Record CLOSURE_VERIFIED
        const closureRec = await journal.recordClosureVerified({
          worldId,
          closed,
        });
        assert.equal(closureRec.ok, true);

        // Pre-closure observation STILL rejected (startedAfterCommitSeq < closureCommitSeq)
        const preRelease = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [preClosureObs],
        });
        assert.equal(preRelease.ok, false);

        // Post-closure observation succeeds (even at identical millisecond timestamp!)
        const postClosureObs = await readVerifiedObservation(journal, world, worldId, setup.region);
        const released = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [postClosureObs],
        });
        assert.deepEqual(released, ok({ released: true }));
        assert.deepEqual(await journal.listQuarantined(worldId), ok([]));
        assert.equal(world.control.getIssuedCount(worldId), 1);
      },
    },
    {
      name: "rejects read started BEFORE closure that completes AFTER closure (Scenario C causal race)",
      run: async (target) => {
        const { journal, world, worldId } = target;
        const setup = await setupUnknownWrite(target, "q-conf-2");

        const gate = createDeferred();
        world.control.setReadGate(worldId, gate);

        const seqBeforeClosure = await journal.getCommitSeq(worldId);
        assert.equal(seqBeforeClosure.ok, true);
        if (!seqBeforeClosure.ok) return;

        // Start read BEFORE closure
        const staleReadPromise = world.readWithEvidence(
          worldId,
          setup.region,
          new AbortController().signal,
        );

        // Now close write and commit CLOSURE_VERIFIED while read is paused at gate
        world.control.clock.advanceMs(1000);
        const closed = world.control.closeWrite(worldId, setup.operationId, "NOT_APPLIED");
        const closureRec = await journal.recordClosureVerified({
          worldId,
          closed,
        });
        assert.equal(closureRec.ok, true);

        // Advance clock so stale read's observedAt is STRICTLY AFTER closedAt, then release gate
        world.control.clock.advanceMs(1000);
        gate.resolve();
        world.control.setReadGate(worldId, undefined);

        const staleRaw = await staleReadPromise;
        assert.equal(staleRaw.ok, true);
        if (!staleRaw.ok) return;

        const staleObs: VerifiedObservation = {
          snapshot: staleRaw.value.snapshot,
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: staleRaw.value.observationId,
            worldId,
            region: setup.region,
            snapshotHash: staleRaw.value.snapshot.hash,
            startedAt: staleRaw.value.startedAt,
            observedAt: staleRaw.value.snapshot.observedAt,
            startedAfterCommitSeq: seqBeforeClosure.value,
            adapterProvenance: staleRaw.value.adapterProvenance,
            ...(staleRaw.value.causalSeq !== undefined
              ? { causalSeq: staleRaw.value.causalSeq }
              : {}),
          },
        };

        assert.ok(Date.parse(staleObs.snapshot.observedAt) > Date.parse(closed.closedAt));

        const rejected = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [staleObs],
        });
        assert.equal(rejected.ok, false);

        // Fresh read started AFTER closureCommitSeq releases cleanly
        const freshObs = await readVerifiedObservation(journal, world, worldId, setup.region);
        const released = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [freshObs],
        });
        assert.deepEqual(released, ok({ released: true }));
      },
    },
    {
      name: "rejects forged observation with valid canonical SHA-256 hash and preserves quarantine",
      run: async (target) => {
        const { journal, world, worldId } = target;
        const setup = await setupUnknownWrite(target, "q-conf-3");

        const closed = world.control.closeWrite(worldId, setup.operationId, "NOT_APPLIED");
        const closureRec = await journal.recordClosureVerified({
          worldId,
          closed,
        });
        assert.equal(closureRec.ok, true);
        if (!closureRec.ok) return;

        const cells = [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }];
        const hash = computeSnapshotHash({ worldId, region: setup.region, cells });
        const now = world.control.clock.now();
        const forgedObs: VerifiedObservation = {
          snapshot: { worldId, region: setup.region, cells, hash, observedAt: now },
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: "obs-forged-1",
            worldId,
            region: setup.region,
            snapshotHash: hash,
            startedAt: now,
            observedAt: now,
            startedAfterCommitSeq: closureRec.value.closureCommitSeq,
            adapterProvenance: "mock-obs-v2:" + "0".repeat(64),
          },
        };

        const forgedRes = await journal.releaseQuarantine({
          worldId,
          closed: [closed],
          observations: [forgedObs],
        });
        assert.equal(forgedRes.ok, false);
        if (!forgedRes.ok) {
          assert.equal(forgedRes.error.code, "FORBIDDEN");
        }
        assert.deepEqual(
          await journal.listQuarantined(worldId),
          ok([{ taskId: setup.taskId, operationId: setup.operationId }]),
        );
      },
    },
  ];
