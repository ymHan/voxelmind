import {
  errFrom,
  ok,
  validateTokenUsage,
  isNonNegativeSafeInteger as natural,
  isPositiveSafeInteger as positive,
  type TokenUsage,
  type Result,
} from "@voxelmind/shared";
import { registeredModel, type Rates } from "./registry.js";

export const costLimits = Object.freeze({
  request: 10000,
  task: 20000,
  day: 500000,
  month: 5000000,
  evaluation: 1000000,
});
export type CacheUsage = Readonly<{ read: number; write30m: number; write12h: number }>;
export type CacheMode = "off" | "30m" | "12h";
const invalid = () => errFrom("INVALID_INPUT", "단가 또는 토큰 수가 올바르지 않습니다.");

export function costMicroUsd(
  usage: TokenUsage,
  cache: CacheUsage = { read: 0, write30m: 0, write12h: 0 },
  rates: Rates = registeredModel.microUsdPerMillionTokens,
): Result<number> {
  if (
    !validateTokenUsage(usage).ok ||
    !rates ||
    !cache ||
    ![rates.input, rates.output, rates.cacheRead, rates.cacheWrite30m, rates.cacheWrite12h].every(
      positive,
    ) ||
    ![cache.read, cache.write30m, cache.write12h].every(natural) ||
    !natural(usage.inputTokens + usage.outputTokens)
  )
    return invalid();
  const plain = usage.inputTokens - (cache.read + cache.write30m + cache.write12h);
  if (plain < 0) return invalid();
  // 읽기와 두 수명별 쓰기는 입력의 서로소 부분집합이다. 추론은 출력에 이미 포함된다.
  const amount =
    BigInt(plain) * BigInt(rates.input) +
    BigInt(usage.outputTokens) * BigInt(rates.output) +
    BigInt(cache.read) * BigInt(rates.cacheRead) +
    BigInt(cache.write30m) * BigInt(rates.cacheWrite30m) +
    BigInt(cache.write12h) * BigInt(rates.cacheWrite12h);
  const result = Number((amount + 999999n) / 1000000n);
  return natural(result) ? ok(result) : invalid();
}

export function reservationCost(
  usage: TokenUsage,
  mode: CacheMode,
  rates: Rates = registeredModel.microUsdPerMillionTokens,
): Result<number> {
  if (!["off", "30m", "12h"].includes(mode) || !costMicroUsd(usage, undefined, rates).ok)
    return invalid();
  const input = Math.max(
    rates.input,
    rates.cacheRead,
    mode === "off" ? 0 : rates.cacheWrite30m,
    mode === "12h" ? rates.cacheWrite12h : 0,
  );
  return costMicroUsd(usage, undefined, { ...rates, input });
}

export type Spent = Record<Exclude<keyof typeof costLimits, "request">, number>;
export function checkCostLimits(spent: Spent, amount: number, evaluation: boolean): Result<true> {
  if (!natural(amount) || amount > costLimits.request)
    return errFrom("LIMIT_EXCEEDED", "요청 비용 상한 초과");
  for (const key of ["task", "day", "month", "evaluation"] as const) {
    if (key === "evaluation" && !evaluation) continue;
    if (!natural(spent[key]) || spent[key] > costLimits[key] - amount)
      return errFrom("LIMIT_EXCEEDED", "누적 비용 상한 초과");
  }
  return ok(true);
}
