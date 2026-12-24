import { isNonNegativeSafeInteger as natural, type TokenUsage } from "@voxelmind/shared";
import type { ResponseUsage } from "openai/resources/responses/responses";
import type { CacheUsage } from "../../cost.js";

export type Accounting = {
  usage?: TokenUsage;
  cache?: CacheUsage;
  reasoningTokens?: number;
  usageUncertain: boolean;
};
export function accounting(raw: ResponseUsage | null | undefined): Accounting {
  if (!raw) return { usageUncertain: true };
  const {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    input_tokens_details: details,
  } = raw;
  const reasoning = raw.output_tokens_details?.reasoning_tokens;
  if (
    !natural(inputTokens) ||
    !natural(outputTokens) ||
    !natural(inputTokens + outputTokens) ||
    raw.total_tokens !== inputTokens + outputTokens ||
    !natural(reasoning) ||
    reasoning > outputTokens
  )
    return { usageUncertain: true };
  // 추론은 출력 합계에 포함된다. 캐시가 불명이어도 확인된 합계는 초과 판정에 필요하다.
  const usage = { inputTokens, outputTokens };
  const read = details?.cached_tokens,
    writes = details?.cache_write_tokens;
  const ttl = details?.cache_write_tokens_details;
  const write30m = ttl === undefined ? 0 : ttl?.ttl_30m_tokens,
    write12h = ttl === undefined ? 0 : ttl?.ttl_12h_tokens;
  if (
    !natural(read) ||
    !natural(writes) ||
    !natural(write30m) ||
    !natural(write12h) ||
    read + writes > inputTokens ||
    write30m + write12h !== writes
  )
    return { usage, usageUncertain: true };
  return {
    usage,
    cache: { read, write30m, write12h },
    reasoningTokens: reasoning,
    usageUncertain: false,
  };
}
