import { encode } from "gpt-tokenizer/encoding/o200k_base";
import {
  NFR03_DEFAULT_MAX_TOKENS,
  errFrom,
  ok,
  isPositiveSafeInteger,
  type LlmPort,
  type LlmReservationInput,
  type Result,
} from "@voxelmind/shared";
import { registeredModel } from "./registry.js";

export const MAX_CALL_MS = 10_000;
export const offlineProfile = Object.freeze({
  model: registeredModel.model,
  encoding: "o200k_base",
  providerVerified: false,
  maxRetries: 0,
} as const);

// 합성 평가 전용. UTF-8 바이트 수는 이 로컬 바이트 BPE의 상한에만 해당한다.
export function measureOffline(
  text: string,
  model: string = offlineProfile.model,
  encoding: string = offlineProfile.encoding,
): Result<{ tokens: number; bytes: number }> {
  if (model !== offlineProfile.model || encoding !== offlineProfile.encoding)
    return errFrom("UNSUPPORTED", "지원하지 않는 측정 구성입니다.");
  if (typeof text !== "string" || !text.isWellFormed())
    return errFrom("INVALID_INPUT", "유효한 유니코드 문자열이 필요합니다.");
  return ok({
    tokens: encode(text, { disallowedSpecial: new Set() }).length,
    bytes: Buffer.byteLength(text),
  });
}

export function createOfflineEstimator(
  serialize: (input: LlmReservationInput) => string,
  maxOutputTokens: number,
): NonNullable<LlmPort["estimateReservation"]> {
  return (input) => {
    try {
      const result = measureOffline(serialize(input));
      if (!result.ok) return result;
      if (!result.value.bytes || !isPositiveSafeInteger(maxOutputTokens))
        return errFrom("INVALID_INPUT", "입력과 최대 출력량을 확인하세요.");
      if (
        !isPositiveSafeInteger(input.remainingCalls) ||
        !isPositiveSafeInteger(input.remainingTokens) ||
        result.value.bytes + maxOutputTokens >
          Math.min(input.remainingTokens, NFR03_DEFAULT_MAX_TOKENS)
      )
        return errFrom("LIMIT_EXCEEDED", "남은 토큰 또는 호출 횟수가 부족합니다.");
      return ok({ inputTokens: result.value.bytes, outputTokens: maxOutputTokens });
    } catch {
      return errFrom("INVALID_INPUT", "입력을 직렬화할 수 없습니다.");
    }
  };
}
