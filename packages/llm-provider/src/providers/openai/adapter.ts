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
import { registeredModel } from "../../registry.js";
import { prepare } from "./request.js";
import { offlineClient } from "./client.js";
import { decode, failure, type OpenAIDetailedResult } from "./response.js";
import { accounting, type Accounting } from "./usage.js";

export type OpenAISimulation = Readonly<{
  policy: Policy;
  config: ProviderConfig;
  maxOutputTokens: number;
  // 신뢰된 호출자가 예약과 발행 표시를 소유한다. 정산은 반환 후 호출자만 수행한다.
  issue: (serialized: string, maxOutputTokens: number) => Result<void>;
  respond: (serialized: string, signal: AbortSignal) => Promise<{ json: unknown; status?: number }>;
}>;

const notSent = (error: ErrResult) => ({
  ...error,
  usage: { inputTokens: 0, outputTokens: 0 },
  cache: { read: 0, write30m: 0, write12h: 0 },
  usageUncertain: false,
});

export function createOfflineOpenAIAdapter(options: OpenAISimulation) {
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
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let dispatched = false;
    let blocked: ErrResult | undefined;
    let observed: Accounting = { usageUncertain: true };
    function stopped() {
      const reason = signal.aborted
        ? errFrom("CANCELLED", "설계 요청이 취소되었습니다.")
        : errFrom("TIMEOUT", "설계 요청 시간이 초과되었습니다.");
      return dispatched ? { ...reason, ...observed } : notSent(reason);
    }
    if (deadline.aborted) return stopped();
    if (config.provider !== registeredModel.provider || config.model !== registeredModel.model)
      return notSent(errFrom("UNSUPPORTED", "등록된 모델이 필요합니다."));
    let stop = () => {};
    try {
      const client = offlineClient(timeout, async (data, sdkSignal) => {
        if (data !== serialized || dispatched || deadline.aborted || sdkSignal.aborted)
          throw new Error();
        // SDK 직렬화 대기 중 철회된 동의도 모의 전송 전에 차단한다.
        const current = config.authorize({ operation: "generate", goal });
        if (!current.ok) {
          blocked = current;
          throw new Error();
        }
        dispatched = true;
        const reply = await respond(data, sdkSignal);
        if (deadline.aborted || sdkSignal.aborted) throw new Error();
        // HTTP 오류나 SDK의 메시지 조합 실패 시에도 이미 관측한 사용량은 보존한다.
        const envelope = reply.json as { usage?: ResponseUsage; model?: string } | null;
        observed = accounting(envelope?.usage);
        if (envelope?.model !== undefined && envelope.model !== registeredModel.model)
          observed = { ...(observed.usage ? { usage: observed.usage } : {}), usageUncertain: true };
        return Response.json(reply.json, { status: reply.status ?? 200 });
      });
      const consent = config.authorize({ operation: "generate", goal });
      if (!consent.ok) return notSent(consent);
      const allowed = issue(serialized, maxOutputTokens);
      if (!allowed.ok)
        return notSent(errFrom(allowed.error.code, "발행 조건을 만족하지 않습니다."));
      if (deadline.aborted) return stopped();
      const cancelled = new Promise<undefined>((resolve) => {
        stop = () => resolve(undefined);
        deadline.addEventListener("abort", stop, { once: true });
      });
      const result = await Promise.race([
        cancelled,
        client.responses.create(body, {
          signal: deadline,
          timeout,
          maxRetries: offlineProfile.maxRetries,
        }),
      ]);
      if (deadline.aborted) return stopped();
      if (!result) return { ...failure(), ...observed };
      return decode(result, worldState, policy, reservation);
    } catch {
      if (deadline.aborted) return stopped();
      if (blocked) return notSent(blocked);
      return { ...failure(), ...observed };
    } finally {
      deadline.removeEventListener("abort", stop);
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
