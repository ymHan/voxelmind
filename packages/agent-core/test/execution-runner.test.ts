import {
  ExecutionRunner,
  WorldRegistry,
  createExecutionRuntimeContext,
  mintExecutionOwnershipGrant,
  type ExecutionOwnershipGrant,
} from "@voxelmind/agent-core";
import { errFrom, ok, type JournalAppend, type TaskView } from "@voxelmind/shared";
import { MOCK_AIR_BLOCK, createDeferred, createSmallHouseDesign } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 07 ExecutionRunner single-ownership, EXECUTING gate, concurrency, and TaskView progress", () => {
  it("enforces single-use non-serializable ExecutionOwnershipGrant (rejects forged grants, getValidatedExecutionHandoff() reuse, and duplicate consumption with FORBIDDEN & 0 writes)", async () => {
    // Prepare a real validated handoff in M2 06 mode (enableSequentialExecution: false)
    const h = await createApprovalExecutionHarness({ enableSequentialExecution: false });
    const { taskId, preview } = await h.prepareSmallHouse();
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    const handoff = h.service.getValidatedExecutionHandoff(taskId);
    expect(handoff).toBeDefined();
    if (!handoff) return;

    const regRes = WorldRegistry.create([{ canonicalWorldId: "mc:house-world" }]);
    if (!regRes.ok) throw new Error(regRes.error.message);

    const standaloneRunner = new ExecutionRunner({
      registry: regRes.value,
      clock: h.clock,
      scheduler: h.scheduler,
      getActiveExecutionId: () => handoff.executionId,
      isShuttingDown: () => false,
      getWorldPort: () => ok(h.world),
      getPolicy: (w) => {
        const p = h.policies.get(w);
        return p ? ok(p) : errFrom("FORBIDDEN", "missing policy");
      },
      inspectWorldGate: async () =>
        ok({ status: "BUSY", unresolvedOperationIds: [], closureEvidence: [] }),
    });

    const mem = h.getJournal();
    const managedJournal = {
      ...mem,
      open: async () =>
        ok({
          status: "READY" as const,
          canonicalWorldId: "mc:house-world",
          worldKey: "k",
          commitSeq: 1,
        }),
      close: async () => ok(true as const),
      getHealth: () => ({
        status: "READY" as const,
        canonicalWorldId: "mc:house-world",
        worldKey: "k",
        commitSeq: 1,
      }),
      register: mem.register.bind(mem),
      append: mem.append.bind(mem),
      startExecution: mem.startExecution.bind(mem),
      read: mem.read.bind(mem),
      listUnfinished: mem.listUnfinished.bind(mem),
      listQuarantined: mem.listQuarantined.bind(mem),
      getCommitSeq: mem.getCommitSeq.bind(mem),
      recordClosureVerified: mem.recordClosureVerified.bind(mem),
      releaseQuarantine: mem.releaseQuarantine.bind(mem),
    };

    const runtimeContext = createExecutionRuntimeContext({
      taskId: handoff.taskId,
      executionId: handoff.executionId,
      principalId: handoff.principalId,
      canonicalWorldId: handoff.canonicalWorldId,
      approvalId: approved.result.value.approvalId,
      abortController: new AbortController(),
      budget: handoff.budget,
    });

    // 1. Forged plain-object grant using data from getValidatedExecutionHandoff() -> FORBIDDEN, 0 writes!
    const forgedGrant: ExecutionOwnershipGrant = {
      grantId: "egrant_forged_plain",
      taskId: handoff.taskId,
      executionId: handoff.executionId,
      principalId: handoff.principalId,
      canonicalWorldId: handoff.canonicalWorldId,
      approvalId: approved.result.value.approvalId,
      planHash: handoff.plan.hash,
      getState: () => "ISSUED",
    };

    const forgedRes = await standaloneRunner.runFromValidatedHandoff({
      handoff,
      grant: forgedGrant,
      runtimeContext,
      journal: managedJournal,
      verifyLockHeld: () => ok(true),
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.error.code).toBe("FORBIDDEN");
    expect(h.world.control.getIssuedCount()).toBe(0);

    // 2. Authentic single-use grant succeeds once, then reusing it fails with FORBIDDEN & 0 extra writes!
    const authenticGrant = mintExecutionOwnershipGrant({
      taskId: handoff.taskId,
      executionId: handoff.executionId,
      principalId: handoff.principalId,
      canonicalWorldId: handoff.canonicalWorldId,
      approvalId: approved.result.value.approvalId,
      planHash: handoff.plan.hash,
    });
    const firstRun = await standaloneRunner.runFromValidatedHandoff({
      handoff,
      grant: authenticGrant,
      runtimeContext,
      journal: managedJournal,
      verifyLockHeld: () => ok(true),
    });
    expect(firstRun.ok).toBe(true);
    expect(h.world.control.getIssuedCount()).toBe(80);
    expect(authenticGrant.getState()).toBe("CONSUMED");

    const secondRun = await standaloneRunner.runFromValidatedHandoff({
      handoff,
      grant: authenticGrant,
      runtimeContext,
      journal: managedJournal,
      verifyLockHeld: () => ok(true),
    });
    expect(secondRun.ok).toBe(false);
    if (!secondRun.ok) expect(secondRun.error.code).toBe("FORBIDDEN");
    expect(h.world.control.getIssuedCount()).toBe(80);

    await h.service.shutdown();
  });

  it("issues 0 writes when REVALIDATING -> EXECUTING durable commit fails", async () => {
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      journalHooks: {
        onBeforeAppend: async (_taskId, _rev, event: JournalAppend) => {
          if (
            event.kind === "TASK" &&
            event.payload.eventType === "PHASE_CHANGED" &&
            event.payload.toPhase === "EXECUTING"
          ) {
            return errFrom("JOURNAL_ERROR", "Simulated EIO on REVALIDATING->EXECUTING commit");
          }
          return undefined;
        },
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(false);
    if (!execRes.ok) expect(execRes.error.code).toBe("JOURNAL_ERROR");
    expect(h.world.control.getIssuedCount()).toBe(0);
    expect(h.service.getActiveExecutionCount()).toBe(0);
    await h.service.shutdown();
  });

  it("handles 10 concurrent execute() calls with exactly 1 runner, 1 executionId, 80 total writes, and EVALUATING phase (never COMPLETED)", async () => {
    const h = await createApprovalExecutionHarness({ enableSequentialExecution: true });
    const { taskId, preview } = await h.prepareSmallHouse();
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;

    const approvalId = approved.result.value.approvalId;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        h.service.execute(taskId, approvalId, new AbortController().signal),
      ),
    );

    const executionIds = new Set<string>();
    for (const r of results) {
      expect(r.ok).toBe(true);
      if (r.ok && "executionId" in r.value && r.value.executionId !== undefined) {
        executionIds.add(r.value.executionId);
      }
    }
    expect(executionIds.size).toBe(1);

    const view = await h.service.get(taskId);
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.value.phase).toBe("EVALUATING");
      expect(view.value.progress.planned).toBe(80);
      expect(view.value.progress.confirmedApplied).toBe(80);
      expect(view.value.progress.unknown).toBe(0);
    }

    const evs = await h.getJournal().read(taskId);
    expect(evs.ok && evs.value.filter((e) => e.kind === "EXECUTION_STARTED").length).toBe(1);
    expect(evs.ok && evs.value.filter((e) => e.kind === "WRITE_INTENT").length).toBe(80);
    expect(evs.ok && evs.value.filter((e) => e.kind === "WRITE_RESULT").length).toBe(80);
    expect(h.world.control.getIssuedCount()).toBe(80);

    // Repeating execute() after EVALUATING does NOT re-launch runner or place any additional blocks!
    const repeatRes = await h.service.execute(taskId, approvalId, new AbortController().signal);
    expect(repeatRes.ok).toBe(true);
    if (repeatRes.ok) {
      expect((repeatRes.value as TaskView).phase).toBe("EVALUATING");
    }
    expect(h.world.control.getIssuedCount()).toBe(80);
    expect(h.service.getActiveExecutionCount()).toBe(0);

    await h.service.shutdown();
  });

  it("reports accurate durable TaskView progress at 0 (in-flight uncommitted op 0), 1, 40, 79, and 80 applied without blocking concurrent get()", async () => {
    const checkpoints = new Map<
      number,
      { entered: ReturnType<typeof createDeferred>; gate: ReturnType<typeof createDeferred> }
    >();
    for (const idx of [0, 1, 40, 79]) {
      checkpoints.set(idx, { entered: createDeferred(), gate: createDeferred() });
    }

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onExecutionTrace: (e) => {
        if (e.kind === "APPLY_START") {
          checkpoints.get(e.operationIndex)?.entered.resolve();
        }
      },
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const viewBefore = await h.service.get(taskId);
    if (!viewBefore.ok || !viewBefore.value.plan) throw new Error("plan missing");

    for (const [idx, cp] of checkpoints.entries()) {
      const op = viewBefore.value.plan.operations[idx];
      if (!op) throw new Error(`missing op ${idx}`);
      h.world.control.injectWriteFault("mc:house-world", op.operationId, {
        kind: "PREPARE_GATE",
        gate: cp.gate,
      });
    }

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execPromise = h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );

    // Check progress at op 0 (before first placement completes): WRITE_INTENT(0) durable, NOT yet applied!
    for (const idx of [0, 1, 40, 79]) {
      const cp = checkpoints.get(idx);
      if (!cp) continue;
      await cp.entered.promise;

      const vRes = await h.service.get(taskId);
      expect(vRes.ok).toBe(true);
      if (vRes.ok) {
        expect(vRes.value.phase).toBe("EXECUTING");
        expect(vRes.value.progress.planned).toBe(80);
        // Uncommitted in-flight op[idx] MUST NOT be counted as confirmedApplied!
        expect(vRes.value.progress.confirmedApplied).toBe(idx);
        // Unresolved in-flight WRITE_INTENT shows unknown: 1 until WRITE_RESULT commits
        expect(vRes.value.progress.unknown).toBe(1);
      }

      cp.gate.resolve();
    }

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);

    // After 80 applied: EVALUATING with confirmedApplied=80, unknown=0!
    const vFinal = await h.service.get(taskId);
    expect(vFinal.ok).toBe(true);
    if (vFinal.ok) {
      expect(vFinal.value.phase).toBe("EVALUATING");
      expect(vFinal.value.progress).toEqual({ planned: 80, confirmedApplied: 80, unknown: 0 });
    }

    const evalHandoff = h.service.getEvaluationHandoff(taskId);
    expect(evalHandoff).toBeDefined();
    expect(evalHandoff?.confirmedApplied.length).toBe(80);
    expect(evalHandoff?.target.length).toBe(100);

    await h.service.shutdown();
  });

  it("hands off 0-operation already-complete plan directly to EVALUATING with 0 writes and full 100 target cells", async () => {
    const h = await createApprovalExecutionHarness({ enableSequentialExecution: true });
    const design = createSmallHouseDesign();
    h.world.control.seedBlocks(
      "mc:house-world",
      design.target.filter((c) => c.block !== MOCK_AIR_BLOCK),
    );

    const { taskId, preview } = await h.prepareSmallHouse();
    expect(preview.changeCount).toBe(0);
    expect(preview.operations.length).toBe(0);
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect((execRes.value as TaskView).phase).toBe("EVALUATING");
      expect((execRes.value as TaskView).progress).toEqual({
        planned: 0,
        confirmedApplied: 0,
        unknown: 0,
      });
    }
    expect(h.world.control.getIssuedCount()).toBe(0);
    const evalHandoff = h.service.getEvaluationHandoff(taskId);
    expect(evalHandoff?.target.length).toBe(100);
    expect(evalHandoff?.confirmedApplied.length).toBe(0);

    await h.service.shutdown();
  });
});
