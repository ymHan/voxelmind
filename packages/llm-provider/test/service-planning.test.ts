import { expect, it, vi, afterEach, onTestFailed } from "vitest";
import { buildVerifiedPlanPreview } from "@voxelmind/agent-core";
import { costMicroUsd, offlineProfile, registeredModel } from "@voxelmind/llm-provider";
import { cases, sample } from "./eval-fixtures.js";
import { envelope } from "./openai-fixtures.js";
import { harness } from "./service-fixtures.js";
import { air, stone, value, v, wood, set, wire, box, scope } from "./wire-fixtures.js";

afterEach(() => vi.unstubAllGlobals());

for (const [example, base] of [
  ...cases.map((item) => [item, air] as const),
  [cases[0], stone] as const,
]) {
  it(
    example.id + " " + base + " 관찰부터 영속 계획, 독립 승인, 실행과 전체 목표 확인까지 완료한다",
    // 파일 저널에 55~168건을 동기화하는 네 시험만 대상이다. 병렬 측정 최장 9.908초에 여유를 둔다.
    { timeout: 15_000 },
    async () => {
      const start = performance.now();
      let stage = "start";
      let status = "";
      onTestFailed(() => {
        console.error(
          JSON.stringify({
            example: example.id,
            stage,
            status,
            elapsedMs: Math.round(performance.now() - start),
          }),
        );
      });
      const network = vi.fn(() => {
        throw new Error();
      });
      vi.stubGlobal("fetch", network);
      const origin = v(-34567, 70, 12345);
      const { snapshot, policy, raw } = sample(example, origin, base);
      const h = await harness({ policy, respond: async () => ({ json: envelope(raw, 600) }) });
      const outside = v(origin.x - 1, origin.y, origin.z);
      h.world.control.seedBlocks(policy.worldId, [
        ...snapshot.cells,
        { position: outside, block: wood },
      ]);
      const changes = base === stone ? 55 : example.changes;
      const goal = example.id === "EVAL-N03" ? "돌 창고를 지어 줘" : h.request.goal;
      stage = "prepare";
      const view = await h.prepare("build", goal);
      status = h.diagnostic(view);
      stage = "preview";
      const { taskId } = view;
      expect(view, status).toMatchObject({ phase: "AWAITING_APPROVAL" });
      const preview = value(buildVerifiedPlanPreview(view));
      const events = await h.events(taskId);
      expect(events.filter((e) => e.kind === "PLAN")).toMatchObject([
        { payload: { plan: view.plan } },
      ]);
      const authorized = events.some((e) => e.kind === "APPROVAL");
      expect(authorized).toBe(false);
      expect(preview.changeCount).toBe(changes);
      expect(preview.target).toHaveLength(example.floor + example.timber + example.empty);
      expect(h.world.control.getReadCount()).toBe(1);
      expect(h.world.control.getIssuedCount()).toBe(0);
      expect(await h.service.execute(taskId, "unapproved", h.signal)).toMatchObject({
        error: { code: "APPROVAL_REQUIRED" },
      });
      expect(h.world.control.getIssuedCount()).toBe(0);

      expect(h.respond).toHaveBeenCalledTimes(1);
      const body = h.respond.mock.calls[0]?.[0] ?? "";
      const data = JSON.parse(JSON.parse(body).input);
      expect(data.goal).toBe(goal);
      expect(data.regionSize).toEqual({
        dx: example.size[0],
        dy: example.size[1],
        dz: example.size[2],
      });
      expect(data.relativeCompressedBlocks.exceptions).toHaveLength(base === stone ? 25 : 0);
      expect(Object.keys(data)).toEqual([
        "goal",
        "regionSize",
        "relativeCompressedBlocks",
        "allowedBlocks",
      ]);
      for (const secret of [
        taskId,
        h.principalId,
        policy.worldId,
        h.dir,
        "34567",
        "12345",
        "synthetic",
        "metadata",
        "tools",
        "approval",
        "ledger",
      ])
        expect(body).not.toContain(secret);
      const usage = { inputTokens: 500, outputTokens: 600 };
      const cache = { read: 50, write30m: 20, write12h: 10 };
      const charged = value(costMicroUsd(usage, cache));
      const [entry] = h.entries();
      expect(h.entries()).toHaveLength(1);
      expect(entry).toMatchObject({
        state: "settled",
        charged,
        outcome: { usage, cache },
        reservation: { inputTokens: Buffer.byteLength(body), outputTokens: 1000 },
      });
      expect(h.audit(taskId)).toMatchObject([
        {
          ...usage,
          modelCallsUsed: 1,
          tokensUsed: 1100,
          remainingTokens: 6900,
          remainingCalls: 1,
          usageUncertain: false,
          retry: false,
          callDispatched: true,
          outcome: "SUCCESS",
          elapsedMs: expect.any(Number),
          model: {
            provider: "openai",
            modelId: registeredModel.model,
            llmProfile: "offline",
            reservedMicroUsd: entry?.reserved,
            chargedMicroUsd: charged,
            settlement: "settled",
            cacheReadTokens: 50,
            cacheWrite30mTokens: 20,
            cacheWrite12hTokens: 10,
            reasoningTokens: 10,
          },
        },
      ]);
      expect(JSON.stringify(h.service.getTaskAuditLog(taskId))).not.toContain(goal);
      expect(await h.start("build", goal)).toBe(taskId);
      expect(h.respond).toHaveBeenCalledTimes(1);
      stage = "approve";
      const confirmation = h.boundary.confirmPreview({
        principalId: h.principalId,
        preview,
        confirmedAt: new Date().toISOString(),
      });
      const approval = value(
        await h.service.issueApproval({
          taskId,
          planHash: preview.planHash,
          expectedRevision: preview.revision,
          confirmation,
        }),
      );
      expect(h.world.control.getIssuedCount()).toBe(0);
      stage = "execute";
      const result = value(await h.service.execute(taskId, approval.approvalId, h.signal));
      stage = "verify";
      expect(result).toMatchObject({
        status: "COMPLETED",
        targetMismatches: [],
        targetUnverified: [],
        unknown: [],
      });
      expect(value(await h.service.get(taskId)).phase).toBe("COMPLETED");
      expect(h.world.control.getIssuedCount()).toBe(changes);
      for (const cell of preview.target)
        expect(h.world.control.getBlock(policy.worldId, cell.position)).toBe(cell.block);
      expect(h.world.control.getBlock(policy.worldId, outside)).toBe(wood);
      expect(h.entries()).toEqual([entry]);
      expect(network).not.toHaveBeenCalled();
      expect(offlineProfile.providerVerified).toBe(false);
    },
  );
}

it.each([
  [
    "모호함",
    JSON.stringify({ status: "NEEDS_INPUT", summary: "", reason: "private", primitives: [] }),
    "NEEDS_INPUT",
    "NEEDS_INPUT",
  ],
  ["잘못된 JSON", "{", "FAILED", "INVALID_INPUT"],
  ["영역 밖", wire(set(v(6, 0, 0))), "REJECTED", "OUT_OF_BOUNDS"],
  ["미허용 블록", wire(set(undefined, "minecraft:tnt")), "REJECTED", "FORBIDDEN"],
  ["변경 초과", wire(box("fill_box", undefined, v(8, 8, 8))), "FAILED", "LIMIT_EXCEEDED"],
])("%s 설계는 정산 후 계획 채택을 차단한다", async (_, raw, phase, code) => {
  const policy = code === "OUT_OF_BOUNDS" ? scope(v(4, 3, 4)).policy : scope().policy;
  const h = await harness({ policy, respond: async () => ({ json: envelope(raw) }) });
  const view = await h.prepare();
  expect(view, h.diagnostic(view)).toMatchObject({ phase, latestError: { code } });
  expect(view.plan).toBeUndefined();
  expect(h.respond, h.diagnostic(view)).toHaveBeenCalledTimes(1);
  expect(h.entries()).toMatchObject([
    { state: "settled", outcome: { usage: { inputTokens: 500, outputTokens: 80 } } },
  ]);
  expect(h.world.control.getIssuedCount()).toBe(0);
});
