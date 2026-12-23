import type { ResponseCreateParamsNonStreaming } from "openai/resources/responses/responses";
import {
  errFrom,
  ok,
  isPositiveSafeInteger,
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  type LlmReservationInput,
  type Policy,
  type Result,
  type TokenUsage,
} from "@voxelmind/shared";
import { registeredModel } from "../../registry.js";
import { createOfflineEstimator } from "../../tokenizer.js";
import { designRequest } from "../../wire-schema/serializer.js";
import { openAISchema } from "./schema.js";

export function openAIRequest(input: LlmReservationInput, policy: Policy, maxOutputTokens: number) {
  const request = designRequest(input, policy);
  if (!request.ok) return request;
  if (!isPositiveSafeInteger(maxOutputTokens))
    return errFrom("INVALID_INPUT", "최대 출력량이 잘못되었습니다.");
  const {
    instructions,
    goal,
    regionSize,
    relativeCompressedBlocks,
    allowedBlocks,
    outputJsonSchema,
  } = request.value;
  const schema = openAISchema(outputJsonSchema);
  if (!schema.ok) return schema;
  const body = {
    model: registeredModel.model,
    store: false,
    instructions,
    input: JSON.stringify({ goal, regionSize, relativeCompressedBlocks, allowedBlocks }),
    max_output_tokens: maxOutputTokens,
    text: {
      format: { type: "json_schema", name: "design_wire_v1", strict: true, schema: schema.value },
    },
  } satisfies ResponseCreateParamsNonStreaming;
  return ok({ body, serialized: JSON.stringify(body) });
}

export function prepare(input: LlmReservationInput, policy: Policy, maxOutputTokens: number) {
  const request = openAIRequest(input, policy, maxOutputTokens);
  if (!request.ok) return request;
  if (input.remainingCalls > Math.min(policy.maxModelCalls, NFR03_DEFAULT_MAX_MODEL_CALLS))
    return errFrom("LIMIT_EXCEEDED", "잘못된 잔여 호출 횟수입니다.");
  const reservation: Result<TokenUsage> = createOfflineEstimator(
    () => request.value.serialized,
    maxOutputTokens,
  )({
    ...input,
    remainingTokens: Math.min(policy.maxTokens, input.remainingTokens),
  });
  return reservation.ok ? ok({ ...request.value, reservation: reservation.value }) : reservation;
}
