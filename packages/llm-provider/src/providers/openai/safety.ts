import {
  validateLlmGenerateDesignInput,
  errFrom,
  ok,
  isPositiveSafeInteger as positive,
  isNonNegativeSafeInteger as natural,
  type LlmReservationInput,
  type Policy,
} from "@voxelmind/shared";
import { transmissionScopeHash } from "../../consent.js";
import type { ProviderConfig } from "../../config.js";
import { costLimits } from "../../cost.js";
import { digest } from "../../ledger-storage.js";
import type { BudgetLedger, Experiment } from "../../ledger.js";
import { checkLifecycle, registeredModel } from "../../registry.js";
import { publicReview } from "./evidence.js";
import { openAIRequestPair } from "./request.js";

type State = "ready" | "unknown" | "blocked";
const state = (valid: boolean): State => (valid ? "ready" : "blocked");
const evidence = (item: unknown, valid: boolean): State =>
  item === null || item === undefined ? "unknown" : state(valid);
type Terms = {
  provider: string;
  model: string;
  registryVersion: string;
  priceVersion: string;
  retention: string | null;
  maxInput: number | null;
  output: string | null;
  countSupport: string | null;
  countCap: number | null;
  accounting: string | null;
  correspondence: string | null;
  contract: string | null;
  hold: number | null;
  budget: number;
  ttlMs: number;
};
export type Context = {
  scope: {
    principal: string;
    project: string;
    run: string;
    task: string;
    request: string;
    attempt: string;
    dataset: string;
    manifest: string;
    caseId: string;
    round: number;
    ordinal: number;
    retries: number;
    policyVersion: string;
  };
  terms: Terms;
  input: LlmReservationInput;
  policy: Policy;
};
export const kinds = ["transfer", "count", "budget", "execute"] as const;
export type Kind = (typeof kinds)[number];
export type Grant = {
  kind: Kind;
  id: string;
  principal: string;
  scopeHash: string;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  amount?: number;
};
// 신뢰된 조립부가 소유한다. 요청이나 옵션 JSON에서 승인 객체를 읽지 않는다.
export type Authority = {
  current: () => Context;
  lookup: (kind: Kind) => Readonly<Grant> | undefined;
  now: () => number;
  config: ProviderConfig;
  ledger: BudgetLedger;
  signal: AbortSignal;
};
export function conditions(t: Partial<Terms>, now: number) {
  return {
    provider: state(t.provider === registeredModel.provider),
    model: state(t.model === registeredModel.model),
    lifecycle: state(checkLifecycle(registeredModel, new Date(now).toISOString().slice(0, 10)).ok),
    registry: state(t.registryVersion === registeredModel.verifiedAt),
    price: state(t.priceVersion === registeredModel.pricingTableVersion),
    retention: evidence(t.retention, t.retention === "memory-only-v1"),
    inputBound: evidence(t.maxInput, positive(t.maxInput) && t.maxInput <= 7000),
    outputBound: evidence(t.output, t.output === "1000-including-reasoning"),
    countSupport: evidence(t.countSupport, t.countSupport === "memory-sdk"),
    countCost: evidence(t.countCap, positive(t.countCap) && t.countCap <= costLimits.request),
    accounting: evidence(t.accounting, t.accounting === "separate-fee-v1"),
    correspondence: evidence(t.correspondence, t.correspondence === "same-input-v1"),
    contract: evidence(t.contract, t.contract === "simulation-only"),
    hold: evidence(t.hold, natural(t.hold) && t.hold <= costLimits.evaluation),
  };
}
// 제품은 공식 증거와 신뢰된 승인원이 없다. 일반 설정이나 호출자 값을 받지 않는다.
export function inspectLiveReadiness() {
  const { provider, model, verifiedAt, pricingTableVersion } = registeredModel;
  return Object.freeze({
    decision: "NO-GO",
    providerVerified: false,
    externalRequests: false,
    ...publicReview(),
    configuration: Object.freeze({ provider, model, verifiedAt, pricingTableVersion }),
    checks: Object.freeze({
      ...conditions(
        { provider, model, registryVersion: verifiedAt, priceVersion: pricingTableVersion },
        Date.now(),
      ),
      transfer: "unknown",
      count: "unknown",
      budget: "unknown",
      execute: "unknown",
      expiry: "unknown",
      revocation: "unknown",
      ledger: "unknown",
      remaining: "unknown",
      cancellation: "unknown",
      candidateDenominator: "unknown",
      s04Forbidden: "unknown",
      clarificationDelivery: "unknown",
      transport: "blocked",
    } as const),
  });
}

export function attribution(s: Context["scope"]) {
  const run = digest(JSON.stringify([s.principal, s.project, s.run]));
  const taskId = JSON.stringify([run, s.task]);
  return { run, taskId, attempt: digest(JSON.stringify([taskId, s.request, s.attempt])) };
}

export function approvalScope(c: Context, consentVersion: string) {
  const pair = openAIRequestPair(c.input, c.policy);
  if (!pair.ok) return pair;
  const { countHash, generationHash, schemaHash } = pair.value;
  const scopeHash = digest(
    JSON.stringify({
      purpose: "evaluation",
      schema: "design_wire_v1",
      transmissionScopeHash,
      consentVersion,
      scope: c.scope,
      terms: c.terms,
      policy: c.policy,
      inputHash: digest(JSON.stringify(c.input)),
      countHash,
      generationHash,
      schemaHash,
    }),
  );
  return ok({ scopeHash, pair: pair.value });
}
const denied = () =>
  errFrom("FORBIDDEN", "계수 또는 생성의 승인 범위와 유효성을 확인할 수 없습니다.");
export function inspectScope(
  a: Pick<Authority, "current" | "now" | "config" | "signal">,
  operation: Experiment["kind"],
  createdAt: number,
) {
  const context = structuredClone(a.current());
  const { scope: s, terms: t, input, policy } = context;
  const now = a.now();
  if (
    !validateLlmGenerateDesignInput({ ...input, signal: a.signal }).ok ||
    !natural(now) ||
    now < createdAt ||
    !positive(t.ttlMs) ||
    !positive(t.budget) ||
    t.budget > costLimits.evaluation ||
    s.policyVersion !== policy.version ||
    !positive(s.round) ||
    s.round > 3 ||
    !natural(s.retries) ||
    s.retries > 1 ||
    !positive(s.ordinal) ||
    s.ordinal > s.retries + 1 ||
    input.remainingCalls !== policy.maxModelCalls - s.ordinal + 1 ||
    !/^[a-f0-9]{64}$/.test(s.manifest) ||
    ![
      s.principal,
      s.project,
      s.run,
      s.task,
      s.request,
      s.attempt,
      s.dataset,
      s.caseId,
      s.policyVersion,
    ].every((v) => typeof v === "string" && v.trim()) ||
    a.config.provider !== t.provider ||
    a.config.model !== t.model
  )
    return denied();
  if (a.signal.aborted) return errFrom("CANCELLED", "설계 요청이 취소되었습니다.");
  const consent = a.config.authorize({ operation, goal: input.goal });
  if (!consent.ok) return consent;
  const scoped = approvalScope(context, consent.value.consentVersion);
  if (!scoped.ok) return scoped;
  return ok({ context, now, consentVersion: consent.value.consentVersion, ...scoped.value });
}
export function authorizeAttempt(a: Authority, operation: Experiment["kind"], createdAt: number) {
  const inspected = inspectScope(a, operation, createdAt);
  if (!inspected.ok) return inspected;
  const { context, scopeHash, pair, now } = inspected.value;
  const { scope: s, terms: t, input, policy } = context;
  const grants = kinds.map((k) => a.lookup(k));
  const approvals = kinds.map((kind, i) => {
    const g = grants[i];
    return evidence(
      g,
      !!g &&
        g.kind === kind &&
        typeof g.id === "string" &&
        !!g.id.trim() &&
        g.scopeHash === scopeHash &&
        g.principal === s.principal &&
        (kind === "budget" ? g.amount === t.budget : g.amount === undefined),
    );
  });
  const summary = a.ledger.summary();
  const checkedAt = a.now();
  const checks = {
    ...conditions(t, now),
    transfer: approvals[0],
    count: approvals[1],
    budget: approvals[2],
    execute: approvals[3],
    distinct: state(new Set(grants.map((g) => g?.id)).size === 4),
    expiry: state(
      grants.every(
        (g) =>
          g &&
          natural(g.issuedAt) &&
          g.issuedAt <= createdAt &&
          positive(g.expiresAt) &&
          checkedAt < g.expiresAt,
      ) &&
        natural(checkedAt) &&
        checkedAt >= now &&
        checkedAt < createdAt + t.ttlMs,
    ),
    revocation: state(grants.every((g) => g?.revokedAt === null)),
    cancellation: state(!a.signal.aborted),
    ledger: state(summary.ok && summary.value.overrunCount === 0),
    remaining: state(
      summary.ok &&
        t.hold !== null &&
        summary.value.evaluationRemainingMicroUsd >= t.hold &&
        t.maxInput !== null &&
        t.maxInput + 1000 <= Math.min(input.remainingTokens, policy.maxTokens) &&
        input.remainingCalls > 0,
    ),
  };
  if (!summary.ok) return summary;
  if (
    Object.values(checks).some((v) => v !== "ready") ||
    t.hold === null ||
    t.maxInput === null ||
    t.countCap === null
  )
    return denied();
  const { run, taskId, attempt } = attribution(s);
  const experiment: Experiment = {
    kind: operation,
    accounting: "separate-fee-v1",
    run,
    attempt,
    binding: digest(JSON.stringify([scopeHash, grants])),
    ordinal: s.ordinal,
    countHash: pair.countHash,
    generationHash: pair.generationHash,
    budget: t.budget,
    hold: t.hold,
    countCap: t.countCap,
    maxInput: t.maxInput,
    createdAt,
    expiresAt: Math.min(createdAt + t.ttlMs, ...grants.map((g) => g?.expiresAt ?? 0)),
  };
  return ok({ experiment, context, pair, taskId, checks });
}
