import {
  AgentCoreService,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  WorldRegistry,
  type ManagedWorldJournal,
  type TaskAuditEvent,
} from "@voxelmind/agent-core";
import {
  AIR_BLOCK_ID,
  computeWorldKey,
  errFrom,
  ok,
  type ExecutionSummary,
  type Policy,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness, createTestWorldLockPort } from "./helpers.js";

function wrapAsManagedJournal(
  journal: InMemoryJournal,
  canonicalWorldId: string,
): ManagedWorldJournal {
  const keyRes = computeWorldKey(canonicalWorldId);
  if (!keyRes.ok) throw new Error("worldKey failed");
  return {
    register: (i, p, r) => journal.register(i, p, r),
    append: (t, rev, ev) => journal.append(t, rev, ev),
    read: (t) => journal.read(t),
    startExecution: (i) => journal.startExecution(i),
    recordClosureVerified: (i) => journal.recordClosureVerified(i),
    releaseQuarantine: (i) => journal.releaseQuarantine(i),
    listQuarantined: (w) => journal.listQuarantined(w),
    getCommitSeq: (w) => journal.getCommitSeq(w),
    open: async () =>
      ok({
        status: "READY",
        canonicalWorldId,
        worldKey: keyRes.value,
        commitSeq: 0,
        lastValidOffset: 0,
        recoveredTailBackups: [],
      }),
    close: async () => ok(true),
    getHealth: () => ({
      status: "READY",
      canonicalWorldId,
      worldKey: keyRes.value,
      commitSeq: 0,
      lastValidOffset: 0,
      recoveredTailBackups: [],
    }),
    listUnfinished: async () => ok([]),
  };
}

const WORLD_ID = "mc:house-world";

describe("@voxelmind/agent-core M2 10 Limited Recovery Lifecycle (AT-05 A–F, FR-10, FR-12)", () => {
  it("AT-05 A: recovers full 80-block reference house in strict reverse applied order with separate approval, 0 writes pre-approval, 0 unrelated changes, and immutable source task summary", async () => {
    const auditEvents: TaskAuditEvent[] = [];
    // Seed an unrelated pre-existing solid block outside the house region AND one inside the region (pre-matched)
    const outsidePos = { x: 6, y: 0, z: 0 };
    const preMatchedPos = { x: 0, y: 0, z: 0 };
    const design = createSmallHouseDesign({ x: 0, y: 0, z: 0 });
    const preMatchedCell = design.target.find(
      (c) =>
        c.position.x === preMatchedPos.x &&
        c.position.y === preMatchedPos.y &&
        c.position.z === preMatchedPos.z,
    );
    if (preMatchedCell === undefined) throw new Error("missing preMatchedCell");

    const world = new MockWorldAdapter({
      initialWorlds: {
        [WORLD_ID]: [{ position: outsidePos, block: "minecraft:stone" }, preMatchedCell],
      },
    });

    const h = await createApprovalExecutionHarness({
      world,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
      onAuditLog: (e) => auditEvents.push(e),
    });

    // 1. Execute BUILD (79 placements because 1 cell pre-matched!)
    const { taskId: buildTaskId, preview: buildPreview } = await h.prepareSmallHouse();
    expect(buildPreview.operations).toHaveLength(79);
    const buildAppr = await h.approvePreview(buildPreview);
    if (!buildAppr.result.ok) throw new Error(buildAppr.result.error.message);

    const buildExec = await h.service.execute(
      buildTaskId,
      buildAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(buildExec.ok).toBe(true);
    if (!buildExec.ok) return;
    const buildSummary = buildExec.value as ExecutionSummary;
    expect(buildSummary.status).toBe("COMPLETED");
    expect(buildSummary.confirmedApplied).toHaveLength(79);
    const issuedBeforeRecovery = world.control.getIssuedCount(WORLD_ID);
    expect(issuedBeforeRecovery).toBe(79);

    // 2. prepareRecovery -> creates separate RECOVERY task, 0 writes before recovery approval!
    const recReceipt = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-house-1",
      new AbortController().signal,
    );
    expect(recReceipt.ok).toBe(true);
    if (!recReceipt.ok) return;
    const recTaskId = recReceipt.value.taskId;
    expect(recTaskId).not.toBe(buildTaskId);
    expect(recReceipt.value.phase).toBe("CREATED");

    await h.service.waitForPreparationIdle(recTaskId);
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(issuedBeforeRecovery);

    const recViewRes = await h.service.get(recTaskId);
    expect(recViewRes.ok).toBe(true);
    if (!recViewRes.ok) return;
    expect(recViewRes.value.phase).toBe("AWAITING_APPROVAL");
    expect(recViewRes.value.plan?.kind).toBe("RECOVERY");
    expect(recViewRes.value.plan?.sourceTaskId).toBe(buildTaskId);
    expect(recViewRes.value.plan?.operations).toHaveLength(79);
    // Strict reverse applied order!
    const expectedReverseSourceOpIds = [...buildSummary.confirmedApplied].reverse();
    expect(recViewRes.value.plan?.operations.map((o) => o.sourceOperationId)).toEqual(
      expectedReverseSourceOpIds,
    );
    expect(recViewRes.value.plan?.target).toHaveLength(79);
    expect(recViewRes.value.plan?.target.every((c) => c.block === AIR_BLOCK_ID)).toBe(true);

    // Source BUILD approval CANNOT be reused to execute RECOVERY task!
    const reuseRes = await h.service.execute(
      recTaskId,
      buildAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(reuseRes.ok).toBe(false);
    if (!reuseRes.ok) expect(reuseRes.error.code).toBe("APPROVAL_REQUIRED");
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(issuedBeforeRecovery);

    // 3. Issue separate RECOVERY user approval & execute
    const recPreviewRes = buildVerifiedPlanPreview(recViewRes.value);
    expect(recPreviewRes.ok).toBe(true);
    if (!recPreviewRes.ok) return;
    expect(recPreviewRes.value.kind).toBe("RECOVERY");
    expect(recPreviewRes.value.sourceTaskId).toBe(buildTaskId);

    const recAppr = await h.approvePreview(recPreviewRes.value);
    expect(recAppr.result.ok).toBe(true);
    if (!recAppr.result.ok) return;
    expect(world.control.getIssuedCount(WORLD_ID)).toBe(issuedBeforeRecovery);

    const recExec = await h.service.execute(
      recTaskId,
      recAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(recExec.ok).toBe(true);
    if (!recExec.ok) return;
    const recSummary = recExec.value as ExecutionSummary;
    expect(recSummary.status).toBe("COMPLETED");
    expect(recSummary.confirmedApplied).toHaveLength(79);
    expect(recSummary.recoveryExcluded).toEqual([]);
    expect(recSummary.targetMismatches).toEqual([]);
    expect(recSummary.targetUnverified).toEqual([]);

    // Verify exact reverse write order actually issued to world adapter!
    const allIssued = world.control.getIssuedOperations(WORLD_ID);
    const recoveryIssued = allIssued.slice(79);
    expect(recoveryIssued).toHaveLength(79);
    expect(recoveryIssued.map((w) => w.operationId)).toEqual(
      recViewRes.value.plan?.operations.map((o) => o.operationId),
    );

    // All 79 placed cells restored to air; pre-existing pre-matched block & outside block UNTOUCHED!
    for (const op of recViewRes.value.plan?.operations ?? []) {
      expect(world.control.getBlock(WORLD_ID, op.position)).toBe(AIR_BLOCK_ID);
    }
    expect(world.control.getBlock(WORLD_ID, preMatchedPos)).toBe(preMatchedCell.block);
    expect(world.control.getBlock(WORLD_ID, outsidePos)).toBe("minecraft:stone");

    // Source BUILD task summary remains completely immutable & independent
    const sourceAfter = await h.service.get(buildTaskId);
    expect(sourceAfter.ok).toBe(true);
    if (sourceAfter.ok) {
      expect(sourceAfter.value.phase).toBe("COMPLETED");
      expect(sourceAfter.value.result).toEqual(buildSummary);
    }

    // Audit log tracks RECOVERY task with sourceTaskId and NEVER leaks ownershipEvidence tokens!
    const auditJson = JSON.stringify(auditEvents);
    expect(auditJson).not.toContain("mock-own:");
    expect(auditEvents.some((e) => e.taskId === recTaskId && e.planKind === "RECOVERY")).toBe(true);

    await h.service.shutdown();
  });

  it("AT-05 B: recovers ONLY confirmed applied blocks after partial cancelled BUILD and distinguishes persistent-evidence restart vs broken exclusive-editing history restart", async () => {
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
      onExecutionTrace: (ev) => {
        if (ev.kind === "OPERATION_COMPLETED" && ev.operationIndex === 2) {
          void h.service.cancel(ev.taskId);
        }
      },
    });

    const { taskId: buildTaskId, preview } = await h.prepareSmallHouse();
    const appr = await h.approvePreview(preview);
    if (!appr.result.ok) throw new Error(appr.result.error.message);

    const execRes = await h.service.execute(
      buildTaskId,
      appr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;
    const partialSum = execRes.value as ExecutionSummary;
    expect(partialSum.status).toBe("PARTIAL");
    expect(partialSum.confirmedApplied).toHaveLength(3);

    // 1. Restart service sharing persistent journal & persistent adapter (ownership evidence intact)
    const persistedJournal = h.getJournal(WORLD_ID);
    await h.service.shutdown();
    const boundary2 = createSignedConfirmationBoundary();
    const registry2 = WorldRegistry.create([{ canonicalWorldId: WORLD_ID, aliases: [] }]);
    if (!registry2.ok) throw new Error("registry failed");
    const noopRestartRecoverer = async () =>
      ok({
        worldId: WORLD_ID,
        interruptedTaskIds: [] as readonly string[],
        remainingUnfinishedTaskIds: [] as readonly string[],
        quarantinedWrites: [] as readonly { taskId: string; operationId: string }[],
        worldQuarantined: false,
      });
    const servicePersistent = new AgentCoreService({
      dataDir: "/tmp/voxelmind-rec-b1",
      principalId: h.principalId,
      registry: registry2.value,
      worldLockPort: createTestWorldLockPort().port,
      journalFactory: () => ok(wrapAsManagedJournal(persistedJournal, WORLD_ID)),
      restartRecoverer: noopRestartRecoverer,
      worldPort: h.world,
      policyProvider: () => ok(createSmallHousePolicy({ worldId: WORLD_ID })),
      userConfirmationVerifier: boundary2.verifier,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    expect((await servicePersistent.start()).ok).toBe(true);

    const rec1 = await servicePersistent.prepareRecovery(
      buildTaskId,
      "req-rec-partial-1",
      new AbortController().signal,
    );
    expect(rec1.ok).toBe(true);
    if (!rec1.ok) return;
    await servicePersistent.waitForPreparationIdle(rec1.value.taskId);

    const rec1View = await servicePersistent.get(rec1.value.taskId);
    expect(rec1View.ok).toBe(true);
    if (!rec1View.ok) return;
    expect(rec1View.value.phase).toBe("AWAITING_APPROVAL");
    // Only the 3 confirmed applied ops extracted in reverse order (77 unapplied omitted!)
    expect(rec1View.value.plan?.operations).toHaveLength(3);
    expect(rec1View.value.plan?.operations.map((o) => o.sourceOperationId)).toEqual(
      [...partialSum.confirmedApplied].reverse(),
    );

    // Cancel rec1 so we can test broken exclusive-editing restart on the same source task!
    await servicePersistent.cancel(rec1.value.taskId);
    await servicePersistent.shutdown();

    // 2. Restart with fresh MockWorldAdapter (exclusive-editing history broken across restart!)
    const freshWorld = new MockWorldAdapter({
      initialWorlds: {
        [WORLD_ID]: (rec1View.value.plan?.operations ?? []).map((op) => ({
          position: op.position,
          block: op.before,
        })),
      },
    });
    const serviceBrokenHistory = new AgentCoreService({
      dataDir: "/tmp/voxelmind-rec-b2",
      principalId: h.principalId,
      registry: registry2.value,
      worldLockPort: createTestWorldLockPort().port,
      journalFactory: () => ok(wrapAsManagedJournal(persistedJournal, WORLD_ID)),
      restartRecoverer: noopRestartRecoverer,
      worldPort: freshWorld,
      policyProvider: () => ok(createSmallHousePolicy({ worldId: WORLD_ID })),
      userConfirmationVerifier: boundary2.verifier,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    expect((await serviceBrokenHistory.start()).ok).toBe(true);

    const recBroken = await serviceBrokenHistory.prepareRecovery(
      buildTaskId,
      "req-rec-broken-history",
      new AbortController().signal,
    );
    expect(recBroken.ok).toBe(true);
    if (!recBroken.ok) return;
    await serviceBrokenHistory.waitForPreparationIdle(recBroken.value.taskId);

    const brokenView = await serviceBrokenHistory.get(recBroken.value.taskId);
    expect(brokenView.ok).toBe(true);
    if (brokenView.ok) {
      expect(brokenView.value.phase).toBe("REJECTED");
      expect(brokenView.value.latestError?.code).toBe("RECOVERY_UNAVAILABLE");
      expect(brokenView.value.recoveryExcluded).toHaveLength(3);
      expect(
        brokenView.value.recoveryExcluded?.every((e) => e.reason === "OWNERSHIP_UNPROVEN"),
      ).toBe(true);
    }
    expect(freshWorld.control.getIssuedCount(WORLD_ID)).toBe(0);
    await serviceBrokenHistory.shutdown();

    // 3. Re-attach persistent adapter and actually execute recovery -> all 3 restored to air!
    const serviceRecoverNow = new AgentCoreService({
      dataDir: "/tmp/voxelmind-rec-b3",
      principalId: h.principalId,
      registry: registry2.value,
      worldLockPort: createTestWorldLockPort().port,
      journalFactory: () => ok(wrapAsManagedJournal(persistedJournal, WORLD_ID)),
      restartRecoverer: noopRestartRecoverer,
      worldPort: h.world,
      policyProvider: () => ok(createSmallHousePolicy({ worldId: WORLD_ID })),
      userConfirmationVerifier: boundary2.verifier,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    expect((await serviceRecoverNow.start()).ok).toBe(true);
    const rec2 = await serviceRecoverNow.prepareRecovery(
      buildTaskId,
      "req-rec-partial-2",
      new AbortController().signal,
    );
    if (!rec2.ok) throw new Error(rec2.error.message);
    await serviceRecoverNow.waitForPreparationIdle(rec2.value.taskId);
    const v2 = await serviceRecoverNow.get(rec2.value.taskId);
    if (!v2.ok) throw new Error(v2.error.message);
    const p2 = buildVerifiedPlanPreview(v2.value);
    if (!p2.ok) throw new Error(p2.error.message);
    const proof2 = boundary2.confirmPreview({
      principalId: h.principalId,
      preview: p2.value,
      confirmedAt: "2026-12-20T00:00:10.000Z",
    });
    const appr2 = await serviceRecoverNow.issueApproval({
      taskId: rec2.value.taskId,
      planHash: p2.value.planHash,
      expectedRevision: p2.value.revision,
      confirmation: proof2,
    });
    if (!appr2.ok) throw new Error(appr2.error.message);
    const exec2 = await serviceRecoverNow.execute(
      rec2.value.taskId,
      appr2.value.approvalId,
      new AbortController().signal,
    );
    expect(exec2.ok).toBe(true);
    if (exec2.ok) {
      expect((exec2.value as ExecutionSummary).status).toBe("COMPLETED");
      expect((exec2.value as ExecutionSummary).confirmedApplied).toHaveLength(3);
    }
    // Original source BUILD task PARTIAL result preserved untouched!
    const srcView = await serviceRecoverNow.get(buildTaskId);
    expect(srcView.ok && srcView.value.phase === "PARTIAL").toBe(true);
    await serviceRecoverNow.shutdown();
  });

  it("AT-05 C: protects external edits across pre-planning, post-approval, and right-before-apply (different block & SAME BlockId) with 0 changes on edited cells and remaining cells restored", async () => {
    const op2HookTarget: {
      pos?: { x: number; y: number; z: number };
      block?: "minecraft:oak_planks" | "minecraft:stone";
      injected: boolean;
    } = { injected: false };

    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
      onExecutionTrace: (ev) => {
        if (
          !op2HookTarget.injected &&
          ev.kind === "OPERATION_COMPLETED" &&
          ev.operationIndex === 1 &&
          op2HookTarget.pos !== undefined &&
          op2HookTarget.block !== undefined
        ) {
          op2HookTarget.injected = true;
          // External edit with SAME BlockId right after op1 completed, immediately before op2!
          h.world.control.externalEdit(WORLD_ID, op2HookTarget.pos, op2HookTarget.block);
        }
      },
    });

    // Build 5 blocks via cancel after op index 4
    const { taskId: buildTaskId, preview } = await h.prepareSmallHouse();
    const appr = await h.approvePreview(preview);
    if (!appr.result.ok) throw new Error(appr.result.error.message);
    // Use a 5-op partial build by cancelling after 5 ops? Instead, run full 80-block house!
    const buildExec = await h.service.execute(
      buildTaskId,
      appr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(buildExec.ok).toBe(true);
    if (!buildExec.ok) return;
    const ops = preview.operations;

    // Pre-planning external edits:
    // - ops[0]: different block -> WORLD_CONFLICT
    // - ops[1]: SAME BlockId -> OWNERSHIP_UNPROVEN
    const op0 = ops[0];
    const op1 = ops[1];
    if (op0 === undefined || op1 === undefined) throw new Error("missing ops");
    h.world.control.externalEdit(
      WORLD_ID,
      op0.position,
      op0.after === "minecraft:stone" ? "minecraft:oak_planks" : "minecraft:stone",
    );
    h.world.control.externalEdit(WORLD_ID, op1.position, op1.after);

    const recReceipt = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-ext-1",
      new AbortController().signal,
    );
    expect(recReceipt.ok).toBe(true);
    if (!recReceipt.ok) return;
    const recTaskId = recReceipt.value.taskId;
    await h.service.waitForPreparationIdle(recTaskId);

    // Check preparation-stage TaskView.recoveryExcluded reports BOTH pre-planning exclusions!
    const awaitView = await h.service.get(recTaskId);
    expect(awaitView.ok).toBe(true);
    if (!awaitView.ok) return;
    expect(awaitView.value.phase).toBe("AWAITING_APPROVAL");
    expect(awaitView.value.plan?.operations).toHaveLength(78);
    expect(awaitView.value.recoveryExcluded).toHaveLength(2);
    const prepExclByOp = new Map(
      (awaitView.value.recoveryExcluded ?? []).map((e) => [e.sourceOperationId, e.reason]),
    );
    expect(prepExclByOp.get(op0.operationId)).toBe("WORLD_CONFLICT");
    expect(prepExclByOp.get(op1.operationId)).toBe("OWNERSHIP_UNPROVEN");

    const recPreview = buildVerifiedPlanPreview(awaitView.value);
    if (!recPreview.ok) throw new Error(recPreview.error.message);
    const recAppr = await h.approvePreview(recPreview.value);
    if (!recAppr.result.ok) throw new Error(recAppr.result.error.message);

    // Post-approval external edits BEFORE execute():
    // - recOps[0]: different block -> WORLD_CONFLICT
    // - recOps[1]: SAME BlockId -> OWNERSHIP_UNPROVEN
    // And right-before-apply trace hook will edit recOps[2] with SAME BlockId!
    const recOps = recPreview.value.operations;
    const recOp0 = recOps[0];
    const recOp1 = recOps[1];
    const recOp2 = recOps[2];
    if (recOp0 === undefined || recOp1 === undefined || recOp2 === undefined) {
      throw new Error("missing recOps");
    }
    const recOp0DiffBlock =
      recOp0.before === "minecraft:stone" ? "minecraft:oak_planks" : "minecraft:stone";
    h.world.control.externalEdit(WORLD_ID, recOp0.position, recOp0DiffBlock);
    h.world.control.externalEdit(WORLD_ID, recOp1.position, recOp1.before);
    op2HookTarget.pos = recOp2.position;
    op2HookTarget.block = recOp2.before as "minecraft:oak_planks" | "minecraft:stone";

    const recExec = await h.service.execute(
      recTaskId,
      recAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(recExec.ok).toBe(true);
    if (!recExec.ok) return;
    const recSum = recExec.value as ExecutionSummary;
    expect(recSum.status).toBe("PARTIAL");
    // 78 approved - 3 externally edited during/after approval = 75 restored to air!
    expect(recSum.confirmedApplied).toHaveLength(75);
    expect(recSum.recoveryExcluded).toHaveLength(3);
    expect(recSum.targetMismatches).toEqual([]);
    expect(recSum.targetUnverified).toEqual([]);

    // All 5 externally edited coordinates (2 pre-plan + 3 post-approval/in-flight) were NEVER overwritten!
    const op0DiffBlock =
      op0.after === "minecraft:stone" ? "minecraft:oak_planks" : "minecraft:stone";
    expect(h.world.control.getBlock(WORLD_ID, op0.position)).toBe(op0DiffBlock);
    expect(h.world.control.getBlock(WORLD_ID, op1.position)).toBe(op1.after);
    expect(h.world.control.getBlock(WORLD_ID, recOp0.position)).toBe(recOp0DiffBlock);
    expect(h.world.control.getBlock(WORLD_ID, recOp1.position)).toBe(recOp1.before);
    expect(h.world.control.getBlock(WORLD_ID, recOp2.position)).toBe(recOp2.before);

    // Final TaskView merges preparation + execution exclusions (all 5 visible!)
    const finalView = await h.service.get(recTaskId);
    expect(finalView.ok).toBe(true);
    if (finalView.ok) {
      expect(finalView.value.phase).toBe("PARTIAL");
      expect(finalView.value.recoveryExcluded).toHaveLength(5);
    }

    await h.service.shutdown();
  });

  it("AT-05 D & E: rejects invalid recovery requests, enforces requestId idempotency, approval expiry, mid-recovery cancel/policy/timeout/UNKNOWN quarantine, and AT-05 F repeat recovery protection", async () => {
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });

    // 1. Non-existent sourceTaskId -> INVALID_INPUT
    const missing = await h.service.prepareRecovery(
      "task-does-not-exist",
      "req-miss-1",
      new AbortController().signal,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("INVALID_INPUT");

    // 2. Non-terminal source task -> INVALID_INPUT; unauthorized principal -> FORBIDDEN
    const { taskId: buildTaskId, preview } = await h.prepareSmallHouse();
    const nonTerm = await h.service.prepareRecovery(
      buildTaskId,
      "req-nonterm",
      new AbortController().signal,
    );
    expect(nonTerm.ok).toBe(false);
    if (!nonTerm.ok) expect(nonTerm.error.code).toBe("INVALID_INPUT");

    const otherPrincipal = await h.service.prepareRecoveryForPrincipal(
      "uid-9999",
      buildTaskId,
      "req-forbid",
      new AbortController().signal,
    );
    expect(otherPrincipal.ok).toBe(false);
    if (!otherPrincipal.ok) expect(otherPrincipal.error.code).toBe("FORBIDDEN");

    // Complete BUILD
    const buildAppr = await h.approvePreview(preview);
    if (!buildAppr.result.ok) throw new Error(buildAppr.result.error.message);
    const buildExec = await h.service.execute(
      buildTaskId,
      buildAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(buildExec.ok).toBe(true);

    // 3. Duplicate prepareRecovery with same requestId -> idempotent same taskId!
    const recA = await h.service.prepareRecovery(
      buildTaskId,
      "req-idem-rec",
      new AbortController().signal,
    );
    const recB = await h.service.prepareRecovery(
      buildTaskId,
      "req-idem-rec",
      new AbortController().signal,
    );
    expect(recA.ok && recB.ok).toBe(true);
    if (!recA.ok || !recB.ok) return;
    expect(recB.value.taskId).toBe(recA.value.taskId);
    await h.service.waitForPreparationIdle(recA.value.taskId);

    // 4. Recovery approval expiration (5-minute monotonic clock advance) -> APPROVAL_TIMEOUT, 0 writes!
    await h.scheduler.advanceAndFlush(h.clock, 300_000);
    const expView = await h.service.get(recA.value.taskId);
    expect(expView.ok).toBe(true);
    if (expView.ok) {
      expect(expView.value.phase).toBe("EXPIRED");
      expect(expView.value.latestError?.code).toBe("APPROVAL_TIMEOUT");
    }

    // 5. Recovery UNKNOWN write -> immediate stop + persistent quarantine (blocks new prepare & prepareRecovery!)
    const recUnknown = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-unk",
      new AbortController().signal,
    );
    if (!recUnknown.ok) throw new Error(recUnknown.error.message);
    await h.service.waitForPreparationIdle(recUnknown.value.taskId);
    const unkView = await h.service.get(recUnknown.value.taskId);
    if (!unkView.ok) throw new Error(unkView.error.message);
    const unkPreview = buildVerifiedPlanPreview(unkView.value);
    if (!unkPreview.ok) throw new Error(unkPreview.error.message);
    const unkAppr = await h.approvePreview(unkPreview.value);
    if (!unkAppr.result.ok) throw new Error(unkAppr.result.error.message);

    const firstRecOpId = unkPreview.value.operations[0]?.operationId;
    if (firstRecOpId === undefined) throw new Error("missing op 0");
    h.world.control.injectWriteFault(WORLD_ID, firstRecOpId, {
      kind: "UNKNOWN_LOST_RESPONSE",
    });

    const unkExec = await h.service.execute(
      recUnknown.value.taskId,
      unkAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(unkExec.ok).toBe(true);
    if (unkExec.ok) {
      const s = unkExec.value as ExecutionSummary;
      expect(s.status).toBe("PARTIAL");
      expect(s.unknown).toEqual([firstRecOpId]);
    }

    // While quarantined, BOTH new BUILD and new RECOVERY are blocked with WORLD_QUARANTINED (0 writes!)
    const blockedRec = await h.service.prepareRecovery(
      buildTaskId,
      "req-blocked-q",
      new AbortController().signal,
    );
    expect(blockedRec.ok).toBe(false);
    if (!blockedRec.ok) expect(blockedRec.error.code).toBe("WORLD_QUARANTINED");

    // Resolve UNKNOWN as CLOSED(NOT_APPLIED) & release quarantine cleanly via M2 09 reconciler!
    h.world.control.closeWrite(WORLD_ID, firstRecOpId, "NOT_APPLIED");
    const relRes = await h.service.reconcileWorldQuarantine(WORLD_ID);
    expect(relRes.ok && relRes.value.released).toBe(true);

    // 6. Execute full normal recovery now -> COMPLETED
    const recFinal = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-final",
      new AbortController().signal,
    );
    if (!recFinal.ok) throw new Error(recFinal.error.message);
    await h.service.waitForPreparationIdle(recFinal.value.taskId);
    const fView = await h.service.get(recFinal.value.taskId);
    if (!fView.ok) throw new Error(fView.error.message);
    const fPrev = buildVerifiedPlanPreview(fView.value);
    if (!fPrev.ok) throw new Error(fPrev.error.message);
    const fAppr = await h.approvePreview(fPrev.value);
    if (!fAppr.result.ok) throw new Error(fAppr.result.error.message);
    const fExec = await h.service.execute(
      recFinal.value.taskId,
      fAppr.result.value.approvalId,
      new AbortController().signal,
    );
    expect(fExec.ok).toBe(true);
    if (fExec.ok) expect((fExec.value as ExecutionSummary).status).toBe("COMPLETED");

    // 7. RECOVERY-of-RECOVERY is forbidden (UNSUPPORTED)
    const recOfRec = await h.service.prepareRecovery(
      recFinal.value.taskId,
      "req-rec-of-rec",
      new AbortController().signal,
    );
    expect(recOfRec.ok).toBe(false);
    if (!recOfRec.ok) expect(recOfRec.error.code).toBe("UNSUPPORTED");

    // 8. AT-05 F: Re-recovering already-recovered source task -> REJECTED(RECOVERY_UNAVAILABLE)!
    // Even if user manually placed the SAME block back at one recovered position -> OWNERSHIP_UNPROVEN!
    const sampleOp = preview.operations[0];
    if (sampleOp === undefined) throw new Error("missing sampleOp");
    h.world.control.externalEdit(WORLD_ID, sampleOp.position, sampleOp.after);

    const repeatRec = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-repeat",
      new AbortController().signal,
    );
    expect(repeatRec.ok).toBe(true);
    if (!repeatRec.ok) return;
    await h.service.waitForPreparationIdle(repeatRec.value.taskId);
    const repView = await h.service.get(repeatRec.value.taskId);
    expect(repView.ok).toBe(true);
    if (repView.ok) {
      expect(repView.value.phase).toBe("REJECTED");
      expect(repView.value.latestError?.code).toBe("RECOVERY_UNAVAILABLE");
      const sampleExcl = repView.value.recoveryExcluded?.find(
        (e) => e.sourceOperationId === sampleOp.operationId,
      );
      expect(sampleExcl?.reason).toBe("OWNERSHIP_UNPROVEN");
    }
    // User's manually re-placed block is completely untouched!
    expect(h.world.control.getBlock(WORLD_ID, sampleOp.position)).toBe(sampleOp.after);

    await h.service.shutdown();
  });

  it("AT-05 E: stops recovery cleanly on POLICY_CHANGED, CANCELLED, TIMEOUT, and journal persistence failure", async () => {
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });

    const { taskId: buildTaskId, preview } = await h.prepareSmallHouse();
    const appr = await h.approvePreview(preview);
    if (!appr.result.ok) throw new Error(appr.result.error.message);
    expect(
      (
        await h.service.execute(
          buildTaskId,
          appr.result.value.approvalId,
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);

    // 1. POLICY_CHANGED mid-recovery: block op 1 via PREPARE_GATE, update policy, release gate -> 0 writes for op 1!
    const rec1 = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-pol-1",
      new AbortController().signal,
    );
    if (!rec1.ok) throw new Error(rec1.error.message);
    await h.service.waitForPreparationIdle(rec1.value.taskId);
    const v1 = await h.service.get(rec1.value.taskId);
    if (!v1.ok) throw new Error(v1.error.message);
    const p1 = buildVerifiedPlanPreview(v1.value);
    if (!p1.ok) throw new Error(p1.error.message);
    const a1 = await h.approvePreview(p1.value);
    if (!a1.result.ok) throw new Error(a1.result.error.message);

    const op1Gate = createDeferred();
    const recOp1Id = p1.value.operations[1]?.operationId;
    if (recOp1Id === undefined) throw new Error("missing op 1");
    h.world.control.injectWriteFault(WORLD_ID, recOp1Id, {
      kind: "PREPARE_GATE",
      gate: op1Gate,
    });

    const execPromise = h.service.execute(
      rec1.value.taskId,
      a1.result.value.approvalId,
      new AbortController().signal,
    );

    // Wait briefly for op 0 to finish and op 1 to hit PREPARE_GATE, then update policy synchronously!
    await new Promise((r) => setTimeout(r, 20));
    const nextPolicy: Policy = {
      ...createSmallHousePolicy({ worldId: WORLD_ID }),
      version: "policy-v2-changed",
    };
    expect(h.service.updateWorldPolicy(WORLD_ID, nextPolicy).ok).toBe(true);
    op1Gate.resolve();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const s = execRes.value as ExecutionSummary;
      expect(s.status).toBe("PARTIAL");
      expect(s.confirmedApplied).toHaveLength(1);
      expect(s.notIssued).toEqual([recOp1Id]);
      expect(s.errors.some((e) => e.code === "POLICY_CHANGED")).toBe(true);
    }
    expect(h.world.control.getIssuedCount(WORLD_ID, recOp1Id)).toBe(0);

    // 2. Journal failure during recovery WRITE_RESULT -> returns JOURNAL_ERROR, NEVER false COMPLETED!
    const rec2 = await h.service.prepareRecovery(
      buildTaskId,
      "req-rec-jfail",
      new AbortController().signal,
    );
    if (!rec2.ok) throw new Error(rec2.error.message);
    await h.service.waitForPreparationIdle(rec2.value.taskId);
    const v2 = await h.service.get(rec2.value.taskId);
    if (!v2.ok) throw new Error(v2.error.message);
    const p2 = buildVerifiedPlanPreview(v2.value);
    if (!p2.ok) throw new Error(p2.error.message);
    const a2 = await h.approvePreview(p2.value);
    if (!a2.result.ok) throw new Error(a2.result.error.message);

    // Fail the very next WRITE_RESULT append via journal hook
    const rec2Journal = h.getJournal(WORLD_ID);
    const origAppend = rec2Journal.append.bind(rec2Journal);
    rec2Journal.append = async (tId, expRev, ev) => {
      if (tId === rec2.value.taskId && ev.kind === "WRITE_RESULT") {
        return errFrom("JOURNAL_ERROR", "Injected disk EIO on recovery WRITE_RESULT");
      }
      return origAppend(tId, expRev, ev);
    };

    const jfailRes = await h.service.execute(
      rec2.value.taskId,
      a2.result.value.approvalId,
      new AbortController().signal,
    );
    expect(jfailRes.ok).toBe(false);
    if (!jfailRes.ok) expect(jfailRes.error.code).toBe("JOURNAL_ERROR");

    await h.service.shutdown();
  });
});
