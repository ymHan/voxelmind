import {
  APPROVAL_WAIT_TIMEOUT_MS,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  type BuildPlan,
} from "@voxelmind/shared";
import {
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 06 AT-03 independent matrix & REVALIDATING handoff invariants", () => {
  it("AT-03 #1: missing approval (empty approvalId / unapproved task) -> APPROVAL_REQUIRED, 0 starts, 0 writes", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId } = await h.prepareSmallHouse();

    const emptyRes = await h.service.execute(taskId, "", new AbortController().signal);
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.error.code).toBe("APPROVAL_REQUIRED");

    const missingRes = await h.service.execute(
      taskId,
      "appr_missing_none",
      new AbortController().signal,
    );
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.error.code).toBe("APPROVAL_REQUIRED");

    const evs = await h.getJournal().read(taskId);
    expect(evs.ok && evs.value.filter((e) => e.kind === "EXECUTION_STARTED").length).toBe(0);
    expect(
      (await h.service.get(taskId)).ok &&
        ((await h.service.get(taskId)) as { ok: true; value: { phase: string } }).value.phase,
    ).toBe("AWAITING_APPROVAL");
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #2: mismatched approvalId -> APPROVAL_REQUIRED, original approval unconsumed, 0 starts, 0 writes", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    const wrongRes = await h.service.execute(
      taskId,
      "appr_wrong_forged_1234567890",
      new AbortController().signal,
    );
    expect(wrongRes.ok).toBe(false);
    if (!wrongRes.ok) expect(wrongRes.error.code).toBe("APPROVAL_REQUIRED");

    const mem = h.getJournal();
    expect(mem.control.isApprovalConsumed(taskId, issued.result.value.approvalId)).toBe(false);
    expect(mem.control.getTaskPhase(taskId)).toBe("AWAITING_APPROVAL");
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #3: expired approval -> APPROVAL_EXPIRED, EXPIRED phase, 0 starts, 0 writes", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS);
    const res = await h.service.execute(
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("APPROVAL_EXPIRED");

    const mem = h.getJournal();
    expect(mem.control.getTaskPhase(taskId)).toBe("EXPIRED");
    expect(mem.control.isApprovalConsumed(taskId, issued.result.value.approvalId)).toBe(false);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #4: different principal -> FORBIDDEN, approval unconsumed, 0 starts, 0 writes", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    const res = await h.service.executeForPrincipal(
      "other-uid-9999",
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("FORBIDDEN");

    const mem = h.getJournal();
    expect(mem.control.isApprovalConsumed(taskId, issued.result.value.approvalId)).toBe(false);
    expect(mem.control.getTaskPhase(taskId)).toBe("AWAITING_APPROVAL");
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #5 & #12: reusing approval from another task fails with APPROVAL_REQUIRED; new task/plan requires fresh approval", async () => {
    const h = await createApprovalExecutionHarness();
    const first = await h.prepareSmallHouse({ requestId: "req-at03-t1" });
    const issued1 = await h.approvePreview(first.preview);
    expect(issued1.result.ok).toBe(true);
    if (!issued1.result.ok) return;
    await h.service.cancel(first.taskId);

    const second = await h.prepareSmallHouse({ requestId: "req-at03-t2" });
    const reuseRes = await h.service.execute(
      second.taskId,
      issued1.result.value.approvalId,
      new AbortController().signal,
    );
    expect(reuseRes.ok).toBe(false);
    if (!reuseRes.ok) expect(reuseRes.error.code).toBe("APPROVAL_REQUIRED");

    // Re-approving second task succeeds
    const issued2 = await h.approvePreview(second.preview);
    expect(issued2.result.ok).toBe(true);
    if (!issued2.result.ok) return;
    const exec2 = await h.service.execute(
      second.taskId,
      issued2.result.value.approvalId,
      new AbortController().signal,
    );
    expect(exec2.ok).toBe(true);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #6 & #7: approval bound to different planHash or tampered plan content -> STALE_PLAN, 0 starts, 0 writes", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;

    // Simulate a substituted/re-hashed plan appended after approval (different planHash!)
    const viewRes = await h.service.get(taskId);
    expect(viewRes.ok && viewRes.value.plan !== undefined).toBe(true);
    if (!viewRes.ok || viewRes.value.plan === undefined) return;
    const origPlan = viewRes.value.plan;
    const alteredTarget = origPlan.target.map((c, idx) =>
      idx === 0 ? { ...c, block: MOCK_OAK_PLANKS_BLOCK } : c,
    );
    const alteredOps = origPlan.operations.map((op, idx) =>
      idx === 0 ? { ...op, after: MOCK_OAK_PLANKS_BLOCK } : op,
    );
    const alteredPlanNoHash = {
      schemaVersion: origPlan.schemaVersion,
      kind: origPlan.kind,
      taskId: origPlan.taskId,
      worldId: origPlan.worldId,
      region: origPlan.region,
      snapshotHash: origPlan.snapshotHash,
      policyVersion: origPlan.policyVersion,
      target: alteredTarget,
      operations: alteredOps,
    };
    const alteredPlan: BuildPlan = {
      ...alteredPlanNoHash,
      hash: computeBuildPlanHash(alteredPlanNoHash),
    };

    const mem = h.getJournal();
    const appendAltered = await mem.append(taskId, viewRes.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-tampered-plan-post-approval",
      at: h.clock.nowIso(),
      kind: "PLAN",
      payload: { plan: alteredPlan },
    });
    expect(appendAltered.ok).toBe(true);

    // Attempting execute with original approval now fails with STALE_PLAN!
    const execTampered = await h.service.execute(
      taskId,
      issued.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execTampered.ok).toBe(false);
    if (!execTampered.ok) {
      expect(execTampered.error.code).toBe("STALE_PLAN");
    }
    expect(mem.control.isApprovalConsumed(taskId, issued.result.value.approvalId)).toBe(false);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("AT-03 #8, #9, #10: post-approval world change (STALE_PLAN), policy change (POLICY_CHANGED), and capability/permission removal (UNSUPPORTED) -> 0 writes", async () => {
    // #8: World state changed after approval -> STALE_PLAN
    const h8 = await createApprovalExecutionHarness();
    const t8 = await h8.prepareSmallHouse();
    const a8 = await h8.approvePreview(t8.preview);
    expect(a8.result.ok).toBe(true);
    if (!a8.result.ok) return;
    h8.world.control.externalEdit("mc:house-world", { x: 2, y: 1, z: 0 }, MOCK_STONE_BLOCK);
    const e8 = await h8.service.execute(
      t8.taskId,
      a8.result.value.approvalId,
      new AbortController().signal,
    );
    expect(e8.ok).toBe(false);
    if (!e8.ok) expect(e8.error.code).toBe("STALE_PLAN");
    expect(h8.world.control.getIssuedCount()).toBe(0);
    await h8.service.shutdown();

    // #9: Policy changed after approval -> POLICY_CHANGED
    const h9 = await createApprovalExecutionHarness();
    const t9 = await h9.prepareSmallHouse();
    const a9 = await h9.approvePreview(t9.preview);
    expect(a9.result.ok).toBe(true);
    if (!a9.result.ok) return;
    h9.policies.set(
      "mc:house-world",
      createSmallHousePolicy({ worldId: "mc:house-world", version: "policy-v99" }),
    );
    const e9 = await h9.service.execute(
      t9.taskId,
      a9.result.value.approvalId,
      new AbortController().signal,
    );
    expect(e9.ok).toBe(false);
    if (!e9.ok) expect(e9.error.code).toBe("POLICY_CHANGED");
    expect(h9.world.control.getIssuedCount()).toBe(0);
    await h9.service.shutdown();

    // #10: Adapter write permission removed after approval -> UNSUPPORTED
    const h10 = await createApprovalExecutionHarness();
    const t10 = await h10.prepareSmallHouse();
    const a10 = await h10.approvePreview(t10.preview);
    expect(a10.result.ok).toBe(true);
    if (!a10.result.ok) return;
    h10.world.control.setCapabilities({
      ...h10.world.capabilities(),
      writableBlocks: [],
    });
    const e10 = await h10.service.execute(
      t10.taskId,
      a10.result.value.approvalId,
      new AbortController().signal,
    );
    expect(e10.ok).toBe(false);
    if (!e10.ok) expect(e10.error.code).toBe("UNSUPPORTED");
    expect(h10.world.control.getIssuedCount()).toBe(0);
    await h10.service.shutdown();
  });

  it("AT-03 #11 & Section 17 handoff: idempotent execute re-query returns existing executionId even after original approval expiry, keeps 0 writes, and stays cancellable", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();
    const issued = await h.approvePreview(preview);
    expect(issued.result.ok).toBe(true);
    if (!issued.result.ok) return;
    const approvalId = issued.result.value.approvalId;

    const firstExec = await h.service.execute(taskId, approvalId, new AbortController().signal);
    expect(firstExec.ok).toBe(true);
    if (!firstExec.ok || !("phase" in firstExec.value)) return;
    expect(firstExec.value.phase).toBe("REVALIDATING");
    const executionId = firstExec.value.executionId;
    expect(executionId).toBeDefined();

    // Advance clock PAST original approval expiresAt (+10 minutes!)
    await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS * 2);

    // Re-querying with SAME consumed approvalId & SAME principal succeeds and returns existing executionId!
    const reExec = await h.service.execute(taskId, approvalId, new AbortController().signal);
    expect(reExec.ok).toBe(true);
    if (reExec.ok && "phase" in reExec.value) {
      expect(reExec.value.executionId).toBe(executionId);
      expect(reExec.value.phase).toBe("REVALIDATING");
    }

    // Re-querying with DIFFERENT approvalId or DIFFERENT principal is blocked!
    const wrongAppr = await h.service.execute(
      taskId,
      "appr_other_1234567890",
      new AbortController().signal,
    );
    expect(wrongAppr.ok).toBe(false);
    if (!wrongAppr.ok) expect(wrongAppr.error.code).toBe("APPROVAL_REQUIRED");

    const wrongPrincipal = await h.service.executeForPrincipal(
      "other-uid-9999",
      taskId,
      approvalId,
      new AbortController().signal,
    );
    expect(wrongPrincipal.ok).toBe(false);
    if (!wrongPrincipal.ok) expect(wrongPrincipal.error.code).toBe("FORBIDDEN");

    // Task in REVALIDATING handoff remains explicitly cancellable -> CANCELLED with ExecutionSummary
    const cancelRes = await h.service.cancel(taskId);
    expect(cancelRes.ok && cancelRes.value.accepted).toBe(true);
    const afterCancel = await h.service.get(taskId);
    expect(afterCancel.ok).toBe(true);
    if (afterCancel.ok) {
      expect(afterCancel.value.phase).toBe("CANCELLED");
      expect(afterCancel.value.executionId).toBe(executionId);
      expect(afterCancel.value.result?.status).toBe("CANCELLED");
    }

    // Re-querying with consumed approvalId after cancel returns ExecutionSummary (0 extra starts, 0 writes)
    const afterCancelReExec = await h.service.execute(
      taskId,
      approvalId,
      new AbortController().signal,
    );
    expect(afterCancelReExec.ok).toBe(true);
    if (afterCancelReExec.ok && "status" in afterCancelReExec.value) {
      expect(afterCancelReExec.value.status).toBe("CANCELLED");
      expect(afterCancelReExec.value.executionId).toBe(executionId);
    }

    const evs = await h.getJournal().read(taskId);
    expect(evs.ok && evs.value.filter((e) => e.kind === "EXECUTION_STARTED").length).toBe(1);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });
});
