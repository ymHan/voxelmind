import { EVIDENCE_CONTRACT_VERSION, type ExecutionSummary, type TaskView } from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  createSmallHouseDesign,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

function renderSmallHouseAsciiLayers(
  getBlock: (x: number, y: number, z: number) => string,
): readonly string[] {
  const layers: string[] = [];
  for (let y = 0; y <= 3; y += 1) {
    const rows: string[] = [];
    for (let z = 0; z <= 4; z += 1) {
      let row = "";
      for (let x = 0; x <= 4; x += 1) {
        const b = getBlock(x, y, z);
        row += b === MOCK_STONE_BLOCK ? "S" : b === MOCK_OAK_PLANKS_BLOCK ? "O" : ".";
      }
      rows.push(row);
    }
    layers.push(rows.join("\n"));
  }
  return layers;
}

describe("@voxelmind/agent-core M2 07 reference small house 80-block placement & UNKNOWN/DELAYED_APPLY quarantine lifecycle", () => {
  it("AT-01: runs full prepare -> preview -> confirm -> approve -> execute -> 80 real MockWorldAdapter placements -> 100-cell verification & ASCII layers (0 writes before approval, EVALUATING not COMPLETED)", async () => {
    const h = await createApprovalExecutionHarness({ enableSequentialExecution: true });
    const { taskId, preview } = await h.prepareSmallHouse();

    // 0 writes before approval!
    expect(h.world.control.getIssuedCount()).toBe(0);
    expect(preview.target.length).toBe(100);
    expect(preview.changeCount).toBe(80);
    expect(preview.operations.length).toBe(80);
    expect(preview.target.filter((c) => c.block === MOCK_AIR_BLOCK).length).toBe(20);

    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;
    // Still 0 writes after approval before execute()!
    expect(h.world.control.getIssuedCount()).toBe(0);

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;

    const view = execRes.value as TaskView;
    expect(view.phase).toBe("EVALUATING");
    expect(view.progress).toEqual({ planned: 80, confirmedApplied: 80, unknown: 0 });
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(80);

    // Independently read live MockWorldAdapter across full 5x4x5 region and verify all 100 cells!
    const expectedDesign = createSmallHouseDesign();
    for (const cell of expectedDesign.target) {
      expect(h.world.control.getBlock("mc:house-world", cell.position)).toBe(cell.block);
    }

    // Verify exact layer-by-layer Y=0..3 ASCII map
    const layers = renderSmallHouseAsciiLayers((x, y, z) =>
      h.world.control.getBlock("mc:house-world", { x, y, z }),
    );
    expect(layers[0]).toBe(["SSSSS", "SSSSS", "SSSSS", "SSSSS", "SSSSS"].join("\n"));
    expect(layers[1]).toBe(["OO.OO", "O...O", "O...O", "O...O", "OOOOO"].join("\n"));
    expect(layers[2]).toBe(["OO.OO", "O...O", "O...O", "O...O", "OOOOO"].join("\n"));
    expect(layers[3]).toBe(["OOOOO", "OOOOO", "OOOOO", "OOOOO", "OOOOO"].join("\n"));

    // Outside region untouched
    expect(h.world.control.getBlock("mc:house-world", { x: 5, y: 0, z: 0 })).toBe(MOCK_AIR_BLOCK);
    expect(h.world.control.getBlock("mc:house-world", { x: 0, y: 4, z: 0 })).toBe(MOCK_AIR_BLOCK);

    await h.service.shutdown();
  });

  it("AT-10: handles UNKNOWN + DELAYED_APPLY in sequential executor -> quarantine -> blocked release before closure -> delayed apply -> CLOSURE_VERIFIED -> post-closure observation -> quarantine release", async () => {
    const h = await createApprovalExecutionHarness({ enableSequentialExecution: true });
    const { taskId, preview } = await h.prepareSmallHouse();
    const viewBefore = await h.service.get(taskId);
    if (!viewBefore.ok || !viewBefore.value.plan) throw new Error("missing plan");

    const op12 = viewBefore.value.plan.operations[12];
    if (!op12) throw new Error("missing op 12");

    // Inject DELAYED_APPLY on op12 (first 12 blocks apply cleanly, op12 is sent once with delayed apply -> UNKNOWN)
    h.world.control.injectWriteFault("mc:house-world", op12.operationId, {
      kind: "DELAYED_APPLY",
    });

    const approved = await h.approvePreview(preview);
    if (!approved.result.ok) throw new Error(approved.result.error.message);

    const execRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;

    const summary = execRes.value as ExecutionSummary;
    expect(summary.status).toBe("PARTIAL");
    expect(summary.confirmedApplied.length).toBe(12);
    expect(summary.unknown).toEqual([op12.operationId]);
    expect(h.world.control.getIssuedCount("mc:house-world", op12.operationId)).toBe(1);
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(13);

    // Re-calling execute() with same approvalId returns existing PARTIAL summary with 0 additional writes!
    const retryRes = await h.service.execute(
      taskId,
      approved.result.value.approvalId,
      new AbortController().signal,
    );
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect((retryRes.value as ExecutionSummary).status).toBe("PARTIAL");
    }
    expect(h.world.control.getIssuedCount("mc:house-world", op12.operationId)).toBe(1);
    expect(h.world.control.getIssuedCount("mc:house-world")).toBe(13);

    // World is quarantined -> new prepare() fails with WORLD_QUARANTINED!
    const blockedPrep = await h.service.prepare(
      { goal: "another", worldId: "mc:house-world", region: createSmallHouseRegion() },
      "req-blocked-by-quarantine",
      new AbortController().signal,
    );
    expect(blockedPrep.ok).toBe(false);
    if (!blockedPrep.ok) expect(blockedPrep.error.code).toBe("WORLD_QUARANTINED");

    // Block at op12 is still air before delayed write fires; releasing quarantine without closure MUST FAIL!
    expect(h.world.control.getBlock("mc:house-world", op12.position)).toBe(MOCK_AIR_BLOCK);
    const journal = h.getJournal("mc:house-world");
    const preCommitSeq = await journal.getCommitSeq("mc:house-world");
    if (!preCommitSeq.ok) throw new Error(preCommitSeq.error.message);

    const earlyRead = await h.world.readWithEvidence(
      "mc:house-world",
      createSmallHouseRegion(),
      new AbortController().signal,
    );
    if (!earlyRead.ok) throw new Error(earlyRead.error.message);

    const earlyRelease = await journal.releaseQuarantine({
      worldId: "mc:house-world",
      closed: [],
      observations: [
        {
          snapshot: earlyRead.value.snapshot,
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: earlyRead.value.observationId,
            worldId: "mc:house-world",
            region: earlyRead.value.snapshot.region,
            snapshotHash: earlyRead.value.snapshot.hash,
            startedAt: earlyRead.value.startedAt,
            observedAt: earlyRead.value.snapshot.observedAt,
            startedAfterCommitSeq: preCommitSeq.value,
            adapterProvenance: earlyRead.value.adapterProvenance,
            ...(earlyRead.value.causalSeq !== undefined
              ? { causalSeq: earlyRead.value.causalSeq }
              : {}),
          },
        },
      ],
    });
    expect(earlyRelease.ok).toBe(false);

    // Now the delayed write actually lands in the world and server closes it!
    expect(h.world.control.applyDelayedWrite("mc:house-world", op12.operationId)).toBe(true);
    expect(h.world.control.getBlock("mc:house-world", op12.position)).toBe(op12.after);

    const closedWrite = h.world.control.closeWrite("mc:house-world", op12.operationId, "APPLIED");
    const closureRecorded = await journal.recordClosureVerified({
      worldId: "mc:house-world",
      closed: closedWrite,
    });
    expect(closureRecorded.ok).toBe(true);
    if (!closureRecorded.ok) return;

    // Observe world AFTER closure commitSeq & causalSeq
    const afterCommitSeqRes = await journal.getCommitSeq("mc:house-world");
    if (!afterCommitSeqRes.ok) throw new Error(afterCommitSeqRes.error.message);

    const postRead = await h.world.readWithEvidence(
      "mc:house-world",
      createSmallHouseRegion(),
      new AbortController().signal,
    );
    if (!postRead.ok) throw new Error(postRead.error.message);

    const released = await journal.releaseQuarantine({
      worldId: "mc:house-world",
      closed: [closedWrite],
      observations: [
        {
          snapshot: postRead.value.snapshot,
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: postRead.value.observationId,
            worldId: "mc:house-world",
            region: postRead.value.snapshot.region,
            snapshotHash: postRead.value.snapshot.hash,
            startedAt: postRead.value.startedAt,
            observedAt: postRead.value.snapshot.observedAt,
            startedAfterCommitSeq: afterCommitSeqRes.value,
            adapterProvenance: postRead.value.adapterProvenance,
            ...(postRead.value.causalSeq !== undefined
              ? { causalSeq: postRead.value.causalSeq }
              : {}),
          },
        },
      ],
    });
    expect(released.ok).toBe(true);

    // Quarantine is now released, previous task remains PARTIAL (NEVER auto-COMPLETED!), total issues for op12 = 1!
    const qAfter = await journal.listQuarantined("mc:house-world");
    expect(qAfter.ok && qAfter.value.length).toBe(0);
    const oldTaskView = await h.service.get(taskId);
    expect(oldTaskView.ok && oldTaskView.value.phase).toBe("PARTIAL");
    expect(h.world.control.getIssuedCount("mc:house-world", op12.operationId)).toBe(1);

    await h.service.shutdown();
  });
});
