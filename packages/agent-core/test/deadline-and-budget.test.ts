import {
  NFR02_DEFAULT_MAX_CALL_MS,
  NFR02_DEFAULT_MAX_EXECUTION_MS,
  NFR02_RECONCILIATION_MAX_CALL_MS,
  NFR02_RECONCILIATION_MAX_TOTAL_MS,
  createExecutionBudgetContext,
  createReconciliationBudgetContext,
} from "@voxelmind/agent-core";
import {
  APPROVAL_WAIT_TIMEOUT_MS,
  ok,
  type ExecutionSummary,
  type JournalAppend,
  type TaskView,
  type WorldPort,
  type WriteReceipt,
} from "@voxelmind/shared";
import { MockWorldAdapter, createDeferred, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import {
  createApprovalExecutionHarness,
  createControllableClock,
  createVirtualTimerScheduler,
} from "./helpers.js";

describe("@voxelmind/agent-core M2 08 NFR-02 monotonic execution & reconciliation deadlines", () => {
  it("NFR-02/AT-08: enforces exact deadline - 1ms / deadline / deadline + 1ms boundaries across REVALIDATING, EXECUTING, slow journal append, and EVALUATING handoff without resetting budget", async () => {
    // 1. Unit boundary precision: deadline - 1ms, deadline, deadline + 1ms + wall-clock immunity
    const clock = createControllableClock("2026-12-20T10:00:00.000Z", 500_000);
    const policy = createSmallHousePolicy({ worldId: "mc:house-world" });
    const budget = createExecutionBudgetContext({
      taskId: "task-b1",
      executionId: "exec-b1",
      startedAtUtc: clock.nowIso(),
      policy,
      clock,
    });

    expect(budget.maxExecutionMs).toBe(NFR02_DEFAULT_MAX_EXECUTION_MS);
    expect(budget.maxCallMs).toBe(NFR02_DEFAULT_MAX_CALL_MS);
    expect(budget.remainingMs()).toBe(120_000);
    expect(budget.nextCallTimeoutMs()).toBe(10_000);
    expect(budget.isExhausted()).toBe(false);

    // Advance to deadline - 2,500ms (< maxCallMs 10,000ms)
    clock.advanceBothMs(117_500);
    expect(budget.elapsedMs()).toBe(117_500);
    expect(budget.remainingMs()).toBe(2_500);
    expect(budget.nextCallTimeoutMs()).toBe(2_500);
    expect(budget.isExhausted()).toBe(false);

    // System wall-clock rolls backward 10 minutes & jumps forward 10 minutes -> ZERO effect on monotonic budget!
    clock.shiftWallClockMs(-600_000);
    expect(budget.remainingMs()).toBe(2_500);
    expect(budget.isExhausted()).toBe(false);
    clock.shiftWallClockMs(1_200_000);
    expect(budget.remainingMs()).toBe(2_500);
    expect(budget.isExhausted()).toBe(false);

    // Advance to exact deadline - 1ms
    clock.advanceMonoOnlyMs(2_499);
    expect(budget.remainingMs()).toBe(1);
    expect(budget.nextCallTimeoutMs()).toBe(1);
    expect(budget.isExhausted()).toBe(false);

    // Advance to exact deadline (120,000ms) -> exhausted!
    clock.advanceMonoOnlyMs(1);
    expect(budget.remainingMs()).toBe(0);
    expect(budget.nextCallTimeoutMs()).toBe(0);
    expect(budget.isExhausted()).toBe(true);
    expect(budget.snapshot().exhausted).toBe(true);

    // Advance to deadline + 1ms -> remains exhausted!
    clock.advanceMonoOnlyMs(1);
    expect(budget.remainingMs()).toBe(0);
    expect(budget.isExhausted()).toBe(true);

    // 2. Service integration: 4m59s approval wait excluded from 120s execution budget;
    //    slow journal WRITE_INTENT crossing exact 120,000ms records NOT_ISSUED(TIMEOUT) cleanly (0 sends on op 2)!
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      journalHooks: {
        onBeforeAppend: async (_taskId, _rev, event: JournalAppend) => {
          if (event.kind === "WRITE_INTENT" && event.payload.operationId === op2Id) {
            // Simulate slow journal fsync crossing exact 120,000ms execution deadline!
            h.clock.advanceBothMs(120_000);
          }
          return undefined;
        },
      },
    });
    let op2Id = "";

    const { taskId, preview } = await h.prepareSmallHouse();
    // Wait 4m59s (299,000ms) during approval waiting -> excluded from execution budget!
    await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS - 1_000);
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;

    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    op2Id = view.value.plan.operations[2]?.operationId ?? "";

    // Roll wall clock backward during execution -> monotonic budget must STILL enforce 120,000ms!
    h.clock.shiftWallClockMs(-300_000);

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(2);
      expect(sum.notIssued).toEqual([op2Id]);
      expect(sum.unknown.length).toBe(0);
      expect(sum.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
    }
    // Essential safety record (WRITE_RESULT NOT_ISSUED) was persisted even after deadline -> 0 quarantine!
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(2);
    const q = await h.getJournal().listQuarantined("mc:house-world");
    expect(q.ok && q.value.length).toBe(0);

    // Re-calling execute() does NOT reset budget!
    const budgetAfter = h.service.getExecutionBudget(taskId);
    expect(budgetAfter?.isExhausted()).toBe(true);
    await h.service.execute(taskId, approved.result.value.approvalId, new AbortController().signal);
    expect(h.service.getExecutionBudget(taskId)?.isExhausted()).toBe(true);
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(2);

    await h.service.shutdown();
  });

  it("NFR-02: stops before EVALUATING handoff if execution deadline arrives during final WRITE_RESULT persistence", async () => {
    let lastOpId = "";
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      journalHooks: {
        onBeforeAppend: async (_taskId, _rev, event: JournalAppend) => {
          if (event.kind === "WRITE_RESULT" && event.payload.operationId === lastOpId) {
            h.clock.advanceBothMs(120_000);
          }
          return undefined;
        },
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const view = await h.service.get(taskId);
    if (!view.ok || !view.value.plan) throw new Error("plan missing");
    lastOpId = view.value.plan.operations[79]?.operationId ?? "";

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      // All 80 ops applied, but budget exhausted before EVALUATING read -> PARTIAL(TIMEOUT), NEVER COMPLETED!
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(80);
      expect(sum.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
    }
    const finalView = await h.service.get(taskId);
    expect(finalView.ok && finalView.value.phase).toBe("PARTIAL");
    await h.service.shutdown();
  });

  it("NFR-02/Section 6: handles AbortSignal-ignoring adapters during REVALIDATING, pre-send apply (NOT_ISSUED + late dispatch blocked), and post-send apply (UNKNOWN + late resolve/reject ignored with 0 unhandled rejections)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Case A: Adapter ignores AbortSignal during REVALIDATING read -> times out at min(10s, remaining) with 0 writes!
      {
        const baseWorld = new MockWorldAdapter();
        let readCalls = 0;
        const revalEntered = createDeferred();
        let resolveLateRead: ((v: never) => void) | undefined;

        const rogueReadWorld: WorldPort = {
          capabilities: () => baseWorld.capabilities(),
          read(w, r, sig) {
            readCalls += 1;
            if (readCalls === 2) {
              revalEntered.resolve();
              return new Promise((resolve) => {
                resolveLateRead = resolve as (v: never) => void;
              });
            }
            return baseWorld.read(w, r, sig);
          },
          apply: (...a) => baseWorld.apply(...a),
          resolve: (...a) => baseWorld.resolve(...a),
          verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
        };

        const h = await createApprovalExecutionHarness({
          world: rogueReadWorld as unknown as MockWorldAdapter,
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
        await revalEntered.promise;
        // Advance monotonic clock by 10,000ms (per-call cap) -> timeout fallback settles REVALIDATING!
        await h.scheduler.advanceAndFlush(h.clock, 10_000);

        const execRes = await execPromise;
        expect(execRes.ok).toBe(false);
        if (!execRes.ok) expect(execRes.error.code).toBe("TIMEOUT");
        expect(baseWorld.control.getIssuedCount()).toBe(0);
        expect(h.scheduler.getPendingCount()).toBe(0);

        // Late resolution from the hung read never corrupts FAILED state
        resolveLateRead?.(ok({} as never) as never);
        await Promise.resolve();
        const afterView = await h.service.get(taskId);
        expect(afterView.ok && afterView.value.phase).toBe("FAILED");
        await h.service.shutdown();
      }

      // Case B: Adapter ignores AbortSignal BEFORE send(), times out -> NOT_ISSUED(TIMEOUT),
      //         then attempts late dispatch() AND late reject() -> 0 sends, 0 duplicate results, 0 unhandled rejections!
      {
        const baseWorld = new MockWorldAdapter();
        const applyEntered = createDeferred();
        let stashedDispatch: Parameters<WorldPort["apply"]>[2] | undefined;
        let rejectLateApply: ((err: Error) => void) | undefined;

        const hangPreSendWorld: WorldPort = {
          capabilities: () => baseWorld.capabilities(),
          read: (...a) => baseWorld.read(...a),
          resolve: (...a) => baseWorld.resolve(...a),
          verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
          apply(_w, _op, dispatch) {
            stashedDispatch = dispatch;
            applyEntered.resolve();
            return new Promise((_resolve, reject) => {
              rejectLateApply = reject;
            });
          },
        };

        const h = await createApprovalExecutionHarness({
          world: hangPreSendWorld as unknown as MockWorldAdapter,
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
        await h.scheduler.advanceAndFlush(h.clock, 10_000);

        const execRes = await execPromise;
        expect(execRes.ok).toBe(true);
        if (execRes.ok) {
          const sum = execRes.value as ExecutionSummary;
          expect(sum.status).toBe("FAILED");
          expect(sum.notIssued.length).toBe(1);
          expect(sum.unknown.length).toBe(0);
          expect(sum.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
        }

        // Late dispatch attempt after timeout MUST be rejected with 0 sends!
        let lateSendCount = 0;
        const lateDispatchRes = stashedDispatch?.(() => {
          lateSendCount += 1;
          return undefined;
        });
        expect(lateDispatchRes?.ok).toBe(false);
        expect(lateSendCount).toBe(0);

        // Late rejection from hung adapter MUST NOT trigger unhandledRejection!
        rejectLateApply?.(new Error("late network reset after timeout"));
        await new Promise((r) => setTimeout(r, 10));
        expect(unhandled.length).toBe(0);
        expect(h.scheduler.getPendingCount()).toBe(0);
        await h.service.shutdown();
      }

      // Case C: Adapter calls send() synchronously, then hangs & ignores AbortSignal ->
      //         times out at min(maxCallMs, remaining) -> UNKNOWN(TIMEOUT) + world QUARANTINED!
      //         Late ok(APPLIED) resolution MUST NOT overwrite UNKNOWN or append duplicate WRITE_RESULT!
      {
        const baseWorld = new MockWorldAdapter();
        const postSendEntered = createDeferred();
        let resolveLateAck: ((r: ReturnType<typeof ok<WriteReceipt>>) => void) | undefined;
        let sentOpId = "";

        const hangPostSendWorld: WorldPort = {
          capabilities: () => baseWorld.capabilities(),
          read: (...a) => baseWorld.read(...a),
          resolve: (...a) => baseWorld.resolve(...a),
          verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
          apply(_w, op, dispatch) {
            sentOpId = op.operationId;
            const dRes = dispatch(() => undefined);
            expect(dRes.ok).toBe(true);
            postSendEntered.resolve();
            return new Promise((resolve) => {
              resolveLateAck = resolve;
            });
          },
        };

        const h = await createApprovalExecutionHarness({
          world: hangPostSendWorld as unknown as MockWorldAdapter,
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
        await postSendEntered.promise;
        // Simultaneous per-call timeout & execution deadline (advance 120s at once!)
        await h.scheduler.advanceAndFlush(h.clock, 120_000);

        const execRes = await execPromise;
        expect(execRes.ok).toBe(true);
        if (execRes.ok) {
          const sum = execRes.value as ExecutionSummary;
          expect(sum.status).toBe("PARTIAL");
          expect(sum.unknown).toEqual([sentOpId]);
          expect(sum.notIssued.length).toBe(0);
        }

        // World is durably quarantined!
        const q = await h.getJournal().listQuarantined("mc:house-world");
        expect(q.ok && q.value.map((x) => x.operationId)).toEqual([sentOpId]);

        const evCountBeforeLateAck = (await h.getJournal().read(taskId)).ok
          ? ((await h.getJournal().read(taskId)) as { ok: true; value: readonly unknown[] }).value
              .length
          : 0;

        // Late ok(APPLIED) arrives after timeout -> MUST be ignored (no duplicate WRITE_RESULT, quarantine intact!)
        resolveLateAck?.(ok({ operationId: sentOpId, outcome: "APPLIED" }));
        await new Promise((r) => setTimeout(r, 10));

        const evAfter = await h.getJournal().read(taskId);
        expect(evAfter.ok && evAfter.value.length).toBe(evCountBeforeLateAck);
        const qAfter = await h.getJournal().listQuarantined("mc:house-world");
        expect(qAfter.ok && qAfter.value.map((x) => x.operationId)).toEqual([sentOpId]);
        expect(unhandled.length).toBe(0);
        expect(h.scheduler.getPendingCount()).toBe(0);
        await h.service.shutdown();
      }
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("NFR-02/Section 7: provides independent 30s/10s strictly read-only ReconciliationBudgetContext (isolated from exhausted 120s execution budget, wall-clock rollback immune, handles unresponsive read adapters)", async () => {
    const clock = createControllableClock("2026-12-20T10:00:00.000Z", 1_000_000);
    const scheduler = createVirtualTimerScheduler(clock);
    const h = await createApprovalExecutionHarness({
      clock,
      enableSequentialExecution: true,
    });

    // Exhaust an execution budget completely first
    const execPolicy = createSmallHousePolicy({ worldId: "mc:house-world" });
    const execBudget = createExecutionBudgetContext({
      taskId: "task-rec-1",
      executionId: "exec-rec-1",
      startedAtUtc: clock.nowIso(),
      policy: execPolicy,
      clock,
    });
    clock.advanceBothMs(125_000);
    expect(execBudget.isExhausted()).toBe(true);

    // Reconciliation budget starts fresh (30s total / 10s per call) completely isolated from execution budget!
    const recRes = h.service.createReconciliationBudget("mc:house-world", "task-rec-1", "TIMEOUT");
    expect(recRes.ok).toBe(true);
    if (!recRes.ok) return;
    const rec = recRes.value;

    expect(rec.kind).toBe("RECONCILIATION");
    expect(rec.mode).toBe("READ_ONLY_RECONCILIATION");
    expect(rec.allowWorldWrites).toBe(false);
    expect(rec.maxTotalMs).toBe(NFR02_RECONCILIATION_MAX_TOTAL_MS);
    expect(rec.maxCallMs).toBe(NFR02_RECONCILIATION_MAX_CALL_MS);
    expect(rec.remainingMs()).toBe(30_000);
    expect(rec.nextCallTimeoutMs()).toBe(10_000);

    // Read call succeeds within budget
    const okRead = await rec.runReadCall(async () => ok({ verifiedCells: 100 }), {
      scheduler,
      label: "verify-cells",
    });
    expect(okRead.ok && okRead.value.verifiedCells).toBe(100);

    // Advance 25,000ms -> remaining 5,000ms (< 10,000ms maxCallMs) -> nextCallTimeoutMs === 5,000ms
    clock.advanceBothMs(25_000);
    expect(rec.remainingMs()).toBe(5_000);
    expect(rec.nextCallTimeoutMs()).toBe(5_000);

    // Wall-clock rollback does NOT extend reconciliation budget!
    clock.shiftWallClockMs(-120_000);
    expect(rec.remainingMs()).toBe(5_000);

    // Unresponsive read adapter ignoring AbortSignal times out cleanly at 5,000ms!
    const hangReadStarted = createDeferred();
    const hangReadPromise = rec.runReadCall(
      async () => {
        hangReadStarted.resolve();
        return new Promise<never>(() => {
          // Never resolves
        });
      },
      { scheduler, label: "unresponsive-read" },
    );
    await hangReadStarted.promise;
    await scheduler.advanceAndFlush(clock, 5_000);

    const hangRes = await hangReadPromise;
    expect(hangRes.ok).toBe(false);
    if (!hangRes.ok) expect(hangRes.error.code).toBe("TIMEOUT");
    expect(rec.isExhausted()).toBe(true);
    expect(rec.remainingMs()).toBe(0);
    expect(rec.nextCallTimeoutMs()).toBe(0);

    // Once exhausted, further read calls immediately fail with TIMEOUT (0 adapter invocations!)
    let invokedAfterExpiry = 0;
    const blockedRead = await rec.runReadCall(
      async () => {
        invokedAfterExpiry += 1;
        return ok(true);
      },
      { scheduler, label: "post-expiry-read" },
    );
    expect(blockedRead.ok).toBe(false);
    if (!blockedRead.ok) expect(blockedRead.error.code).toBe("TIMEOUT");
    expect(invokedAfterExpiry).toBe(0);

    // Ceiling clamp check: requesting > 30s or > 10s clamps strictly to NFR-02 ceilings!
    const clamped = createReconciliationBudgetContext({
      taskId: "task-rec-2",
      worldId: "mc:house-world",
      reason: "RESTART_RECOVERY",
      clock,
      maxTotalMs: 999_999,
      maxCallMs: 999_999,
    });
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.value.maxTotalMs).toBe(30_000);
      expect(clamped.value.maxCallMs).toBe(10_000);
    }

    expect(scheduler.getPendingCount()).toBe(0);
    expect(h.world.control.getIssuedCount()).toBe(0);
    // Keep TaskView import check clean
    const _typeCheck: TaskView | undefined = undefined;
    expect(_typeCheck).toBeUndefined();

    await h.service.shutdown();
  });
});
