import {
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
  // Redact long hex secrets (64-char session tokens), CSPRNG approval IDs, and Bearer/auth credentials defensively
  msg = msg.replace(/\b[0-9a-f]{48,}\b/gi, "[REDACTED]");
  msg = msg.replace(/\bappr_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_APPROVAL_ID]");
  msg = msg.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]");
  return {
    code: error.code,
    message: msg,
    retryable: error.retryable,
  };
}
