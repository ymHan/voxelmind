import {
  containsProviderKey,
  IPC_MAX_MESSAGE_BYTES,
  IPC_PROTOCOL_VERSION,
  errFrom,
  ok,
  type DomainError,
  type IpcRequestEnvelope,
  type IpcResponseEnvelope,
  type Result,
} from "@voxelmind/shared";

export { IPC_MAX_MESSAGE_BYTES, IPC_PROTOCOL_VERSION };

export function encodeNdjsonMessage(
  message: IpcRequestEnvelope | IpcResponseEnvelope,
  maxBytes: number = IPC_MAX_MESSAGE_BYTES,
): Result<Buffer> {
  const json = JSON.stringify(message);
  if (containsProviderKey(json))
    return errFrom("FORBIDDEN", "IPC로 공급자 키를 전달할 수 없습니다.");
  const byteLen = Buffer.byteLength(json, "utf8") + 1;
  if (byteLen > maxBytes) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Serialized IPC message (${byteLen} bytes) exceeds maximum allowed size (${maxBytes} bytes)`,
    );
  }
  return ok(Buffer.from(`${json}\n`, "utf8"));
}

export function makeIpcResponse<T>(requestId: string, result: Result<T>): IpcResponseEnvelope<T> {
  return {
    protocolVersion: IPC_PROTOCOL_VERSION,
    requestId,
    result,
  };
}

/**
 * Sanitizes domain errors sent over IPC or written to diagnostic logs so secrets,
 * session tokens, raw environment variables, or unnecessary filesystem paths never leak.
 */
export function sanitizeIpcError(error: DomainError, activeSecret?: string): DomainError {
  let msg = error.message;
  if (activeSecret !== undefined && activeSecret.length > 0 && msg.includes(activeSecret)) {
    msg = msg.split(activeSecret).join("[REDACTED]");
  }
  // Redact long hex secrets (64-char session tokens), CSPRNG approval IDs, API keys, JWTs, and auth credentials defensively
  msg = msg.replace(/\b[0-9a-f]{48,}\b/gi, "[REDACTED]");
  msg = msg.replace(/\bappr_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_APPROVAL_ID]");
  msg = msg.replace(/\bvmsig_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
  msg = msg.replace(/\bsk-[A-Za-z0-9_-]{8,}/gi, "[REDACTED]");
  msg = msg.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[REDACTED]");
  msg = msg.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  msg = msg.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*\b/g,
    "[REDACTED]",
  );
  msg = msg.replace(
    /\b(Bearer|Basic|Token)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]+=*/gi,
    "$1 [REDACTED]",
  );
  msg = msg.replace(
    /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|session[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd|pwd|private[_-]?key|token|secret)\b["']?\s*[:=]\s*)(["']?)(?!\[REDACTED\])([^\s"',;}\]]+)\2/gi,
    "$1$2[REDACTED]$2",
  );
  return {
    code: error.code,
    message: msg,
    retryable: error.retryable,
  };
}
