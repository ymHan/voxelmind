export const ERROR_CODES = [
  "INVALID_INPUT",
  "NEEDS_INPUT",
  "UNSUPPORTED",
  "OUT_OF_BOUNDS",
  "FORBIDDEN",
  "LIMIT_EXCEEDED",
  "APPROVAL_REQUIRED",
  "APPROVAL_EXPIRED",
  "APPROVAL_TIMEOUT",
  "POLICY_CHANGED",
  "REVISION_CONFLICT",
  "WORLD_QUARANTINED",
  "STALE_PLAN",
  "WORLD_CONFLICT",
  "BUSY",
  "CANCELLED",
  "TIMEOUT",
  "PROVIDER_ERROR",
  "WORLD_UNAVAILABLE",
  "WRITE_UNKNOWN",
  "JOURNAL_ERROR",
  "VERIFICATION_FAILED",
  "RECOVERY_UNAVAILABLE",
  "OWNERSHIP_UNPROVEN",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

export type DomainError = Readonly<{
  code: ErrorCode;
  message: string;
  retryable: boolean;
}>;

export type OkResult<T> = Readonly<{ ok: true; value: T }>;
export type ErrResult = Readonly<{ ok: false; error: DomainError }>;
export type Result<T> = OkResult<T> | ErrResult;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

export function createDomainError(
  code: ErrorCode,
  message: string,
  retryable = false,
): DomainError {
  return { code, message, retryable };
}

export function ok<T>(value: T): OkResult<T> {
  return { ok: true, value };
}

export function err(error: DomainError): ErrResult {
  return { ok: false, error };
}

export function errFrom(code: ErrorCode, message: string, retryable = false): ErrResult {
  return err(createDomainError(code, message, retryable));
}

export function isOk<T>(result: Result<T>): result is OkResult<T> {
  return result.ok;
}

export function isErr<T>(result: Result<T>): result is ErrResult {
  return !result.ok;
}
