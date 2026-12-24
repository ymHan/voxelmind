import {
  errFrom,
  ok,
  isPositiveSafeInteger as positive,
  type Result,
  type ErrResult,
  type LlmGenerateDesignResult,
} from "@voxelmind/shared";
import type { InputTokenCountParams } from "openai/resources/responses/input-tokens";
import { experimentKey } from "../../ledger.js";
import { MAX_CALL_MS, offlineProfile } from "../../tokenizer.js";
import { notSent, type OpenAISimulation } from "./adapter.js";
import { offlineClient } from "./client.js";
import { cancelled, timedOut, mapOpenAIError, failure } from "./errors.js";
import { internalProvider } from "./provider.js";
import { authorizeAttempt, type Authority } from "./safety.js";

export type CountedSimulation = Authority & {
  verifyDispatch: (kind: "count" | "generate") => Promise<Result<void>>;
  // fee는 합성 정산 증거이며 SDK 응답의 일부가 아니다.
  count: (
    body: string,
    signal: AbortSignal,
  ) => Promise<{ json: unknown; fee?: number; status?: number }>;
  respond: OpenAISimulation["respond"];
};
const changed = () => errFrom("FORBIDDEN", "승인한 요청과 발행 내용이 다릅니다.");
type Approved = Extract<ReturnType<typeof authorizeAttempt>, { ok: true }>["value"];

// 단일 시도 안에서만 계수 영수증을 소비한다. 재시도 판단은 서비스에 남긴다.
export async function runCounted(options: CountedSimulation): Promise<LlmGenerateDesignResult> {
  const a = Object.freeze({ ...options });
  try {
    if (a.signal.aborted) return notSent(cancelled());
    const start = performance.now();
    const approved = authorizeAttempt(a, "count", a.now());
    if (!approved.ok) return notSent(approved);
    const {
      experiment,
      context: { input, policy },
      pair,
      taskId,
    } = approved.value;
    const timeout = Math.min(MAX_CALL_MS, policy.maxCallMs);
    if (!positive(timeout) || typeof a.respond !== "function" || typeof a.count !== "function")
      return notSent(changed());
    let deadline = start + timeout;
    function recheck(kind: "count" | "generate", bytes: string): Result<void> {
      if (bytes !== (kind === "count" ? pair.countBody : pair.serialized)) return changed();
      const current = authorizeAttempt(a, kind, experiment.createdAt);
      if (!current.ok) return current;
      if (current.value.experiment.binding !== experiment.binding) return changed();
      if (a.signal.aborted) return cancelled();
      return performance.now() < deadline ? ok(undefined) : timedOut();
    }
    const failed = await countOnce(a, approved.value, timeout, (bytes) => recheck("count", bytes));
    if (failed) return failed;
    if (performance.now() >= deadline) return notSent(timedOut());
    deadline = performance.now() + timeout;
    const valid = recheck("generate", pair.serialized);
    if (!valid.ok) return notSent(valid);
    const attempt = internalProvider(
      { ledger: a.ledger, config: a.config, maxOutputTokens: 1000, respond: a.respond },
      {
        experiment: { ...experiment, kind: "generate" },
        recheck: (bytes) => recheck("generate", bytes),
      },
    )({
      taskId,
      policy,
      verifyDispatch: () => a.verifyDispatch("generate"),
    });
    const generate = attempt.port.generateDesignDetailed;
    return generate ? await generate({ ...input, signal: a.signal }) : notSent(failure());
  } catch {
    return { ...failure(), usageUncertain: true };
  }
}

async function countOnce(
  a: CountedSimulation,
  { experiment, pair, context: { policy }, taskId }: Approved,
  timeout: number,
  recheck: (body: string) => Result<void>,
) {
  const requestId = "count:" + experiment.attempt;
  const reservation = a.ledger.reserve({
    taskId,
    requestId,
    limits: { maxTokens: policy.maxTokens, maxCalls: policy.maxModelCalls },
    serialized: pair.countBody,
    maxOutputTokens: 1000,
    evaluation: true,
    cacheMode: "12h",
    [experimentKey]: experiment,
  });
  if (!reservation.ok) return notSent(reservation);
  const controller = new AbortController();
  const signal = AbortSignal.any([a.signal, controller.signal]);
  const interrupted = Promise.withResolvers<undefined>();
  const stop = () => interrupted.resolve(undefined);
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => controller.abort(), timeout);
  let issued = false;
  let fee: unknown;
  let inputTokens: number | undefined;
  let blocked: ErrResult | undefined;
  function requireValid(result: Result<unknown>) {
    if (!result.ok) {
      blocked = result;
      throw new Error();
    }
  }
  try {
    const sdk = offlineClient(
      timeout,
      async (bytes, sdkSignal) => {
        if (bytes !== pair.countBody || issued || signal.aborted || sdkSignal.aborted)
          throw new Error();
        requireValid(await a.verifyDispatch("count"));
        requireValid(recheck(bytes));
        if (issued || signal.aborted || sdkSignal.aborted) throw new Error();
        requireValid(a.ledger.issue(requestId));
        issued = true;
        requireValid(recheck(bytes));
        if (signal.aborted || sdkSignal.aborted) throw new Error();
        const response = await Promise.race([a.count(bytes, sdkSignal), interrupted.promise]);
        if (!response || signal.aborted || sdkSignal.aborted) throw new Error();
        fee = response.fee;
        return Response.json(response.json, { status: response.status ?? 200 });
      },
      "count",
    );
    const result = await Promise.race([
      sdk.responses.inputTokens.count(JSON.parse(pair.countBody) as InputTokenCountParams, {
        signal,
        timeout,
        maxRetries: offlineProfile.maxRetries,
      }),
      interrupted.promise,
    ]);
    if (
      !signal.aborted &&
      result?.object === "response.input_tokens" &&
      Object.keys(result).length === 2 &&
      positive(result.input_tokens)
    )
      inputTokens = result.input_tokens;
  } catch (error) {
    blocked ??= mapOpenAIError(error);
  } finally {
    if (signal.aborted) blocked = a.signal.aborted ? cancelled() : timedOut();
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    controller.abort();
  }
  if (!issued) {
    const release = a.ledger.release(requestId);
    return notSent(release.ok ? (blocked ?? failure()) : release);
  }
  const settled = a.ledger.settle(requestId, { fee, inputTokens });
  if (!settled.ok || settled.value.state !== "settled") {
    const reason = !settled.ok ? settled : (blocked ?? failure());
    return {
      ...notSent(errFrom(reason.error.code, reason.error.message)),
      usageUncertain: !settled.ok || settled.value.usageUncertain,
    };
  }
  return blocked ? notSent(blocked) : undefined;
}
