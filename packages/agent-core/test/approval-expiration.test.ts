import { APPROVAL_WAIT_TIMEOUT_MS } from "@voxelmind/shared";
import { createDeferred, createSmallHouseRegion } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 06 approval waiting & expiration boundary policy", () => {
  it("enforces exact 0 / 1 / 299,998 / 299,999 / 300,000 / 300,001 ms boundaries for unapproved (APPROVAL_TIMEOUT) and approved (APPROVAL_EXPIRED) tasks", async () => {
    const boundaryPoints = [0, 1, 299_998, 299_999, 300_000, 300_001] as const;

    // 1. Unapproved waiting window boundaries -> APPROVAL_TIMEOUT at >= 300,000ms
    for (const elapsedMs of boundaryPoints) {
      const h = await createApprovalExecutionHarness();
      const { taskId, preview } = await h.prepareSmallHouse();
      expect(h.service.getActiveApprovalTimerCount()).toBe(1);

      await h.scheduler.advanceAndFlush(h.clock, elapsedMs);
      const view = await h.service.get(taskId);
      expect(view.ok).toBe(true);
      if (!view.ok) return;

      if (elapsedMs < APPROVAL_WAIT_TIMEOUT_MS) {
        expect(view.value.phase).toBe("AWAITING_APPROVAL");
        const approveRes = await h.approvePreview(preview);
        expect(approveRes.result.ok).toBe(true);
        if (approveRes.result.ok) {
          // Never extends past original 10:05:00 waiting deadline
          expect(approveRes.result.value.approval.expiresAt).toBe("2026-12-20T10:05:00.000Z");
        }
      } else {
        expect(view.value.phase).toBe("EXPIRED");
        expect(view.value.latestError?.code).toBe("APPROVAL_TIMEOUT");
        expect(h.service.getActiveApprovalTimerCount()).toBe(0);

        const lateApprove = await h.approvePreview(preview);
        expect(lateApprove.result.ok).toBe(false);
        if (!lateApprove.result.ok) {
          expect(lateApprove.result.error.code).toBe("APPROVAL_TIMEOUT");
        }
      }

      expect(h.world.control.getIssuedCount()).toBe(0);
      await h.service.shutdown();
      expect(h.scheduler.getPendingCount()).toBe(0);
    }

    // 2. Approved task boundaries (approved at t=10,000ms) -> APPROVAL_EXPIRED at >= 300,000ms total
    for (const totalElapsedMs of boundaryPoints) {
      const h = await createApprovalExecutionHarness();
      const { taskId, preview } = await h.prepareSmallHouse();

      const approveAtMs = Math.min(totalElapsedMs, 10_000);
      if (approveAtMs > 0) {
        await h.scheduler.advanceAndFlush(h.clock, approveAtMs);
      }
      const issued = await h.approvePreview(preview);
      expect(issued.result.ok).toBe(true);
      if (!issued.result.ok) return;
      const approvalId = issued.result.value.approvalId;
      expect(issued.result.value.approval.expiresAt).toBe("2026-12-20T10:05:00.000Z");

      const remainingAdvance = totalElapsedMs - approveAtMs;
      if (remainingAdvance > 0) {
        await h.scheduler.advanceAndFlush(h.clock, remainingAdvance);
      }

      const execRes = await h.service.execute(taskId, approvalId, new AbortController().signal);
      if (totalElapsedMs < APPROVAL_WAIT_TIMEOUT_MS) {
        expect(execRes.ok).toBe(true);
        if (execRes.ok && "phase" in execRes.value) {
          expect(execRes.value.phase).toBe("REVALIDATING");
          expect(execRes.value.executionId).toBeDefined();
        }
        // Timer cancelled immediately upon startExecution commit
        expect(h.service.getActiveApprovalTimerCount()).toBe(0);
      } else {
        expect(execRes.ok).toBe(false);
        if (!execRes.ok) {
          expect(execRes.error.code).toBe("APPROVAL_EXPIRED");
        }
        const expiredView = await h.service.get(taskId);
        expect(expiredView.ok).toBe(true);
        if (expiredView.ok) {
          expect(expiredView.value.phase).toBe("EXPIRED");
          expect(expiredView.value.latestError?.code).toBe("APPROVAL_EXPIRED");
        }
      }

      expect(h.world.control.getIssuedCount()).toBe(0);
      await h.service.shutdown();
      expect(h.scheduler.getPendingCount()).toBe(0);
    }
  });

  it("caps expiresAt at original waiting deadline for late approvals (10:00:10 & 10:04:30 -> 10:05:00) and defeats system wall-clock rollback", async () => {
    // 1. Late approval at 10:04:30 (270,000ms) -> expiresAt = 10:05:00 (only 30,000ms remaining)
    const h1 = await createApprovalExecutionHarness();
    const { taskId: t1, preview: p1 } = await h1.prepareSmallHouse();
    await h1.scheduler.advanceAndFlush(h1.clock, 270_000);
    const lateIssue = await h1.approvePreview(p1);
    expect(lateIssue.result.ok).toBe(true);
    if (!lateIssue.result.ok) return;
    expect(lateIssue.result.value.approval.expiresAt).toBe("2026-12-20T10:05:00.000Z");

    // 30,000ms later (total 300,000ms) -> EXPIRED (APPROVAL_EXPIRED)
    await h1.scheduler.advanceAndFlush(h1.clock, 30_000);
    const execLate = await h1.service.execute(
      t1,
      lateIssue.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execLate.ok).toBe(false);
    if (!execLate.ok) expect(execLate.error.code).toBe("APPROVAL_EXPIRED");
    await h1.service.shutdown();

    // 2. System wall-clock rollback by -10 minutes CANNOT extend waiting or approval expiration!
    const h2 = await createApprovalExecutionHarness();
    const { taskId: t2, preview: p2 } = await h2.prepareSmallHouse();
    // Advance 200,000ms on both, then roll wall clock BACK 10 minutes!
    h2.clock.advanceBothMs(200_000);
    h2.clock.shiftWallClockMs(-600_000);
    // Issue approval while wall clock is rolled back: expiresAt must still be <= nowWall + 100,000ms remaining!
    const rollbackIssued = await h2.approvePreview(p2);
    expect(rollbackIssued.result.ok).toBe(true);
    if (!rollbackIssued.result.ok) return;
    const expectedRemainingCap = h2.clock.nowWallMs() + 100_000;
    expect(Date.parse(rollbackIssued.result.value.approval.expiresAt)).toBeLessThanOrEqual(
      expectedRemainingCap,
    );

    // Advance monotonic clock by 100,000ms (total monotonic elapsed = 300,000ms) while wall clock stays rolled back!
    h2.clock.advanceMonoOnlyMs(100_000);
    const execAfterMonoExpire = await h2.service.execute(
      t2,
      rollbackIssued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execAfterMonoExpire.ok).toBe(false);
    if (!execAfterMonoExpire.ok) {
      expect(execAfterMonoExpire.error.code).toBe("APPROVAL_EXPIRED");
    }
    const v2 = await h2.service.get(t2);
    expect(v2.ok && v2.value.phase).toBe("EXPIRED");
    await h2.service.shutdown();
  });

  it("blocks approval issued 1ms before deadline if deadline arrives during persistence, blocks execute crossing deadline in queue, and prevents timer from reverting committed execution", async () => {
    // Case A: Approve requested at 299,999ms; deadline arrives while queued before journal.append(APPROVAL)
    const hA = await createApprovalExecutionHarness();
    const { taskId: tA, preview: pA } = await hA.prepareSmallHouse();
    hA.clock.advanceBothMs(299_999);
    const appendGate = createDeferred();
    const appendEntered = createDeferred();
    hA.journalHooks.beforeAppendApprovalGate = appendGate;
    hA.journalHooks.onBeforeAppendApproval = () => appendEntered.resolve();

    const approvePromise = hA.approvePreview(pA);
    await appendEntered.promise;
    // Clock crosses 300,000ms while approval save is pending!
    hA.clock.advanceBothMs(1);
    appendGate.resolve();

    const approveOutcome = await approvePromise;
    expect(approveOutcome.result.ok).toBe(false);
    if (!approveOutcome.result.ok) {
      expect(approveOutcome.result.error.code).toBe("APPROVAL_EXPIRED");
    }
    const viewA = await hA.service.get(tA);
    expect(viewA.ok && viewA.value.phase).toBe("EXPIRED");
    await hA.service.shutdown();

    // Case B: Execute requested at 299,999ms; deadline arrives before startExecution final check!
    const hB = await createApprovalExecutionHarness();
    const { taskId: tB, preview: pB } = await hB.prepareSmallHouse();
    const issuedB = await hB.approvePreview(pB);
    expect(issuedB.result.ok).toBe(true);
    if (!issuedB.result.ok) return;

    hB.clock.advanceBothMs(299_999);
    const startGate = createDeferred();
    const startEntered = createDeferred();
    hB.journalHooks.beforeStartExecutionGate = startGate;
    hB.journalHooks.onBeforeStartExecution = () => startEntered.resolve();

    const execPromise = hB.service.execute(
      tB,
      issuedB.result.value.approvalId,
      new AbortController().signal,
    );
    await startEntered.promise;
    // Cross 300,000ms before startExecution executes inside coordinator!
    hB.clock.advanceBothMs(1);
    startGate.resolve();

    const execOutcome = await execPromise;
    expect(execOutcome.ok).toBe(false);
    if (!execOutcome.ok) {
      expect(execOutcome.error.code).toBe("APPROVAL_EXPIRED");
    }
    const journalEventsB = await hB.getJournal().read(tB);
    expect(
      journalEventsB.ok &&
        journalEventsB.value.filter((e) => e.kind === "EXECUTION_STARTED").length,
    ).toBe(0);
    expect(hB.getJournal().control.isApprovalConsumed(tB, issuedB.result.value.approvalId)).toBe(
      false,
    );
    await hB.service.shutdown();

    // Case C: Execute commits at 299,999ms -> approval timer cancelled & later clock advance NEVER reverts REVALIDATING!
    const hC = await createApprovalExecutionHarness();
    const { taskId: tC, preview: pC } = await hC.prepareSmallHouse();
    const issuedC = await hC.approvePreview(pC);
    expect(issuedC.result.ok).toBe(true);
    if (!issuedC.result.ok) return;

    hC.clock.advanceBothMs(299_999);
    const execC = await hC.service.execute(
      tC,
      issuedC.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execC.ok).toBe(true);
    expect(hC.service.getActiveApprovalTimerCount()).toBe(0);

    // Advance past 300,000ms and flush any timers -> execution remains REVALIDATING!
    await hC.scheduler.advanceAndFlush(hC.clock, 10_000);
    const viewC = await hC.service.get(tC);
    expect(viewC.ok).toBe(true);
    if (viewC.ok) {
      expect(viewC.value.phase).toBe("REVALIDATING");
      expect(viewC.value.executionId).toBeDefined();
    }
    await hC.service.shutdown();
  });

  it("releases task work lock on expiration (allowing new prepare) while keeping OS lock held and world quarantine intact", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId } = await h.prepareSmallHouse({ requestId: "req-exp-lock-1" });

    // Before expiration, a new prepare on same world gets BUSY
    const busyRes = await h.service.prepare(
      {
        goal: "두 번째 집",
        worldId: "mc:house-world",
        region: createSmallHouseRegion(),
      },
      "req-exp-lock-2",
      new AbortController().signal,
    );
    expect(busyRes.ok).toBe(false);
    if (!busyRes.ok) expect(busyRes.error.code).toBe("BUSY");

    // Advance 300,000ms -> task expires and releases task work lock!
    await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS);
    const expiredView = await h.service.get(taskId);
    expect(expiredView.ok && expiredView.value.phase).toBe("EXPIRED");
    expect(h.service.verifyAllWorldLocksHeld().ok).toBe(true);

    // New prepare succeeds now!
    const nextRes = await h.service.prepare(
      {
        goal: "만료 후 새 집",
        worldId: "mc:house-world",
        region: createSmallHouseRegion(),
      },
      "req-exp-lock-3",
      new AbortController().signal,
    );
    expect(nextRes.ok).toBe(true);
    if (nextRes.ok) {
      await h.service.waitForPreparationIdle(nextRes.value.taskId);
    }

    // Service shutdown cleans up every active approval timer
    expect(h.service.getActiveApprovalTimerCount()).toBe(1);
    await h.service.shutdown();
    expect(h.service.getActiveApprovalTimerCount()).toBe(0);
    expect(h.scheduler.getPendingCount()).toBe(0);
  });
});
