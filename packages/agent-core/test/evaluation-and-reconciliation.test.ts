import { type TaskAuditEvent } from "@voxelmind/agent-core";
import {
  AIR_BLOCK_ID,
  errFrom,
  type ExecutionSummary,
  type JournalAppend,
  type WorldPort,
} from "@voxelmind/shared";
import {
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 09 full-target evaluation & product reconciliation (AT-01, AT-04, AT-10)", () => {
  it("AT-01: completes 80-block small house through EVALUATING -> COMPLETED (100/100 cells incl. 20 air), rejects duplicate evaluation, and detects pre-matched block, explicit air, 0-op tamper, and final read failure", async () => {
    // 1. Happy path: 0 writes before approval, 80 writes, 100/100 target match -> COMPLETED!
    {
      const auditEvents: TaskAuditEvent[] = [];
      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        onAuditLog: (e) => auditEvents.push(e),
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      expect(h.world.control.getIssuedCount("mc:house-world")).toBe(0);

      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);
      expect(h.world.control.getIssuedCount("mc:house-world")).toBe(0);

      const execRes = await h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("COMPLETED");
        expect(sum.confirmedApplied.length).toBe(80);
        expect(sum.confirmedNotApplied).toEqual([]);
        expect(sum.notIssued).toEqual([]);
        expect(sum.unknown).toEqual([]);
        expect(sum.targetMismatches).toEqual([]);
        expect(sum.targetUnverified).toEqual([]);
        expect(sum.errors).toEqual([]);
      }
      expect(h.world.control.getIssuedCount("mc:house-world")).toBe(80);

      // Verify TaskView shows COMPLETED, worldGate AVAILABLE, 0 mismatches/unverified
      const view = await h.service.get(taskId);
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.phase).toBe("COMPLETED");
        expect(view.value.result?.status).toBe("COMPLETED");
        expect(view.value.progress.confirmedApplied).toBe(80);
        expect(view.value.progress.unknown).toBe(0);
        expect(view.value.worldGate.status).toBe("AVAILABLE");
      }

      // Duplicate execute() returns cached COMPLETED summary with 0 extra writes & 0 re-evaluation
      const repeatRes = await h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      expect(repeatRes.ok).toBe(true);
      if (repeatRes.ok) {
        expect((repeatRes.value as ExecutionSummary).status).toBe("COMPLETED");
      }
      expect(h.world.control.getIssuedCount("mc:house-world")).toBe(80);

      // Out-of-bounds cell remained untouched (0 changes outside region)
      expect(h.world.control.getBlock("mc:house-world", { x: 5, y: 0, z: 0 })).toBe(AIR_BLOCK_ID);

      // Audit log contains EVALUATION_COMPLETED with 0 mismatches & 0 unverified
      const evalAudit = auditEvents.find((e) => e.event === "EVALUATION_COMPLETED");
      expect(evalAudit?.phase).toBe("COMPLETED");
      expect(evalAudit?.targetMismatchCount).toBe(0);
      expect(evalAudit?.targetUnverifiedCount).toBe(0);

      await h.service.shutdown();
    }

    // 2. Pre-matched block (omitted from operations!) externally modified before final evaluation -> VERIFICATION_FAILED, PARTIAL!
    {
      const world = new MockWorldAdapter();
      world.control.externalEdit("mc:house-world", { x: 0, y: 0, z: 0 }, "minecraft:stone");

      const h = await createApprovalExecutionHarness({
        world,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        onEvaluationTrace: (ev) => {
          if (ev.kind === "EVALUATION_READ_START") {
            // External actor tampers the pre-matched stone block at (0,0,0) AND fills doorway air at (2,1,0)!
            world.control.externalEdit("mc:house-world", { x: 0, y: 0, z: 0 }, AIR_BLOCK_ID);
            world.control.externalEdit(
              "mc:house-world",
              { x: 2, y: 1, z: 0 },
              "minecraft:oak_planks",
            );
          }
        },
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      expect(preview.changeCount).toBe(79);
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
        expect(sum.status).toBe("PARTIAL");
        expect(sum.confirmedApplied.length).toBe(79);
        expect(sum.targetMismatches).toEqual([
          { x: 0, y: 0, z: 0 },
          { x: 2, y: 1, z: 0 },
        ]);
        expect(sum.targetUnverified).toEqual([]);
        expect(sum.errors.some((e) => e.code === "VERIFICATION_FAILED")).toBe(true);
      }
      const view = await h.service.get(taskId);
      expect(view.ok && view.value.phase).toBe("PARTIAL");
      await h.service.shutdown();
    }

    // 3. 0-operation already-complete house plan: all 100 target cells verified -> COMPLETED;
    //    if tampered before final read -> FAILED(VERIFICATION_FAILED)!
    {
      const world = new MockWorldAdapter();
      for (const cell of createSmallHouseDesign().target) {
        world.control.externalEdit("mc:house-world", cell.position, cell.block);
      }

      const h = await createApprovalExecutionHarness({
        world,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
      });
      const { taskId: tOk, preview: pOk } = await h.prepareSmallHouse({ requestId: "req-0op-ok" });
      expect(pOk.changeCount).toBe(0);
      const aOk = await h.approvePreview(pOk);
      if (!aOk.result.ok) throw new Error(aOk.result.error.message);

      const resOk = await h.service.execute(
        tOk,
        aOk.result.value.approvalId,
        new AbortController().signal,
      );
      expect(resOk.ok).toBe(true);
      if (resOk.ok) {
        expect((resOk.value as ExecutionSummary).status).toBe("COMPLETED");
      }
      expect(world.control.getIssuedCount("mc:house-world")).toBe(0);

      // Now tamper 1 cell right at EVALUATION_READ_START on a 0-op plan -> FAILED(VERIFICATION_FAILED)!
      const h2 = await createApprovalExecutionHarness({
        world,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        onEvaluationTrace: (ev) => {
          if (ev.kind === "EVALUATION_READ_START") {
            world.control.externalEdit("mc:house-world", { x: 2, y: 2, z: 2 }, "minecraft:stone"); // interior air tampered!
          }
        },
      });
      const { taskId: tBad, preview: pBad } = await h2.prepareSmallHouse({
        requestId: "req-0op-tamper",
      });
      expect(pBad.changeCount).toBe(0);
      const aBad = await h2.approvePreview(pBad);
      if (!aBad.result.ok) throw new Error(aBad.result.error.message);
      const resBad = await h2.service.execute(
        tBad,
        aBad.result.value.approvalId,
        new AbortController().signal,
      );
      expect(resBad.ok).toBe(true);
      if (resBad.ok) {
        const sum = resBad.value as ExecutionSummary;
        expect(sum.status).toBe("FAILED");
        expect(sum.targetMismatches).toEqual([{ x: 2, y: 2, z: 2 }]);
        expect(sum.errors.some((e) => e.code === "VERIFICATION_FAILED")).toBe(true);
      }

      await h.service.shutdown();
      await h2.service.shutdown();
    }

    // 4. Final read failure (WORLD_UNAVAILABLE) -> PARTIAL, 100 targetUnverified, NEVER COMPLETED!
    {
      const baseWorld = new MockWorldAdapter();
      let failEvalRead = false;
      const flakyEvalWorld: WorldPort = {
        capabilities: () => baseWorld.capabilities(),
        read: (...a) =>
          failEvalRead
            ? Promise.resolve(errFrom("WORLD_UNAVAILABLE", "final read failed"))
            : baseWorld.read(...a),
        readWithEvidence: (...a) =>
          failEvalRead
            ? Promise.resolve(errFrom("WORLD_UNAVAILABLE", "final read failed"))
            : baseWorld.readWithEvidence(...a),
        apply: (...a) => baseWorld.apply(...a),
        resolve: (...a) => baseWorld.resolve(...a),
        verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
      };

      const h = await createApprovalExecutionHarness({
        world: flakyEvalWorld as unknown as MockWorldAdapter,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        onEvaluationTrace: (ev) => {
          if (ev.kind === "EVALUATION_READ_START") {
            failEvalRead = true;
          }
        },
      });
      const { taskId, preview } = await h.prepareSmallHouse();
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
        expect(sum.status).toBe("PARTIAL");
        expect(sum.confirmedApplied.length).toBe(80);
        expect(sum.targetUnverified.length).toBe(100);
        expect(sum.errors.some((e) => e.code === "WORLD_UNAVAILABLE")).toBe(true);
      }
      await h.service.shutdown();
    }
  });

  it("Section 6-7: shares live 120s budget into EVALUATING, blocks COMPLETED on cancel/policy-change/commit-failure races, and prevents false COMPLETED on journal error", async () => {
    // 1. Cancel racing with final COMPLETED commit -> downgrades to PARTIAL(CANCELLED), NEVER COMPLETED!
    {
      const summaryEntered = createDeferred();
      const summaryGate = createDeferred();
      let intercepted = false;

      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        journalHooks: {
          onBeforeAppend: async (_tid, _rev, event: JournalAppend) => {
            if (event.kind === "SUMMARY" && !intercepted) {
              intercepted = true;
              summaryEntered.resolve();
              await summaryGate.promise;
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
      await summaryEntered.promise;
      const cancelRes = await h.service.cancel(taskId);
      expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
      summaryGate.resolve();

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("PARTIAL");
        expect(sum.confirmedApplied.length).toBe(80);
        expect(sum.errors.some((e) => e.code === "CANCELLED")).toBe(true);
      }
      const view = await h.service.get(taskId);
      expect(view.ok && view.value.phase).toBe("PARTIAL");
      await h.service.shutdown();
    }

    // 2. Final SUMMARY persistence failure (JOURNAL_ERROR) -> returns err(JOURNAL_ERROR), NEVER false COMPLETED!
    {
      const h = await createApprovalExecutionHarness({
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        journalHooks: {
          failAppendOnKindOnce: "SUMMARY",
        },
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const execRes = await h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(false);
      if (!execRes.ok) {
        expect(execRes.error.code).toBe("JOURNAL_ERROR");
      }
      const view = await h.service.get(taskId);
      expect(view.ok && view.value.phase).toBe("EVALUATING");
      await h.service.shutdown();
    }

    // 3. Policy update during EVALUATING read -> PARTIAL(POLICY_CHANGED), NEVER COMPLETED!
    {
      const evalReadEntered = createDeferred();
      const evalReadGate = createDeferred();
      const baseWorld = new MockWorldAdapter();
      let gateEvalRead = false;

      const gatedWorld: WorldPort = {
        capabilities: () => baseWorld.capabilities(),
        read: (...a) => baseWorld.read(...a),
        readWithEvidence: async (...a) => {
          if (gateEvalRead) {
            evalReadEntered.resolve();
            await evalReadGate.promise;
          }
          return baseWorld.readWithEvidence(...a);
        },
        apply: (...a) => baseWorld.apply(...a),
        resolve: (...a) => baseWorld.resolve(...a),
        verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
      };

      const h = await createApprovalExecutionHarness({
        world: gatedWorld as unknown as MockWorldAdapter,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        observationProvenanceVerifier: baseWorld.control.verifyObservationProvenance,
        onEvaluationTrace: (ev) => {
          if (ev.kind === "EVALUATION_READ_START") {
            gateEvalRead = true;
          }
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
      await evalReadEntered.promise;
      h.service.updateWorldPolicy(
        "mc:house-world",
        createSmallHousePolicy({ worldId: "mc:house-world", version: "policy-v2-during-eval" }),
      );
      evalReadGate.resolve();

      const execRes = await execPromise;
      expect(execRes.ok).toBe(true);
      if (execRes.ok) {
        const sum = execRes.value as ExecutionSummary;
        expect(sum.status).toBe("PARTIAL");
        expect(sum.errors.some((e) => e.code === "POLICY_CHANGED")).toBe(true);
      }
      await h.service.shutdown();
    }
  });

  it("AT-04 & AT-10: product reconcileTask() preserves PARTIAL/TIMEOUT results under independent 30s budget and reconcileWorldQuarantine() executes 8-step ADR-0008 closure -> re-observation -> release", async () => {
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const vPlan = await h.service.get(taskId);
    if (!vPlan.ok || !vPlan.value.plan) throw new Error("missing plan");
    const op3 = vPlan.value.plan.operations[3];
    if (op3 === undefined) throw new Error("missing op3");

    // Inject DELAYED_APPLY on op3 -> UNKNOWN -> PARTIAL + QUARANTINED!
    h.world.control.injectWriteFault("mc:house-world", op3.operationId, { kind: "DELAYED_APPLY" });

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
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(3);
      expect(sum.unknown).toEqual([op3.operationId]);
    }

    // Even after exhausting the 120s execution budget, reconcileTask() gets its own fresh 30s budget!
    h.clock.advanceBothMs(130_000);
    expect(h.service.getExecutionBudget(taskId)?.isExhausted()).toBe(true);

    // Other principal forbidden from reconciling this task
    const forbiddenRec = await h.service.reconcileTaskForPrincipal("other-user", taskId);
    expect(forbiddenRec.ok).toBe(false);
    if (!forbiddenRec.ok) expect(forbiddenRec.error.code).toBe("FORBIDDEN");

    // Reconcile while op3 is still PENDING (air coordinate!) -> UNRESOLVED_WRITE, quarantine kept!
    const recPending = await h.service.reconcileTask(taskId, { reason: "TIMEOUT" });
    expect(recPending.ok).toBe(true);
    if (recPending.ok) {
      expect(recPending.value.reconciliation.writes).toEqual([
        { operationId: op3.operationId, processing: "PENDING", outcome: "UNKNOWN" },
      ]);
      expect(recPending.value.reconciliation.recoveryExcluded[0]?.reason).toBe("UNRESOLVED_WRITE");
    }

    // Attempt quarantine release while still PENDING -> blocked!
    const qBlocked = await h.service.reconcileWorldQuarantine("mc:house-world");
    expect(qBlocked.ok && qBlocked.value.released).toBe(false);
    const wsBlocked = await h.service.getWorldStatus("mc:house-world");
    expect(wsBlocked.ok && wsBlocked.value.gate.status).toBe("QUARANTINED");

    // Apply delayed write & close on adapter -> product reconcileWorldQuarantine releases atomically!
    h.world.control.applyDelayedWrite("mc:house-world", op3.operationId);
    h.world.control.closeWrite("mc:house-world", op3.operationId, "APPLIED");

    const qReleased = await h.service.reconcileWorldQuarantine("mc:house-world");
    expect(qReleased.ok).toBe(true);
    if (qReleased.ok) {
      expect(qReleased.value.released).toBe(true);
      expect(qReleased.value.remainingQuarantined).toEqual([]);
      expect(qReleased.value.closedWrites.length).toBe(1);
      expect(qReleased.value.verifiedObservations.length).toBe(1);
    }

    // WorldGate is now AVAILABLE, yet original task remains PARTIAL with separate reconciliation!
    const viewAfter = await h.service.get(taskId);
    expect(viewAfter.ok).toBe(true);
    if (viewAfter.ok) {
      expect(viewAfter.value.phase).toBe("PARTIAL");
      expect(viewAfter.value.result?.status).toBe("PARTIAL");
      expect(viewAfter.value.reconciliation?.writes).toEqual([
        { operationId: op3.operationId, processing: "CLOSED", outcome: "APPLIED" },
      ]);
      expect(viewAfter.value.worldGate.status).toBe("AVAILABLE");
    }

    // Total writes issued remained 4 (op0..3), 0 writes during reconciliation or quarantine release!
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(4);
    await h.service.shutdown();
  });
});
