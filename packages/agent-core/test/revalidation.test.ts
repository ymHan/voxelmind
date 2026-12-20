import {
  AIR_BLOCK_ID,
  computeSnapshotHash,
  ok,
  type Policy,
  type Snapshot,
  type WorldCapabilities,
  type WorldPort,
} from "@voxelmind/shared";
import {
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockLlmProvider,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  getSmallHouseBlockAtOffset,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness, createControllableClock } from "./helpers.js";

describe("@voxelmind/agent-core M2 06 full-region REVALIDATING, policy/capability revalidation, and NFR-02 budget start", () => {
  it("re-observes the entire region on REVALIDATING and detects every post-approval world mutation as STALE_PLAN with 0 writes", async () => {
    const mutationScenarios = [
      {
        name: "external block created in empty air placement cell",
        seedInitial: (_w: MockWorldAdapter) => {},
        mutateAfterApproval: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 0, y: 0, z: 0 }, MOCK_OAK_PLANKS_BLOCK),
      },
      {
        name: "existing matched solid block altered",
        seedInitial: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 0, y: 0, z: 0 }, MOCK_STONE_BLOCK),
        mutateAfterApproval: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 0, y: 0, z: 0 }, MOCK_OAK_PLANKS_BLOCK),
      },
      {
        name: "doorway air cell blocked externally (2,1,0)",
        seedInitial: (_w: MockWorldAdapter) => {},
        mutateAfterApproval: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 2, y: 1, z: 0 }, MOCK_STONE_BLOCK),
      },
      {
        name: "interior air cell modified externally (2,1,2)",
        seedInitial: (_w: MockWorldAdapter) => {},
        mutateAfterApproval: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 2, y: 1, z: 2 }, MOCK_OAK_PLANKS_BLOCK),
      },
      {
        name: "existing matched solid block destroyed to air",
        seedInitial: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 1, y: 0, z: 1 }, MOCK_STONE_BLOCK),
        mutateAfterApproval: (w: MockWorldAdapter) =>
          w.control.externalEdit("mc:house-world", { x: 1, y: 0, z: 1 }, AIR_BLOCK_ID),
      },
    ];

    for (const scenario of mutationScenarios) {
      const h = await createApprovalExecutionHarness();
      scenario.seedInitial(h.world);
      const { taskId, preview } = await h.prepareSmallHouse();
      const issued = await h.approvePreview(preview);
      expect(issued.result.ok).toBe(true);
      if (!issued.result.ok) return;

      const readsBeforeExecute = h.world.control.getReadCount();
      scenario.mutateAfterApproval(h.world);

      const execRes = await h.service.execute(
        taskId,
        issued.result.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok, `Expected STALE_PLAN for: ${scenario.name}`).toBe(false);
      if (!execRes.ok) {
        expect(execRes.error.code).toBe("STALE_PLAN");
      }

      // Full region was re-observed
      expect(h.world.control.getReadCount()).toBe(readsBeforeExecute + 1);
      // Durably ended in FAILED with STALE_PLAN (NOT PARTIAL or COMPLETED), 0 writes
      const finalView = await h.service.get(taskId);
      expect(finalView.ok).toBe(true);
      if (finalView.ok) {
        expect(finalView.value.phase).toBe("FAILED");
        expect(finalView.value.latestError?.code).toBe("STALE_PLAN");
        expect(finalView.value.result?.status).toBe("FAILED");
        expect(finalView.value.result?.confirmedApplied).toHaveLength(0);
        expect(finalView.value.result?.unknown).toHaveLength(0);
      }
      expect(h.world.control.getIssuedCount()).toBe(0);
      await h.service.shutdown();
    }
  });

  it("detects server worldId change during REVALIDATING read and rejects with 0 writes", async () => {
    const clock = createControllableClock();
    const baseWorld = new MockWorldAdapter({ clock: clock.toTestClock() });
    let spoofWorldIdOnRead = false;

    const wrappedWorld: WorldPort = {
      capabilities: () => baseWorld.capabilities(),
      async read(worldId, region, signal) {
        const res = await baseWorld.read(worldId, region, signal);
        if (!res.ok || !spoofWorldIdOnRead) {
          return res;
        }
        const spoofed: Snapshot = {
          ...res.value,
          worldId: "mc:different-server-world",
          hash: computeSnapshotHash({
            worldId: "mc:different-server-world",
            region: res.value.region,
            cells: res.value.cells,
          }),
        };
        return ok(spoofed);
      },
      apply: (...args) => baseWorld.apply(...args),
      resolve: (...args) => baseWorld.resolve(...args),
      verifyOwnership: (...args) => baseWorld.verifyOwnership(...args),
    };

    const h = await createApprovalExecutionHarness({
      world: wrappedWorld as unknown as MockWorldAdapter,
      clock,
    });
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    spoofWorldIdOnRead = true;
    const execRes = await h.service.execute(
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(false);
    const v = await h.service.get(taskId);
    expect(v.ok && v.value.phase).toBe("FAILED");
    expect(baseWorld.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("independently revalidates current policy contents (even with identical policyVersion) and adapter capabilities before start and mid-async REVALIDATING read", async () => {
    const basePolicy = createSmallHousePolicy({ worldId: "mc:house-world" });

    const policyAndCapMutations: Array<{
      name: string;
      expectedCode: string;
      mutate: (policies: Map<string, Policy>, world: MockWorldAdapter) => void;
    }> = [
      {
        name: "same policyVersion with shrunk region",
        expectedCode: "OUT_OF_BOUNDS",
        mutate: (policies) => {
          policies.set("mc:house-world", {
            ...basePolicy,
            region: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } },
          });
        },
      },
      {
        name: "same policyVersion with allowedBlocks removed",
        expectedCode: "FORBIDDEN",
        mutate: (policies) => {
          policies.set("mc:house-world", {
            ...basePolicy,
            allowedBlocks: [MOCK_STONE_BLOCK], // oak_planks removed
          });
        },
      },
      {
        name: "same policyVersion with maxChanges shrunk",
        expectedCode: "LIMIT_EXCEEDED",
        mutate: (policies) => {
          policies.set("mc:house-world", {
            ...basePolicy,
            maxChanges: 50,
          });
        },
      },
      {
        name: "policyVersion changed",
        expectedCode: "POLICY_CHANGED",
        mutate: (policies) => {
          policies.set("mc:house-world", {
            ...basePolicy,
            version: "policy-v2-rotated",
          });
        },
      },
      {
        name: "policy worldId changed",
        expectedCode: "FORBIDDEN",
        mutate: (policies) => {
          policies.set("mc:house-world", {
            ...basePolicy,
            worldId: "mc:other-world",
          });
        },
      },
      {
        name: "conditionalWrite & exclusiveEditing both removed",
        expectedCode: "UNSUPPORTED",
        mutate: (_p, world) => {
          const cur: WorldCapabilities = world.capabilities();
          world.control.setCapabilities({
            ...cur,
            conditionalWrite: false,
            exclusiveEditing: false,
          });
        },
      },
      {
        name: "placementWithoutSupport removed",
        expectedCode: "UNSUPPORTED",
        mutate: (_p, world) => {
          const cur: WorldCapabilities = world.capabilities();
          world.control.setCapabilities({ ...cur, placementWithoutSupport: false });
        },
      },
      {
        name: "readableBlocks missing air",
        expectedCode: "UNSUPPORTED",
        mutate: (_p, world) => {
          const cur: WorldCapabilities = world.capabilities();
          world.control.setCapabilities({
            ...cur,
            readableBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
          });
        },
      },
      {
        name: "writableBlocks missing oak_planks",
        expectedCode: "UNSUPPORTED",
        mutate: (_p, world) => {
          const cur: WorldCapabilities = world.capabilities();
          world.control.setCapabilities({
            ...cur,
            writableBlocks: [MOCK_STONE_BLOCK],
          });
        },
      },
    ];

    for (const tc of policyAndCapMutations) {
      // 1) Mutate BEFORE execute -> caught prior to startExecution (0 starts, 0 writes)
      const h1 = await createApprovalExecutionHarness();
      const { taskId: t1, preview: p1 } = await h1.prepareSmallHouse();
      const issued1 = await h1.approvePreview(p1);
      expect(issued1.result.ok).toBe(true);
      if (!issued1.result.ok) return;

      tc.mutate(h1.policies, h1.world);
      const res1 = await h1.service.execute(
        t1,
        issued1.result.value.approvalId,
        new AbortController().signal,
      );
      expect(res1.ok, `Pre-start check failed for: ${tc.name}`).toBe(false);
      if (!res1.ok) {
        expect(res1.error.code).toBe(tc.expectedCode);
      }
      expect(h1.world.control.getIssuedCount()).toBe(0);
      await h1.service.shutdown();

      // 2) Mutate ASYNCHRONOUSLY WHILE WorldPort.read() is in-flight during REVALIDATING!
      const h2 = await createApprovalExecutionHarness();
      const { taskId: t2, preview: p2 } = await h2.prepareSmallHouse();
      const issued2 = await h2.approvePreview(p2);
      expect(issued2.result.ok).toBe(true);
      if (!issued2.result.ok) return;

      const readGate = createDeferred();
      const readEntered = createDeferred();
      h2.setOnBeforeWorldRead(() => readEntered.resolve());
      h2.world.control.setReadGate("mc:house-world", readGate);
      const execPromise = h2.service.execute(
        t2,
        issued2.result.value.approvalId,
        new AbortController().signal,
      );
      await readEntered.promise;

      // Mutate policy / capabilities while async observation is awaiting!
      tc.mutate(h2.policies, h2.world);
      readGate.resolve();

      const res2 = await execPromise;
      expect(res2.ok, `Mid-read REVALIDATING check failed for: ${tc.name}`).toBe(false);
      if (!res2.ok) {
        expect(res2.error.code).toBe(tc.expectedCode);
      }
      const view2 = await h2.service.get(t2);
      expect(view2.ok && view2.value.phase).toBe("FAILED");
      expect(h2.service.getValidatedExecutionHandoff(t2)).toBeUndefined();
      expect(h2.world.control.getIssuedCount()).toBe(0);
      await h2.service.shutdown();
    }
  });

  it("starts NFR-02 120s execution budget strictly at REVALIDATING entry (excluding 4m59s approval wait), does not reset on re-query, and enforces call/total timeout", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();

    // Wait 290,000ms (4m50s) before approving and executing
    await h.scheduler.advanceAndFlush(h.clock, 290_000);
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    const startMonoBeforeExec = h.clock.nowMonoMs();
    const execRes = await h.service.execute(
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);

    const budget = h.service.getExecutionBudget(taskId);
    expect(budget).toBeDefined();
    if (budget === undefined) return;
    expect(budget.maxExecutionMs).toBe(120_000);
    expect(budget.maxCallMs).toBe(10_000);
    expect(budget.startedMonoMs).toBe(startMonoBeforeExec);
    expect(budget.remainingMs()).toBe(120_000);
    expect(budget.nextCallTimeoutMs()).toBe(10_000);

    // Advance 5,000ms and re-request execute -> budget MUST NOT reset!
    h.clock.advanceBothMs(5_000);
    const requery = await h.service.execute(
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(requery.ok).toBe(true);
    expect(h.service.getExecutionBudget(taskId)?.startedMonoMs).toBe(startMonoBeforeExec);
    expect(h.service.getExecutionBudget(taskId)?.remainingMs()).toBe(115_000);

    // Verify per-call timeout (10s) during hung REVALIDATING read -> TIMEOUT & FAILED, 0 writes
    await h.service.cancel(taskId);
    const h2 = await createApprovalExecutionHarness();
    const { taskId: t2, preview: p2 } = await h2.prepareSmallHouse();
    const issued2 = await h2.approvePreview(p2);
    expect(issued2.result.ok).toBe(true);
    if (!issued2.result.ok) return;

    const hungReadGate = createDeferred();
    const hungReadEntered = createDeferred();
    h2.setOnBeforeWorldRead(() => hungReadEntered.resolve());
    h2.world.control.setReadGate("mc:house-world", hungReadGate);
    const hungExecPromise = h2.service.execute(
      t2,
      issued2.result.value.approvalId,
      new AbortController().signal,
    );
    await hungReadEntered.promise;

    // Advance 10,000ms -> per-call timeout fires and aborts read cleanly!
    await h2.scheduler.advanceAndFlush(h2.clock, 10_000);
    hungReadGate.resolve();

    const hungRes = await hungExecPromise;
    expect(hungRes.ok).toBe(false);
    if (!hungRes.ok) {
      expect(hungRes.error.code).toBe("TIMEOUT");
    }
    const v2 = await h2.service.get(t2);
    expect(v2.ok && v2.value.phase).toBe("FAILED");
    expect(h2.world.control.getIssuedCount()).toBe(0);

    await h.service.shutdown();
    await h2.service.shutdown();
  });

  it("validates reference small house variants (0/1/40/80 matched blocks & negative origin) through approval -> startExecution -> REVALIDATING with 0 writes and non-COMPLETED handoff", async () => {
    const variants = [
      { name: "empty house (80 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 0, expectedOps: 80 },
      { name: "1 matched (79 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 1, expectedOps: 79 },
      { name: "40 matched (40 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 40, expectedOps: 40 },
      {
        name: "already complete (0 ops)",
        origin: { x: 0, y: 0, z: 0 },
        matched: 80,
        expectedOps: 0,
      },
      {
        name: "negative origin (-8,-3,-6)",
        origin: { x: -8, y: -3, z: -6 },
        matched: 0,
        expectedOps: 80,
      },
    ];

    for (const v of variants) {
      const clock = createControllableClock();
      const region = createSmallHouseRegion(v.origin);
      const design = createSmallHouseDesign(v.origin);
      const world = new MockWorldAdapter({ clock: clock.toTestClock() });
      const llm = new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design,
          usage: { inputTokens: 400, outputTokens: 300 },
        },
      });
      const policies = new Map<string, Policy>([
        ["mc:house-world", { ...createSmallHousePolicy({ worldId: "mc:house-world" }), region }],
      ]);

      // Pre-seed N already-matching solid house blocks
      let seeded = 0;
      for (let dy = 0; dy < 4 && seeded < v.matched; dy += 1) {
        for (let dx = 0; dx < 5 && seeded < v.matched; dx += 1) {
          for (let dz = 0; dz < 5 && seeded < v.matched; dz += 1) {
            const blk = getSmallHouseBlockAtOffset(dx, dy, dz);
            if (blk !== AIR_BLOCK_ID) {
              world.control.externalEdit(
                "mc:house-world",
                { x: v.origin.x + dx, y: v.origin.y + dy, z: v.origin.z + dz },
                blk,
              );
              seeded += 1;
            }
          }
        }
      }

      const h = await createApprovalExecutionHarness({ world, llm, policies, clock });
      const { taskId, preview } = await h.prepareSmallHouse({ region });
      expect(preview.target).toHaveLength(100);
      expect(preview.operations).toHaveLength(v.expectedOps);

      const issued = await h.approvePreview(preview);
      expect(issued.result.ok).toBe(true);
      if (!issued.result.ok) return;

      const execRes = await h.service.execute(
        taskId,
        issued.result.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok, `Variant "${v.name}" failed`).toBe(true);
      if (execRes.ok && "phase" in execRes.value) {
        // Even for 0-op complete house, M2 06 NEVER pretends COMPLETED without evaluator/executor!
        expect(execRes.value.phase).toBe("REVALIDATING");
        expect(execRes.value.executionId).toBeDefined();
      }

      const handoff = h.service.getValidatedExecutionHandoff(taskId);
      expect(handoff).toBeDefined();
      expect(handoff?.report.targetCount).toBe(100);
      expect(handoff?.report.operationCount).toBe(v.expectedOps);
      expect(handoff?.report.authorized).toBe(false);

      const events = await h.getJournal().read(taskId);
      expect(events.ok).toBe(true);
      if (events.ok) {
        expect(events.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(1);
        expect(events.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
        expect(events.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(0);
        expect(events.value.filter((e) => e.kind === "WRITE_RESULT")).toHaveLength(0);
      }
      expect(world.control.getIssuedCount()).toBe(0);
      await h.service.shutdown();
    }
  });
});
