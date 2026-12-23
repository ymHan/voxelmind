import { it, expect } from "vitest";
import { TaskModelBudgetTracker, type LlmReservationInput } from "@voxelmind/shared";
import {
  measureOffline,
  offlineProfile,
  createOfflineEstimator,
  costMicroUsd,
  reservationCost,
  registeredModel,
  checkCostLimits,
  costLimits,
} from "@voxelmind/llm-provider";

it("UTF-8 한글, 숫자, 좌표, 영문, 이모지와 특수 표기를 결정론적으로 측정한다", () => {
  for (const text of [
    "안녕하세요",
    "hello world",
    '{"위치":[-1,2,3],"목표":"집🏠"}',
    "<|endoftext|>",
  ]) {
    const result = measureOffline(text);
    expect(result).toEqual(measureOffline(text));
    expect(result.ok && result.value.bytes).toBe(Buffer.byteLength(text));
    expect(result.ok && result.value.tokens).toBeGreaterThan(0);
  }
  expect(measureOffline("안녕하세요")).toEqual({ ok: true, value: { tokens: 2, bytes: 15 } });
  expect(measureOffline("\ud800").ok).toBe(false);
  expect(measureOffline("a", "other").ok).toBe(false);
  expect(measureOffline("a", "gpt-6-luna", "other").ok).toBe(false);
  expect(offlineProfile).toMatchObject({ providerVerified: false, maxRetries: 0 });
});
it("LlmPort 추정기가 최종 직렬화 전체, 최대 출력과 더 낮은 잔여 정책을 적용한다", () => {
  const origin = { x: 0, y: 0, z: 0 };
  const input: LlmReservationInput = {
    goal: "집",
    worldState: {
      worldId: "local",
      region: { min: origin, max: origin },
      defaultBlock: "air",
      encoding: "default-exceptions-v1",
      exceptions: [],
    },
    allowedBlocks: ["stone"],
    remainingTokens: 8000,
    remainingCalls: 2,
  };
  const serialize = (v: LlmReservationInput) =>
    JSON.stringify({
      system: "블록",
      goal: v.goal,
      state: v.worldState.exceptions,
      allowed: v.allowedBlocks,
      schema: { type: "object" },
    });
  const bytes = Buffer.byteLength(serialize(input));
  for (const total of [7999, 8000, 8001]) {
    const estimate = createOfflineEstimator(serialize, total - bytes);
    const result = estimate(input);
    expect(result.ok).toBe(total <= 8000);
    if (result.ok) expect(result.value.inputTokens).toBe(bytes);
    expect(estimate({ ...input, remainingTokens: 7998 }).ok).toBe(false);
    expect(estimate({ ...input, remainingCalls: 0 }).ok).toBe(false);
  }
  const budget = new TaskModelBudgetTracker({ maxTokens: 8000, maxCalls: 2 });
  budget.recordDispatchedCall({ inputTokens: 1000, outputTokens: 3000 });
  expect(budget.canReserveCall({ inputTokens: 1000, outputTokens: 3001 }).ok).toBe(false);
});
it("8천 토큰의 입력·출력 구성별 비용과 캐시 비관 예약 상한을 구분한다", () => {
  const equal = { inputTokens: 4000, outputTokens: 4000 };
  for (const [mode, expected] of [
    ["off", 2400],
    ["30m", 2500],
    ["12h", 3000],
  ] as const)
    expect(reservationCost(equal, mode)).toEqual({ ok: true, value: expected });
  expect(costMicroUsd({ inputTokens: 1000, outputTokens: 7000 })).toEqual({
    ok: true,
    value: 3600,
  });
  expect(costMicroUsd({ inputTokens: 0, outputTokens: 8000 })).toEqual({ ok: true, value: 4000 });
  expect(
    costMicroUsd(
      { inputTokens: 12000, outputTokens: 1000 },
      { read: 4000, write30m: 3000, write12h: 4000 },
    ),
  ).toEqual({ ok: true, value: 2015 });
  expect(
    costMicroUsd({ inputTokens: 3, outputTokens: 1 }, { read: 1, write30m: 1, write12h: 1 }),
  ).toEqual({ ok: true, value: 1 });
});
it("잘못된 단가와 중복 캐시, 정수 범위 밖 입력을 거절한다", () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  for (const input of [-1, NaN, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(
      costMicroUsd(usage, undefined, { ...registeredModel.microUsdPerMillionTokens, input }).ok,
    ).toBe(false);
    expect(costMicroUsd({ ...usage, inputTokens: input }).ok).toBe(false);
  }
  expect(costMicroUsd(usage, { read: 1, write30m: 1, write12h: 0 }).ok).toBe(false);
  expect(
    costMicroUsd({ inputTokens: 1000001, outputTokens: 0 }, undefined, {
      ...registeredModel.microUsdPerMillionTokens,
      input: Number.MAX_SAFE_INTEGER,
    }).ok,
  ).toBe(false);
});
it("요청·작업·일·월·평가 한도별 -1, 일치, +1 μUSD를 독립적으로 판정한다", () => {
  for (const key of ["request", "task", "day", "month", "evaluation"] as const) {
    for (const delta of [-1, 0, 1]) {
      const spent = { task: 0, day: 0, month: 0, evaluation: 0 };
      if (key !== "request") spent[key] = costLimits[key] - 10 + delta;
      expect(
        checkCostLimits(spent, key === "request" ? costLimits.request + delta : 10, true).ok,
      ).toBe(delta <= 0);
    }
  }
});
