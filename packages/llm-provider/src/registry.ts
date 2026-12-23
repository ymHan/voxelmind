import { errFrom, ok, type Result } from "@voxelmind/shared";

export type Rates = Readonly<{
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite30m: number;
  cacheWrite12h: number;
}>;
export type Lifecycle = Readonly<{
  lifecycleStatus: "active" | "deprecated" | "sunset";
  sunsetDate: string | null;
  priceEffectiveChanges: readonly Readonly<{
    effectiveDate: string;
    microUsdPerMillionTokens: Rates;
  }>[];
}>;

// M4_Q02_DECISIONS §2의 Short 구간. 토큰별로 먼저 나누거나 반올림하지 않는다.
export const registeredModel = Object.freeze({
  provider: "openai",
  model: "gpt-6-luna",
  pricingTableVersion: "2026-12-23.1",
  verifiedAt: "2026-12-23",
  lifecycleStatus: "active",
  sunsetDate: null,
  priceEffectiveChanges: Object.freeze([]),
  microUsdPerMillionTokens: Object.freeze({
    input: 100000,
    output: 500000,
    cacheRead: 10000,
    cacheWrite30m: 125000,
    cacheWrite12h: 250000,
  }),
} as const satisfies Lifecycle & Record<string, unknown>);

export function checkLifecycle(
  entry: Lifecycle,
  today = new Date().toISOString().slice(0, 10),
): Result<readonly string[]> {
  if (
    entry.lifecycleStatus === "sunset" ||
    (entry.sunsetDate !== null && entry.sunsetDate <= today)
  )
    return errFrom("UNSUPPORTED", "지원이 종료된 모델입니다.");
  const warnings: string[] = [];
  if (entry.lifecycleStatus === "deprecated" || entry.sunsetDate)
    warnings.push("지원 종료 예정 모델입니다.");
  if (entry.priceEffectiveChanges.some((change) => change.effectiveDate <= today))
    return errFrom("UNSUPPORTED", "단가표 갱신이 필요합니다.");
  if (entry.priceEffectiveChanges.length) warnings.push("단가 변경이 예정되어 있습니다.");
  return ok(warnings);
}

export function validateResponseModel(model: unknown): Result<void> {
  return model === registeredModel.model
    ? ok(undefined)
    : errFrom("PROVIDER_ERROR", "unexpectedModelRouting");
}
