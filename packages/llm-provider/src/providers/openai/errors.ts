import { errFrom } from "@voxelmind/shared";
import type { ErrResult } from "@voxelmind/shared";

export function mapOpenAIError(error: unknown): ErrResult {
  // Extract HTTP status code from error object
  const status = (error as { status?: number }).status;

  // Map status codes to error codes and retryability
  switch (status) {
    case 400:
      return errFrom("PROVIDER_ERROR", "잘못된 요청", false);
    case 401:
    case 403:
      return errFrom("FORBIDDEN", "접근 거부", false);
    case 429:
    case 500:
    case 502:
    case 503:
    case 504:
      return errFrom("PROVIDER_ERROR", "임시 오류, 재시도 가능", true);
    default:
      return errFrom("PROVIDER_ERROR", "알 수 없는 오류", false);
  }
}