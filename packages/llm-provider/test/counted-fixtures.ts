import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { ok } from "@voxelmind/shared";
import { registeredModel } from "@voxelmind/llm-provider";
import { openBudgetLedger } from "../src/ledger.js";
import {
  approvalScope,
  type Context,
  type Kind,
  type Grant,
} from "../src/providers/openai/safety.js";
import { runCounted, type CountedSimulation } from "../src/providers/openai/counted.js";
import { fixture, envelope } from "./openai-fixtures.js";
import { value } from "./wire-fixtures.js";
import { ledgerClock } from "./ledger-fixtures.js";

export const counted = (input_tokens = 500) => ({
  fee: 7,
  json: { object: "response.input_tokens", input_tokens },
});
export function simulationInputs() {
  const { dir, options, input, consent } = fixture();
  const time = ledgerClock();
  const controller = new AbortController();
  const context: Context = {
    input: {
      goal: input.goal,
      worldState: input.worldState,
      allowedBlocks: input.allowedBlocks,
      remainingCalls: 2,
      remainingTokens: 8000,
    },
    policy: options.policy,
    scope: {
      principal: "private-owner",
      project: "private-project",
      run: "experiment-one",
      task: "task-one",
      request: "request-one",
      attempt: "attempt-one",
      dataset: "test-v1",
      manifest: "a".repeat(64),
      caseId: "N01",
      round: 1,
      ordinal: 1,
      retries: 0,
      policyVersion: options.policy.version,
    },
    terms: {
      provider: registeredModel.provider,
      model: registeredModel.model,
      registryVersion: registeredModel.verifiedAt,
      priceVersion: registeredModel.pricingTableVersion,
      retention: "memory-only-v1",
      maxInput: 2000,
      output: "1000-including-reasoning",
      countSupport: "memory-sdk",
      countCap: 10,
      accounting: "separate-fee-v1",
      correspondence: "same-input-v1",
      contract: "simulation-only",
      hold: 60000,
      budget: 5000,
      ttlMs: 30000,
    },
  };
  const count = vi.fn<CountedSimulation["count"]>(async () => counted());
  const respond = vi.fn<CountedSimulation["respond"]>(async () => ({ json: envelope() }));
  const verifyDispatch = vi.fn<CountedSimulation["verifyDispatch"]>(async () => ok(undefined));
  return { time, dir, options, consent, controller, context, count, respond, verifyDispatch };
}
export function simulation() {
  const { time, dir, options, consent, controller, context, count, respond, verifyDispatch } =
    simulationInputs();
  const path = join(dir, "ledger");
  const ledger = value(openBudgetLedger(path, "create", time));
  onTestFinished(ledger.close);
  // 이 시험 조립부 밖에서 만든 토큰의 복사본이나 JSON은 조회되지 않는다.
  const records = new WeakMap<object, Grant>();
  const handles = new Map<Kind, object>();
  const grants = {} as Record<Kind, Grant>;
  function issueFixtures() {
    const consentVersion = value(
      options.config.authorize({ operation: "count", goal: context.input.goal }),
    ).consentVersion;
    const { scopeHash } = value(approvalScope(context, consentVersion));
    for (const kind of ["transfer", "count", "budget", "execute"] as const) {
      const handle = Object.freeze({});
      const grant = {
        kind,
        principal: context.scope.principal,
        id: kind + "-" + context.scope.attempt,
        scopeHash,
        issuedAt: time.clock(),
        expiresAt: time.clock() + 60000,
        revokedAt: null,
        ...(kind === "budget" ? { amount: context.terms.budget } : {}),
      };
      grants[kind] = grant;
      records.set(handle, grant);
      handles.set(kind, handle);
    }
  }
  issueFixtures();
  const assembly: CountedSimulation = {
    config: options.config,
    ledger,
    signal: controller.signal,
    now: time.clock,
    current: () => context,
    lookup: (kind) => {
      const key = handles.get(kind);
      return key ? records.get(key) : undefined;
    },
    verifyDispatch,
    count,
    respond,
  };
  const run = () => runCounted(assembly);
  const rows = () => value(assembly.ledger.snapshot()).entries;
  return {
    context,
    assembly,
    controller,
    ledger,
    run,
    rows,
    count,
    respond,
    verifyDispatch,
    handles,
    grants,
    issueFixtures,
    time,
    path,
    consent,
  };
}
