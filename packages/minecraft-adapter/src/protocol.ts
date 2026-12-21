import {
  errFrom,
  isNonEmptyId,
  isPlainObject,
  ok,
  type DomainError,
  type Result,
} from "@voxelmind/shared";
import { mapBridgeError } from "./errors.js";

export const MC_BRIDGE_PROTOCOL_VERSION = "mc-bridge-v1" as const;
export const MC_BRIDGE_MAX_MESSAGE_BYTES = 256 * 1024; // 256 KiB UTF-8

export type BridgeMethod =
  | "bridge.handshake"
  | "bridge.health"
  | "world.readRegion"
  | "world.applyBlock"
  | "world.resolveWrite"
  | "world.verifyOwnership";

export type BridgeOkResponse = Readonly<{
  protocolVersion: typeof MC_BRIDGE_PROTOCOL_VERSION;
  requestId: string;
  ok: true;
  value: Record<string, unknown>;
}>;

export type BridgeErrorResponse = Readonly<{
  protocolVersion: typeof MC_BRIDGE_PROTOCOL_VERSION;
  requestId?: string;
  ok: false;
  error: DomainError;
}>;

export type BridgeResponseEnvelope = BridgeOkResponse | BridgeErrorResponse;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function decodeStrictUtf8Frame(frameBytes: Buffer): Result<string> {
  try {
    return ok(STRICT_UTF8_DECODER.decode(frameBytes));
  } catch {
    return errFrom("INVALID_INPUT", "Received malformed UTF-8 byte sequence from bridge");
  }
}

export function encodeBridgeRequestFrame(
  requestId: string,
  method: BridgeMethod,
  payload: Readonly<Record<string, unknown>>,
): Result<Buffer> {
  if (!isNonEmptyId(requestId)) {
    return errFrom("INVALID_INPUT", "requestId must be a non-empty ID");
  }
  const line = `${JSON.stringify({
    protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
    requestId,
    method,
    payload,
  })}\n`;
  const buf = Buffer.from(line, "utf8");
  if (buf.byteLength > MC_BRIDGE_MAX_MESSAGE_BYTES) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Outbound bridge frame (${buf.byteLength} UTF-8 bytes) exceeds ${MC_BRIDGE_MAX_MESSAGE_BYTES}-byte limit`,
    );
  }
  return ok(buf);
}

export function parseBridgeResponseFrame(rawLineBytes: Buffer): Result<BridgeResponseEnvelope> {
  if (rawLineBytes.byteLength === 0) {
    return errFrom("INVALID_INPUT", "Received empty NDJSON frame from bridge");
  }
  if (rawLineBytes.byteLength > MC_BRIDGE_MAX_MESSAGE_BYTES) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Inbound bridge frame (${rawLineBytes.byteLength} UTF-8 bytes) exceeds ${MC_BRIDGE_MAX_MESSAGE_BYTES}-byte limit`,
    );
  }

  // Strip optional trailing CR if CRLF
  const trimmedBytes =
    rawLineBytes[rawLineBytes.byteLength - 1] === 0x0d
      ? rawLineBytes.subarray(0, rawLineBytes.byteLength - 1)
      : rawLineBytes;

  if (trimmedBytes.byteLength === 0) {
    return errFrom("INVALID_INPUT", "Received blank NDJSON frame from bridge");
  }

  const decoded = decodeStrictUtf8Frame(trimmedBytes);
  if (!decoded.ok) {
    return decoded;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.value);
  } catch {
    return errFrom("INVALID_INPUT", "Received malformed JSON frame from bridge");
  }

  if (!isPlainObject(parsed)) {
    return errFrom("INVALID_INPUT", "bridgeResponse must be a JSON object");
  }
  const allowedEnvelopeKeys = new Set(["protocolVersion", "requestId", "ok", "value", "error"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedEnvelopeKeys.has(key)) {
      return errFrom("INVALID_INPUT", `bridgeResponse contains unknown field "${key}"`);
    }
  }
  const obj = parsed;

  if (obj["protocolVersion"] !== MC_BRIDGE_PROTOCOL_VERSION) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported bridge response protocolVersion "${String(obj["protocolVersion"])}"`,
    );
  }

  if (typeof obj["ok"] !== "boolean") {
    return errFrom("INVALID_INPUT", "bridgeResponse.ok must be a boolean");
  }

  let requestId: string | undefined;
  if (obj["requestId"] !== undefined) {
    if (!isNonEmptyId(obj["requestId"])) {
      return errFrom("INVALID_INPUT", "bridgeResponse.requestId must be a non-empty ID");
    }
    requestId = obj["requestId"];
  }

  if (obj["ok"] === true) {
    if (requestId === undefined) {
      return errFrom("INVALID_INPUT", "Successful bridgeResponse must include requestId");
    }
    if (!isPlainObject(obj["value"]) || obj["error"] !== undefined) {
      return errFrom("INVALID_INPUT", "Successful bridgeResponse must include an object value");
    }
    return ok({
      protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
      requestId,
      ok: true,
      value: obj["value"],
    });
  }

  if (!isPlainObject(obj["error"]) || obj["value"] !== undefined) {
    return errFrom("INVALID_INPUT", "Error bridgeResponse must include an error object");
  }
  const errObj = obj["error"];
  const mappedErr = mapBridgeError(errObj["code"], errObj["message"], errObj["retryable"]);
  return ok({
    protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
    ...(requestId !== undefined ? { requestId } : {}),
    ok: false,
    error: mappedErr,
  });
}
