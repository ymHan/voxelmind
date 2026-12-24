import { checkLifecycle, registeredModel, type Lifecycle, type Rates } from "../../registry.js";

// 공개 자료의 관측치다. 제품 레지스트리와 독립적으로 유지하고 인증/송신 권한과 분리한다.
export const observation = Object.freeze({
  provider: "openai",
  model: "gpt-6-luna",
  checkedOn: "2026-12-24",
  rates: Object.freeze({
    input: 100000,
    output: 500000,
    cacheRead: 10000,
    cacheWrite30m: 125000,
    cacheWrite12h: 250000,
  }),
  version: "2026-12-23.1",
});
type Registration = Lifecycle & {
  provider: string;
  model: string;
  pricingTableVersion: string;
  microUsdPerMillionTokens: Rates;
};
type Evidence = {
  provider: string;
  model: string;
  checkedOn: string;
  rates: Rates;
  version: string;
};

export function reviewEvidence(
  registry: Registration,
  source: Evidence | undefined,
  today: string,
) {
  // 1일 단위 재확인은 로컬의 보수적 검토 기준이다. 공급자가 공시한 유효기간이 아니다.
  const date = source?.checkedOn;
  const freshness = !date
    ? "missing"
    : date === today
      ? "current"
      : date < today
        ? "stale"
        : "future";
  const identity = !source
    ? "missing"
    : source.model === registry.model && source.provider === registry.provider
      ? "match"
      : "conflict";
  const price = !source
    ? "missing"
    : source.version === registry.pricingTableVersion &&
        (Object.keys(observation.rates) as (keyof Rates)[]).every(
          (k) => source.rates[k] === registry.microUsdPerMillionTokens[k],
        )
      ? "match"
      : "conflict";
  const lifecycle = checkLifecycle(registry, today).ok ? "active" : "blocked";
  const support = source && identity === "match" ? "documented" : "unconfirmed";
  const blockers = [
    ...(freshness === "current" ? [] : ["evidence-" + freshness]),
    ...(identity === "match" ? [] : ["model-" + identity]),
    ...(price === "match" ? [] : ["pricing-" + price]),
    ...(lifecycle === "active" ? [] : ["lifecycle-or-scheduled-price"]),
    "count-price-unknown",
    "count-retention-unknown",
    "billing-bound-unconfirmed",
    "account-unverified",
    "live-validation-required",
    "contract-undecided",
    "trusted-approvals-unconfigured",
    "external-transport-disabled",
  ];
  return Object.freeze({
    publicEvidence: Object.freeze({
      checkedOn: date ?? null,
      freshness,
      identity,
      price,
      lifecycle,
      responses: support,
      structuredOutputs: support,
      reasoningInsideOutputLimit: support,
      countEndpoint: support,
      countModelSupport: "unconfirmed",
      countFee: null,
      guaranteedBilledInput: null,
      priceValidUntil: null,
    }),
    account: "unverified",
    liveValidation: "required",
    userDecisions: "pending",
    approvalStore: "unconfigured",
    blockers: Object.freeze(blockers),
  } as const);
}
export function publicReview() {
  return reviewEvidence(registeredModel, observation, new Date().toISOString().slice(0, 10));
}
