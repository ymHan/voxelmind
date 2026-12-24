import { openTestLedger } from "./ledger-fixtures.js";
import { getEventListeners } from "node:events";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Responses } from "openai/resources/responses/responses";
import { errFrom, ok } from "@voxelmind/shared";
import { createOfflineOpenAIAdapter, costMicroUsd } from "@voxelmind/llm-provider";
import { envelope, fixture } from "./openai-fixtures.js";
import { value } from "./wire-fixtures.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const limits = { maxCalls: 2, maxTokens: 8000 };
const zero = { inputTokens: 0, outputTokens: 0 };

it("예약 직후 취소하면 미발행 예약만 한 번 반환하고 SDK를 시작하지 않는다", async () => {
  const { dir, options, input } = fixture();
  const ledger = value(openTestLedger(join(dir, "ledger"), "create"));
  onTestFinished(ledger.close);
  const controller = new AbortController();
  const create = vi.spyOn(Responses.prototype, "create");
  const respond = vi.fn(options.respond);
  const adapter = createOfflineOpenAIAdapter({
    ...options,
    respond,
    issue: (serialized, maxOutputTokens) => {
      value(
        ledger.reserve({
          taskId: "a",
          requestId: "a1",
          serialized,
          maxOutputTokens,
          limits,
          cacheMode: "12h",
          evaluation: true,
        }),
      );
      controller.abort();
      return ok(undefined);
    },
  });
  const result = await adapter.generateDesignDetailed({ ...input, signal: controller.signal });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "CANCELLED", retryable: false },
    usage: zero,
    usageUncertain: false,
  });
  expect(create).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
  value(ledger.release("a1"));
  expect(ledger.release("a1").ok).toBe(false);
  expect(ledger.settle("a1", zero).ok).toBe(false);
  expect(value(ledger.spending("a")).task).toBe(0);
});

it("발행 전 예외와 권한 거절에서 원본을 숨기고 미전송으로 반환한다", async () => {
  const respond = vi.fn();
  for (const issue of [
    () => {
      throw new Error("private");
    },
    () => errFrom("FORBIDDEN", "private", true),
  ]) {
    const { adapter, input } = fixture({ issue, respond });
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({
      ok: false,
      error: { retryable: false },
      usage: zero,
      usageUncertain: false,
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(getEventListeners(input.signal, "abort")).toHaveLength(0);
  }
  expect(respond).not.toHaveBeenCalled();
});

it.each(["CANCELLED", "TIMEOUT"])(
  "%s가 먼저 중단한 호출의 늦은 성공·실패를 폐기하고 타이머를 정리한다",
  async (code) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    const ready = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<{ json: unknown }>();
    const respond = vi.fn((_body: string, signal: AbortSignal) => {
      ready.resolve(signal);
      return reply.promise;
    });
    const { adapter, input } = fixture({ respond });
    const pending = adapter.generateDesignDetailed({ ...input, signal: controller.signal });
    const signal = await ready.promise;
    vi.advanceTimersByTime(9999);
    expect(signal.aborted).toBe(false);
    if (code === "CANCELLED") controller.abort();
    vi.advanceTimersByTime(1);
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      error: { code, retryable: code === "TIMEOUT" },
      usageUncertain: true,
    });
    expect(signal.aborted).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    if (code === "CANCELLED") reply.reject(new Error("late"));
    else reply.resolve({ json: envelope() });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).not.toHaveProperty("usage");
    expect(result).not.toHaveProperty("value");
    expect(respond).toHaveBeenCalledTimes(1);
  },
);

it("관측 직후 취소는 설계만 폐기하고 확인한 사용량과 캐시를 보존한다", async () => {
  const controller = new AbortController();
  const { adapter, input } = fixture({
    respond: async () => ({
      json: {
        ...envelope(),
        toJSON() {
          controller.abort();
          return envelope();
        },
      },
    }),
  });
  const result = await adapter.generateDesignDetailed({ ...input, signal: controller.signal });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "CANCELLED", retryable: false },
    usageUncertain: false,
    usage: { inputTokens: 500, outputTokens: 80 },
    cache: { read: 50, write30m: 20, write12h: 10 },
  });
  expect(result).not.toHaveProperty("value");
});

it("동일 본문 A·B의 예약과 정산을 분리하고 완료 후 취소·중복 응답을 무시한다", async () => {
  const { dir, options, input } = fixture();
  const ledger = value(openTestLedger(join(dir, "ledger"), "create"));
  onTestFinished(ledger.close);
  const settle = vi.spyOn(ledger, "settle");
  function start(id: string) {
    const controller = new AbortController();
    const ready = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<{ json: unknown }>();
    const adapter = createOfflineOpenAIAdapter({
      ...options,
      issue(serialized, maxOutputTokens) {
        value(
          ledger.reserve({
            taskId: id,
            requestId: id,
            limits,
            serialized,
            maxOutputTokens,
            cacheMode: "12h",
            evaluation: true,
          }),
        );
        value(ledger.issue(id));
        return ok(undefined);
      },
      respond(_body, signal) {
        ready.resolve(signal);
        return reply.promise;
      },
    });
    const result = adapter
      .generateDesignDetailed({ ...input, signal: controller.signal })
      .then((result) => {
        const tokens = result.ok ? result.value.usage : result.usage;
        value(ledger.settle(id, tokens, result.cache));
        return result;
      });
    return { controller, ready: ready.promise, reply, result };
  }
  const a = start("a");
  const b = start("b");
  const [sa, sb] = await Promise.all([a.ready, b.ready]);
  a.controller.abort();
  expect(await a.result).toMatchObject({
    ok: false,
    usageUncertain: true,
    error: { code: "CANCELLED" },
  });
  expect(sa.aborted).toBe(true);
  expect(sb.aborted).toBe(false);
  b.reply.resolve({ json: envelope(undefined, 120) });
  const result = await b.result;
  expect(result).toMatchObject({ ok: true, value: { usage: { outputTokens: 120 } } });
  const before = value(ledger.snapshot());
  const [first, second] = before.entries;
  expect(first).toMatchObject({ state: "uncertain", charged: first?.reserved });
  expect(second).toMatchObject({
    state: "settled",
    charged: value(costMicroUsd({ inputTokens: 500, outputTokens: 120 }, result.cache)),
  });
  expect(value(ledger.spending("a")).task).toBe(first?.reserved);
  expect(value(ledger.spending("b")).task).toBe(second?.charged);
  expect(getEventListeners(b.controller.signal, "abort")).toHaveLength(0);
  b.controller.abort();
  b.reply.resolve({ json: envelope(undefined, 200) });
  a.reply.resolve({ json: envelope() });
  await new Promise((resolve) => setImmediate(resolve));
  expect(sb.aborted).toBe(false);
  expect(settle).toHaveBeenCalledTimes(2);
  expect(value(ledger.snapshot())).toEqual(before);
});
