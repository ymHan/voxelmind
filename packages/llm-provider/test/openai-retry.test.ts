import { openTestLedger, ledgerDiagnostic, ledgerClock, ledgerEpoch } from "./ledger-fixtures.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { TaskModelBudgetTracker, shouldRetryModelError } from "@voxelmind/agent-core";
import {
  costLimits,
  costMicroUsd,
  createOfflineOpenAIAdapter,
  type OpenAIDetailedResult,
  type OpenAISimulation,
  type OfflineRequest,
} from "@voxelmind/llm-provider";
import { ok } from "@voxelmind/shared";
import { envelope, fixture } from "./openai-fixtures.js";
import { stone, value, zero } from "./wire-fixtures.js";

const usage = { inputTokens: 500, outputTokens: 80 };
const cache = { read: 50, write30m: 20, write12h: 10 };
const cost = value(costMicroUsd(usage, cache));
const failure = (status: number) => ({ status, json: { error: {}, usage: envelope().usage } });

// 서비스의 공개 판단 함수와 실제 원장을 한 시도씩 구동한다. 시도 ID는 설계 본문과 독립적이다.
function scenario(
  first: Awaited<ReturnType<OpenAISimulation["respond"]>>,
  maxOutputTokens = 1000,
  time = ledgerClock(),
) {
  const { input, dir, consent, options } = fixture();
  const path = join(dir, "ledger");
  let ledger = value(openTestLedger(path, "create", time));
  onTestFinished(() => ledger.close());
  const limits = { maxCalls: 2, maxTokens: 8000 };
  const budget = new TaskModelBudgetTracker(limits);
  const controller = new AbortController();
  const respond = vi
    .fn<OpenAISimulation["respond"]>()
    .mockResolvedValueOnce(first)
    .mockResolvedValue({ json: envelope() });
  const issue = vi.fn((serialized: string, output: number) => {
    const requestId = String(budget.getSnapshot().callsUsed);
    const reserved = ledger.reserve({
      taskId: "task",
      requestId,
      limits,
      serialized,
      maxOutputTokens: output,
      evaluation: true,
      cacheMode: "12h",
    });
    if (!reserved.ok) return reserved;
    const issued = ledger.issue(requestId);
    if (!issued.ok) return issued;
    return ok(undefined);
  });
  const adapter = createOfflineOpenAIAdapter({ ...options, issue, respond, maxOutputTokens });
  async function attempt() {
    const { remainingCalls, remainingTokens, callsUsed } = budget.getSnapshot();
    const result = await adapter.generateDesignDetailed({
      ...input,
      signal: controller.signal,
      remainingCalls,
      remainingTokens,
    });
    if (respond.mock.calls.length > callsUsed) {
      const tokens = result.ok ? result.value.usage : result.usage;
      const settled = value(ledger.settle(String(callsUsed), tokens, result.cache));
      expect(settled.usageUncertain).toBe(result.usageUncertain);
      value(budget.recordDispatchedCall(tokens));
    }
    return result;
  }
  function retry(result: OpenAIDetailedResult, policyChanged = false) {
    if (result.ok) return;
    const allowed = shouldRetryModelError({
      error: result.error,
      retriesUsed: budget.getSnapshot().callsUsed - 1,
      cancelled: controller.signal.aborted,
      policyChanged,
      budget,
    });
    return allowed && !result.usageUncertain ? attempt() : undefined;
  }
  function restart() {
    ledger.close();
    ledger = value(openTestLedger(path, "resume", time));
    return ledger;
  }
  return { attempt, retry, ledger, restart, budget, respond, issue, consent, controller };
}

const next: OfflineRequest = {
  taskId: "task",
  requestId: "next",
  limits: { maxCalls: 2, maxTokens: 8000 },
  serialized: "x",
  maxOutputTokens: 1,
  evaluation: true,
  cacheMode: "12h",
};

it.each([429, 500, 502, 503, 504])(
  "사용량이 확정된 %i 뒤 한 번만 재시도하고 실제 비용을 정산한다",
  async (status) => {
    const s = scenario(failure(status));
    const first = await s.attempt();
    expect(first).toMatchObject({
      ok: false,
      usage,
      usageUncertain: false,
      error: { retryable: true },
    });
    expect(s.budget.getSnapshot()).toMatchObject({ remainingCalls: 1, remainingTokens: 7420 });
    expect(s.respond).toHaveBeenCalledTimes(1);
    expect(await s.retry(first)).toMatchObject({
      ok: true,
      value: { usage, design: { target: [{ block: stone, position: zero }] } },
    });
    expect(s.budget.getSnapshot()).toMatchObject({ remainingCalls: 0, remainingTokens: 6840 });
    expect(s.issue).toHaveBeenCalledTimes(2);
    expect(s.respond).toHaveBeenCalledTimes(2);
    const before = value(s.ledger.snapshot());
    expect(before.entries.map((e) => e.charged)).toEqual([cost, cost]);
    expect(value(s.ledger.settle("0", usage, cache))).toEqual(before.entries[0]);
    expect(s.ledger.settle("0", undefined).ok).toBe(false);
    expect(value(s.ledger.snapshot())).toEqual(before);
    expect(value(s.ledger.spending("task"))).toEqual({
      task: cost * 2,
      day: cost * 2,
      month: cost * 2,
      evaluation: cost * 2,
    });
    expect(s.ledger.reserve(next).ok).toBe(false);
  },
);

it("두 번째 실패 후 세 번째 호출과 예약이 차단된다", async () => {
  const s = scenario(failure(429));
  s.respond.mockResolvedValueOnce(failure(503));
  const second = await s.retry(await s.attempt());
  if (!second || second.ok) throw new Error();
  expect(second.error.retryable).toBe(true);
  expect(await s.retry(second)).toBeUndefined();
  expect(s.respond).toHaveBeenCalledTimes(2);
  expect(value(s.ledger.spending("task")).task).toBe(cost * 2);
  expect(s.restart().reserve(next).ok).toBe(false);
});

it.each([401, 403])("HTTP %i는 사용량이 확정돼도 재시도하지 않는다", async (status) => {
  const s = scenario(failure(status));
  const result = await s.attempt();
  expect(result).toMatchObject({ error: { code: "FORBIDDEN", retryable: false } });
  expect(await s.retry(result)).toBeUndefined();
  expect(s.respond).toHaveBeenCalledTimes(1);
  expect(value(s.ledger.spending("task")).task).toBe(cost);
});

it.each([429, 500])(
  "사용량 없는 %i는 최대액 정산 후 재시작해도 재시도하지 않는다",
  async (status) => {
    const s = scenario({ status, json: { error: {} } });
    const result = await s.attempt();
    expect(result).toMatchObject({ ok: false, error: { retryable: true }, usageUncertain: true });
    expect(result).not.toHaveProperty("usage");
    expect(s.budget.isUsageUncertain()).toBe(true);
    expect(await s.retry(result)).toBeUndefined();
    expect(s.respond).toHaveBeenCalledTimes(1);
    const restored = s.restart();
    const [entry] = value(restored.snapshot()).entries;
    expect(entry).toMatchObject({
      state: "uncertain",
      usageUncertain: true,
      charged: entry?.reserved,
    });
    expect(restored.reserve(next)).toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
  },
);

it("캐시 불명과 라우팅 불일치에서는 HTTP 오류의 확인된 합계와 차단을 복원한다", async () => {
  const base = envelope().usage;
  for (const extra of [
    { model: "unregistered" },
    {
      usage: {
        ...base,
        input_tokens_details: {
          cached_tokens: 0,
          cache_write_tokens: 0,
          cache_write_tokens_details: null,
        },
      },
    },
  ]) {
    const s = scenario({ status: 429, json: { usage: base, ...extra } });
    const result = await s.attempt();
    expect(
      result,
      JSON.stringify({
        calls: s.respond.mock.calls.length,
        code: result.ok ? undefined : result.error.code,
        ...ledgerDiagnostic(s.ledger),
      }),
    ).toMatchObject({ usage, usageUncertain: true, error: { retryable: false } });
    if ("model" in extra)
      expect(result).toMatchObject({ error: { message: "unexpectedModelRouting" } });
    expect(await s.retry(result)).toBeUndefined();
    expect(s.respond).toHaveBeenCalledTimes(1);
    const restored = s.restart();
    const [entry] = value(restored.snapshot()).entries;
    expect(entry).toMatchObject({
      outcome: { usage, cache: null },
      charged: entry?.reserved,
      usageUncertain: true,
    });
    expect(restored.reserve(next).ok).toBe(false);
  }
});

it("오류 응답에서 예약 초과를 기록하고 다른 작업의 신규 발행도 막는다", async () => {
  const s = scenario({ status: 500, json: { usage: envelope(undefined, 1001).usage } });
  const result = await s.attempt();
  expect(result).toMatchObject({
    error: { code: "LIMIT_EXCEEDED", retryable: false },
    usageUncertain: false,
  });
  expect(await s.retry(result)).toBeUndefined();
  expect(s.respond).toHaveBeenCalledTimes(1);
  const restored = s.restart();
  const actual = { ...usage, outputTokens: 1001 };
  expect(value(restored.snapshot()).entries).toMatchObject([
    {
      state: "overrun",
      outcome: { usage: actual },
      charged: value(costMicroUsd(actual, cache)),
    },
  ]);
  expect(restored.reserve({ ...next, taskId: "other" }).ok).toBe(false);
});

it("캐시를 끈 예약에서도 잘못된 캐시 내역을 재시작 시 0으로 간주하지 않는다", () => {
  const { dir } = fixture();
  const path = join(dir, "ledger");
  const ledger = value(openTestLedger(path, "create"));
  onTestFinished(ledger.close);
  value(
    ledger.reserve({
      ...next,
      serialized: "x".repeat(600),
      maxOutputTokens: 100,
      cacheMode: "off",
    }),
  );
  value(ledger.issue(next.requestId));
  const entry = value(ledger.settle(next.requestId, usage, { ...cache, read: 501 }));
  expect(entry).toMatchObject({
    state: "uncertain",
    usageUncertain: true,
    outcome: { usage, cache: null },
    charged: entry.reserved,
  });
  ledger.close();
  const restored = value(openTestLedger(path, "resume"));
  onTestFinished(restored.close);
  expect(value(restored.snapshot()).entries).toEqual([entry]);
  expect(restored.reserve({ ...next, requestId: "again" }).ok).toBe(false);
});

it("잘못된 설계도 관측 사용량으로 정산하고 채택·재시도하지 않는다", async () => {
  const s = scenario({ json: envelope("{") });
  const result = await s.attempt();
  expect(result).toMatchObject({
    ok: false,
    usage,
    usageUncertain: false,
    error: { code: "INVALID_INPUT" },
  });
  expect(await s.retry(result)).toBeUndefined();
  expect(value(s.ledger.spending("task")).task).toBe(cost);
  expect(s.respond).toHaveBeenCalledTimes(1);
});

it("취소·정책 변경과 재시도 직전 동의 철회가 추가 발행을 차단한다", async () => {
  const s = scenario(failure(429));
  const result = await s.attempt();
  expect(await s.retry(result, true)).toBeUndefined();
  writeFileSync(s.consent, "{}");
  expect(await s.retry(result)).toMatchObject({
    error: { code: "FORBIDDEN" },
    usage: { inputTokens: 0, outputTokens: 0 },
    usageUncertain: false,
  });
  s.controller.abort();
  expect(await s.retry(result)).toBeUndefined();
  expect(s.issue).toHaveBeenCalledTimes(1);
  expect(s.respond).toHaveBeenCalledTimes(1);
  expect(value(s.ledger.snapshot()).entries).toHaveLength(1);
});

it("잔여 토큰이 두 번째 예약에 부족하면 원장 요청 전에 중단한다", async () => {
  const s = scenario(failure(500), 5300);
  const first = await s.attempt();
  expect(s.budget.getRemainingTokens()).toBe(7420);
  expect(await s.retry(first)).toMatchObject({
    error: { code: "LIMIT_EXCEEDED" },
    usageUncertain: false,
  });
  expect(s.issue).toHaveBeenCalledTimes(1);
  expect(s.respond).toHaveBeenCalledTimes(1);
});

it("첫 실패 이후 다른 작업이 일간 잔액을 점유하면 두 번째 예약이 거절된다", async () => {
  const s = scenario(failure(429));
  const first = await s.attempt();
  for (let i = 0; i < 125; i++) {
    const id = "other-" + i;
    value(
      s.ledger.reserve({
        ...next,
        taskId: id,
        requestId: id,
        maxOutputTokens: i === 124 ? 5999 : 7999,
      }),
    );
  }
  const spent = value(s.ledger.spending("task"));
  expect(costLimits.day - spent.day).toBe(1000 - cost);
  expect(await s.retry(first)).toMatchObject({
    error: { code: "LIMIT_EXCEEDED" },
    usageUncertain: false,
  });
  expect(s.issue).toHaveBeenCalledTimes(2);
  expect(s.respond).toHaveBeenCalledTimes(1);
  expect(value(s.ledger.spending("task"))).toEqual(spent);
});

it("예약 전 시계 역행은 공급자 오류와 구분해 미발행·사용량 0으로 처리한다", async () => {
  const time = ledgerClock();
  const s = scenario(failure(429), 1000, time);
  time.set(ledgerEpoch - 1);
  const result = await s.attempt();
  expect(result).toMatchObject({
    ok: false,
    error: { code: "LIMIT_EXCEEDED" },
    callDispatched: false,
    usage: { inputTokens: 0, outputTokens: 0 },
    usageUncertain: false,
  });
  expect(s.respond).not.toHaveBeenCalled();
  expect(value(s.ledger.snapshot()).entries).toHaveLength(0);
  time.set(ledgerEpoch);
  await s.attempt();
  expect(s.respond).toHaveBeenCalledTimes(1);
});
