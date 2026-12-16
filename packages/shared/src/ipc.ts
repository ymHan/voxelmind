import { errFrom, ok, type Result } from "./errors.js";
import {
  isNonEmptyId,
  isNonEmptyString,
  isNonNegativeSafeInteger,
  isPlainObject,
  isUtcIsoTimestamp,
  validateObjectKeys,
  validateResult,
} from "./primitives.js";
import { validateWorldGate, type WorldGate } from "./task.js";
import { isWorldKey } from "./world-key.js";

export const IPC_PROTOCOL_VERSION = "1" as const;
export type IpcProtocolVersion = typeof IPC_PROTOCOL_VERSION;

/**
 * Default maximum size of a single NDJSON IPC message line (64 KiB).
 * Chosen for M2 04-B service handshake, readiness, and world-status payloads to prevent
 * unbounded buffer accumulation on untrusted or malfunctioning local connections.
 */
export const IPC_MAX_MESSAGE_BYTES = 64 * 1024;

export const IPC_METHODS = [
  "session.authenticate",
  "service.ping",
  "service.status",
  "world.status",
  "session.close",
] as const;

export type IpcMethod = (typeof IPC_METHODS)[number];

const IPC_METHOD_SET: ReadonlySet<string> = new Set(IPC_METHODS);

export const SERVICE_LIFECYCLE_STATES = [
  "INITIALIZING",
  "READY",
  "DEGRADED_READ_ONLY",
  "SHUTTING_DOWN",
  "STOPPED",
  "FAILED",
] as const;

export type ServiceLifecycleState = (typeof SERVICE_LIFECYCLE_STATES)[number];

export const WORLD_RUNTIME_STATES = [
  "READY",
  "QUARANTINED",
  "READ_ONLY_CORRUPTED",
  "STORE_UNCERTAIN",
  "UNAVAILABLE",
] as const;

export type WorldRuntimeState = (typeof WORLD_RUNTIME_STATES)[number];

export type IpcRequestEnvelope = Readonly<{
  protocolVersion: IpcProtocolVersion;
  requestId: string;
  method: IpcMethod;
  payload: Readonly<Record<string, unknown>>;
}>;

export type IpcResponseEnvelope<T = unknown> = Readonly<{
  protocolVersion: IpcProtocolVersion;
  requestId: string;
  result: Result<T>;
}>;

export type IpcAuthenticatePayload = Readonly<{
  token: string;
}>;

export type IpcAuthenticateResult = Readonly<{
  authenticated: true;
  principalId: string;
  protocolVersion: IpcProtocolVersion;
}>;

export type IpcPingResult = Readonly<{
  pong: true;
  protocolVersion: IpcProtocolVersion;
  serverTime: string;
}>;

export type IpcWorldSummary = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  state: WorldRuntimeState;
  gate: WorldGate;
  unfinishedTaskCount: number;
  quarantinedWriteCount: number;
  commitSeq: number;
}>;

export type IpcServiceStatusResult = Readonly<{
  state: ServiceLifecycleState;
  principalId: string;
  protocolVersion: IpcProtocolVersion;
  startedAt: string;
  worlds: readonly IpcWorldSummary[];
}>;

export type IpcWorldStatusPayload = Readonly<{
  worldId: string;
}>;

export type IpcWorldStatusResult = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  state: WorldRuntimeState;
  gate: WorldGate;
  unfinishedTaskIds: readonly string[];
  quarantinedOperationIds: readonly string[];
  commitSeq: number;
}>;

export type IpcSessionCloseResult = Readonly<{
  closing: true;
}>;

export function isIpcMethod(value: unknown): value is IpcMethod {
  return typeof value === "string" && IPC_METHOD_SET.has(value);
}

function containsInjectedPrincipalField(obj: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(obj, "principalId");
}

export function validateIpcRequestEnvelope(value: unknown): Result<IpcRequestEnvelope> {
  if (isPlainObject(value) && containsInjectedPrincipalField(value)) {
    return errFrom(
      "FORBIDDEN",
      "Client IPC requests MUST NOT supply principalId; caller identity is bound by the service",
    );
  }

  const objRes = validateObjectKeys(value, "ipcRequest", [
    "protocolVersion",
    "requestId",
    "method",
    "payload",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const record = objRes.value;

  if (record["protocolVersion"] !== IPC_PROTOCOL_VERSION) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported IPC protocolVersion "${String(record["protocolVersion"])}" (expected "${IPC_PROTOCOL_VERSION}")`,
    );
  }

  if (!isNonEmptyId(record["requestId"])) {
    return errFrom("INVALID_INPUT", "ipcRequest.requestId must be a non-empty trimmed ID");
  }

  if (!isIpcMethod(record["method"])) {
    return errFrom("UNSUPPORTED", `Unsupported IPC method "${String(record["method"])}"`);
  }

  if (!isPlainObject(record["payload"])) {
    return errFrom("INVALID_INPUT", "ipcRequest.payload must be a plain object");
  }

  if (containsInjectedPrincipalField(record["payload"])) {
    return errFrom(
      "FORBIDDEN",
      "Client IPC request payload MUST NOT supply principalId; caller identity is bound by the service",
    );
  }

  const payload = record["payload"];
  const method = record["method"];

  if (method === "session.authenticate") {
    const pRes = validateObjectKeys(payload, "payload", ["token"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyString(pRes.value["token"])) {
      return errFrom("INVALID_INPUT", "payload.token must be a non-empty string");
    }
  } else if (method === "world.status") {
    const pRes = validateObjectKeys(payload, "payload", ["worldId"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyString(pRes.value["worldId"])) {
      return errFrom("INVALID_INPUT", "payload.worldId must be a non-empty string");
    }
  } else {
    // service.ping, service.status, session.close take an empty payload object
    const pRes = validateObjectKeys(payload, "payload", []);
    if (!pRes.ok) {
      return pRes;
    }
  }

  return ok({
    protocolVersion: IPC_PROTOCOL_VERSION,
    requestId: record["requestId"],
    method,
    payload,
  });
}

export function validateIpcResponseEnvelope<T>(
  value: unknown,
  validateValue: (candidate: unknown) => Result<T>,
): Result<IpcResponseEnvelope<T>> {
  const objRes = validateObjectKeys(value, "ipcResponse", [
    "protocolVersion",
    "requestId",
    "result",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const record = objRes.value;

  if (record["protocolVersion"] !== IPC_PROTOCOL_VERSION) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported IPC response protocolVersion "${String(record["protocolVersion"])}"`,
    );
  }
  if (!isNonEmptyId(record["requestId"])) {
    return errFrom("INVALID_INPUT", "ipcResponse.requestId must be a non-empty trimmed ID");
  }

  const resultRes = validateResult(record["result"], validateValue, "ipcResponse.result");
  if (!resultRes.ok) {
    return resultRes;
  }

  return ok({
    protocolVersion: IPC_PROTOCOL_VERSION,
    requestId: record["requestId"],
    result: resultRes.value,
  });
}

const SERVICE_STATE_SET: ReadonlySet<string> = new Set(SERVICE_LIFECYCLE_STATES);
const WORLD_STATE_SET: ReadonlySet<string> = new Set(WORLD_RUNTIME_STATES);

export function validateIpcWorldSummary(value: unknown): Result<IpcWorldSummary> {
  const objRes = validateObjectKeys(value, "worldSummary", [
    "canonicalWorldId",
    "worldKey",
    "state",
    "gate",
    "unfinishedTaskCount",
    "quarantinedWriteCount",
    "commitSeq",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (!isNonEmptyId(r["canonicalWorldId"])) {
    return errFrom("INVALID_INPUT", "worldSummary.canonicalWorldId must be a non-empty ID");
  }
  if (!isWorldKey(r["worldKey"])) {
    return errFrom("INVALID_INPUT", "worldSummary.worldKey must be a valid worldKey");
  }
  if (typeof r["state"] !== "string" || !WORLD_STATE_SET.has(r["state"])) {
    return errFrom("INVALID_INPUT", "worldSummary.state is invalid");
  }
  const gateRes = validateWorldGate(r["gate"], "worldSummary.gate");
  if (!gateRes.ok) {
    return gateRes;
  }
  if (!isNonNegativeSafeInteger(r["unfinishedTaskCount"])) {
    return errFrom("INVALID_INPUT", "worldSummary.unfinishedTaskCount must be >= 0 integer");
  }
  if (!isNonNegativeSafeInteger(r["quarantinedWriteCount"])) {
    return errFrom("INVALID_INPUT", "worldSummary.quarantinedWriteCount must be >= 0 integer");
  }
  if (!isNonNegativeSafeInteger(r["commitSeq"])) {
    return errFrom("INVALID_INPUT", "worldSummary.commitSeq must be >= 0 integer");
  }
  return ok({
    canonicalWorldId: r["canonicalWorldId"],
    worldKey: r["worldKey"],
    state: r["state"] as WorldRuntimeState,
    gate: gateRes.value,
    unfinishedTaskCount: r["unfinishedTaskCount"],
    quarantinedWriteCount: r["quarantinedWriteCount"],
    commitSeq: r["commitSeq"],
  });
}

export function validateIpcAuthenticateResult(value: unknown): Result<IpcAuthenticateResult> {
  const objRes = validateObjectKeys(value, "authResult", [
    "authenticated",
    "principalId",
    "protocolVersion",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (r["authenticated"] !== true) {
    return errFrom("INVALID_INPUT", "authResult.authenticated must be true");
  }
  if (!isNonEmptyId(r["principalId"])) {
    return errFrom("INVALID_INPUT", "authResult.principalId must be a non-empty ID");
  }
  if (r["protocolVersion"] !== IPC_PROTOCOL_VERSION) {
    return errFrom("UNSUPPORTED", "authResult.protocolVersion mismatch");
  }
  return ok({
    authenticated: true,
    principalId: r["principalId"],
    protocolVersion: IPC_PROTOCOL_VERSION,
  });
}

export function validateIpcPingResult(value: unknown): Result<IpcPingResult> {
  const objRes = validateObjectKeys(value, "pingResult", ["pong", "protocolVersion", "serverTime"]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (r["pong"] !== true) {
    return errFrom("INVALID_INPUT", "pingResult.pong must be true");
  }
  if (r["protocolVersion"] !== IPC_PROTOCOL_VERSION) {
    return errFrom("UNSUPPORTED", "pingResult.protocolVersion mismatch");
  }
  if (!isUtcIsoTimestamp(r["serverTime"])) {
    return errFrom("INVALID_INPUT", "pingResult.serverTime must be UTC ISO 8601");
  }
  return ok({
    pong: true,
    protocolVersion: IPC_PROTOCOL_VERSION,
    serverTime: r["serverTime"],
  });
}

export function validateIpcServiceStatusResult(value: unknown): Result<IpcServiceStatusResult> {
  const objRes = validateObjectKeys(value, "serviceStatus", [
    "state",
    "principalId",
    "protocolVersion",
    "startedAt",
    "worlds",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (typeof r["state"] !== "string" || !SERVICE_STATE_SET.has(r["state"])) {
    return errFrom("INVALID_INPUT", "serviceStatus.state is invalid");
  }
  if (!isNonEmptyId(r["principalId"])) {
    return errFrom("INVALID_INPUT", "serviceStatus.principalId must be a non-empty ID");
  }
  if (r["protocolVersion"] !== IPC_PROTOCOL_VERSION) {
    return errFrom("UNSUPPORTED", "serviceStatus.protocolVersion mismatch");
  }
  if (!isUtcIsoTimestamp(r["startedAt"])) {
    return errFrom("INVALID_INPUT", "serviceStatus.startedAt must be UTC ISO 8601");
  }
  if (!Array.isArray(r["worlds"])) {
    return errFrom("INVALID_INPUT", "serviceStatus.worlds must be an array");
  }
  const worlds: IpcWorldSummary[] = [];
  for (const item of r["worlds"]) {
    const wRes = validateIpcWorldSummary(item);
    if (!wRes.ok) {
      return wRes;
    }
    worlds.push(wRes.value);
  }
  return ok({
    state: r["state"] as ServiceLifecycleState,
    principalId: r["principalId"],
    protocolVersion: IPC_PROTOCOL_VERSION,
    startedAt: r["startedAt"],
    worlds,
  });
}

export function validateIpcWorldStatusResult(value: unknown): Result<IpcWorldStatusResult> {
  const objRes = validateObjectKeys(value, "worldStatus", [
    "canonicalWorldId",
    "worldKey",
    "state",
    "gate",
    "unfinishedTaskIds",
    "quarantinedOperationIds",
    "commitSeq",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (!isNonEmptyId(r["canonicalWorldId"])) {
    return errFrom("INVALID_INPUT", "worldStatus.canonicalWorldId must be a non-empty ID");
  }
  if (!isWorldKey(r["worldKey"])) {
    return errFrom("INVALID_INPUT", "worldStatus.worldKey must be a valid worldKey");
  }
  if (typeof r["state"] !== "string" || !WORLD_STATE_SET.has(r["state"])) {
    return errFrom("INVALID_INPUT", "worldStatus.state is invalid");
  }
  const gateRes = validateWorldGate(r["gate"], "worldStatus.gate");
  if (!gateRes.ok) {
    return gateRes;
  }
  if (!Array.isArray(r["unfinishedTaskIds"]) || !r["unfinishedTaskIds"].every(isNonEmptyId)) {
    return errFrom("INVALID_INPUT", "worldStatus.unfinishedTaskIds must be non-empty ID strings");
  }
  if (
    !Array.isArray(r["quarantinedOperationIds"]) ||
    !r["quarantinedOperationIds"].every(isNonEmptyId)
  ) {
    return errFrom(
      "INVALID_INPUT",
      "worldStatus.quarantinedOperationIds must be non-empty ID strings",
    );
  }
  if (!isNonNegativeSafeInteger(r["commitSeq"])) {
    return errFrom("INVALID_INPUT", "worldStatus.commitSeq must be >= 0 integer");
  }
  return ok({
    canonicalWorldId: r["canonicalWorldId"],
    worldKey: r["worldKey"],
    state: r["state"] as WorldRuntimeState,
    gate: gateRes.value,
    unfinishedTaskIds: [...(r["unfinishedTaskIds"] as string[])],
    quarantinedOperationIds: [...(r["quarantinedOperationIds"] as string[])],
    commitSeq: r["commitSeq"],
  });
}

export function validateIpcSessionCloseResult(value: unknown): Result<IpcSessionCloseResult> {
  const objRes = validateObjectKeys(value, "sessionCloseResult", ["closing"]);
  if (!objRes.ok) {
    return objRes;
  }
  if (objRes.value["closing"] !== true) {
    return errFrom("INVALID_INPUT", "sessionCloseResult.closing must be true");
  }
  return ok({ closing: true });
}
