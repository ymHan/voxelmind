import {
  errFrom,
  ok,
  validateLlmGenerateDesignInput,
  type LlmPort,
  type LlmGenerateDesignInput,
  type LlmReservationInput,
  type Policy,
  type Result,
  type ErrResult,
} from "@voxelmind/shared";
import type { ResponseUsage } from "openai/resources/responses/responses";
import type { ProviderConfig } from "../../config.js";
import { MAX_CALL_MS, offlineProfile } from "../../tokenizer.js";
import { registeredModel, validateResponseModel } from "../../registry.js";
import { prepare } from "./request.js";
import { offlineClient } from "./client.js";
import { decode, exceedsReservation, type OpenAIDetailedResult } from "./response.js";
import { cancelled, failure, mapOpenAIError, timedOut } from "./errors.js";
import { accounting, type Accounting } from "./usage.js";

export type OpenAISimulation = Readonly<{
  policy: Policy;
  config: ProviderConfig;
  maxOutputTokens: number;
  // 신뢰된 호출자가 예약과 발행 표시를 소유한다. 정산은 반환 후 호출자만 수행한다.
  issue: (serialized: string, maxOutputTokens: number) => Result<void>;
  respond: (serialized: string, signal: AbortSignal) => Promise<{ json: unknown; status?: number }>;
}>;

export const notSent = (error: ErrResult) => ({
  ...error,
  callDispatched: false,
  usage: { inputTokens: 0, outputTokens: 0 },
  cache: { read: 0, write30m: 0, write12h: 0 },
  usageUncertain: false,
});

type DispatchGuard = {
  verify: () => Promise<Result<void>>;
  commit: () => Result<true>;
  recheck?: (data: string) => Result<void>;
};

export function createOfflineOpenAIAdapter(options: OpenAISimulation) {
  return createAdapter(options);
}

export function createAdapter(options: OpenAISimulation, guard?: DispatchGuard) {
  const { config, maxOutputTokens, issue, respond } = options;
  const policy = structuredClone(options.policy);
  function estimateReservation(input: LlmReservationInput) {
    const prepared = prepare(input, policy, maxOutputTokens);
    return prepared.ok ? ok(prepared.value.reservation) : prepared;
  }
  async function generateDesignDetailed(
    input: LlmGenerateDesignInput,
  ): Promise<OpenAIDetailedResult> {
    const valid = validateLlmGenerateDesignInput(input);
    if (!valid.ok) return notSent(errFrom("INVALID_INPUT", "설계 입력이 잘못되었습니다."));
    const request = valid.value;
    const prepared = prepare(request, policy, maxOutputTokens);
    if (!prepared.ok) return notSent(prepared);
    const { serialized, body, reservation } = prepared.value;
    const { signal, goal, worldState } = request;
    const timeout = Math.min(policy.maxCallMs, MAX_CALL_MS);
    if (signal.aborted) return notSent(cancelled());
    if (config.provider !== registeredModel.provider || config.model !== registeredModel.model)
      return notSent(errFrom("UNSUPPORTED", "등록된 모델이 필요합니다."));
    const controller = new AbortController();
    const deadline = controller.signal;
    const interrupted = Promise.withResolvers<undefined>();
    function stop(reason: ErrResult) {
      controller.abort(reason);
      interrupted.resolve(undefined);
    }
    const onCancel = () => stop(cancelled());
    signal.addEventListener("abort", onCancel, { once: true });
    const timer = setTimeout(() => stop(timedOut()), timeout);
    let dispatched = false;
    let blocked: ErrResult | undefined;
    let observed: Accounting = { usageUncertain: true };
    let routingError: ErrResult | undefined;
    function failed(reason: ErrResult) {
      if (!dispatched) return notSent(reason);
      // 합계만 아는 경우 일반 LlmPort 호출자도 재시도 후보로 오인하지 않게 한다.
      if (reason.error.retryable && observed.usageUncertain && observed.usage)
        return { ...errFrom(reason.error.code, reason.error.message), ...observed };
      return { ...reason, ...observed };
    }
    try {
      const client = offlineClient(timeout, async (data, sdkSignal) => {
        if (data !== serialized || dispatched || deadline.aborted || sdkSignal.aborted)
          throw new Error();
        if (guard) {
          const verified = await guard.verify();
          if (!verified.ok) {
            blocked = verified;
            throw new Error();
          }
        }
        // SDK 직렬화 대기 중 철회된 동의도 모의 전송 전에 차단한다.
        const current = config.authorize({ operation: "generate", goal });
        if (!current.ok) {
          blocked = current;
          throw new Error();
        }
        if (deadline.aborted || sdkSignal.aborted) throw new Error();
        if (guard) {
          const recheck = guard.recheck?.(data);
          if (recheck && !recheck.ok) {
            blocked = recheck;
            throw new Error();
          }
          const issued = guard.commit();
          if (!issued.ok) {
            blocked = issued;
            throw new Error();
          }
        }
        dispatched = true;
        // 발행 표시를 동기화하는 동안 다른 프로세스가 철회할 수 있다.
        // 이 경우에도 발행 표시가 남은 원장 항목은 서비스가 보수 정산한다.
        if (guard) {
          const final = config.authorize({ operation: "generate", goal });
          if (!final.ok) {
            blocked = final;
            throw new Error();
          }
        }
        const verified = guard?.recheck?.(data);
        if (verified && !verified.ok) {
          blocked = verified;
          throw new Error();
        }
        if (deadline.aborted || sdkSignal.aborted) throw new Error();
        // 전송 함수가 신호를 무시해도 SDK가 fetch 타이머를 해제할 수 있게 한다.
        const reply = await Promise.race([respond(data, sdkSignal), interrupted.promise]);
        if (!reply || deadline.aborted || sdkSignal.aborted) throw new Error();
        // HTTP 오류나 SDK의 메시지 조합 실패 시에도 이미 관측한 사용량은 보존한다.
        const envelope = reply.json as { usage?: ResponseUsage; model?: string } | null;
        observed = accounting(envelope?.usage);
        if (envelope?.model !== undefined) {
          const model = validateResponseModel(envelope.model);
          if (!model.ok) {
            routingError = model;
            observed = {
              ...(observed.usage ? { usage: observed.usage } : {}),
              usageUncertain: true,
            };
          }
        }
        return Response.json(reply.json, { status: reply.status ?? 200 });
      });
      const consent = config.authorize({ operation: "generate", goal });
      if (!consent.ok) return notSent(consent);
      if (deadline.aborted) return failed(deadline.reason);
      const allowed = issue(serialized, maxOutputTokens);
      if (!allowed.ok)
        return notSent(errFrom(allowed.error.code, "발행 조건을 만족하지 않습니다."));
      if (deadline.aborted) return failed(deadline.reason);
      const result = await Promise.race([
        interrupted.promise,
        client.responses.create(body, {
          signal: deadline,
          timeout,
          maxRetries: offlineProfile.maxRetries,
        }),
      ]);
      if (deadline.aborted) return failed(deadline.reason);
      if (!result) return failed(failure());
      return decode(result, worldState, policy, reservation);
    } catch (error) {
      if (deadline.aborted) return failed(deadline.reason);
      if (blocked) return failed(blocked);
      const mapped = mapOpenAIError(error);
      if (mapped.error.code === "FORBIDDEN") return failed(mapped);
      return failed(routingError ?? exceedsReservation(observed.usage, reservation) ?? mapped);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCancel);
    }
  }
  return {
    estimateReservation,
    generateDesignDetailed,
    async generateDesign(input: LlmGenerateDesignInput) {
      const result = await generateDesignDetailed(input);
      return result.ok ? ok(result.value) : result;
    },
  } satisfies LlmPort;
}
