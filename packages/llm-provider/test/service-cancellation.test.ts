import { afterEach, expect, it, vi } from "vitest";
import { envelope } from "./openai-fixtures.js";
import { harness } from "./service-fixtures.js";
import { value } from "./wire-fixtures.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const temporary = { status: 429, json: { error: {}, usage: envelope().usage } };

it("등록 전과 세계 관찰 직후 취소는 예약과 전송을 시작하지 않는다", async () => {
  const h = await harness();
  expect(await h.service.prepare(h.request, "pre", AbortSignal.abort())).toMatchObject({
    error: { code: "CANCELLED" },
  });
  expect(h.world.control.getReadCount()).toBe(0);
  const observed = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const read = h.world.read.bind(h.world);
  vi.spyOn(h.world, "read").mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    observed.resolve(undefined);
    await resume.promise;
    return result;
  });
  const id = await h.start();
  await observed.promise;
  expect(value(await h.service.cancel(id)).accepted).toBe(true);
  resume.resolve(undefined);
  expect((await h.finish(id)).phase).toBe("CANCELLED");
  expect(h.entries()).toHaveLength(0);
  expect(h.respond).not.toHaveBeenCalled();
  expect(h.world.control.getIssuedCount()).toBe(0);
});

it("예약 후 취소는 미발행분을 한 번 해제하고 늦은 검증 완료도 전송을 시작하지 않는다", async () => {
  const ready = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const h = await harness(
    {},
    {
      beforeVerify: async () => {
        ready.resolve(undefined);
        await release.promise;
      },
    },
  );
  const returned = vi.spyOn(h.ledger, "release");
  const settle = vi.spyOn(h.ledger, "settle");
  const id = await h.start();
  await ready.promise;
  expect(h.entries()).toMatchObject([{ state: "reserved" }]);
  expect(value(await h.service.cancel(id)).accepted).toBe(true);
  expect((await h.finish(id)).phase).toBe("CANCELLED");
  release.resolve(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  expect(returned).toHaveBeenCalledTimes(1);
  expect(settle).not.toHaveBeenCalled();
  expect(h.entries()).toMatchObject([{ state: "released", issueRecordedAt: null, charged: 0 }]);
  expect(h.audit(id)).toMatchObject([
    { callDispatched: false, modelCallsUsed: 0, outcome: "CANCELLED" },
  ]);
  expect(h.respond).not.toHaveBeenCalled();
  expect(h.world.control.getIssuedCount()).toBe(0);
});

it.each(["success", "error"])(
  "발행 후 취소, 지연 %s 및 동일 목표의 새 작업 사용량을 분리한다",
  async (late) => {
    const ready = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<{ json: unknown }>();
    const h = await harness();
    h.respond.mockImplementationOnce((_body, signal) => {
      ready.resolve(signal);
      return reply.promise;
    });
    const settled = vi.spyOn(h.ledger, "settle");
    const id = await h.start();
    const signal = await ready.promise;
    expect(h.entries()).toMatchObject([{ state: "issued" }]);
    expect(value(await h.service.cancel(id)).accepted).toBe(true);
    const stopped = await h.finish(id);
    expect(signal.aborted).toBe(true);
    expect(stopped.phase).toBe("CANCELLED");
    expect(stopped.plan).toBeUndefined();
    expect(h.audit(id)).toMatchObject([
      {
        outcome: "CANCELLED",
        modelCallsUsed: 1,
        usageUncertain: true,
        model: { settlement: "uncertain" },
      },
    ]);
    const [first] = h.entries();
    expect(first?.charged).toBe(first?.reserved);
    expect(settled).toHaveBeenCalledTimes(1);
    const other = await h.prepare("other");
    expect(other.phase).toBe("AWAITING_APPROVAL");
    expect(h.audit(other.taskId)).toMatchObject([
      { modelCallsUsed: 1, tokensUsed: 580, usageUncertain: false },
    ]);
    if (late === "success") reply.resolve({ json: envelope(undefined, 210) });
    else reply.reject(new Error("late failure"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.entries()[0]).toEqual(first);
    expect(h.entries()[1]?.state).toBe("settled");
    expect(h.respond.mock.calls[0]?.[0]).toBe(h.respond.mock.calls[1]?.[0]);
    expect(value(h.ledger.spending(id)).task).toBe(first?.reserved);
    expect(value(h.ledger.spending(other.taskId)).task).toBe(88);
    expect(settled).toHaveBeenCalledTimes(2);
    expect((await h.events(id)).some((e) => e.kind === "PLAN")).toBe(false);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

it.each([false, true])(
  "10초 기한과 취소 경쟁에서 불명 정산과 지연 결과 폐기를 보장한다 (취소 %s)",
  async (cancel) => {
    const ready = Promise.withResolvers<undefined>();
    const reply = Promise.withResolvers<{ json: unknown }>();
    const h = await harness({
      respond: async () => {
        ready.resolve(undefined);
        return reply.promise;
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = await h.start();
    await ready.promise;
    vi.advanceTimersByTime(9999);
    expect(h.entries()[0]?.state).toBe("issued");
    if (cancel) expect(value(await h.service.cancel(id)).accepted).toBe(true);
    vi.advanceTimersByTime(1);
    const view = await h.finish(id);
    expect(view.phase).toBe(cancel ? "CANCELLED" : "FAILED");
    expect(h.audit(id)).toMatchObject([
      { errorCode: cancel ? "CANCELLED" : "TIMEOUT", usageUncertain: true },
    ]);
    if (!cancel) expect(view.latestError?.code).toBe("TIMEOUT");
    const before = h.entries();
    expect(before).toMatchObject([{ state: "uncertain", charged: before[0]?.reserved }]);
    reply.resolve({ json: envelope() });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.entries()).toEqual(before);
    expect(h.respond).toHaveBeenCalledTimes(1);
    expect((await h.events(id)).some((e) => e.kind === "PLAN")).toBe(false);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

it.each(["settle", "retry"])(
  "%s 단계에서 시작한 취소는 첫 정산 이후 계획과 추가 발행을 차단한다",
  async (stage) => {
    const ready = Promise.withResolvers<undefined>();
    const reply = Promise.withResolvers<undefined>();
    const h = await harness({
      respond: async () => {
        ready.resolve(undefined);
        await reply.promise;
        return stage === "retry" ? temporary : { json: envelope() };
      },
    });
    const id = await h.start();
    await ready.promise;
    const settle = h.ledger.settle;
    const accepted = Promise.withResolvers<boolean>();
    vi.spyOn(h.ledger, "settle").mockImplementation((...args) => {
      void h.service
        .cancel(id)
        .then((res) => accepted.resolve(res.ok && res.value.accepted), accepted.reject);
      return settle(...args);
    });
    reply.resolve(undefined);
    expect(await accepted.promise).toBe(true);
    const view = await h.finish(id);
    expect(view.phase).toBe("CANCELLED");
    expect(view.plan).toBeUndefined();
    expect(h.entries()).toMatchObject([{ state: "settled", charged: 88 }]);
    expect(h.ledger.settle).toHaveBeenCalledTimes(1);
    expect(h.respond).toHaveBeenCalledTimes(1);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

it("계획 중 정책 변경은 이미 발행한 시도만 정산하고 재시도하지 않는다", async () => {
  const h = await harness({
    respond: async () => {
      value(h.service.updateWorldPolicy(h.policy.worldId, { ...h.policy, version: "changed" }));
      return temporary;
    },
  });
  const view = await h.prepare();
  expect(view).toMatchObject({ phase: "FAILED", latestError: { code: "POLICY_CHANGED" } });
  expect(h.entries()).toMatchObject([{ state: "settled", charged: 88 }]);
  expect(h.respond).toHaveBeenCalledTimes(1);
  expect(h.world.control.getIssuedCount()).toBe(0);
});
