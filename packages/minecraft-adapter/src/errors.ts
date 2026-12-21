import {
  createDomainError,
  errFrom,
  isErrorCode,
  type DomainError,
  type ErrResult,
  type ErrorCode,
} from "@voxelmind/shared";

export function safeErrnoCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

export function mapBridgeError(
  rawCode: unknown,
  rawMessage: unknown,
  rawRetryable: unknown,
): DomainError {
  const code: ErrorCode = isErrorCode(rawCode) ? rawCode : "INTERNAL_ERROR";
  const message =
    typeof rawMessage === "string" && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : `Bridge returned error code ${code}`;
  const retryable = typeof rawRetryable === "boolean" ? rawRetryable : false;
  return createDomainError(code, message, retryable);
}

export function redactSensitiveSubstrings(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function transportErr(code: ErrorCode, message: string, retryable = false): ErrResult {
  return errFrom(code, message, retryable);
}
