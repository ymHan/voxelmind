import {
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  validateObjectKeys,
} from "./primitives.js";

const totals = [
  "dayRemainingMicroUsd",
  "monthRemainingMicroUsd",
  "evaluationRemainingMicroUsd",
  "reservedMicroUsd",
  "settledMicroUsd",
  "uncertainMicroUsd",
  "overrunMicroUsd",
  "inputTokens",
  "outputTokens",
  "issuedCalls",
  "uncertainCount",
  "overrunCount",
] as const;
export type BudgetSummary = Readonly<Record<(typeof totals)[number], number>>;
type Limits = Readonly<{
  maxTokens: number;
  maxModelCalls: number;
  maxRetries: number;
  externalRequests: false;
  providerVerified: false;
}>;

export type LlmProviderStatus = Limits &
  (
    | { readonly llmProfile: "simulation"; readonly blockedReason: "LOCAL_ONLY" }
    | Readonly<{
        llmProfile: "openai";
        provider: "openai";
        modelId: "gpt-6-luna";
        configured: boolean;
        consent: "valid" | "missing" | "invalid";
        lifecycle: "active" | "deprecated" | "sunset";
        blockedReason: "UNVERIFIED" | "CONSENT" | "CONFIG" | "LEDGER" | "OVERRUN" | "BUDGET";
        transport: "disabled" | "mock";
        budget: BudgetSummary | null;
      }>
  );

export function isLlmProviderStatus(raw: unknown): raw is LlmProviderStatus {
  const common = [
    "llmProfile",
    "blockedReason",
    "maxTokens",
    "maxModelCalls",
    "maxRetries",
    "externalRequests",
    "providerVerified",
  ];
  const extra = [
    "provider",
    "modelId",
    "configured",
    "consent",
    "lifecycle",
    "transport",
    "budget",
  ];
  const result = validateObjectKeys(raw, "llmProvider", common, extra);
  if (!result.ok) return false;
  const s = result.value;
  if (
    s.externalRequests !== false ||
    s.providerVerified !== false ||
    !isPositiveSafeInteger(s.maxTokens) ||
    !isPositiveSafeInteger(s.maxModelCalls) ||
    !isNonNegativeSafeInteger(s.maxRetries)
  )
    return false;
  if (s.llmProfile === "simulation")
    return s.blockedReason === "LOCAL_ONLY" && Object.keys(s).length === common.length;
  if (
    s.llmProfile !== "openai" ||
    s.provider !== "openai" ||
    s.modelId !== "gpt-6-luna" ||
    typeof s.configured !== "boolean" ||
    (s.transport !== "mock" && s.transport !== "disabled") ||
    !["valid", "invalid", "missing"].some((v) => v === s.consent) ||
    !["active", "deprecated", "sunset"].some((v) => v === s.lifecycle) ||
    !["UNVERIFIED", "CONSENT", "CONFIG", "LEDGER", "OVERRUN", "BUDGET"].some(
      (v) => v === s.blockedReason,
    )
  )
    return false;
  if (s.budget === null) return true;
  const budget = validateObjectKeys(s.budget, "budget", totals);
  return budget.ok && totals.every((k) => isNonNegativeSafeInteger(budget.value[k]));
}
