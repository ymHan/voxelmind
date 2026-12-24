import type { InputTokenCountParams } from "openai/resources/responses/input-tokens";
import { digest } from "../../ledger-storage.js";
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

// 계수 API에는 생성 전용 옵션을 넣지 않는다. 새 생성 필드는 명시적 검토 전 거부한다.
export function openAIRequestPair(input: LlmReservationInput, policy: Policy) {
  const request = openAIRequest(input, policy, 1000);
  if (!request.ok) return request;
  const { body, serialized } = request.value;
  const { model, instructions, input: payload, text } = body;
  const count = { model, instructions, input: payload, text } satisfies InputTokenCountParams;
  const countBody = JSON.stringify(count);
  const generation = JSON.stringify({
    model,
    store: false,
    instructions,
    input: payload,
    max_output_tokens: 1000,
    text,
  });
  if (serialized !== generation) return errFrom("FORBIDDEN", "지원하지 않는 생성 필드입니다.");
  return ok(
    Object.freeze({
      serialized,
      countBody,
      generationHash: digest(serialized),
      countHash: digest(countBody),
      schemaHash: digest(JSON.stringify(text.format.schema)),
    }),
  );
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
