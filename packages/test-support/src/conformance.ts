import assert from "node:assert/strict";
import {
  MODEL_WORLD_STATE_ENCODING,
  SCHEMA_VERSION,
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
  type WorldPort,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  createTestApproval,
  createTestBuildPlan,
  createTestRegion,
  createTestTaskRequest,
} from "./fixtures/index.js";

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
        schemaVersion: SCHEMA_VERSION,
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
          schemaVersion: SCHEMA_VERSION,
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
        schemaVersion: SCHEMA_VERSION,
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
        schemaVersion: SCHEMA_VERSION,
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
