import type { DomainError } from "./errors.js";

const REDACTED = "[REDACTED]";
const providerKey = /\bsk-[a-zA-Z0-9_-]{8,}/i;
export function containsProviderKey(text: string): boolean {
  return providerKey.test(text.normalize("NFKC"));
}

const BUILTIN_SECRET_RULES: readonly Readonly<{
  pattern: RegExp;
  replacement: string;
}>[] = [
  // OpenAI / Anthropic / Stripe-like secret keys
  { pattern: new RegExp(providerKey.source, "gi"), replacement: REDACTED },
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

/**
 * Builds a deterministic secret redactor that masks well-known credential patterns AND any
 * explicit secret literals configured on the service (e.g. session tokens or injected test secrets).
 */
export function createCredentialRedactor(extraSecrets: readonly string[] = []) {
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

  return { redactText, redactDomainError };
}
