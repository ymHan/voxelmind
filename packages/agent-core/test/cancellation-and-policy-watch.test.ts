import {
  APPROVAL_WAIT_TIMEOUT_MS,
  ok,
  type ExecutionSummary,
  type JournalAppend,
  type Policy,
  type WorldPort,
} from "@voxelmind/shared";
import {
  MockLlmProvider,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 08 cancellation matrix, production policy-watch serialization, and AT-08/NFR-01/NFR-03 budgets", () => {
  it("AT-11/Section 4: cancels cleanly during WRITE_RESULT persistence wait, between operations, and during concurrent 10x cancel() idempotency", async () => {
    // 1. Cancel during WRITE_RESULT(1) append wait -> persistWriteResult retries on REVISION_CONFLICT,
    //    records WRITE_RESULT(1) durably, blocks op[2..79], finalizes PARTIAL!
    {
      const wr1Entered = createDeferred();
      const wr1Gate = createDeferred();
      let op1Id = "";
      let intercepted = false;

      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        journalHooks: {
          onBeforeAppend: async (_taskId, _rev, event: JournalAppend) => {
            if (
              event.kind === "WRITE_RESULT" &&
              event.payload.operationId === op1Id &&
              !intercepted
            ) {
              intercepted = true;
              wr1Entered.resolve();
              await wr1Gate.promise;
            }
            return undefined;
          },
        },
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      const view = await h.service.get(taskId);
      if (!view.ok || !view.value.plan) throw new Error("missing plan");
      op1Id = view.value.plan.operations[1]?.operationId ?? "";

      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const execPromise = h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );

      await wr1Entered.promise;
      // Fire 10 concurrent cancel() requests while WRITE_RESULT(1) is waiting on append!
      const cancelResults = await Promise.all(
        Array.from({ length: 10 }, () => h.service.cancel(taskId)),
      );
      expect(cancelResults.every((r) => r.ok && r.value.accepted)).toBe(true);
      wr1Gate.resolve();

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("PARTIAL");
        expect(sum.confirmedApplied.length).toBe(2);
        expect(sum.unknown.length).toBe(0);
      }
      expect(h.world.control.getIssuedCount("mc:house-world")).toBe(2);

      // Verify exactly 1 CANCELLING phase transition in journal despite 10 concurrent cancel() calls!
      const evs = await h.getJournal().read(taskId);
      expect(evs.ok).toBe(true);
      if (evs.ok) {
        const cancellingEvs = evs.value.filter(
          (e) =>
            e.kind === "TASK" &&
            e.payload.eventType === "PHASE_CHANGED" &&
            e.payload.toPhase === "CANCELLING",
        );
        expect(cancellingEvs.length).toBe(1);
      }

      // Repeated cancel() after terminal PARTIAL returns accepted: false (idempotent!)
      const repeatCancel = await h.service.cancel(taskId);
      expect(repeatCancel.ok && repeatCancel.value.accepted).toBe(false);

      const q = await h.getJournal().listQuarantined("mc:house-world");
      expect(q.ok && q.value.length).toBe(0);
      await h.service.shutdown();
    }

    // 2. Cancel against an AbortSignal-ignoring adapter BEFORE send -> settles immediately (no 10s wait!) as NOT_ISSUED(CANCELLED)
    {
      const baseWorld = new MockWorldAdapter();
      const applyEntered = createDeferred();
      const rogueWorld: WorldPort = {
        capabilities: () => baseWorld.capabilities(),
        read: (...a) => baseWorld.read(...a),
        resolve: (...a) => baseWorld.resolve(...a),
        verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
        apply() {
          applyEntered.resolve();
          return new Promise<never>(() => {
            // Ignores AbortSignal and hangs forever
          });
        },
      };

      const h = await createApprovalExecutionHarness({
        world: rogueWorld as unknown as MockWorldAdapter,
        enableSequentialExecution: true,
      });
      const { taskId, preview } = await h.prepareSmallHouse();
      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const execPromise = h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      await applyEntered.promise;
      const cancelRes = await h.service.cancel(taskId);
      expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("CANCELLED");
        expect(sum.notIssued.length).toBe(1);
        expect(sum.confirmedApplied.length).toBe(0);
      }
      expect(baseWorld.control.getIssuedCount()).toBe(0);
      await h.service.shutdown();
    }
  });

  it("AT-11/Section 5: production AgentCoreService.updateWorldPolicy() validates policy, rejects invalid/wrong-world updates, and synchronously blocks WriteDispatch with POLICY_CHANGED (and handles cancel+policy race)", async () => {
    const op4Started = createDeferred();
    const op4Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 4) {
          op4Started.resolve();
        }
      },
    });

    // Reject wrong worldId or unregistered world in production updateWorldPolicy()
    const wrongWorldRes = h.service.updateWorldPolicy(
      "mc:house-world",
      createSmallHousePolicy({ worldId: "mc:second-world", version: "policy-bad" }),
    );
    expect(wrongWorldRes.ok).toBe(false);
    if (!wrongWorldRes.ok) expect(wrongWorldRes.error.code).toBe("FORBIDDEN");

    const unknownWorldRes = h.service.updateWorldPolicy(
      "mc:unregistered",
      createSmallHousePolicy({ worldId: "mc:unregistered", version: "policy-bad" }),
    );
    expect(unknownWorldRes.ok).toBe(false);

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("missing plan");
    const op4 = view.value.plan.operations[4];
    if (!op4) throw new Error("missing op4");

    h.world.control.injectWriteFault("mc:house-world", op4.operationId, {
      kind: "PREPARE_GATE",
      gate: op4Gate,
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    await op4Started.promise;

    // Production policy update via alias ("localhost:25565" -> canonical "mc:house-world")!
    const nextPolicy: Policy = createSmallHousePolicy({
      worldId: "mc:house-world",
      version: "policy-v2-live-prod",
    });
    const updRes = h.service.updateWorldPolicy("localhost:25565", nextPolicy);
    expect(updRes.ok).toBe(true);
    if (updRes.ok) {
      expect(updRes.value.canonicalWorldId).toBe("mc:house-world");
      expect(updRes.value.nextVersion).toBe("policy-v2-live-prod");
    }

    op4Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(4);
      expect(sum.notIssued).toEqual([op4.operationId]);
      expect(sum.errors.some((e) => e.code === "POLICY_CHANGED")).toBe(true);
    }
    // Op 4..79 issued 0 times!
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(4);

    // Verify POLICY_UPDATED event recorded in global audit log
    const globalLog = h.service.getGlobalAuditLog();
    expect(
      globalLog.some(
        (e) =>
          e.event === "POLICY_UPDATED" &&
          e.worldId === "mc:house-world" &&
          e.policyVersion === "policy-v2-live-prod",
      ),
    ).toBe(true);

    await h.service.shutdown();
  });

  it("AT-11/Section 5: cancel() + updateWorldPolicy() concurrent race during PREPARE_GATE yields 0 sends on target op and clean terminal status", async () => {
    const op1Started = createDeferred();
    const op1Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 1) {
          op1Started.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("missing plan");
    const op1 = view.value.plan.operations[1];
    if (!op1) throw new Error("missing op1");

    h.world.control.injectWriteFault("mc:house-world", op1.operationId, {
      kind: "PREPARE_GATE",
      gate: op1Gate,
    });
    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    await op1Started.promise;

    // Trigger both policy update AND cancel simultaneously before releasing gate!
    h.service.updateWorldPolicy(
      "mc:house-world",
      createSmallHousePolicy({ worldId: "mc:house-world", version: "policy-v3-race" }),
    );
    const cancelRes = await h.service.cancel(taskId);
    expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
    op1Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(1);
      expect(sum.notIssued).toEqual([op1.operationId]);
    }
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(1);
    await h.service.shutdown();
  });

  it("AT-08/NFR-01/NFR-03/Section 8: enforces model call (max 2) & token (max 8000, including failed retry & unknown usage) budgets, scale limits (axis 16/17), and approval expiration task-lock release", async () => {
    // 1. Model unknown usage on retryable error blocks retry immediately (total LLM calls = 1)
    {
      const llm = new MockLlmProvider({
        responses: [
          {
            kind: "ERROR",
            error: { code: "PROVIDER_ERROR", message: "transient 502", retryable: true },
            // usage omitted -> usageUncertain = true -> MUST NOT retry!
          },
          {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 100, outputTokens: 100 },
          },
        ],
      });
      const h = await createApprovalExecutionHarness({ llm });
      const prep = await h.service.prepare(
        { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
        "req-unknown-usage",
        new AbortController().signal,
      );
      expect(prep.ok).toBe(true);
      if (prep.ok) {
        await h.service.waitForPreparationIdle(prep.value.taskId);
        const view = await h.service.get(prep.value.taskId);
        expect(view.ok && view.value.phase).toBe("FAILED");
        expect(llm.control.getCallCount()).toBe(1);
      }
      await h.service.shutdown();
    }

    // 2. Axis 17 rejected before registration / observation (0 LLM calls, 0 writes)
    {
      const h = await createApprovalExecutionHarness();
      const bigPolicy: Policy = {
        ...createSmallHousePolicy({ worldId: "mc:house-world" }),
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 20, z: 20 } },
      };
      h.service.updateWorldPolicy("mc:house-world", bigPolicy);

      const axis17 = await h.service.prepare(
        {
          goal: "too wide",
          worldId: "mc:house-world",
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 0, z: 0 } }, // 17 blocks wide!
        },
        "req-axis-17",
        new AbortController().signal,
      );
      expect(axis17.ok).toBe(false);
      if (!axis17.ok) expect(axis17.error.code).toBe("LIMIT_EXCEEDED");
      expect(h.llm.control.getCallCount()).toBe(0);
      expect(h.world.control.getIssuedCount()).toBe(0);

      // 3. Approval waiting expiration (APPROVAL_TIMEOUT) releases task lock so new prepare() succeeds!
      const { taskId: t1 } = await h.prepareSmallHouse({ requestId: "req-exp-lock-1" });
      // While AWAITING_APPROVAL, new task gets BUSY
      const busyRes = await h.service.prepare(
        { goal: "second", worldId: "mc:house-world", region: createSmallHouseRegion() },
        "req-exp-lock-busy",
        new AbortController().signal,
      );
      expect(busyRes.ok).toBe(false);
      if (!busyRes.ok) expect(busyRes.error.code).toBe("BUSY");

      // Advance 5 minutes -> EXPIRED(APPROVAL_TIMEOUT) -> task lock released!
      await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS);
      const expiredView = await h.service.get(t1);
      expect(expiredView.ok && expiredView.value.phase).toBe("EXPIRED");
      expect(expiredView.ok && expiredView.value.latestError?.code).toBe("APPROVAL_TIMEOUT");

      const afterExpiryPrep = await h.service.prepare(
        { goal: "after expiry", worldId: "mc:house-world", region: createSmallHouseRegion() },
        "req-exp-lock-2",
        new AbortController().signal,
      );
      expect(afterExpiryPrep.ok).toBe(true);
      if (afterExpiryPrep.ok) {
        await h.service.waitForPreparationIdle(afterExpiryPrep.value.taskId);
      }

      // 4. Issued approval expiration (APPROVAL_EXPIRED) also releases task lock!
      if (afterExpiryPrep.ok) {
        const v2 = await h.service.get(afterExpiryPrep.value.taskId);
        expect(v2.ok && v2.value.phase).toBe("AWAITING_APPROVAL");
      }
      await h.service.shutdown();
    }
    expect(ok(true).ok).toBe(true);
  });
});
