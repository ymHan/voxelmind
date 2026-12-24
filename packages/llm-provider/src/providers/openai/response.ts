import {
  errFrom,
  ok,
  type LlmGenerateDesignResult,
  type ModelWorldState,
  type Policy,
  type TokenUsage,
} from "@voxelmind/shared";
import type { Response as SDKResponse } from "openai/resources/responses/responses";
import { expandDesignResponse } from "../../wire-schema/expander.js";
import { validateResponseModel } from "../../registry.js";
import { accounting, type Accounting } from "./usage.js";
import { failure } from "./errors.js";

export type OpenAIDetailedResult = LlmGenerateDesignResult & Omit<Accounting, "usage">;

export function exceedsReservation(usage: TokenUsage | undefined, reservation: TokenUsage) {
  if (
    usage &&
    (usage.inputTokens > reservation.inputTokens || usage.outputTokens > reservation.outputTokens)
  )
    return errFrom("LIMIT_EXCEEDED", "확인된 사용량이 예약량을 초과했습니다.");
  return undefined;
}

export function decode(
  response: SDKResponse,
  world: ModelWorldState,
  policy: Policy,
  reservation: TokenUsage,
): OpenAIDetailedResult {
  const model = validateResponseModel(response?.model);
  const cost = accounting(response?.usage);
  if (!model.ok)
    return { ...model, ...(cost.usage ? { usage: cost.usage } : {}), usageUncertain: true };
  const reject = (reason = failure()) => ({ ...reason, ...cost });
  const { usage, cache } = cost;
  const overrun = exceedsReservation(usage, reservation);
  if (overrun) return reject(overrun);
  if (!usage || !cache) return reject();
  if (
    response.object !== "response" ||
    response.status !== "completed" ||
    "finish_reason" in response ||
    response.error !== null ||
    response.incomplete_details !== null ||
    !Array.isArray(response.output)
  )
    return reject();
  const items = response.output;
  const message = items.at(-1);
  if (
    items
      .slice(0, -1)
      .some(
        (item) =>
          item?.type !== "reasoning" ||
          !Array.isArray(item.summary) ||
          (item.status !== undefined && item.status !== "completed"),
      ) ||
    message?.type !== "message" ||
    message.role !== "assistant" ||
    message.status !== "completed" ||
    "finish_reason" in message ||
    !Array.isArray(message.content) ||
    message.content.length !== 1
  )
    return reject();
  const content = message.content[0];
  if (content?.type === "refusal")
    return reject(errFrom("UNSUPPORTED", "공급자가 설계 요청을 거절했습니다."));
  if (
    content?.type !== "output_text" ||
    !Array.isArray(content.annotations) ||
    typeof content.text !== "string" ||
    !content.text.trim()
  )
    return reject();
  // SDK의 합쳐진 output_text 대신 단일 원문을 넘긴다. 확장기 내부에서 parseWireResponse와 validateDesign을 수행한다.
  const design = expandDesignResponse(content.text, world, policy);
  return design.ok
    ? {
        ...ok({ design: design.value, usage }),
        cache,
        usageUncertain: false,
        ...(cost.reasoningTokens !== undefined ? { reasoningTokens: cost.reasoningTokens } : {}),
      }
    : reject(design);
}
