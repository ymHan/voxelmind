import { openTestLedger } from "./ledger-fixtures.js";
import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { ok } from "@voxelmind/shared";
import { costMicroUsd } from "@voxelmind/llm-provider";
import { fixture, envelope } from "./openai-fixtures.js";
import { scope, value, wire, set, wood, stone, v } from "./wire-fixtures.js";

function pair() {
  const calls = [0, 1].map(() => ({
    ready: Promise.withResolvers<AbortSignal>(),
    reply: Promise.withResolvers<{ json: unknown }>(),
  }));
  const a = calls.at(0),
    b = calls.at(1);
  if (!a || !b) throw new Error();
  let index = 0;
  const respond = vi.fn((_text: string, signal: AbortSignal) => {
    const call = calls[index++];
    if (!call) throw new Error();
    call.ready.resolve(signal);
    return call.reply.promise;
  });
  const { adapter, input } = fixture({ respond });
  const ctrl = new AbortController();
  const first = adapter.generateDesignDetailed({ ...input, signal: ctrl.signal });
  const second = adapter.generateDesignDetailed({
    ...input,
    worldState: scope(v(15, 15, 15), v(10, 10, 10)).state,
  });
  return { a, b, ctrl, first, second, respond };
}

it("같은 목표와 서로 다른 영역의 역순 응답에서 위치·재료·사용량이 분리된다", async () => {
  const { a, b, first, second, respond } = pair();
  const [sa, sb] = await Promise.all([a.ready.promise, b.ready.promise]);
  expect(sa).not.toBe(sb);
  b.reply.resolve({ json: envelope(wire(set(undefined, wood)), 123) });
  expect(await second).toMatchObject({
    value: {
      usage: { outputTokens: 123 },
      design: { target: [{ position: v(10, 10, 10), block: wood }] },
    },
  });
  a.reply.resolve({ json: envelope() });
  expect(await first).toMatchObject({
    value: {
      usage: { outputTokens: 80 },
      design: { target: [{ position: v(0, 0, 0), block: stone }] },
    },
  });
  expect(respond.mock.calls[0]?.[0]).not.toBe(respond.mock.calls[1]?.[0]);
});
it("A만 취소하고 늦게 온 결과를 버려도 B는 완료한다", async () => {
  const { a, b, ctrl, first, second } = pair();
  const [sa, sb] = await Promise.all([a.ready.promise, b.ready.promise]);
  ctrl.abort();
  const stopped = await first;
  expect(stopped).toMatchObject({ error: { code: "CANCELLED" }, usageUncertain: true });
  expect(sa.aborted).toBe(true);
  expect(sb.aborted).toBe(false);
  a.reply.resolve({ json: envelope() });
  b.reply.resolve({ json: envelope(undefined, 150) });
  expect(await second).toMatchObject({ value: { usage: { outputTokens: 150 } } });
  expect(stopped).not.toHaveProperty("usage");
});
it("A의 실패와 사용량이 B의 정상 응답에 섞이지 않는다", async () => {
  const { a, b, first, second } = pair();
  await Promise.all([a.ready.promise, b.ready.promise]);
  a.reply.resolve({ json: envelope("invalid", 101) });
  b.reply.resolve({ json: envelope() });
  expect(await first).toMatchObject({ ok: false, usage: { outputTokens: 101 } });
  expect(await second).toMatchObject({ ok: true, value: { usage: { outputTokens: 80 } } });
});
it("이미 취소한 호출은 발행하지 않고 무응답은 낮은 호출 기한에서 중단한다", async () => {
  const late = Promise.withResolvers<{ json: unknown }>();
  const respond = vi.fn(() => late.promise);
  const { adapter, input } = fixture({ policy: { ...scope().policy, maxCallMs: 50 }, respond });
  expect(
    await adapter.generateDesignDetailed({ ...input, signal: AbortSignal.abort() }),
  ).toMatchObject({ error: { code: "CANCELLED" }, usageUncertain: false });
  const result = await adapter.generateDesignDetailed(input);
  late.resolve({ json: envelope() });
  expect(result).toMatchObject({ error: { code: "TIMEOUT" }, usageUncertain: true });
  expect(respond).toHaveBeenCalledTimes(1);
});

it("서비스만 원장에 정산하며 취소된 시도의 늦은 응답은 재정산하지 않는다", async () => {
  const { dir } = fixture();
  const ledger = value(openTestLedger(join(dir, "ledger"), "create"));
  try {
    const run = async (id: string, cancel: boolean) => {
      const controller = new AbortController();
      const { adapter, input } = fixture({
        issue: (serialized, maxOutputTokens) => {
          const reserved = ledger.reserve({
            requestId: id,
            taskId: "task",
            limits: { maxCalls: 2, maxTokens: 8000 },
            serialized,
            maxOutputTokens,
            cacheMode: "12h",
            evaluation: true,
          });
          if (!reserved.ok) return reserved;
          const issued = ledger.issue(id);
          return issued.ok ? ok(undefined) : issued;
        },
        respond: async () => {
          if (cancel) controller.abort();
          return { json: envelope() };
        },
      });
      const result = await adapter.generateDesignDetailed({ ...input, signal: controller.signal });
      const usage = result.ok ? result.value.usage : result.usage;
      return value(ledger.settle(id, usage, result.cache));
    };
    const confirmed = await run("one", false);
    expect(confirmed.charged).toBe(
      value(
        costMicroUsd(
          { inputTokens: 500, outputTokens: 80 },
          { read: 50, write30m: 20, write12h: 10 },
        ),
      ),
    );
    expect(confirmed.state).toBe("settled");
    const interrupted = await run("two", true);
    expect(interrupted.state).toBe("uncertain");
    expect(interrupted.charged).toBe(interrupted.reserved);
    expect(
      ledger.settle(
        "two",
        { inputTokens: 500, outputTokens: 80 },
        { read: 50, write30m: 20, write12h: 10 },
      ).ok,
    ).toBe(false);
  } finally {
    ledger.close();
  }
});
