import { type ExecutionSummary, type JournalAppend, type TaskView } from "@voxelmind/shared";
import { createDeferred, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 07 cancellation, timeout, policy change, and shutdown races (Section 11 & AT-11)", () => {
  it("AT-11: cancels during WRITE_INTENT append wait (loses revision race -> 0 intents, 0 sends) AND right after WRITE_INTENT commits before apply() (-> NOT_ISSUED(CANCELLED), 0 sends)", async () => {
    // Case A: cancel() commits CANCELLING while WRITE_INTENT(0) is queued before append -> 0 intents, 0 sends, CANCELLED
    {
      const intentEntered = createDeferred();
      const intentGate = createDeferred();
      let interceptedOp0 = false;

      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        journalHooks: {
          onBeforeAppend: async (_taskId, _rev, event: JournalAppend) => {
            if (event.kind === "WRITE_INTENT" && !interceptedOp0) {
              interceptedOp0 = true;
              intentEntered.resolve();
              await intentGate.promise;
            }
            return undefined;
          },
        },
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const execPromise = h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );

      await intentEntered.promise;
      // Wait for cancel() to durably commit CANCELLING while WRITE_INTENT(0) is still waiting!
      const cancelRes = await h.service.cancel(taskId);
      expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
      intentGate.resolve();

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        expect((execRes.value as ExecutionSummary).status).toBe("CANCELLED");
      }
      expect(h.world.control.getIssuedCount()).toBe(0);
      const q = await h.getJournal().listQuarantined("mc:house-world");
      expect(q.ok && q.value.length).toBe(0);
      await h.service.shutdown();
    }

    // Case B: WRITE_INTENT(0) already committed durably, then cancel() commits CANCELLING BEFORE send() ->
    // records WRITE_RESULT(NOT_ISSUED, CANCELLED), clears quarantine, 0 sends, CANCELLED!
    {
      const intentDurableSignal = createDeferred();
      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        onExecutionTrace: (e) => {
          if (e.kind === "WRITE_INTENT_DURABLE" && e.operationIndex === 0) {
            intentDurableSignal.resolve();
          }
        },
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const view = await h.service.get(taskId);
      if (!view.ok || !view.value.plan) throw new Error("missing plan");
      const op0 = view.value.plan.operations[0];
      if (!op0) throw new Error("missing op0");
      const prepGate = createDeferred();
      h.world.control.injectWriteFault("mc:house-world", op0.operationId, {
        kind: "PREPARE_GATE",
        gate: prepGate,
      });

      const execPromise = h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      await intentDurableSignal.promise;
      const cancelRes = await h.service.cancel(taskId);
      expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
      prepGate.resolve();

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("CANCELLED");
        expect(sum.confirmedApplied.length).toBe(0);
        expect(sum.notIssued).toEqual([op0.operationId]);
      }
      expect(h.world.control.getIssuedCount()).toBe(0);
      const q = await h.getJournal().listQuarantined("mc:house-world");
      expect(q.ok && q.value.length).toBe(0);
      await h.service.shutdown();
    }
  });

  it("AT-11: cancels during adapter PREPARE_GATE -> synchronous WriteDispatch blocks send(), records NOT_ISSUED(CANCELLED), 0 sends on target op", async () => {
    const op5ApplyStarted = createDeferred();
    const op5Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 5) {
          op5ApplyStarted.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    const op5 = view.value.plan.operations[5];
    if (!op5) throw new Error("op5 missing");

    h.world.control.injectWriteFault("mc:house-world", op5.operationId, {
      kind: "PREPARE_GATE",
      gate: op5Gate,
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    await op5ApplyStarted.promise;
    const cancelRes = await h.service.cancel(taskId);
    expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
    op5Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const summary = execRes.value as ExecutionSummary;
      // Ops 0..4 were applied -> PARTIAL (never CANCELLED when confirmedApplied > 0!)
      expect(summary.status).toBe("PARTIAL");
      expect(summary.confirmedApplied.length).toBe(5);
      expect(summary.notIssued).toEqual([op5.operationId]);
      expect(summary.unknown.length).toBe(0);
    }
    expect(h.world.control.getIssuedCount()).toBe(5);

    const finalView = await h.service.get(taskId);
    expect(finalView.ok && finalView.value.phase).toBe("PARTIAL");
    const q = await h.getJournal().listQuarantined("mc:house-world");
    expect(q.ok && q.value.length).toBe(0);
    await h.service.shutdown();
  });

  it("AT-11: policy change during adapter PREPARE_GATE -> synchronous WriteDispatch blocks send(), records NOT_ISSUED(POLICY_CHANGED)", async () => {
    const op2ApplyStarted = createDeferred();
    const op2Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 2) {
          op2ApplyStarted.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    const op2 = view.value.plan.operations[2];
    if (!op2) throw new Error("op2 missing");

    h.world.control.injectWriteFault("mc:house-world", op2.operationId, {
      kind: "PREPARE_GATE",
      gate: op2Gate,
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    await op2ApplyStarted.promise;
    // Mutate trusted policy version while adapter is preparing op2!
    h.policies.set(
      "mc:house-world",
      createSmallHousePolicy({ worldId: "mc:house-world", version: "policy-v2-mutated" }),
    );
    op2Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const summary = execRes.value as ExecutionSummary;
      expect(summary.status).toBe("PARTIAL");
      expect(summary.confirmedApplied.length).toBe(2);
      expect(summary.notIssued).toEqual([op2.operationId]);
      expect(summary.errors.some((e) => e.code === "POLICY_CHANGED")).toBe(true);
    }
    expect(h.world.control.getIssuedCount()).toBe(2);
    await h.service.shutdown();
  });

  it("AT-11: execution budget timeout during adapter PREPARE_GATE -> synchronous WriteDispatch blocks send(), records NOT_ISSUED(TIMEOUT)", async () => {
    const op0ApplyStarted = createDeferred();
    const op0Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 0) {
          op0ApplyStarted.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    const op0 = view.value.plan.operations[0];
    if (!op0) throw new Error("op0 missing");

    h.world.control.injectWriteFault("mc:house-world", op0.operationId, {
      kind: "PREPARE_GATE",
      gate: op0Gate,
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    await op0ApplyStarted.promise;
    // Advance monotonic clock past 120s execution budget before releasing gate!
    await h.scheduler.advanceAndFlush(h.clock, 120_000);
    op0Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const summary = execRes.value as ExecutionSummary;
      expect(summary.status).toBe("FAILED");
      expect(summary.confirmedApplied.length).toBe(0);
      expect(summary.notIssued).toEqual([op0.operationId]);
      expect(summary.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
    }
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("distinguishes client disconnect (execute signal abort after startExecution) from explicit cancel(), and preserves PARTIAL when cancelling after applied writes or during EVALUATING", async () => {
    // 1. Client signal aborts AFTER startExecution -> execution is NOT cancelled and completes to EVALUATING!
    const h1 = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "OPERATION_COMPLETED" && e.operationIndex === 3) {
          clientAbort.abort();
        }
      },
    });
    const clientAbort = new AbortController();
    const { taskId: t1, preview: p1 } = await h1.prepareSmallHouse();
    const a1 = await h1.approvePreview(p1);
    if (!a1.result.ok) throw new Error(a1.result.error.message);

    const res1 = await h1.service.execute(t1, a1.result.value.approvalId, clientAbort.signal);
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect((res1.value as TaskView).phase).toBe("EVALUATING");
      expect((res1.value as TaskView).progress.confirmedApplied).toBe(80);
    }
    expect(h1.world.control.getIssuedCount()).toBe(80);

    // 2. Explicit cancel() while paused in EVALUATING with 80 applied blocks -> PARTIAL (never CANCELLED!)
    const cancelEval = await h1.service.cancel(t1);
    expect(cancelEval.ok && cancelEval.value.accepted).toBe(true);
    const afterCancelEval = await h1.service.get(t1);
    expect(afterCancelEval.ok).toBe(true);
    if (afterCancelEval.ok) {
      expect(afterCancelEval.value.phase).toBe("PARTIAL");
      expect(afterCancelEval.value.result?.status).toBe("PARTIAL");
      expect(afterCancelEval.value.result?.confirmedApplied.length).toBe(80);
    }
    await h1.service.shutdown();

    // 3. Cancel AFTER op 0 send() returned APPLIED -> never retroactively downgraded to NOT_ISSUED; op 1..79 blocked!
    const h2 = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "SEND_INVOKED" && e.operationIndex === 0) {
          void h2.service.cancel(t2);
        }
      },
    });
    const { taskId: t2, preview: p2 } = await h2.prepareSmallHouse();
    const a2 = await h2.approvePreview(p2);
    if (!a2.result.ok) throw new Error(a2.result.error.message);
    const res2 = await h2.service.execute(
      t2,
      a2.result.value.approvalId,
      new AbortController().signal,
    );
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      const sum = res2.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(1);
      expect(sum.notIssued.length).toBe(0);
    }
    expect(h2.world.control.getIssuedCount()).toBe(1);
    await h2.service.shutdown();
  });

  it("stops cleanly with 0 further writes and 0 leaked runners on service shutdown mid-execution", async () => {
    const op3Started = createDeferred();
    const op3Gate = createDeferred();

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START" && e.operationIndex === 3) {
          op3Started.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    const op3 = view.value.plan.operations[3];
    if (!op3) throw new Error("op3 missing");

    h.world.control.injectWriteFault("mc:house-world", op3.operationId, {
      kind: "PREPARE_GATE",
      gate: op3Gate,
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    await op3Started.promise;
    const shutdownPromise = h.service.shutdown();
    op3Gate.resolve();

    const [shutRes] = await Promise.all([shutdownPromise, execPromise]);
    expect(shutRes.ok).toBe(true);
    expect(h.world.control.getIssuedCount()).toBe(3);
    expect(h.service.getActiveExecutionCount()).toBe(0);
    expect(h.service.getActiveApprovalTimerCount()).toBe(0);
  });
});
