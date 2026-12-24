import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { checkLifecycle, registeredModel } from "@voxelmind/llm-provider";
import { errFrom } from "@voxelmind/shared";
import { envelope, fixture } from "./openai-fixtures.js";
import { harness } from "./service-fixtures.js";
import { scope, value } from "./wire-fixtures.js";

afterEach(() => vi.restoreAllMocks());

const privateText = "Authorization: Bearer synthetic-provider-confidential";
const failure = (status: number, confirmed = true) => ({
  status,
  json: { error: { message: privateText }, ...(confirmed ? { usage: envelope().usage } : {}) },
});

it.each(["미확보", "철회", "전송 범위", "모델", "공급자"])(
  "동의 %s 변경은 발행 및 비용을 차단한다",
  async (kind) => {
    const h = await harness();
    if (kind === "철회") {
      const first = await h.prepare("before");
      expect(first.phase).toBe("AWAITING_APPROVAL");
      expect(value(await h.service.cancel(first.taskId)).accepted).toBe(true);
      h.respond.mockClear();
    }
    if (kind === "미확보" || kind === "철회") unlinkSync(h.consent);
    else {
      const record = JSON.parse(readFileSync(h.consent, "utf8"));
      const key =
        kind === "모델" ? "model" : kind === "공급자" ? "provider" : "transmissionScopeHash";
      writeFileSync(h.consent, JSON.stringify({ ...record, [key]: "changed" }));
    }
    const before = h.entries();
    const view = await h.prepare();
    expect(view).toMatchObject({ phase: "REJECTED", latestError: { code: "FORBIDDEN" } });
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.entries()).toEqual(before);
    expect(h.audit(view.taskId)).toMatchObject([
      { callDispatched: false, modelCallsUsed: 0, tokensUsed: 0, remainingCalls: 2 },
    ]);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

it.each([
  [{ ...registeredModel, provider: "other" }, "UNSUPPORTED"],
  [{ ...registeredModel, model: "other" }, "UNSUPPORTED"],
  [{ ...registeredModel, endpoint: "https://other.invalid" }, "INVALID_INPUT"],
])("설정 변경과 임의 엔드포인트를 거절하고 대체 호출을 하지 않는다 (%#)", async (config, code) => {
  const h = await harness();
  const { provider, model } = config;
  writeFileSync(
    join(h.dir, "provider.json"),
    JSON.stringify({
      provider,
      model,
      ...("endpoint" in config ? { endpoint: config.endpoint } : {}),
    }),
  );
  const view = await h.prepare();
  expect(view.latestError?.code).toBe(code);
  expect(view.plan).toBeUndefined();
  expect(h.respond).not.toHaveBeenCalled();
  expect(h.entries()).toHaveLength(0);
});

it("모델 수명 종료와 가용성 오류에서도 다른 경로로 대체하지 않는다", async () => {
  const { options } = fixture();
  const ended = checkLifecycle({ ...registeredModel, lifecycleStatus: "sunset" });
  if (ended.ok) throw new Error();
  for (const denial of [ended, errFrom("PROVIDER_ERROR", "모의 공급자 중단")]) {
    const h = await harness({ config: { ...options.config, authorize: () => denial } });
    const view = await h.prepare();
    expect(view.latestError?.code).toBe(denial.error.code);
    expect(view.plan).toBeUndefined();
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.entries()).toHaveLength(0);
  }
});

it("API 인증·승인·사용자·경로·좌표가 포함된 목표와 설정 주입을 발행 전에 차단한다", async () => {
  const h = await harness();
  for (const goal of [
    privateText,
    "approvalId=private",
    "principalId=private",
    h.principalId,
    "plotId=private",
    "projectId=private",
    "/home/private/file",
    "-34567 70 12345",
    "worldId=private",
  ]) {
    const view = await h.prepare("guard-" + h.world.control.getReadCount(), goal);
    expect(view.latestError?.code).toBe("FORBIDDEN");
    expect(
      JSON.stringify([view.latestError, h.service.getTaskAuditLog(view.taskId)]),
    ).not.toContain(goal);
  }
  const injected = { ...h.request, endpoint: "https://other.invalid" };
  expect(await h.service.prepare(injected, "bad", h.signal)).toMatchObject({
    error: { code: "INVALID_INPUT" },
  });
  expect(h.entries()).toHaveLength(0);
  expect(h.respond).not.toHaveBeenCalled();
  expect(h.world.control.getIssuedCount()).toBe(0);
});

it.each([401, 403, 429, 500, 502, 503, 408, 504])(
  "HTTP %i 확정 실패는 서비스에서만 정책에 따라 재시도한다",
  async (status) => {
    let calls = 0;
    const sink: string[] = [];
    const h = await harness(
      { respond: async () => (++calls === 1 ? failure(status) : { json: envelope() }) },
      { onAuditLog: (event) => sink.push(JSON.stringify(event)) },
    );
    const view = await h.prepare();
    const denied = status === 401 || status === 403;
    const expected = denied ? 1 : 2;
    const code = denied
      ? "FORBIDDEN"
      : status === 408 || status === 504
        ? "TIMEOUT"
        : "PROVIDER_ERROR";
    expect(view.phase).toBe(denied ? "REJECTED" : "AWAITING_APPROVAL");
    expect(h.respond).toHaveBeenCalledTimes(expected);
    expect(h.entries().map((e) => e.state)).toEqual(Array(expected).fill("settled"));
    const audit = h.audit(view.taskId);
    expect(audit).toHaveLength(expected);
    expect(audit[0]).toMatchObject({
      errorCode: code,
      outcome: "FAILED",
      modelCallsUsed: 1,
      retry: false,
      tokensUsed: 580,
      usageUncertain: false,
    });
    if (!denied)
      expect(audit[1]).toMatchObject({
        retry: true,
        outcome: "SUCCESS",
        modelCallsUsed: 2,
        tokensUsed: 1160,
        remainingTokens: 6840,
        remainingCalls: 0,
      });
    expect(value(h.ledger.spending(view.taskId)).task).toBe(expected * 88);
    expect(
      JSON.stringify([h.service.getTaskAuditLog(view.taskId), view.latestError]),
    ).not.toContain(privateText);
    expect(sink.join("")).not.toContain(privateText);
    expect(sink.join("")).not.toContain(h.request.goal);
    expect(sink.some((line) => line.includes("chargedMicroUsd"))).toBe(true);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

it("연속 실패와 재시도 동의 철회를 각 시도에서 처리한다", async () => {
  for (const revoke of [false, true]) {
    const h = await harness({
      respond: async () => {
        if (revoke) unlinkSync(h.consent);
        return failure(503);
      },
    });
    const view = await h.prepare();
    expect(view.latestError?.code).toBe(revoke ? "FORBIDDEN" : "PROVIDER_ERROR");
    expect(view.plan).toBeUndefined();
    expect(h.respond).toHaveBeenCalledTimes(revoke ? 1 : 2);
    expect(h.entries()).toHaveLength(revoke ? 1 : 2);
    expect(h.audit(view.taskId).at(-1)).toMatchObject({
      retry: true,
      callDispatched: !revoke,
      modelCallsUsed: revoke ? 1 : 2,
    });
    expect(h.world.control.getIssuedCount()).toBe(0);
  }
});

it("예약 직후 철회된 동의와 변경된 동일 버전 정책을 재검사해 예약만 반환한다", async () => {
  for (const revoke of [true, false]) {
    const h = await harness(
      {},
      {
        beforeVerify: async () => {
          if (revoke) unlinkSync(h.consent);
          else
            value(h.service.updateWorldPolicy(h.policy.worldId, { ...h.policy, maxTokens: 7999 }));
        },
      },
    );
    const view = await h.prepare();
    expect(view.latestError?.code).toBe(revoke ? "FORBIDDEN" : "POLICY_CHANGED");
    expect(h.entries()).toMatchObject([{ state: "released", charged: 0, issueRecordedAt: null }]);
    expect(h.audit(view.taskId)).toMatchObject([
      { callDispatched: false, modelCallsUsed: 0, model: { settlement: "released" } },
    ]);
    expect(h.respond).not.toHaveBeenCalled();
    expect(view.plan).toBeUndefined();
  }
});

it("토큰 한도와 재시도 전체 예약이 맞지 않으면 추가 발행을 차단한다", async () => {
  for (const maxTokens of [100, 3500]) {
    const h = await harness({
      policy: { ...scope().policy, maxTokens },
      respond: async () => failure(429),
    });
    const view = await h.prepare();
    expect(view.latestError?.code).toBe("LIMIT_EXCEEDED");
    const calls = maxTokens === 100 ? 0 : 1;
    expect(h.respond).toHaveBeenCalledTimes(calls);
    expect(h.entries()).toHaveLength(calls);
    expect(h.audit(view.taskId).at(-1)).toMatchObject({
      callDispatched: false,
      tokensUsed: calls * 580,
      modelCallsUsed: calls,
    });
  }
});
