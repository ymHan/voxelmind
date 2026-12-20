import { buildVerifiedPlanPreview, createSignedConfirmationBoundary } from "@voxelmind/agent-core";
import {
  APPROVAL_WAIT_TIMEOUT_MS,
  JOURNAL_EVENT_SCHEMA_VERSION,
  SCHEMA_VERSION,
  doesApprovalMatchPlan,
  reassembleBuildPlanFromPages,
  validateApproval,
  type IssueApprovalInput,
  type OperationsPlanPage,
  type TargetPlanPage,
} from "@voxelmind/shared";
import { MOCK_STONE_BLOCK, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 06 trusted approval boundary, preview binding, and persistence", () => {
  it("fails closed when no trusted user confirmation verifier is configured and rejects bare confirmed/client-forged approvals", async () => {
    const h = await createApprovalExecutionHarness({ omitConfirmationVerifier: true });
    const { taskId, preview } = await h.prepareSmallHouse();

    // 1. No confirmation boundary -> FORBIDDEN (never auto-approves!)
    const proof = h.confirmationBoundary.confirmPreview({
      principalId: h.principalId,
      preview,
      confirmedAt: h.clock.nowIso(),
    });
    const noBoundaryRes = await h.service.issueApproval({
      taskId,
      planHash: preview.planHash,
      expectedRevision: preview.revision,
      confirmation: proof,
    });
    expect(noBoundaryRes.ok).toBe(false);
    if (!noBoundaryRes.ok) {
      expect(noBoundaryRes.error.code).toBe("FORBIDDEN");
    }

    // 2. Client attempting bare { confirmed: true } / forged approval / principalId / expiresAt -> FORBIDDEN
    const forgedInputs: unknown[] = [
      { taskId, planHash: preview.planHash, expectedRevision: preview.revision, confirmed: true },
      { taskId, planHash: preview.planHash, expectedRevision: preview.revision, approved: true },
      {
        taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        principalId: "spoofed-root",
        confirmation: proof,
      },
      {
        taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        expiresAt: "2099-01-01T00:00:00.000Z",
        confirmation: proof,
      },
      {
        taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        approvalId: "appr-client-chosen",
        confirmation: proof,
      },
      {
        taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        approval: { taskId, planHash: preview.planHash },
        confirmation: proof,
      },
    ];
    for (const bad of forgedInputs) {
      const res = await h.service.issueApproval(bad as IssueApprovalInput);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("FORBIDDEN");
      }
    }

    const events = await h.getJournal().read(taskId);
    expect(events.ok).toBe(true);
    if (events.ok) {
      expect(events.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(0);
    }
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("constructs Approval strictly from trusted service data, generates CSPRNG unpredictable approvalIds, persists APPROVAL v2 event, and clones defensively", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();

    // Preview contains all required fields (Section 5)
    expect(preview.taskId).toBe(taskId);
    expect(preview.worldId).toBe("mc:house-world");
    expect(preview.phase).toBe("AWAITING_APPROVAL");
    expect(preview.target).toHaveLength(100);
    expect(preview.operations).toHaveLength(80);
    expect(preview.changes).toHaveLength(80);
    expect(preview.changeCount).toBe(80);
    expect(preview.changes[0]?.before).toBe("minecraft:air");
    expect(preview.changes[0]?.after).toBe(MOCK_STONE_BLOCK);

    // Viewing preview alone produces 0 APPROVAL events in journal
    const beforeApprove = await h.getJournal().read(taskId);
    expect(
      beforeApprove.ok && beforeApprove.value.filter((e) => e.kind === "APPROVAL").length,
    ).toBe(0);

    // Issue approval through trusted confirmation boundary
    h.clock.advanceBothMs(10_000); // 10:00:10
    const { result } = await h.approvePreview(preview);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { approvalId, approval, revision } = result.value;
    expect(approvalId.startsWith("appr_")).toBe(true);
    expect(approvalId.length).toBeGreaterThanOrEqual(36);
    expect(approvalId.includes(taskId)).toBe(false);
    expect(validateApproval(approval).ok).toBe(true);
    expect(approval.taskId).toBe(taskId);
    expect(approval.planHash).toBe(preview.planHash);
    expect(approval.worldId).toBe("mc:house-world");
    expect(approval.snapshotHash).toBe(preview.snapshotHash);
    expect(approval.policyVersion).toBe(preview.policyVersion);
    expect(approval.principalId).toBe(h.principalId);
    // Issued at 10:00:10 -> capped at waiting deadline 10:05:00 (NOT 10:05:10!)
    expect(approval.expiresAt).toBe("2026-12-20T10:05:00.000Z");

    // Verify durable APPROVAL event schema v2 in journal
    const journalEvents = await h.getJournal().read(taskId);
    expect(journalEvents.ok).toBe(true);
    if (!journalEvents.ok) return;
    const approvalEvents = journalEvents.value.filter((e) => e.kind === "APPROVAL");
    expect(approvalEvents).toHaveLength(1);
    const ev = approvalEvents[0];
    expect(ev).toBeDefined();
    if (ev === undefined) return;
    expect(ev.schemaVersion).toBe(JOURNAL_EVENT_SCHEMA_VERSION);
    expect(ev.payload.approvalId).toBe(approvalId);
    const planEv = journalEvents.value.find((e) => e.kind === "PLAN");
    expect(planEv).toBeDefined();
    if (planEv !== undefined && planEv.kind === "PLAN") {
      expect(doesApprovalMatchPlan(ev.payload.approval, planEv.payload.plan)).toBe(true);
    }

    // Mutating returned approval object does NOT mutate stored journal approval
    (approval.region.min as { x: number }).x = 9999;
    const reread = await h.getJournal().read(taskId);
    expect(reread.ok).toBe(true);
    if (reread.ok) {
      const storedEv = reread.value.find((e) => e.kind === "APPROVAL");
      expect(storedEv?.kind === "APPROVAL" && storedEv.payload.approval.region.min.x).toBe(0);
    }

    // Entropy check across multiple tasks: all CSPRNG approvalIds are unique and non-sequential
    const ids = new Set<string>([approvalId]);
    await h.service.cancel(taskId);
    for (let i = 0; i < 12; i += 1) {
      const next = await h.prepareSmallHouse({ requestId: `req-entropy-${i}` });
      const issued = await h.approvePreview(next.preview);
      expect(issued.result.ok).toBe(true);
      if (issued.result.ok) {
        expect(ids.has(issued.result.value.approvalId)).toBe(false);
        expect(issued.result.value.approvalId.includes(next.taskId)).toBe(false);
        ids.add(issued.result.value.approvalId);
      }
      await h.service.cancel(next.taskId);
    }
    expect(ids.size).toBe(13);
    expect(revision).toBeGreaterThan(preview.revision);
    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("enforces preview-to-approval binding: rejects wrong taskId, wrong planHash, replayed preview, missing/duplicate/mixed-revision pages, forged proof, and wrong principal", async () => {
    const h = await createApprovalExecutionHarness();
    const first = await h.prepareSmallHouse({ requestId: "req-bind-1" });

    // 1. Forged confirmation proof from wrong secret -> FORBIDDEN
    const foreignBoundary = createSignedConfirmationBoundary();
    const forgedProof = foreignBoundary.confirmPreview({
      principalId: h.principalId,
      preview: first.preview,
      confirmedAt: h.clock.nowIso(),
    });
    const forgedRes = await h.service.issueApproval({
      taskId: first.taskId,
      planHash: first.preview.planHash,
      expectedRevision: first.preview.revision,
      confirmation: forgedProof,
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.error.code).toBe("FORBIDDEN");

    // 2. Wrong principal attempting approval -> FORBIDDEN
    const wrongPrincipalProof = h.confirmationBoundary.confirmPreview({
      principalId: "other-uid-9999",
      preview: first.preview,
      confirmedAt: h.clock.nowIso(),
    });
    const wrongPrincipalRes = await h.service.issueApprovalForPrincipal("other-uid-9999", {
      taskId: first.taskId,
      planHash: first.preview.planHash,
      expectedRevision: first.preview.revision,
      confirmation: wrongPrincipalProof,
    });
    expect(wrongPrincipalRes.ok).toBe(false);
    if (!wrongPrincipalRes.ok) expect(wrongPrincipalRes.error.code).toBe("FORBIDDEN");

    // 3. Different planHash -> STALE_PLAN
    const fakePlanHash = "f".repeat(64);
    const wrongHashProof = h.confirmationBoundary.confirmPreview({
      principalId: h.principalId,
      preview: { ...first.preview, planHash: fakePlanHash },
      confirmedAt: h.clock.nowIso(),
    });
    const wrongHashRes = await h.service.issueApproval({
      taskId: first.taskId,
      planHash: fakePlanHash,
      expectedRevision: first.preview.revision,
      confirmation: wrongHashProof,
    });
    expect(wrongHashRes.ok).toBe(false);
    if (!wrongHashRes.ok) expect(wrongHashRes.error.code).toBe("STALE_PLAN");

    // 4. Different taskId in confirmation -> STALE_PLAN
    const wrongTaskProof = h.confirmationBoundary.confirmPreview({
      principalId: h.principalId,
      preview: { ...first.preview, taskId: "task-other-999" },
      confirmedAt: h.clock.nowIso(),
    });
    const wrongTaskRes = await h.service.issueApproval({
      taskId: first.taskId,
      planHash: first.preview.planHash,
      expectedRevision: first.preview.revision,
      confirmation: wrongTaskProof,
    });
    expect(wrongTaskRes.ok).toBe(false);
    if (!wrongTaskRes.ok) expect(wrongTaskRes.error.code).toBe("STALE_PLAN");

    // 5. Cancel first task and prepare second task -> replaying first preview fails
    await h.service.cancel(first.taskId);
    const second = await h.prepareSmallHouse({ requestId: "req-bind-2" });
    const oldProof = h.confirmationBoundary.confirmPreview({
      principalId: h.principalId,
      preview: first.preview,
      confirmedAt: h.clock.nowIso(),
    });
    const replayOldRes = await h.service.issueApproval({
      taskId: second.taskId,
      planHash: second.preview.planHash,
      expectedRevision: second.preview.revision,
      confirmation: oldProof,
    });
    expect(replayOldRes.ok).toBe(false);
    if (!replayOldRes.ok) expect(replayOldRes.error.code).toBe("STALE_PLAN");

    // 6. Paginated plan reassembly strictness (missing page, duplicate page, mixed revision, mixed planHash)
    const viewRes = await h.service.get(second.taskId);
    expect(viewRes.ok && viewRes.value.plan !== undefined).toBe(true);
    if (!viewRes.ok || viewRes.value.plan === undefined) return;
    const plan = viewRes.value.plan;
    const descriptor = {
      taskId: second.taskId,
      planHash: plan.hash,
      revision: viewRes.value.revision,
      schemaVersion: SCHEMA_VERSION,
      kind: plan.kind,
      worldId: plan.worldId,
      region: plan.region,
      snapshotHash: plan.snapshotHash,
      policyVersion: plan.policyVersion,
      totalTargetCells: plan.target.length,
      totalOperations: plan.operations.length,
    };

    const tPage1: TargetPlanPage = {
      taskId: plan.taskId,
      planHash: plan.hash,
      revision: viewRes.value.revision,
      section: "target",
      offset: 0,
      totalCount: plan.target.length,
      nextOffset: 50,
      items: plan.target.slice(0, 50),
    };
    const tPage2: TargetPlanPage = {
      taskId: plan.taskId,
      planHash: plan.hash,
      revision: viewRes.value.revision,
      section: "target",
      offset: 50,
      totalCount: plan.target.length,
      nextOffset: null,
      items: plan.target.slice(50),
    };
    const oPage1: OperationsPlanPage = {
      taskId: plan.taskId,
      planHash: plan.hash,
      revision: viewRes.value.revision,
      section: "operations",
      offset: 0,
      totalCount: plan.operations.length,
      nextOffset: null,
      items: plan.operations,
    };

    // Valid reassembly succeeds
    const validReassembled = reassembleBuildPlanFromPages(descriptor, [tPage1, tPage2], [oPage1]);
    expect(validReassembled.ok).toBe(true);
    // Missing page -> INVALID_INPUT
    expect(reassembleBuildPlanFromPages(descriptor, [tPage1], [oPage1]).ok).toBe(false);
    // Duplicate page -> INVALID_INPUT
    expect(reassembleBuildPlanFromPages(descriptor, [tPage1, tPage1, tPage2], [oPage1]).ok).toBe(
      false,
    );
    // Mixed revision -> REVISION_CONFLICT
    const mixedRev = reassembleBuildPlanFromPages(
      descriptor,
      [tPage1, { ...tPage2, revision: viewRes.value.revision + 1 }],
      [oPage1],
    );
    expect(mixedRev.ok).toBe(false);
    if (!mixedRev.ok) expect(mixedRev.error.code).toBe("REVISION_CONFLICT");
    // Mixed planHash -> STALE_PLAN
    const mixedHash = reassembleBuildPlanFromPages(
      descriptor,
      [tPage1, { ...tPage2, planHash: first.preview.planHash }],
      [oPage1],
    );
    expect(mixedHash.ok).toBe(false);
    if (!mixedHash.ok) expect(mixedHash.error.code).toBe("STALE_PLAN");

    // 7. Cancel during preview -> preview & approval fail cleanly
    await h.service.cancel(second.taskId);
    const cancelledView = await h.service.get(second.taskId);
    expect(cancelledView.ok).toBe(true);
    if (cancelledView.ok) {
      expect(buildVerifiedPlanPreview(cancelledView.value).ok).toBe(false);
    }
    const approveAfterCancel = await h.approvePreview(second.preview);
    expect(approveAfterCancel.result.ok).toBe(false);
    if (!approveAfterCancel.result.ok) {
      expect(approveAfterCancel.result.error.code).toBe("CANCELLED");
    }

    // 8. Expiration during preview -> approval fails with APPROVAL_TIMEOUT
    const third = await h.prepareSmallHouse({ requestId: "req-bind-3" });
    await h.scheduler.advanceAndFlush(h.clock, APPROVAL_WAIT_TIMEOUT_MS);
    const approveAfterExpire = await h.approvePreview(third.preview);
    expect(approveAfterExpire.result.ok).toBe(false);
    if (!approveAfterExpire.result.ok) {
      expect(approveAfterExpire.result.error.code).toBe("APPROVAL_TIMEOUT");
    }

    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });

  it("handles journal write failure without in-memory approval leak, supports idempotent retry after response loss, and blocks contradictory concurrent approvals", async () => {
    const h = await createApprovalExecutionHarness();
    const { taskId, preview } = await h.prepareSmallHouse();

    // 1. Journal error before APPROVAL commit -> returns JOURNAL_ERROR and 0 usable approvals
    h.journalHooks.failAppendOnKindOnce = "APPROVAL";
    const failedApprove = await h.approvePreview(preview, { confirmationId: "conf-fail-1" });
    expect(failedApprove.result.ok).toBe(false);
    if (!failedApprove.result.ok) {
      expect(failedApprove.result.error.code).toBe("JOURNAL_ERROR");
    }
    const eventsAfterFail = await h.getJournal().read(taskId);
    expect(
      eventsAfterFail.ok && eventsAfterFail.value.filter((e) => e.kind === "APPROVAL").length,
    ).toBe(0);

    // 2. APPROVAL commits durably, then response is lost -> retrying same confirmationId returns EXACT same approvalId!
    h.journalHooks.failAppendAfterCommitOnKindOnce = "APPROVAL";
    const lostResp = await h.approvePreview(preview, { confirmationId: "conf-idemp-1" });
    expect(lostResp.result.ok).toBe(false);
    if (!lostResp.result.ok) {
      expect(lostResp.result.error.code).toBe("JOURNAL_ERROR");
    }

    const retried = await h.approvePreview(preview, { confirmationId: "conf-idemp-1" });
    expect(retried.result.ok).toBe(true);
    if (!retried.result.ok) return;
    const persistedApprovalId = retried.result.value.approvalId;

    // 3. Submitting a DIFFERENT confirmationId on the same task is rejected (no contradictory approvals!)
    const secondDistinct = await h.approvePreview(preview, { confirmationId: "conf-distinct-2" });
    expect(secondDistinct.result.ok).toBe(false);
    if (!secondDistinct.result.ok) {
      expect(secondDistinct.result.error.code).toBe("REVISION_CONFLICT");
    }
    // Even with updated revision, a second active approval for the same task is blocked
    const updatedView = await h.service.get(taskId);
    expect(updatedView.ok).toBe(true);
    if (updatedView.ok) {
      const updatedPreview = buildVerifiedPlanPreview(updatedView.value);
      expect(updatedPreview.ok).toBe(true);
      if (updatedPreview.ok) {
        const dupWithUpdatedRev = await h.approvePreview(updatedPreview.value, {
          confirmationId: "conf-distinct-3",
        });
        expect(dupWithUpdatedRev.result.ok).toBe(false);
        if (!dupWithUpdatedRev.result.ok) {
          expect(dupWithUpdatedRev.result.error.code).toBe("REVISION_CONFLICT");
        }
      }
    }

    const finalEvents = await h.getJournal().read(taskId);
    expect(finalEvents.ok).toBe(true);
    if (finalEvents.ok) {
      const apprEvs = finalEvents.value.filter((e) => e.kind === "APPROVAL");
      expect(apprEvs).toHaveLength(1);
      expect(apprEvs[0]?.payload.approvalId).toBe(persistedApprovalId);
    }

    // 4. Policy change / OS lock loss / Quarantine block approval issuance
    await h.service.cancel(taskId);
    const p2 = await h.prepareSmallHouse({ requestId: "req-policy-block" });
    h.policies.set(
      "mc:house-world",
      createSmallHousePolicy({
        worldId: "mc:house-world",
        version: "policy-v2-changed",
      }),
    );
    const policyBlocked = await h.approvePreview(p2.preview);
    expect(policyBlocked.result.ok).toBe(false);
    if (!policyBlocked.result.ok) {
      expect(policyBlocked.result.error.code).toBe("POLICY_CHANGED");
    }

    // Restore policy, lose OS lock -> JOURNAL_ERROR
    h.policies.set("mc:house-world", createSmallHousePolicy({ worldId: "mc:house-world" }));
    h.loseLock("mc:house-world");
    const lockLostRes = await h.approvePreview(p2.preview);
    expect(lockLostRes.result.ok).toBe(false);
    if (!lockLostRes.result.ok) {
      expect(lockLostRes.result.error.code).toBe("JOURNAL_ERROR");
    }

    expect(h.world.control.getIssuedCount()).toBe(0);
    await h.service.shutdown();
  });
});
