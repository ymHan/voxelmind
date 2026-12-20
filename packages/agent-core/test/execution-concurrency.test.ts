import { APPROVAL_WAIT_TIMEOUT_MS } from "@voxelmind/shared";
import { createDeferred } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 06 concurrent execute (2/10/50), response loss, and approve/execute/cancel/expire races", () => {
  it.each([2, 10, 50])(
    "serializes %i concurrent execute() calls into exact 1 startExecution commit, 1 executionId, 1 approval consumption, 1 REVALIDATING read, and 0 writes",
    async (concurrency) => {
      const h = await createApprovalExecutionHarness();
      const { taskId, preview } = await h.prepareSmallHouse();
      const issued = await h.approvePreview(preview);
      expect(issued.result.ok).toBe(true);
      if (!issued.result.ok) return;
      const approvalId = issued.result.value.approvalId;

      const readsBefore = h.world.control.getReadCount();
      const results = await Promise.all(
        Array.from({ length: concurrency }, () =>
          h.service.execute(taskId, approvalId, new AbortController().signal),
        ),
      );

      const executionIds = new Set<string>();
      for (const r of results) {
        expect(r.ok).toBe(true);
        if (r.ok) {
          const eid = "executionId" in r.value ? r.value.executionId : undefined;
          expect(eid).toBeDefined();
          if (eid !== undefined) {
            executionIds.add(eid);
          }
        }
      }

      // Strict AT-09 & Section 11 invariants
      expect(executionIds.size).toBe(1);
      expect(h.world.control.getReadCount()).toBe(readsBefore + 1); // Exact 1 REVALIDATING runner!
      expect(h.world.control.getIssuedCount()).toBe(0);

      const mem = h.getJournal();
      expect(mem.control.isApprovalConsumed(taskId, approvalId)).toBe(true);
      const eventsRes = await mem.read(taskId);
      expect(eventsRes.ok).toBe(true);
      if (eventsRes.ok) {
        expect(eventsRes.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
        expect(eventsRes.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(0);
      }

      expect(h.service.getActiveExecutionCount()).toBe(0);
      expect(h.service.getActiveApprovalTimerCount()).toBe(0);
      await h.service.shutdown();
    },
  );

  it("handles startExecution post-commit response loss without fabricating a new executionId, and recovers original executionId on idempotent retry", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;
    const approvalId = issued.result.value.approvalId;

    const mem = h.getJournal();
    mem.control.injectNextStartExecutionFailure("FAIL_AFTER_COMMIT_LOST_RESPONSE");

    const lostRes = await h.service.execute(taskId, approvalId, new AbortController().signal);
    expect(lostRes.ok).toBe(false);
    if (!lostRes.ok) {
      expect(lostRes.error.code).toBe("JOURNAL_ERROR");
    }

    // Durable journal has exact 1 EXECUTION_STARTED event; retry returns original executionId
    const evsAfterLost = await mem.read(taskId);
    expect(evsAfterLost.ok).toBe(true);
    if (!evsAfterLost.ok) return;
    const startedEvs = evsAfterLost.value.filter((e) => e.kind === "EXECUTION_STARTED");
    expect(startedEvs).toHaveLength(1);
    const firstStarted = startedEvs[0];
    expect(firstStarted).toBeDefined();
    if (firstStarted === undefined) return;
    const committedExecId = firstStarted.payload.executionId;

    const retryRes = await h.service.execute(taskId, approvalId, new AbortController().signal);
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok && "phase" in retryRes.value) {
      expect(retryRes.value.executionId).toBe(committedExecId);
      expect(retryRes.value.phase).toBe("REVALIDATING");
    }

    // Still exact 1 EXECUTION_STARTED event and 0 writes
    const evsAfterRetry = await mem.read(taskId);
    expect(
      evsAfterRetry.ok && evsAfterRetry.value.filter((e) => e.kind === "EXECUTION_STARTED").length,
    ).toBe(1);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("Race ① & ②: approval-vs-cancel and execute-vs-cancel resolve deterministically via revision without reverting consumed approvals", async () => {
    // Race ①-a: Cancel commits before approval append -> approval forbidden
    const h1 = await createApprovalExecutionHarness();
    const t1 = await h1.prepareSmallHouse();
    const approveGate = createDeferred();
    const approveEntered = createDeferred();
    h1.journalHooks.beforeAppendApprovalGate = approveGate;
    h1.journalHooks.onBeforeAppendApproval = () => approveEntered.resolve();

    const approvePromise = h1.approvePreview(t1.preview);
    await approveEntered.promise;
    const cancel1 = await h1.service.cancel(t1.taskId);
    expect(cancel1.ok && cancel1.value.accepted).toBe(true);
    approveGate.resolve();

    const approveRes1 = await approvePromise;
    expect(approveRes1.result.ok).toBe(false);
    if (!approveRes1.result.ok) {
      expect(approveRes1.result.error.code).toBe("CANCELLED");
    }
    const ev1 = await h1.getJournal().read(t1.taskId);
    expect(ev1.ok && ev1.value.filter((e) => e.kind === "APPROVAL").length).toBe(0);
    await h1.service.shutdown();

    // Race ①-b: Approval commits first -> cancel still succeeds -> approval unusable afterward
    const h2 = await createApprovalExecutionHarness();
    const t2 = await h2.prepareSmallHouse();
    const issued2 = await h2.approvePreview(t2.preview);
    expect(issued2.result.ok).toBe(true);
    if (!issued2.result.ok) return;
    const cancel2 = await h2.service.cancel(t2.taskId);
    expect(cancel2.ok && cancel2.value.accepted).toBe(true);
    const execAfterCancel = await h2.service.execute(
      t2.taskId,
      issued2.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execAfterCancel.ok).toBe(false);
    if (!execAfterCancel.ok) expect(execAfterCancel.error.code).toBe("CANCELLED");
    await h2.service.shutdown();

    // Race ②-a: Cancel commits while execute is queued before startExecution -> 0 starts, approval unconsumed
    const h3 = await createApprovalExecutionHarness();
    const t3 = await h3.prepareSmallHouse();
    const issued3 = await h3.approvePreview(t3.preview);
    expect(issued3.result.ok).toBe(true);
    if (!issued3.result.ok) return;

    const startGate = createDeferred();
    const startEntered3 = createDeferred();
    h3.journalHooks.beforeStartExecutionGate = startGate;
    h3.journalHooks.onBeforeStartExecution = () => startEntered3.resolve();
    const execP3 = h3.service.execute(
      t3.taskId,
      issued3.result.value.approvalId,
      new AbortController().signal,
    );
    await startEntered3.promise;
    const cancel3 = await h3.service.cancel(t3.taskId);
    expect(cancel3.ok && cancel3.value.accepted).toBe(true);
    startGate.resolve();

    const execR3 = await execP3;
    expect(execR3.ok).toBe(false);
    if (!execR3.ok) expect(execR3.error.code).toBe("CANCELLED");
    expect(
      h3.getJournal().control.isApprovalConsumed(t3.taskId, issued3.result.value.approvalId),
    ).toBe(false);
    await h3.service.shutdown();

    // Race ②-b: startExecution commits first -> cancel during REVALIDATING read -> approval STAYS consumed & task moves to CANCELLED
    const h4 = await createApprovalExecutionHarness();
    const t4 = await h4.prepareSmallHouse();
    const issued4 = await h4.approvePreview(t4.preview);
    expect(issued4.result.ok).toBe(true);
    if (!issued4.result.ok) return;

    const readGate = createDeferred();
    const readEntered4 = createDeferred();
    h4.setOnBeforeWorldRead(() => readEntered4.resolve());
    h4.world.control.setReadGate("mc:house-world", readGate);
    const execP4 = h4.service.execute(
      t4.taskId,
      issued4.result.value.approvalId,
      new AbortController().signal,
    );
    await readEntered4.promise;

    // startExecution has committed! Now cancel while REVALIDATING read is awaiting.
    const cancel4 = await h4.service.cancel(t4.taskId);
    expect(cancel4.ok && cancel4.value.accepted).toBe(true);
    readGate.resolve();

    const execR4 = await execP4;
    expect(execR4.ok).toBe(false);
    if (!execR4.ok) expect(execR4.error.code).toBe("CANCELLED");

    const mem4 = h4.getJournal();
    // Consumed approval MUST NOT be reverted!
    expect(mem4.control.isApprovalConsumed(t4.taskId, issued4.result.value.approvalId)).toBe(true);
    expect(mem4.control.getTaskPhase(t4.taskId)).toBe("CANCELLED");
    expect(h4.world.control.getIssuedCount()).toBe(0);
    await h4.service.shutdown();
  });

  it("Race ③, ④ & ⑤: expiration-vs-execute, pre-commit signal abort vs post-commit client disconnect", async () => {
    // Race ⑤-a: Client signal aborted BEFORE startExecution -> CANCELLED, 0 starts, approval unconsumed
    const h1 = await createApprovalExecutionHarness();
    const t1 = await h1.prepareSmallHouse();
    const issued1 = await h1.approvePreview(t1.preview);
    expect(issued1.result.ok).toBe(true);
    if (!issued1.result.ok) return;

    const preAbort = new AbortController();
    preAbort.abort();
    const abortedExec = await h1.service.execute(
      t1.taskId,
      issued1.result.value.approvalId,
      preAbort.signal,
    );
    expect(abortedExec.ok).toBe(false);
    if (!abortedExec.ok) expect(abortedExec.error.code).toBe("CANCELLED");
    expect(
      h1.getJournal().control.isApprovalConsumed(t1.taskId, issued1.result.value.approvalId),
    ).toBe(false);
    expect(h1.getJournal().control.getTaskPhase(t1.taskId)).toBe("AWAITING_APPROVAL");

    // Race ⑤-b: Client signal disconnects AFTER startExecution commits -> approval stays consumed & REVALIDATING completes cleanly!
    const readGate = createDeferred();
    const readEntered1 = createDeferred();
    h1.setOnBeforeWorldRead(() => readEntered1.resolve());
    h1.world.control.setReadGate("mc:house-world", readGate);
    const disconnectAc = new AbortController();
    const execPromise = h1.service.execute(
      t1.taskId,
      issued1.result.value.approvalId,
      disconnectAc.signal,
    );
    await readEntered1.promise;

    // Simulate client connection drop AFTER startExecution committed (NOT an explicit cancel!)
    disconnectAc.abort();
    readGate.resolve();

    const postDisconnectRes = await execPromise;
    expect(postDisconnectRes.ok).toBe(true);
    if (postDisconnectRes.ok && "phase" in postDisconnectRes.value) {
      expect(postDisconnectRes.value.phase).toBe("REVALIDATING");
    }
    expect(
      h1.getJournal().control.isApprovalConsumed(t1.taskId, issued1.result.value.approvalId),
    ).toBe(true);

    // Race ③: Expiration wins before queued startExecution -> 0 starts
    const h2 = await createApprovalExecutionHarness();
    const t2 = await h2.prepareSmallHouse();
    const issued2 = await h2.approvePreview(t2.preview);
    expect(issued2.result.ok).toBe(true);
    if (!issued2.result.ok) return;

    const startGate2 = createDeferred();
    const startEntered2 = createDeferred();
    h2.journalHooks.beforeStartExecutionGate = startGate2;
    h2.journalHooks.onBeforeStartExecution = () => startEntered2.resolve();
    const execP2 = h2.service.execute(
      t2.taskId,
      issued2.result.value.approvalId,
      new AbortController().signal,
    );
    await startEntered2.promise;

    await h2.scheduler.advanceAndFlush(h2.clock, APPROVAL_WAIT_TIMEOUT_MS);
    startGate2.resolve();

    const execR2 = await execP2;
    expect(execR2.ok).toBe(false);
    if (!execR2.ok) expect(execR2.error.code).toBe("APPROVAL_EXPIRED");
    expect(h2.getJournal().control.getTaskPhase(t2.taskId)).toBe("EXPIRED");
    expect(
      h2.getJournal().control.isApprovalConsumed(t2.taskId, issued2.result.value.approvalId),
    ).toBe(false);

    await h1.service.shutdown();
    await h2.service.shutdown();
  });
});
