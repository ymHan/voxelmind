import { errFrom, isErrorCode, ok, type DomainError, type Result } from "./errors.js";

export const SCHEMA_VERSION = "1" as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

export const DESIGN_SCHEMA_VERSION = SCHEMA_VERSION;
export type DesignSchemaVersion = typeof DESIGN_SCHEMA_VERSION;

export const BUILD_PLAN_SCHEMA_VERSION = SCHEMA_VERSION;
export type BuildPlanSchemaVersion = typeof BUILD_PLAN_SCHEMA_VERSION;

export const EVIDENCE_CONTRACT_VERSION = "2" as const;
export type EvidenceContractVersion = typeof EVIDENCE_CONTRACT_VERSION;

export const JOURNAL_EVENT_SCHEMA_VERSION = "2" as const;
export type JournalEventSchemaVersion = typeof JOURNAL_EVENT_SCHEMA_VERSION;

export type BlockId = string;

const BLOCK_ID_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const UTC_ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function validateObjectKeys(
  value: unknown,
  label: string,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Result<Record<string, unknown>> {
  if (!isPlainObject(value)) {
    return errFrom("INVALID_INPUT", `${label} must be a plain object`);
  }

  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const keys = Object.keys(value);

  for (const key of keys) {
    if (!allowed.has(key)) {
      return errFrom("INVALID_INPUT", `${label} contains unknown field "${key}"`);
    }
  }

  for (const key of requiredKeys) {
    if (!hasOwn(value, key)) {
      return errFrom("INVALID_INPUT", `${label} is missing required field "${key}"`);
    }
  }

  return ok(value);
}

export function isFiniteSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return isFiniteSafeInteger(value) && value >= 1;
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return isFiniteSafeInteger(value) && value >= 0;
}

export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

export function isBlockId(value: unknown): value is BlockId {
  return typeof value === "string" && BLOCK_ID_PATTERN.test(value);
}

export function validateBlockId(value: unknown, label = "blockId"): Result<BlockId> {
  if (!isBlockId(value)) {
    return errFrom("INVALID_INPUT", `${label} must be a normalized namespaced block ID`);
  }
  return ok(value);
}

export function isUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const match = UTC_ISO_TIMESTAMP_PATTERN.exec(value);
  if (match === null) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return false;
  }

  const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day &&
    parsed.getUTCHours() === hour &&
    parsed.getUTCMinutes() === minute &&
    parsed.getUTCSeconds() === second
  );
}

export function validateDomainError(value: unknown, label = "error"): Result<DomainError> {
  const objResult = validateObjectKeys(value, label, ["code", "message", "retryable"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isErrorCode(record["code"])) {
    return errFrom("INVALID_INPUT", `${label}.code must be a valid ErrorCode`);
  }
  if (!isNonEmptyString(record["message"])) {
    return errFrom("INVALID_INPUT", `${label}.message must be a non-empty string`);
  }
  if (typeof record["retryable"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.retryable must be a boolean`);
  }

  return ok({
    code: record["code"],
    message: record["message"],
    retryable: record["retryable"],
  });
}

export function isDomainError(value: unknown): value is DomainError {
  return validateDomainError(value).ok;
}

export function validateResult<T>(
  value: unknown,
  validateValue: (candidate: unknown) => Result<T>,
  label = "result",
): Result<Result<T>> {
  if (!isPlainObject(value)) {
    return errFrom("INVALID_INPUT", `${label} must be a plain object`);
  }

  if (typeof value["ok"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.ok must be a boolean`);
  }

  if (value["ok"]) {
    const okKeys = validateObjectKeys(value, label, ["ok", "value"]);
    if (!okKeys.ok) {
      return okKeys;
    }
    const parsedValue = validateValue(value["value"]);
    if (!parsedValue.ok) {
      return parsedValue;
    }
    return ok(ok(parsedValue.value));
  }

  const errKeys = validateObjectKeys(value, label, ["ok", "error"]);
  if (!errKeys.ok) {
    return errKeys;
  }
  const parsedError = validateDomainError(value["error"], `${label}.error`);
  if (!parsedError.ok) {
    return parsedError;
  }
  return ok({ ok: false, error: parsedError.value });
}
