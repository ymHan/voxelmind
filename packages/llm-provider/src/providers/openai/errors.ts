import { isNativeError } from "node:util/types";
import { errFrom, type ErrResult } from "@voxelmind/shared";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";

export const cancelled = () => errFrom("CANCELLED", "설계 요청이 취소되었습니다.");
export const timedOut = () => errFrom("TIMEOUT", "설계 요청 시간이 초과되었습니다.", true);
export const failure = () => errFrom("PROVIDER_ERROR", "공급자 응답을 확인할 수 없습니다.");

export function mapOpenAIError(error: unknown): ErrResult {
  // SDK 오류의 본문, 헤더, 원인과 메시지를 반환하거나 기록하지 않는다.
  try {
    if (!isNativeError(error) || !(error instanceof APIError)) return failure();
    if (error instanceof APIUserAbortError) return cancelled();
    if (error instanceof APIConnectionTimeoutError) return timedOut();
    if (error instanceof APIConnectionError)
      return errFrom("PROVIDER_ERROR", "공급자 연결이 중단되었습니다.");

    switch (error.status) {
      case 401:
      case 403:
        return errFrom("FORBIDDEN", "공급자 접근이 거부되었습니다.");
      case 408:
      case 504:
        return timedOut();
      case 429:
      case 500:
      case 502:
      case 503:
        return errFrom("PROVIDER_ERROR", "공급자가 요청을 일시적으로 처리할 수 없습니다.", true);
      default:
        return failure();
    }
  } catch {
    // 예외 객체의 속성 접근 자체가 실패할 수 있다.
    return failure();
  }
}
