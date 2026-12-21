import { createSecretRedactor } from "@voxelmind/agent-core";
import { type DomainError, type ErrorCode, type ExecutionSummary } from "@voxelmind/shared";

/**
 * Deterministic CLI exit codes per M2 11 Section 9.
 *
 * - 0: Command succeeded (for `get`, retrieving a FAILED/PARTIAL/INTERRUPTED task is still exit 0)
 * - 2: Invalid CLI command, flag, region format, or input validation error
 * - 3: Local task service not running, unreachable, or internal error
 * - 4: Authentication failure, permission denied, out-of-bounds, or unsupported operation
 * - 5: World busy, duplicate service startup, or optimistic revision conflict
 * - 6: Approval required/expired/rejected, stale plan, policy changed, or limit exceeded
 * - 7: Execution, verification, timeout, cancellation, journal, or recovery failure
 * - 8: World quarantined or unresolved UNKNOWN write
 */
export const CLI_EXIT_CODES = {
  OK: 0,
  USAGE_ERROR: 2,
  SERVICE_UNAVAILABLE: 3,
  AUTH_OR_PERMISSION: 4,
  CONFLICT_OR_BUSY: 5,
  APPROVAL_OR_POLICY: 6,
  EXECUTION_FAILURE: 7,
  WORLD_QUARANTINED: 8,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export function exitCodeFromErrorCode(code: ErrorCode): CliExitCode {
  switch (code) {
    case "INVALID_INPUT":
      return CLI_EXIT_CODES.USAGE_ERROR;
    case "WORLD_UNAVAILABLE":
    case "INTERNAL_ERROR":
      return CLI_EXIT_CODES.SERVICE_UNAVAILABLE;
    case "FORBIDDEN":
    case "OUT_OF_BOUNDS":
    case "UNSUPPORTED":
      return CLI_EXIT_CODES.AUTH_OR_PERMISSION;
    case "BUSY":
    case "REVISION_CONFLICT":
      return CLI_EXIT_CODES.CONFLICT_OR_BUSY;
    case "APPROVAL_REQUIRED":
    case "APPROVAL_EXPIRED":
    case "APPROVAL_TIMEOUT":
    case "STALE_PLAN":
    case "POLICY_CHANGED":
    case "LIMIT_EXCEEDED":
    case "NEEDS_INPUT":
      return CLI_EXIT_CODES.APPROVAL_OR_POLICY;
    case "WORLD_QUARANTINED":
    case "WRITE_UNKNOWN":
      return CLI_EXIT_CODES.WORLD_QUARANTINED;
    case "VERIFICATION_FAILED":
    case "WORLD_CONFLICT":
    case "OWNERSHIP_UNPROVEN":
    case "RECOVERY_UNAVAILABLE":
    case "TIMEOUT":
    case "PROVIDER_ERROR":
    case "JOURNAL_ERROR":
    case "CANCELLED":
      return CLI_EXIT_CODES.EXECUTION_FAILURE;
  }
}

export function exitCodeFromExecutionSummary(summary: ExecutionSummary): CliExitCode {
  if (summary.status === "COMPLETED") {
    return CLI_EXIT_CODES.OK;
  }
  if (summary.unknown.length > 0) {
    return CLI_EXIT_CODES.WORLD_QUARANTINED;
  }
  const firstCode = summary.errors[0]?.code;
  if (firstCode !== undefined) {
    return exitCodeFromErrorCode(firstCode);
  }
  return CLI_EXIT_CODES.EXECUTION_FAILURE;
}

/**
 * Strips ANSI/OSC escape sequences and dangerous terminal control characters from any
 * user-supplied, model-supplied, or error string before printing to a terminal, AND
 * redacts credentials, tokens, passwords, and raw ownership evidence tokens.
 */
// eslint-disable-next-line no-control-regex
const ANSI_CSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_CTRL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

const SIM_OWNERSHIP_PATTERN = /\bsimown-v1-[A-Za-z0-9_-]+\b/g;
const SIM_CLOSURE_PATTERN = /\bsimcls-v2-[A-Za-z0-9_-]+\b/g;
const SIM_OBS_PATTERN = /\bsimobs-v2-[A-Za-z0-9_-]+\b/g;
const MC_OWNERSHIP_PATTERN = /\bmcown-v2-[A-Za-z0-9_-]+\b/g;
const MC_CLOSURE_PATTERN = /\bmccls-v2-[A-Za-z0-9_-]+\b/g;
const MC_OBS_PATTERN = /\bmcobs-v2-[A-Za-z0-9_-]+\b/g;

export function sanitizeTerminalText(
  text: string,
  extraSecrets: readonly string[] = [],
  options?: Readonly<{ preserveApprovalId?: boolean }>,
): string {
  const cleaned = text
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(UNSAFE_CTRL_PATTERN, "");

  const redactor = createSecretRedactor(extraSecrets);
  let out = cleaned
    .replace(SIM_OWNERSHIP_PATTERN, "[REDACTED]")
    .replace(SIM_CLOSURE_PATTERN, "[REDACTED]")
    .replace(SIM_OBS_PATTERN, "[REDACTED]")
    .replace(MC_OWNERSHIP_PATTERN, "[REDACTED]")
    .replace(MC_CLOSURE_PATTERN, "[REDACTED]")
    .replace(MC_OBS_PATTERN, "[REDACTED]");

  if (options?.preserveApprovalId === true) {
    // Temporarily protect explicit approvalId output while redacting all other secrets
    const placeholders: string[] = [];
    out = out.replace(/\bappr_[A-Za-z0-9_-]{6,}\b/g, (match) => {
      const idx = placeholders.length;
      placeholders.push(match);
      return `__VOXELMIND_APPR_PLACEHOLDER_${idx}__`;
    });
    out = redactor.redactText(out);
    for (let i = 0; i < placeholders.length; i += 1) {
      const val = placeholders[i];
      if (val !== undefined) {
        out = out.replace(`__VOXELMIND_APPR_PLACEHOLDER_${i}__`, val);
      }
    }
    return out;
  }

  return redactor.redactText(out);
}

export function sanitizeCliError(
  error: DomainError,
  extraSecrets: readonly string[] = [],
): DomainError {
  return {
    code: error.code,
    message: sanitizeTerminalText(error.message, extraSecrets),
    retryable: error.retryable,
  };
}
