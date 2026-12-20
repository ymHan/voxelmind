import {
  AgentCoreService,
  WorldRegistry,
  type ManagedJournalHealth,
  type ManagedWorldJournal,
} from "@voxelmind/agent-core";
import {
  AIR_BLOCK_ID,
  SCHEMA_VERSION,
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  createDomainError,
  errFrom,
  ok,
  sortCellsCanonical,
  verifyBuildPlanIntegrity,
  type JournalAppend,
  type Policy,
  type Result,
  type TaskRequest,
  type WorldLockHandle,
  type WorldLockPort,
  type WorldLockStatus,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockLlmProvider,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestClock,
  getSmallHouseBlockAtOffset,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

function createTestWorldLockPort(): {
  port: WorldLockPort;
  loseLock: (worldId: string) => void;
} {
  const heldByWorld = new Map<string, boolean>();
  const port: WorldLockPort = {
    acquire(input): Result<WorldLockHandle> {
      const keyRes = computeWorldKey(input.canonicalWorldId);
      if (!keyRes.ok) return keyRes;
      const worldKey = keyRes.value;
      heldByWorld.set(input.canonicalWorldId, true);
      let status: WorldLockStatus = "HELD";
      const consumers = new Set<object>();

      const verifyHeld = (): Result<true> => {
        if (status !== "HELD" || heldByWorld.get(input.canonicalWorldId) !== true) {
          return errFrom("JOURNAL_ERROR", `OS lock lost for ${input.canonicalWorldId}`);
        }
        return ok(true);
      };

      const leaseRes = createBrandedWorldOwnershipLease({
        kind: "OS_WORLD_LOCK",
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-16T00:00:00.000Z",
        verifyHeld,
        attachConsumer: (c) => {
          consumers.add(c);
          return ok(true);
        },
        detachConsumer: (c) => {
          consumers.delete(c);
        },
      });
      if (!leaseRes.ok) return leaseRes;

      return ok({
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-16T00:00:00.000Z",
        getStatus: () => status,
        isHeld: () => verifyHeld().ok,
        assertHeld: () => verifyHeld(),
        toOwnershipLease: () => leaseRes.value,
        getAttachedConsumerCount: () => consumers.size,
        release(): Result<true> {
          if (status === "RELEASED") return ok(true);
          if (consumers.size > 0) return errFrom("JOURNAL_ERROR", "Consumer attached");
          status = "RELEASED";
          heldByWorld.set(input.canonicalWorldId, false);
          return ok(true);
        },
      });
    },
  };

  return {
    port,
    loseLock: (worldId: string) => {
      heldByWorld.set(worldId, false);
    },
  };
}

function wrapInMemoryJournal(
  worldId: string,
  worldKey: string,
  mem: InMemoryJournal,
  hooks?: {
    failRegisterAfterCommitOnce?: boolean;
    failAppendOnToPhase?: string;
    failAppendOnKind?: string;
  },
): ManagedWorldJournal {
  let health: ManagedJournalHealth = {
    status: "CLOSED",
    canonicalWorldId: worldId,
    worldKey,
    commitSeq: 0,
  };
  let failRegOnce = hooks?.failRegisterAfterCommitOnce ?? false;

  return {
    async open() {
      health = { status: "READY", canonicalWorldId: worldId, worldKey, commitSeq: 0 };
      return ok(health);
    },
    async close() {
      health = { ...health, status: "CLOSED" };
      return ok(true);
    },
    getHealth: () => health,
    getCommitSeq: (w) => mem.getCommitSeq(w),
    async register(input, principalId, requestId) {
      const res = await mem.register(input, principalId, requestId);
      if (res.ok && failRegOnce) {
        failRegOnce = false;
        return errFrom("INTERNAL_ERROR", "Simulated response loss right after durable register");
      }
      return res;
    },
    async append(taskId: string, expectedRevision: number, event: JournalAppend) {
      if (hooks?.failAppendOnKind !== undefined && event.kind === hooks.failAppendOnKind) {
        return errFrom("JOURNAL_ERROR", `Injected journal error on ${event.kind}`);
      }
      if (
        hooks?.failAppendOnToPhase !== undefined &&
        event.kind === "TASK" &&
        event.payload.toPhase === hooks.failAppendOnToPhase
      ) {
        return errFrom("JOURNAL_ERROR", `Injected journal error on ${event.payload.toPhase}`);
      }
      return mem.append(taskId, expectedRevision, event);
    },
    startExecution: (input) => mem.startExecution(input),
    recordClosureVerified: (input) => mem.recordClosureVerified(input),
    listUnfinished: (w) => mem.listUnfinished(w),
    listQuarantined: (w) => mem.listQuarantined(w),
    releaseQuarantine: (input) => mem.releaseQuarantine(input),
    read: (t) => mem.read(t),
  };
}

async function createPrepHarness(options?: {
  worldIds?: readonly { canonicalWorldId: string; aliases?: readonly string[] }[];
  world?: MockWorldAdapter;
  llm?: MockLlmProvider;
  policies?: Map<string, Policy>;
  journalHooks?: {
    failRegisterAfterCommitOnce?: boolean;
    failAppendOnToPhase?: string;
    failAppendOnKind?: string;
  };
}) {
  const clock = createTestClock("2026-12-16T00:00:00.000Z");
  const worldConfigs = options?.worldIds ?? [
    { canonicalWorldId: "mc:house-world", aliases: ["localhost:25565", "127.0.0.1:25565"] },
    { canonicalWorldId: "mc:second-world", aliases: ["localhost:25566"] },
  ];
  const regRes = WorldRegistry.create(worldConfigs);
  if (!regRes.ok) throw new Error(regRes.error.message);

  const world = options?.world ?? new MockWorldAdapter({ clock });
  const llm =
    options?.llm ??
    new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 420, outputTokens: 310 },
      },
    });

  const policies =
    options?.policies ??
    new Map<string, Policy>(
      worldConfigs.map((w) => [
        w.canonicalWorldId,
        createSmallHousePolicy({ worldId: w.canonicalWorldId }),
      ]),
    );

  const journals = new Map<string, InMemoryJournal>();
  const { port: lockPort, loseLock } = createTestWorldLockPort();

  const service = new AgentCoreService({
    dataDir: "/tmp/agent-core-prep-test",
    principalId: "local-uid-1000",
    registry: regRes.value,
    worldLockPort: lockPort,
    worldPort: world,
    llmPort: llm,
    policyProvider: (worldId) => {
      const p = policies.get(worldId);
      return p !== undefined ? ok(p) : errFrom("FORBIDDEN", `No policy for ${worldId}`);
    },
    journalFactory: (input) => {
      const keyRes = computeWorldKey(input.canonicalWorldId);
      if (!keyRes.ok) return keyRes;
      const mem = new InMemoryJournal({ clock });
      journals.set(input.canonicalWorldId, mem);
      return ok(
        wrapInMemoryJournal(input.canonicalWorldId, keyRes.value, mem, options?.journalHooks),
      );
    },
    restartRecoverer: async ({ worldId }) =>
      ok({
        worldId,
        interruptedTaskIds: [],
        remainingUnfinishedTaskIds: [],
        quarantinedWrites: [],
        worldQuarantined: false,
      }),
    now: () => clock.advanceMs(10),
  });

  const startRes = await service.start();
  expect(startRes.ok).toBe(true);
  return { service, world, llm, policies, journals, loseLock, clock };
}

describe("@voxelmind/agent-core M2 05 preparation lifecycle", () => {
  it("runs full reference small house flow (CREATED->OBSERVING->PLANNING->VALIDATING->AWAITING_APPROVAL) with 0 writes, immediate TaskReceipt, and immutable TaskView", async () => {
    const readGate = createDeferred();
    const llmGate = createDeferred();
    const clock = createTestClock("2026-12-16T00:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 420, outputTokens: 310 },
          gate: llmGate,
        },
      ],
    });
    const { service, journals } = await createPrepHarness({ world, llm });

    // Gate WorldPort.read so we prove prepare() returns IMMEDIATELY while OBSERVING is still pending
    const origRead = world.read.bind(world);
    let readStarted = false;
    const readStartedGate = createDeferred();
    world.read = async (w, r, s) => {
      readStarted = true;
      readStartedGate.resolve();
      await readGate.promise;
      return origRead(w, r, s);
    };

    const req: TaskRequest = {
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      worldId: "LOCALHOST:25565", // alias normalized to mc:house-world
      region: createSmallHouseRegion(),
    };

    const receiptRes = await service.prepare(req, "req-house-1", new AbortController().signal);
    expect(receiptRes.ok).toBe(true);
    if (!receiptRes.ok) return;
    expect(receiptRes.value.phase).toBe("CREATED");
    const taskId = receiptRes.value.taskId;

    // Wait until read has entered OBSERVING -> get() does NOT block waiting for completion!
    await readStartedGate.promise;
    expect(readStarted).toBe(true);
    const duringObs = await service.get(taskId);
    expect(duringObs.ok).toBe(true);
    if (duringObs.ok) {
      expect(duringObs.value.phase).toBe("OBSERVING");
      expect(duringObs.value.progress.planned).toBe(0);
      expect(duringObs.value.worldGate.status).toBe("BUSY");
    }

    // Release world read -> pauses inside gated LLM (PLANNING)
    readGate.resolve();
    const deadline = Date.now() + 2000;
    let sawPlanning = false;
    while (Date.now() < deadline) {
      const v = await service.get(taskId);
      if (v.ok && v.value.phase === "PLANNING") {
        sawPlanning = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sawPlanning).toBe(true);

    // Release LLM -> completes VALIDATING -> PLAN -> AWAITING_APPROVAL
    llmGate.resolve();
    await service.waitForPreparationIdle(taskId);

    const viewRes = await service.get(taskId);
    expect(viewRes.ok).toBe(true);
    if (!viewRes.ok) return;
    const view = viewRes.value;

    expect(view.phase).toBe("AWAITING_APPROVAL");
    expect(view.executionId).toBeUndefined();
    expect(view.planHash).toBeDefined();
    expect(view.plan).toBeDefined();
    expect(view.progress).toEqual({ planned: 80, confirmedApplied: 0, unknown: 0 });
    expect(view.worldGate.status).toBe("BUSY");
    expect(llm.control.getCallCount()).toBe(1);
    expect(world.control.getIssuedCount()).toBe(0);

    if (view.plan !== undefined) {
      expect(view.plan.target).toHaveLength(100);
      expect(view.plan.operations).toHaveLength(80);
      expect(view.plan.hash).toBe(view.planHash);
      expect(verifyBuildPlanIntegrity(view.plan).ok).toBe(true);

      // Verify all 100 house cells independently
      const canonical = sortCellsCanonical(view.plan.target);
      for (const c of canonical) {
        expect(c.block).toBe(getSmallHouseBlockAtOffset(c.position.x, c.position.y, c.position.z));
      }

      // Mutating returned TaskView plan does NOT mutate stored journal plan
      const firstOp = (view.plan.operations as unknown as { after: string }[])[0];
      if (firstOp !== undefined) {
        firstOp.after = "minecraft:bedrock";
      }
      const secondGet = await service.get(taskId);
      expect(secondGet.ok).toBe(true);
      if (secondGet.ok && secondGet.value.plan !== undefined) {
        expect(secondGet.value.plan.operations[0]?.after).toBe(MOCK_STONE_BLOCK);
      }
    }

    // Verify exact journal events: 0 APPROVAL, 0 EXECUTION_STARTED, 0 WRITE_INTENT, 0 WRITE_RESULT
    const mem = journals.get("mc:house-world");
    expect(mem).toBeDefined();
    if (mem === undefined) return;
    const eventsRes = await mem.read(taskId);
    expect(eventsRes.ok).toBe(true);
    if (eventsRes.ok) {
      expect(eventsRes.value.filter((e) => e.kind === "PLAN")).toHaveLength(1);
      expect(eventsRes.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(0);
      expect(eventsRes.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(0);
      expect(eventsRes.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(0);
      expect(eventsRes.value.filter((e) => e.kind === "WRITE_RESULT")).toHaveLength(0);
    }

    // Other principal cannot read or cancel
    const otherGet = await service.getForPrincipal("other-uid-9999", taskId);
    expect(otherGet.ok).toBe(false);
    if (!otherGet.ok) expect(otherGet.error.code).toBe("FORBIDDEN");

    const otherCancel = await service.cancelForPrincipal("other-uid-9999", taskId);
    expect(otherCancel.ok).toBe(false);
    if (!otherCancel.ok) expect(otherCancel.error.code).toBe("FORBIDDEN");

    // Non-existent taskId -> INVALID_INPUT
    const missingGet = await service.get("task-does-not-exist");
    expect(missingGet.ok).toBe(false);
    if (!missingGet.ok) expect(missingGet.error.code).toBe("INVALID_INPUT");

    // execute() and prepareRecovery() remain explicitly UNSUPPORTED in M2 05
    expect((await service.execute(taskId, "appr-1", new AbortController().signal)).ok).toBe(false);
    expect((await service.prepareRecovery(taskId, "rec-1", new AbortController().signal)).ok).toBe(
      false,
    );

    await service.shutdown();
  });

  it("handles reference house variants (1 matched -> 79 ops, 40 matched -> 40 ops, complete -> 0 ops, negative origin) and independent multi-world preparation", async () => {
    const cases = [
      { name: "1 matched", origin: { x: 0, y: 0, z: 0 }, matched: 1, expectedOps: 79 },
      { name: "40 matched", origin: { x: 0, y: 0, z: 0 }, matched: 40, expectedOps: 40 },
      { name: "complete house", origin: { x: 0, y: 0, z: 0 }, matched: 80, expectedOps: 0 },
      { name: "negative origin", origin: { x: -8, y: -3, z: -6 }, matched: 0, expectedOps: 80 },
    ];

    for (const c of cases) {
      const worldId = "mc:house-world";
      const design = createSmallHouseDesign(c.origin);
      const solidTargets = design.target.filter((cell) => cell.block !== AIR_BLOCK_ID);
      const world = new MockWorldAdapter({
        initialWorlds: { [worldId]: solidTargets.slice(0, c.matched) },
      });
      const llm = new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 300, outputTokens: 200 } }],
      });
      const policies = new Map<string, Policy>([
        [worldId, createSmallHousePolicy({ worldId, origin: c.origin })],
        ["mc:second-world", createSmallHousePolicy({ worldId: "mc:second-world" })],
      ]);
      const { service } = await createPrepHarness({ world, llm, policies });

      const r = await service.prepare(
        {
          goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
          worldId,
          region: createSmallHouseRegion(c.origin),
        },
        `req-${c.name}`,
        new AbortController().signal,
      );
      expect(r.ok, c.name).toBe(true);
      if (!r.ok) return;
      await service.waitForPreparationIdle(r.value.taskId);

      const v = await service.get(r.value.taskId);
      expect(v.ok, c.name).toBe(true);
      if (v.ok) {
        expect(v.value.phase, c.name).toBe("AWAITING_APPROVAL");
        expect(v.value.plan?.target).toHaveLength(100);
        expect(v.value.plan?.operations).toHaveLength(c.expectedOps);
        expect(v.value.progress.planned).toBe(c.expectedOps);
      }
      expect(world.control.getIssuedCount()).toBe(0);
      await service.shutdown();
    }

    // Two different worlds prepare independently in the same service
    const llmDual = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 200, outputTokens: 200 },
      },
    });
    const { service } = await createPrepHarness({ llm: llmDual });
    const [rA, rB] = await Promise.all([
      service.prepare(
        { goal: "house A", worldId: "mc:house-world", region: createSmallHouseRegion() },
        "req-a",
        new AbortController().signal,
      ),
      service.prepare(
        { goal: "house B", worldId: "mc:second-world", region: createSmallHouseRegion() },
        "req-b",
        new AbortController().signal,
      ),
    ]);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(true);
    if (rA.ok && rB.ok) {
      await Promise.all([
        service.waitForPreparationIdle(rA.value.taskId),
        service.waitForPreparationIdle(rB.value.taskId),
      ]);
      expect((await service.get(rA.value.taskId)).ok).toBe(true);
      expect((await service.get(rB.value.taskId)).ok).toBe(true);
    }
    await service.shutdown();
  });

  it("enforces requestId idempotency (sequential, concurrent, lost-response, cross-principal isolation) and world BUSY / alias locking (AT-08, AT-11, NFR-05)", async () => {
    const llmGate = createDeferred();
    const llm = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 300, outputTokens: 200 },
        gate: llmGate,
      },
    });
    const { service } = await createPrepHarness({ llm });

    const req: TaskRequest = {
      goal: "Build a house",
      worldId: "localhost:25565",
      region: createSmallHouseRegion(),
    };

    // 1. Concurrent identical prepare() with same requestId -> exact same taskId, 1 pipeline
    const [p1, p2] = await Promise.all([
      service.prepare(req, "req-idem-1", new AbortController().signal),
      service.prepare(req, "req-idem-1", new AbortController().signal),
    ]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;
    expect(p1.value.taskId).toBe(p2.value.taskId);

    // 2. Concurrent different requestId on same world (even via DIFFERENT alias 127.0.0.1:25565) -> BUSY!
    const busyRes = await service.prepare(
      { ...req, worldId: "127.0.0.1:25565", goal: "Second house" },
      "req-other-2",
      new AbortController().signal,
    );
    expect(busyRes.ok).toBe(false);
    if (!busyRes.ok) expect(busyRes.error.code).toBe("BUSY");

    // 3. Same requestId with different input -> INVALID_INPUT
    const mismatchRes = await service.prepare(
      { ...req, goal: "Different goal with reused requestId" },
      "req-idem-1",
      new AbortController().signal,
    );
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.error.code).toBe("INVALID_INPUT");

    // 4. Different principal using same requestId -> does NOT receive principal A's taskId (gets BUSY)
    const otherPrincipalRes = await service.prepareForPrincipal(
      "other-uid-2000",
      req,
      "req-idem-1",
      new AbortController().signal,
    );
    expect(otherPrincipalRes.ok).toBe(false);
    if (!otherPrincipalRes.ok) expect(otherPrincipalRes.error.code).toBe("BUSY");

    // 5. Idempotent retry while PLANNING/AWAITING_APPROVAL -> returns original taskId, 0 duplicate LLM calls
    const retryMid = await service.prepare(req, "req-idem-1", new AbortController().signal);
    expect(retryMid).toEqual(p1);

    llmGate.resolve();
    await service.waitForPreparationIdle(p1.value.taskId);

    const retryAfter = await service.prepare(req, "req-idem-1", new AbortController().signal);
    expect(retryAfter).toEqual(p1);
    expect(llm.control.getCallCount()).toBe(1);

    // 6. AWAITING_APPROVAL still holds world task lock -> new request gets BUSY until cancelled
    const busyAwait = await service.prepare(
      req,
      "req-new-while-await",
      new AbortController().signal,
    );
    expect(busyAwait.ok).toBe(false);
    if (!busyAwait.ok) expect(busyAwait.error.code).toBe("BUSY");

    // Cancel releases task lock -> new task succeeds!
    const cancelled = await service.cancel(p1.value.taskId);
    expect(cancelled).toEqual(ok({ accepted: true }));
    const afterCancelNew = await service.prepare(
      req,
      "req-after-cancel",
      new AbortController().signal,
    );
    expect(afterCancelNew.ok).toBe(true);
    if (afterCancelNew.ok) {
      await service.waitForPreparationIdle(afterCancelNew.value.taskId);
    }

    await service.shutdown();

    // 7. Registration response loss after durable commit + retry restores taskId and runs pipeline once
    const llmLost = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 200, outputTokens: 200 },
      },
    });
    const harnessLost = await createPrepHarness({
      llm: llmLost,
      journalHooks: { failRegisterAfterCommitOnce: true },
    });
    const lostFirst = await harnessLost.service.prepare(
      req,
      "req-lost-1",
      new AbortController().signal,
    );
    expect(lostFirst.ok).toBe(false);
    const lostRetry = await harnessLost.service.prepare(
      req,
      "req-lost-1",
      new AbortController().signal,
    );
    expect(lostRetry.ok).toBe(true);
    if (lostRetry.ok) {
      await harnessLost.service.waitForPreparationIdle(lostRetry.value.taskId);
      const view = await harnessLost.service.get(lostRetry.value.taskId);
      expect(view.ok).toBe(true);
      if (view.ok) expect(view.value.phase).toBe("AWAITING_APPROVAL");
    }
    expect(llmLost.control.getCallCount()).toBe(1);
    await harnessLost.service.shutdown();
  });

  it("handles cancellation races deterministically: pre-register abort, post-register signal disconnect, late LLM ignoring AbortSignal, dual cancel, and journal cancel failure (AT-11)", async () => {
    // 1. Pre-register abort -> CANCELLED with 0 registrations
    const h0 = await createPrepHarness();
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await h0.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-pre-abort",
      preAborted.signal,
    );
    expect(preRes.ok).toBe(false);
    if (!preRes.ok) expect(preRes.error.code).toBe("CANCELLED");

    // 2. Aborting prepare's caller signal AFTER registration returns does NOT cancel the task
    const reqSignalCtrl = new AbortController();
    const regOk = await h0.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-conn-drop",
      reqSignalCtrl.signal,
    );
    expect(regOk.ok).toBe(true);
    reqSignalCtrl.abort(); // Simulates client socket disconnect AFTER receiving TaskReceipt
    if (regOk.ok) {
      await h0.service.waitForPreparationIdle(regOk.value.taskId);
      const view = await h0.service.get(regOk.value.taskId);
      expect(view.ok).toBe(true);
      if (view.ok) expect(view.value.phase).toBe("AWAITING_APPROVAL");
    }
    await h0.service.shutdown();

    // 3. Provider IGNORES AbortSignal and returns a valid Design late after cancel() -> MUST stay CANCELLED!
    const lateGate = createDeferred();
    const llmLate = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 300, outputTokens: 200 },
          gate: lateGate,
          ignoreAbort: true,
        },
      ],
    });
    const hLate = await createPrepHarness({ llm: llmLate });
    const rec = await hLate.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-late-cancel",
      new AbortController().signal,
    );
    expect(rec.ok).toBe(true);
    if (!rec.ok) return;

    // Wait until PLANNING is reached
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const v = await hLate.service.get(rec.value.taskId);
      if (v.ok && v.value.phase === "PLANNING") break;
      await new Promise((r) => setTimeout(r, 5));
    }

    // Two concurrent cancel() calls race -> both succeed cleanly
    const [c1, c2] = await Promise.all([
      hLate.service.cancel(rec.value.taskId),
      hLate.service.cancel(rec.value.taskId),
    ]);
    expect(c1).toEqual(ok({ accepted: true }));
    expect(c2).toEqual(ok({ accepted: true }));

    // Late provider now resolves with a valid Design!
    lateGate.resolve();
    await hLate.service.waitForPreparationIdle(rec.value.taskId);

    const finalView = await hLate.service.get(rec.value.taskId);
    expect(finalView.ok).toBe(true);
    if (finalView.ok) {
      expect(finalView.value.phase).toBe("CANCELLED");
      expect(finalView.value.plan).toBeUndefined();
    }
    // Repeat cancel after terminal CANCELLED -> accepted: false
    expect(await hLate.service.cancel(rec.value.taskId)).toEqual(ok({ accepted: false }));
    await hLate.service.shutdown();

    // 4. Plan persistence failure MUST NOT transition task into AWAITING_APPROVAL
    const hPlanFail = await createPrepHarness({
      journalHooks: { failAppendOnKind: "PLAN" },
    });
    const pf = await hPlanFail.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-plan-fail",
      new AbortController().signal,
    );
    expect(pf.ok).toBe(true);
    if (pf.ok) {
      await hPlanFail.service.waitForPreparationIdle(pf.value.taskId);
      const pv = await hPlanFail.service.get(pf.value.taskId);
      expect(pv.ok).toBe(true);
      if (pv.ok) expect(pv.value.phase).not.toBe("AWAITING_APPROVAL");
    }
    await hPlanFail.service.shutdown();

    // 5. Cancel commit failure returns JOURNAL_ERROR (never fakes accepted: true)
    const cancelGate = createDeferred();
    const hCancelFail = await createPrepHarness({
      llm: new MockLlmProvider({
        responses: [
          {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 100, outputTokens: 100 },
            gate: cancelGate,
          },
        ],
      }),
      journalHooks: { failAppendOnToPhase: "CANCELLING" },
    });
    const cf = await hCancelFail.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-cancel-fail",
      new AbortController().signal,
    );
    expect(cf.ok).toBe(true);
    if (cf.ok) {
      const cancelErr = await hCancelFail.service.cancel(cf.value.taskId);
      expect(cancelErr.ok).toBe(false);
      if (!cancelErr.ok) expect(cancelErr.error.code).toBe("JOURNAL_ERROR");
      cancelGate.resolve();
      await hCancelFail.service.waitForPreparationIdle(cf.value.taskId);
    }
    await hCancelFail.service.shutdown();
  });

  it("handles NEEDS_INPUT terminal flow, sourceTaskId supplement re-planning, cross-principal blocking, and UNSUPPORTED distinction", async () => {
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "ERROR",
          error: createDomainError(
            "NEEDS_INPUT",
            "Please clarify roof material and doorway side",
            false,
          ),
          usage: { inputTokens: 200, outputTokens: 40 },
        },
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 350, outputTokens: 280 },
        },
        {
          kind: "ERROR",
          error: createDomainError(
            "UNSUPPORTED",
            "Moving entities and mobs are out of scope",
            false,
          ),
          usage: { inputTokens: 150, outputTokens: 30 },
        },
      ],
    });
    const { service } = await createPrepHarness({ llm });

    // 1. Ambiguous request -> NEEDS_INPUT terminal phase
    const r1 = await service.prepare(
      { goal: "Build something nice", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-ambig-1",
      new AbortController().signal,
    );
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    await service.waitForPreparationIdle(r1.value.taskId);
    const v1 = await service.get(r1.value.taskId);
    expect(v1.ok).toBe(true);
    if (v1.ok) {
      expect(v1.value.phase).toBe("NEEDS_INPUT");
      expect(v1.value.latestError?.code).toBe("NEEDS_INPUT");
    }

    // 2. Other principal cannot reference sourceTaskId -> FORBIDDEN
    const crossRef = await service.prepareForPrincipal(
      "other-uid-9999",
      {
        goal: "Oak roof",
        worldId: "mc:house-world",
        region: createSmallHouseRegion(),
        sourceTaskId: r1.value.taskId,
      },
      "req-cross-src",
      new AbortController().signal,
    );
    expect(crossRef.ok).toBe(false);
    if (!crossRef.ok) expect(crossRef.error.code).toBe("FORBIDDEN");

    // 3. Same principal submits clarified supplement with new requestId + sourceTaskId -> new taskId reaches AWAITING_APPROVAL
    const r2 = await service.prepare(
      {
        goal: "돌 바닥과 참나무 판자 작은 집, 남쪽 출입구",
        worldId: "mc:house-world",
        region: createSmallHouseRegion(),
        sourceTaskId: r1.value.taskId,
      },
      "req-clarified-2",
      new AbortController().signal,
    );
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.value.taskId).not.toBe(r1.value.taskId);
    await service.waitForPreparationIdle(r2.value.taskId);
    const v2 = await service.get(r2.value.taskId);
    expect(v2.ok).toBe(true);
    if (v2.ok) expect(v2.value.phase).toBe("AWAITING_APPROVAL");

    // Original task preserved unchanged in NEEDS_INPUT
    const v1After = await service.get(r1.value.taskId);
    expect(v1After.ok).toBe(true);
    if (v1After.ok) expect(v1After.value.phase).toBe("NEEDS_INPUT");

    // Cancel task 2 to free world for out-of-scope UNSUPPORTED check
    await service.cancel(r2.value.taskId);

    // 4. Out-of-scope goal -> REJECTED with UNSUPPORTED (distinct from NEEDS_INPUT)
    const r3 = await service.prepare(
      {
        goal: "Spawn a moving villager",
        worldId: "mc:house-world",
        region: createSmallHouseRegion(),
      },
      "req-unsup-3",
      new AbortController().signal,
    );
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    await service.waitForPreparationIdle(r3.value.taskId);
    const v3 = await service.get(r3.value.taskId);
    expect(v3.ok).toBe(true);
    if (v3.ok) {
      expect(v3.value.phase).toBe("REJECTED");
      expect(v3.value.latestError?.code).toBe("UNSUPPORTED");
    }

    await service.shutdown();
  });

  it("enforces NFR-03/NFR-04 retries (max 1 read retry, max 1 model retry with confirmed usage, 0 retries on unknown usage), policy changes, AT-02 rejections, and lock loss", async () => {
    // 1. Transient read failure -> max 1 retry succeeds; 2 consecutive transient failures -> FAILED with exact 2 reads (no 3rd)
    const worldRetry = new MockWorldAdapter();
    worldRetry.control.injectReadFailure(
      "mc:house-world",
      createDomainError("WORLD_UNAVAILABLE", "transient lag", true),
      1,
    );
    const hReadRetry = await createPrepHarness({ world: worldRetry });
    const rr = await hReadRetry.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-read-retry",
      new AbortController().signal,
    );
    expect(rr.ok).toBe(true);
    if (rr.ok) {
      await hReadRetry.service.waitForPreparationIdle(rr.value.taskId);
      const v = await hReadRetry.service.get(rr.value.taskId);
      expect(v.ok && v.value.phase).toBe("AWAITING_APPROVAL");
    }
    await hReadRetry.service.shutdown();

    // 2. Model transient failure WITH confirmed usage -> retries once and succeeds (2 calls total)
    const llmRetryOk = new MockLlmProvider({
      responses: [
        {
          kind: "ERROR",
          error: createDomainError("PROVIDER_ERROR", "transient 503", true),
          usage: { inputTokens: 300, outputTokens: 0 },
        },
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 300, outputTokens: 250 },
        },
      ],
    });
    const hModelRetry = await createPrepHarness({ llm: llmRetryOk });
    const mr = await hModelRetry.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-model-retry",
      new AbortController().signal,
    );
    expect(mr.ok).toBe(true);
    if (mr.ok) {
      await hModelRetry.service.waitForPreparationIdle(mr.value.taskId);
      const v = await hModelRetry.service.get(mr.value.taskId);
      expect(v.ok && v.value.phase).toBe("AWAITING_APPROVAL");
      expect(llmRetryOk.control.getCallCount()).toBe(2);
    }
    await hModelRetry.service.shutdown();

    // 3. Model transient failure with UNKNOWN usage -> 0 retries! Stops immediately!
    const llmUnknown = new MockLlmProvider({
      responses: [
        {
          kind: "ERROR",
          error: createDomainError("PROVIDER_ERROR", "timeout usage unknown", true),
        },
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 100, outputTokens: 100 },
        },
      ],
    });
    const hUnknown = await createPrepHarness({ llm: llmUnknown });
    const ur = await hUnknown.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-model-unk",
      new AbortController().signal,
    );
    expect(ur.ok).toBe(true);
    if (ur.ok) {
      await hUnknown.service.waitForPreparationIdle(ur.value.taskId);
      const v = await hUnknown.service.get(ur.value.taskId);
      expect(v.ok && v.value.phase).toBe("FAILED");
      expect(llmUnknown.control.getCallCount()).toBe(1);
    }
    await hUnknown.service.shutdown();

    // 4. Policy version change mid-PLANNING -> FAILED(POLICY_CHANGED), stale plan NOT published!
    const polGate = createDeferred();
    const llmPol = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 200, outputTokens: 200 },
          gate: polGate,
        },
      ],
    });
    const hPol = await createPrepHarness({ llm: llmPol });
    const pr = await hPol.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-pol-change",
      new AbortController().signal,
    );
    expect(pr.ok).toBe(true);
    if (pr.ok) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const v = await hPol.service.get(pr.value.taskId);
        if (v.ok && v.value.phase === "PLANNING") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      // Mutate trusted policy to v2 while LLM is in flight
      const oldPol = hPol.policies.get("mc:house-world");
      expect(oldPol).toBeDefined();
      if (oldPol === undefined) return;
      hPol.policies.set("mc:house-world", {
        ...oldPol,
        version: "policy-v2",
        allowedBlocks: [MOCK_STONE_BLOCK],
      });
      polGate.resolve();
      await hPol.service.waitForPreparationIdle(pr.value.taskId);
      const v = await hPol.service.get(pr.value.taskId);
      expect(v.ok).toBe(true);
      if (v.ok) {
        expect(v.value.phase).toBe("FAILED");
        expect(v.value.latestError?.code).toBe("POLICY_CHANGED");
        expect(v.value.plan).toBeUndefined();
      }
    }
    await hPol.service.shutdown();

    // 5. AT-02 violations: unsupported block (TNT), destructive clear, region out-of-bounds, axis 17, capability loss
    const worldDestruct = new MockWorldAdapter({
      initialWorlds: {
        "mc:house-world": [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK }],
      },
    });
    const llmDestruct = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: {
            schemaVersion: SCHEMA_VERSION,
            region: createSmallHouseRegion(),
            target: [{ position: { x: 0, y: 0, z: 0 }, block: AIR_BLOCK_ID }],
          },
          usage: { inputTokens: 100, outputTokens: 100 },
        },
        {
          kind: "DESIGN",
          design: {
            schemaVersion: SCHEMA_VERSION,
            region: createSmallHouseRegion(),
            target: [{ position: { x: 1, y: 0, z: 0 }, block: "minecraft:tnt" }],
          },
          usage: { inputTokens: 100, outputTokens: 100 },
        },
      ],
    });
    const hAt02 = await createPrepHarness({ world: worldDestruct, llm: llmDestruct });

    // Out-of-bounds & axis 17 fail before registration (0 reads, 0 LLM calls, 0 writes)
    const oob = await hAt02.service.prepare(
      {
        goal: "oob",
        worldId: "mc:house-world",
        region: { min: { x: 100, y: 0, z: 0 }, max: { x: 101, y: 0, z: 0 } },
      },
      "req-oob",
      new AbortController().signal,
    );
    expect(oob.ok).toBe(false);
    if (!oob.ok) expect(oob.error.code).toBe("OUT_OF_BOUNDS");

    const axis17 = await hAt02.service.prepare(
      {
        goal: "too wide",
        worldId: "mc:house-world",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 0, z: 0 } },
      },
      "req-axis17",
      new AbortController().signal,
    );
    expect(axis17.ok).toBe(false);
    if (!axis17.ok) expect(["OUT_OF_BOUNDS", "LIMIT_EXCEEDED"]).toContain(axis17.error.code);

    // Destructive clear -> REJECTED(UNSUPPORTED)
    const dRes = await hAt02.service.prepare(
      { goal: "clear existing block", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-destruct",
      new AbortController().signal,
    );
    expect(dRes.ok).toBe(true);
    if (dRes.ok) {
      await hAt02.service.waitForPreparationIdle(dRes.value.taskId);
      const dv = await hAt02.service.get(dRes.value.taskId);
      expect(dv.ok && dv.value.phase).toBe("REJECTED");
      expect(dv.ok && dv.value.latestError?.code).toBe("UNSUPPORTED");
    }

    // Unsupported TNT -> REJECTED(UNSUPPORTED)
    const tntRes = await hAt02.service.prepare(
      { goal: "place tnt", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-tnt",
      new AbortController().signal,
    );
    expect(tntRes.ok).toBe(true);
    if (tntRes.ok) {
      await hAt02.service.waitForPreparationIdle(tntRes.value.taskId);
      const tv = await hAt02.service.get(tntRes.value.taskId);
      expect(tv.ok && tv.value.phase).toBe("REJECTED");
      expect(tv.ok && tv.value.latestError?.code).toBe("UNSUPPORTED");
    }

    // Capability loss (no conditionalWrite, no exclusiveEditing) -> REJECTED(UNSUPPORTED)
    worldDestruct.control.setCapabilities({ conditionalWrite: false, exclusiveEditing: false });
    const capLlm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 100, outputTokens: 100 },
        },
      ],
    });
    const hCap = await createPrepHarness({ world: worldDestruct, llm: capLlm });
    const capRes = await hCap.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-cap",
      new AbortController().signal,
    );
    expect(capRes.ok).toBe(true);
    if (capRes.ok) {
      await hCap.service.waitForPreparationIdle(capRes.value.taskId);
      const cv = await hCap.service.get(capRes.value.taskId);
      expect(cv.ok && cv.value.phase).toBe("REJECTED");
    }

    // OS ownership loss mid-preparation -> stops cleanly with 0 unhandled rejections
    const lossGate = createDeferred();
    const hLoss = await createPrepHarness({
      llm: new MockLlmProvider({
        responses: [
          {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 100, outputTokens: 100 },
            gate: lossGate,
          },
        ],
      }),
    });
    const lr = await hLoss.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-loss",
      new AbortController().signal,
    );
    expect(lr.ok).toBe(true);
    if (lr.ok) {
      hLoss.loseLock("mc:house-world");
      lossGate.resolve();
      await hLoss.service.waitForPreparationIdle(lr.value.taskId);
      expect(hLoss.service.getActivePreparationCount()).toBe(0);
    }

    expect(worldDestruct.control.getIssuedCount()).toBe(0);
    await hAt02.service.shutdown();
    await hCap.service.shutdown();
    await hLoss.service.shutdown();
  });

  it("blocks new prepare() when world is WORLD_QUARANTINED (0 reads/LLM calls) while preserving idempotent requestId restoration and enforcing read-retry cap of 1", async () => {
    // 1. Two consecutive transient read failures -> exact 2 reads (1 initial + 1 retry), then FAILED
    const worldFail2 = new MockWorldAdapter();
    worldFail2.control.injectReadFailure(
      "mc:house-world",
      createDomainError("WORLD_UNAVAILABLE", "persistent lag", true),
      5,
    );
    const llmUnused = new MockLlmProvider();
    const hFail2 = await createPrepHarness({ world: worldFail2, llm: llmUnused });
    const f2 = await hFail2.service.prepare(
      { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-read-fail2",
      new AbortController().signal,
    );
    expect(f2.ok).toBe(true);
    if (f2.ok) {
      await hFail2.service.waitForPreparationIdle(f2.value.taskId);
      const v = await hFail2.service.get(f2.value.taskId);
      expect(v.ok && v.value.phase).toBe("FAILED");
      expect(v.ok && v.value.latestError?.code).toBe("WORLD_UNAVAILABLE");
    }
    expect(worldFail2.control.getReadCount("mc:house-world")).toBe(2);
    expect(llmUnused.control.getCallCount()).toBe(0);
    await hFail2.service.shutdown();

    // 2. WORLD_QUARANTINED blocks new prepare() (0 reads/LLM calls), while idempotent retry of existing requestId restores original receipt
    const worldQ = new MockWorldAdapter();
    const llmQ = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 100, outputTokens: 100 },
      },
    });
    const hQ = await createPrepHarness({ world: worldQ, llm: llmQ });
    const mem = hQ.journals.get("mc:house-world");
    expect(mem).toBeDefined();
    if (mem === undefined) return;

    // Seed a terminated task with an UNKNOWN write directly in the journal to quarantine the world
    const seedReg = await mem.register(
      {
        kind: "BUILD",
        request: { goal: "seed", worldId: "mc:house-world", region: createSmallHouseRegion() },
      },
      "local-uid-1000",
      "req-seed-q",
    );
    expect(seedReg.ok).toBe(true);
    if (!seedReg.ok) return;
    let rev = seedReg.value.revision;
    const tid = seedReg.value.taskId;
    for (const [idx, [from, to]] of (
      [
        ["CREATED", "OBSERVING"],
        ["OBSERVING", "PLANNING"],
        ["PLANNING", "VALIDATING"],
        ["VALIDATING", "AWAITING_APPROVAL"],
      ] as const
    ).entries()) {
      const a = await mem.append(tid, rev, {
        schemaVersion: "2",
        eventId: `q-ph-${idx}`,
        at: hQ.clock.advanceMs(10),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: from, toPhase: to },
      });
      if (a.ok) rev = a.value.revision;
    }
    // Cancel seed task? Wait: instead put a real PLAN+APPROVAL+startExecution+WRITE_INTENT+UNKNOWN+PARTIAL!
    const snapRes = await worldQ.read(
      "mc:house-world",
      createSmallHouseRegion(),
      new AbortController().signal,
    );
    expect(snapRes.ok).toBe(true);
    if (!snapRes.ok) return;
    const { compileBuildPlan } = await import("@voxelmind/voxel-engine");
    const qPolicy = hQ.policies.get("mc:house-world");
    expect(qPolicy).toBeDefined();
    if (qPolicy === undefined) return;
    const planRes = compileBuildPlan({
      taskId: tid,
      design: createSmallHouseDesign(),
      snapshot: snapRes.value,
      policy: qPolicy,
    });
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    const pApp = await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-plan",
      at: hQ.clock.advanceMs(10),
      kind: "PLAN",
      payload: { plan: planRes.value },
    });
    if (pApp.ok) rev = pApp.value.revision;
    const apApp = await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-appr",
      at: hQ.clock.advanceMs(10),
      kind: "APPROVAL",
      payload: {
        approvalId: "appr-q-1",
        approval: {
          taskId: tid,
          planHash: planRes.value.hash,
          worldId: "mc:house-world",
          region: createSmallHouseRegion(),
          snapshotHash: snapRes.value.hash,
          policyVersion: "policy-v1",
          principalId: "local-uid-1000",
          expiresAt: "2026-12-16T00:10:00.000Z",
        },
      },
    });
    if (apApp.ok) rev = apApp.value.revision;
    const st = await mem.startExecution({
      taskId: tid,
      approvalId: "appr-q-1",
      principalId: "local-uid-1000",
      expectedRevision: rev,
    });
    expect(st.ok).toBe(true);
    if (!st.ok) return;
    rev = st.value.revision;
    const ex = await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-exec",
      at: hQ.clock.advanceMs(10),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    if (ex.ok) rev = ex.value.revision;
    const op0 = planRes.value.operations[0];
    expect(op0).toBeDefined();
    if (op0 === undefined) return;
    const wi = await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-wi",
      at: hQ.clock.advanceMs(10),
      kind: "WRITE_INTENT",
      payload: {
        worldId: "mc:house-world",
        executionId: st.value.executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: planRes.value.hash,
      },
    });
    if (wi.ok) rev = wi.value.revision;
    const wr = await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-wr",
      at: hQ.clock.advanceMs(10),
      kind: "WRITE_RESULT",
      payload: {
        executionId: st.value.executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (wr.ok) rev = wr.value.revision;
    await mem.append(tid, rev, {
      schemaVersion: "2",
      eventId: "q-part",
      at: hQ.clock.advanceMs(10),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });

    const readsBefore = worldQ.control.getReadCount("mc:house-world");
    // New prepare MUST fail with WORLD_QUARANTINED (0 reads, 0 LLM calls)
    const blocked = await hQ.service.prepare(
      { goal: "new build", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-blocked-q",
      new AbortController().signal,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("WORLD_QUARANTINED");
    expect(worldQ.control.getReadCount("mc:house-world")).toBe(readsBefore);
    expect(llmQ.control.getCallCount()).toBe(0);

    // Idempotent retry of existing requestId STILL restores original receipt even while WORLD_QUARANTINED!
    const restored = await hQ.service.prepare(
      { goal: "seed", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-seed-q",
      new AbortController().signal,
    );
    expect(restored).toEqual(ok({ taskId: tid, phase: "CREATED" }));
    expect(llmQ.control.getCallCount()).toBe(0);

    await hQ.service.shutdown();
  });
});
