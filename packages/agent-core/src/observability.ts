import {
  type DomainError,
  type ErrorCode,
  type PlanKind,
  type TaskPhase,
  type WriteResultOutcome,
} from "@voxelmind/shared";
import { type BudgetKind } from "./deadline.js";

export type TaskAuditEventKind =
  | "TASK_REGISTERED"
  | "PHASE_CHANGED"
  | "MODEL_CALL_RECORDED"
  | "APPROVAL_ISSUED"
  | "APPROVAL_EXPIRED"
  | "EXECUTION_STARTED"
  | "REVALIDATION_COMPLETED"
  | "WRITE_INTENT_PERSISTED"
  | "WRITE_RESULT_PERSISTED"
  | "CANCEL_REQUESTED"
  | "POLICY_UPDATED"
  | "EXECUTION_STOPPED"
  | "EVALUATION_HANDOFF"
  | "EVALUATION_COMPLETED"
  | "RECONCILIATION_BUDGET_CREATED"
  | "RECONCILIATION_COMPLETED"
  | "QUARANTINE_RELEASED"
  | "QUARANTINE_RELEASE_BLOCKED";

/**
 * NFR-07 structured observability audit record.
 * Strictly excludes API keys, session tokens, passwords, confirmation signatures,
 * raw natural-language prompts, and arbitrary provider payloads.
 */
export type TaskAuditEvent = Readonly<{
  timestamp: string;
  event: TaskAuditEventKind;
  taskId?: string;
  sourceTaskId?: string;
  planKind?: PlanKind;
  worldId?: string;
  executionId?: string;
  planHash?: string;
  operationId?: string;
  phase?: TaskPhase;
  fromPhase?: TaskPhase;
  toPhase?: TaskPhase;
  budgetKind?: BudgetKind;
  elapsedMs?: number;
  remainingBudgetMs?: number;
  outcome?: WriteResultOutcome | "SUCCESS" | "FAILED" | "CANCELLED" | "PARTIAL" | "EXPIRED";
  errorCode?: ErrorCode;
  reason?: string;
  modelCallsUsed?: number;
  tokensUsed?: number;
  confirmedAppliedCount?: number;
  confirmedNotAppliedCount?: number;
  notIssuedCount?: number;
  unknownCount?: number;
  recoveryExcludedCount?: number;
  targetMismatchCount?: number;
  targetUnverifiedCount?: number;
  quarantineReleased?: boolean;
  policyVersion?: string;
  previousPolicyVersion?: string;
}>;

export type TaskAuditSink = (entry: TaskAuditEvent) => void;

const REDACTED = "[REDACTED]";

const BUILTIN_SECRET_RULES: readonly Readonly<{
  pattern: RegExp;
  replacement: string;
}>[] = [
  // OpenAI / Anthropic / Stripe-like secret keys
  { pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g, replacement: REDACTED },
  // Google API keys
  { pattern: /\bAIza[0-9A-Za-z_-]{16,}\b/g, replacement: REDACTED },
  // GitHub / Slack tokens
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|xoxr)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED,
  },
  // AWS access key IDs
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: REDACTED },
  // Standalone JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*\b/g,
    replacement: REDACTED,
  },
  // URL embedded credentials (scheme://user:pass@host)
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replacement: `$1${REDACTED}$3`,
  },
  // Bearer / Basic / Token authorization headers
  {
    pattern: /\b(Bearer|Basic|Token)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1 ${REDACTED}`,
  },
  // Explicit key/token/password/secret key=value, key: value, or JSON "key": "value"
  {
    pattern:
      /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|pwd|private[_-]?key|authorization|x-api-key|x-auth-token|token|secret)\b["']?\s*[:=]\s*)(["']?)(?!\[REDACTED\])([^\s"',;}\]]+)\2/gi,
    replacement: `$1$2${REDACTED}$2`,
  },
  // Approval IDs, confirmation proofs, and raw ownership evidence tokens should never leak in logs/errors
  { pattern: /\bappr_[A-Za-z0-9_-]{6,}\b/g, replacement: REDACTED },
  { pattern: /\bvmsig_[A-Za-z0-9_-]{6,}\b/g, replacement: REDACTED },
  { pattern: /\bmock-own:[^\s"',;}\]]+/g, replacement: REDACTED },
  { pattern: /\bown_[A-Za-z0-9_:-]{6,}\b/g, replacement: REDACTED },
  {
    pattern:
      /(["']?\b(?:ownership[_-]?evidence|closure[_-]?evidence)\b["']?\s*[:=]\s*)(["']?)(?!\[REDACTED\])([^\s"',;}\]]+)\2/gi,
    replacement: `$1$2${REDACTED}$2`,
  },
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface SecretRedactor {
  redactText(text: string): string;
  redactDomainError(error: DomainError): DomainError;
  redactAuditEvent(event: TaskAuditEvent): TaskAuditEvent;
}

/**
 * Builds a deterministic secret redactor that masks well-known credential patterns AND any
 * explicit secret literals configured on the service (e.g. session tokens or injected test secrets).
 */
export function createSecretRedactor(extraSecrets: readonly string[] = []): SecretRedactor {
  const explicitPatterns: RegExp[] = [];
  const seen = new Set<string>();
  for (const raw of extraSecrets) {
    const trimmed = raw.trim();
    if (trimmed.length >= 4 && !seen.has(trimmed)) {
      seen.add(trimmed);
      explicitPatterns.push(new RegExp(escapeRegExp(trimmed), "g"));
    }
  }

  const redactText = (text: string): string => {
    let out = text;
    for (const pat of explicitPatterns) {
      out = out.replace(pat, REDACTED);
    }
    for (const rule of BUILTIN_SECRET_RULES) {
      out = out.replace(rule.pattern, rule.replacement);
    }
    return out;
  };

  const redactDomainError = (error: DomainError): DomainError => ({
    code: error.code,
    message: redactText(error.message),
    retryable: error.retryable,
  });

  const redactAuditEvent = (event: TaskAuditEvent): TaskAuditEvent => ({
    ...event,
    ...(event.reason !== undefined ? { reason: redactText(event.reason) } : {}),
  });

  return {
    redactText,
    redactDomainError,
    redactAuditEvent,
  };
}

const DEFAULT_MAX_RETAINED_EVENTS_PER_TASK = 512;

export class TaskAuditLogger {
  private readonly redactor: SecretRedactor;
  private readonly sink: TaskAuditSink | undefined;
  private readonly nowIso: () => string;
  private readonly historyByTaskId = new Map<string, TaskAuditEvent[]>();
  private readonly globalEvents: TaskAuditEvent[] = [];

  constructor(
    params: Readonly<{
      nowIso: () => string;
      sink?: TaskAuditSink;
      secretValuesToRedact?: readonly string[];
    }>,
  ) {
    this.nowIso = params.nowIso;
    this.sink = params.sink;
    this.redactor = createSecretRedactor(params.secretValuesToRedact);
  }

  getRedactor(): SecretRedactor {
    return this.redactor;
  }

  sanitizeError(error: DomainError): DomainError {
    return this.redactor.redactDomainError(error);
  }

  sanitizeText(text: string): string {
    return this.redactor.redactText(text);
  }

  emit(
    entry: Omit<TaskAuditEvent, "timestamp"> & Readonly<{ timestamp?: string }>,
  ): TaskAuditEvent {
    const raw: TaskAuditEvent = {
      ...entry,
      timestamp: entry.timestamp ?? this.nowIso(),
    };
    const sanitized = this.redactor.redactAuditEvent(raw);

    if (sanitized.taskId !== undefined) {
      let list = this.historyByTaskId.get(sanitized.taskId);
      if (list === undefined) {
        list = [];
        this.historyByTaskId.set(sanitized.taskId, list);
      }
      if (list.length >= DEFAULT_MAX_RETAINED_EVENTS_PER_TASK) {
        list.shift();
      }
      list.push(sanitized);
    } else {
      if (this.globalEvents.length >= DEFAULT_MAX_RETAINED_EVENTS_PER_TASK) {
        this.globalEvents.shift();
      }
      this.globalEvents.push(sanitized);
    }

    if (this.sink !== undefined) {
      try {
        this.sink(structuredClone(sanitized));
      } catch {
        // Isolate observer callback errors
      }
    }

    return sanitized;
  }

  getTaskEvents(taskId: string): readonly TaskAuditEvent[] {
    const list = this.historyByTaskId.get(taskId);
    return list !== undefined ? structuredClone(list) : [];
  }

  getGlobalEvents(): readonly TaskAuditEvent[] {
    return structuredClone(this.globalEvents);
  }

  clear(): void {
    this.historyByTaskId.clear();
    this.globalEvents.length = 0;
  }
}
