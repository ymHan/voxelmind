import { isLlmProviderStatus, type LlmProviderStatus } from "./llm-status.js";
import {
  validateIssueApprovalInput,
  validateIssuedApprovalResult,
  type IssueApprovalInput,
  type IssuedApprovalResult,
} from "./approval.js";
import {
  isPlanKind,
  validateCell,
  validateOperation,
  validateTaskRequest,
  type Cell,
  type Operation,
  type PlanKind,
  type TaskRequest,
} from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import { validateRegion, type Region } from "./geometry.js";
import {
  SCHEMA_VERSION,
  hasOwn,
  isNonEmptyId,
  isNonEmptyString,
  isNonNegativeSafeInteger,
  isPlainObject,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  validateObjectKeys,
  validateResult,
  type SchemaVersion,
} from "./primitives.js";
import { isSha256Hex } from "./snapshot-hash.js";
import {
  validateExecutionSummary,
  validateReconciliation,
  validateTaskReceipt,
  validateTaskView,
  validateWorldGate,
  type ExecutionSummary,
  type Reconciliation,
  type TaskView,
  type WorldGate,
} from "./task.js";
import { isWorldKey } from "./world-key.js";

export const IPC_PROTOCOL_VERSION = "1" as const;
export type IpcProtocolVersion = typeof IPC_PROTOCOL_VERSION;

/**
 * Default maximum size of a single NDJSON IPC message line (64 KiB).
 * Chosen for M2 04-B service handshake, readiness, and world-status payloads to prevent
 * unbounded buffer accumulation on untrusted or malfunctioning local connections.
 */
export const IPC_MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * Bounded per-page item limits for paginated BuildPlan preview retrieval over 64 KiB UDS frames.
 * 250 target cells ≈ 16.5 KiB; 120 operations ≈ 21 KiB (safely below IPC_MAX_MESSAGE_BYTES).
 */
export const IPC_MAX_PLAN_TARGET_PAGE_ITEMS = 250;
export const IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS = 120;

export const IPC_METHODS = [
  "session.authenticate",
  "service.ping",
  "service.status",
  "service.stop",
  "world.status",
  "task.prepare",
  "task.prepareRecovery",
  "task.get",
  "task.getPlanPage",
  "task.approve",
  "task.execute",
  "task.cancel",
  "task.reconcile",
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

export const IPC_EXECUTION_PROFILES = ["simulation", "minecraft"] as const;
export type IpcExecutionProfile = (typeof IPC_EXECUTION_PROFILES)[number];

export const IPC_LLM_MODES = ["simulation"] as const;
export type IpcLlmMode = (typeof IPC_LLM_MODES)[number];

export type IpcMinecraftBridgeStatus = Readonly<{
  connected: boolean;
  mode: string;
  serverInstanceId?: string;
  canonicalWorldId: string;
  worldName?: string;
  dimensionKey?: string;
  exclusiveEditingStatus: string;
  ledgersHealthy: boolean;
  readable: boolean;
  productWriteReady: boolean;
  writeBlockReason?: string;
}>;

export type IpcServiceStatusResult = Readonly<{
  state: ServiceLifecycleState;
  principalId: string;
  protocolVersion: IpcProtocolVersion;
  startedAt: string;
  worlds: readonly IpcWorldSummary[];
  profile?: IpcExecutionProfile;
  llmMode?: IpcLlmMode;
  llmProvider?: LlmProviderStatus;
  minecraftBridge?: IpcMinecraftBridgeStatus;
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

export type IpcServiceStopResult = Readonly<{
  stopping: true;
}>;

export type IpcTaskReconcilePayload = Readonly<{
  taskId: string;
  releaseQuarantine?: boolean;
}>;

export type IpcTaskReconcileResult = Readonly<{
  taskId: string;
  worldId: string;
  reconciliation: Reconciliation;
  worldGate: WorldGate;
  quarantineChecked: boolean;
  quarantineReleased: boolean;
  remainingQuarantinedCount: number;
}>;

export type IpcTaskPreparePayload = Readonly<{
  request: TaskRequest;
  requestId: string;
}>;

export type IpcTaskPrepareRecoveryPayload = Readonly<{
  taskId: string;
  requestId: string;
}>;

export type IpcTaskGetPayload = Readonly<{
  taskId: string;
}>;

export type IpcPlanPreviewDescriptor = Readonly<{
  taskId: string;
  planHash: string;
  revision: number;
  schemaVersion: SchemaVersion;
  kind: PlanKind;
  sourceTaskId?: string;
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  totalTargetCells: number;
  totalOperations: number;
  maxTargetPageItems: number;
  maxOperationsPageItems: number;
}>;

export type IpcTaskGetResult = Readonly<{
  taskView: TaskView;
  planInline: boolean;
  planPreview?: IpcPlanPreviewDescriptor;
}>;

export const IPC_PLAN_PAGE_SECTIONS = ["target", "operations"] as const;
export type IpcPlanPageSection = (typeof IPC_PLAN_PAGE_SECTIONS)[number];

export type IpcTaskGetPlanPagePayload = Readonly<{
  taskId: string;
  planHash: string;
  revision: number;
  section: IpcPlanPageSection;
  offset: number;
  limit: number;
}>;

export type IpcTaskGetPlanPageResult =
  | Readonly<{
      taskId: string;
      planHash: string;
      revision: number;
      section: "target";
      offset: number;
      totalCount: number;
      nextOffset: number | null;
      items: readonly Cell[];
    }>
  | Readonly<{
      taskId: string;
      planHash: string;
      revision: number;
      section: "operations";
      offset: number;
      totalCount: number;
      nextOffset: number | null;
      items: readonly Operation[];
    }>;

export type IpcTaskCancelPayload = Readonly<{
  taskId: string;
}>;

export type IpcTaskApprovePayload = IssueApprovalInput;
export type IpcTaskApproveResult = IssuedApprovalResult;

export type IpcTaskExecutePayload = Readonly<{
  taskId: string;
  approvalId: string;
}>;

export type IpcTaskExecuteResult =
  | Readonly<{
      kind: "SUMMARY";
      summary: ExecutionSummary;
    }>
  | Readonly<{
      kind: "TASK_VIEW";
      taskGet: IpcTaskGetResult;
    }>;

export function isIpcMethod(value: unknown): value is IpcMethod {
  return typeof value === "string" && IPC_METHOD_SET.has(value);
}

function containsInjectedPrincipalField(obj: Record<string, unknown>): boolean {
  if (Object.prototype.hasOwnProperty.call(obj, "principalId")) {
    return true;
  }
  if (
    isPlainObject(obj["request"]) &&
    Object.prototype.hasOwnProperty.call(obj["request"], "principalId")
  ) {
    return true;
  }
  return false;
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
  } else if (method === "service.status") {
    const p = validateObjectKeys(payload, "payload", [], ["includeLlm"]);
    if (!p.ok) return p;
    if (hasOwn(p.value, "includeLlm") && p.value.includeLlm !== true)
      return errFrom("INVALID_INPUT", "includeLlm must be true");
  } else if (method === "world.status") {
    const pRes = validateObjectKeys(payload, "payload", ["worldId"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyString(pRes.value["worldId"])) {
      return errFrom("INVALID_INPUT", "payload.worldId must be a non-empty string");
    }
  } else if (method === "task.prepare") {
    const pRes = validateObjectKeys(payload, "payload", ["request", "requestId"]);
    if (!pRes.ok) {
      return pRes;
    }
    const reqRes = validateTaskRequest(pRes.value["request"], "payload.request");
    if (!reqRes.ok) {
      return reqRes;
    }
    if (!isNonEmptyId(pRes.value["requestId"])) {
      return errFrom("INVALID_INPUT", "payload.requestId must be a non-empty trimmed ID");
    }
  } else if (method === "task.prepareRecovery") {
    for (const forbidden of [
      "principalId",
      "plan",
      "approval",
      "operations",
      "coordinates",
      "ownershipEvidence",
      "recoveryGuard",
    ]) {
      if (hasOwn(payload, forbidden)) {
        return errFrom(
          "FORBIDDEN",
          `Client task.prepareRecovery payload MUST NOT supply privileged field "${forbidden}"`,
        );
      }
    }
    const pRes = validateObjectKeys(payload, "payload", ["taskId", "requestId"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyId(pRes.value["taskId"])) {
      return errFrom("INVALID_INPUT", "payload.taskId must be a non-empty trimmed ID");
    }
    if (!isNonEmptyId(pRes.value["requestId"])) {
      return errFrom("INVALID_INPUT", "payload.requestId must be a non-empty trimmed ID");
    }
  } else if (method === "task.get" || method === "task.cancel") {
    const pRes = validateObjectKeys(payload, "payload", ["taskId"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyId(pRes.value["taskId"])) {
      return errFrom("INVALID_INPUT", "payload.taskId must be a non-empty trimmed ID");
    }
  } else if (method === "task.reconcile") {
    for (const forbidden of [
      "principalId",
      "ownershipEvidence",
      "closureEvidence",
      "closedWrite",
      "observations",
      "worldGate",
      "forceRelease",
    ]) {
      if (hasOwn(payload, forbidden)) {
        return errFrom(
          "FORBIDDEN",
          `Client task.reconcile payload MUST NOT supply privileged field "${forbidden}"`,
        );
      }
    }
    const pRes = validateObjectKeys(payload, "payload", ["taskId"], ["releaseQuarantine"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyId(pRes.value["taskId"])) {
      return errFrom("INVALID_INPUT", "payload.taskId must be a non-empty trimmed ID");
    }
    if (
      hasOwn(pRes.value, "releaseQuarantine") &&
      typeof pRes.value["releaseQuarantine"] !== "boolean"
    ) {
      return errFrom("INVALID_INPUT", "payload.releaseQuarantine must be a boolean");
    }
  } else if (method === "task.approve") {
    const approveRes = validateIssueApprovalInput(payload, "payload");
    if (!approveRes.ok) {
      return approveRes;
    }
  } else if (method === "task.execute") {
    for (const forbidden of ["principalId", "plan", "approval", "expiresAt", "executionId"]) {
      if (hasOwn(payload, forbidden)) {
        return errFrom(
          "FORBIDDEN",
          `Client task.execute payload MUST NOT supply privileged field "${forbidden}"`,
        );
      }
    }
    const pRes = validateObjectKeys(payload, "payload", ["taskId", "approvalId"]);
    if (!pRes.ok) {
      return pRes;
    }
    if (!isNonEmptyId(pRes.value["taskId"])) {
      return errFrom("INVALID_INPUT", "payload.taskId must be a non-empty trimmed ID");
    }
    if (!isNonEmptyId(pRes.value["approvalId"])) {
      return errFrom("APPROVAL_REQUIRED", "payload.approvalId must be a non-empty trimmed ID");
    }
  } else if (method === "task.getPlanPage") {
    const pRes = validateObjectKeys(payload, "payload", [
      "taskId",
      "planHash",
      "revision",
      "section",
      "offset",
      "limit",
    ]);
    if (!pRes.ok) {
      return pRes;
    }
    const r = pRes.value;
    if (!isNonEmptyId(r["taskId"])) {
      return errFrom("INVALID_INPUT", "payload.taskId must be a non-empty trimmed ID");
    }
    if (!isSha256Hex(r["planHash"])) {
      return errFrom("INVALID_INPUT", "payload.planHash must be a valid SHA-256 hex digest");
    }
    if (!isPositiveSafeInteger(r["revision"])) {
      return errFrom("INVALID_INPUT", "payload.revision must be a positive safe integer");
    }
    const section = r["section"];
    if (section !== "target" && section !== "operations") {
      return errFrom("INVALID_INPUT", 'payload.section must be "target" or "operations"');
    }
    if (!isNonNegativeSafeInteger(r["offset"])) {
      return errFrom("INVALID_INPUT", "payload.offset must be a non-negative safe integer");
    }
    const maxLimit =
      section === "target" ? IPC_MAX_PLAN_TARGET_PAGE_ITEMS : IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS;
    if (!isPositiveSafeInteger(r["limit"]) || r["limit"] > maxLimit) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `payload.limit must be between 1 and ${maxLimit} for section "${section}"`,
      );
    }
  } else {
    // service.ping, session.close take an empty payload object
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

const IPC_PROFILE_SET: ReadonlySet<string> = new Set(IPC_EXECUTION_PROFILES);
const IPC_LLM_MODE_SET: ReadonlySet<string> = new Set(IPC_LLM_MODES);

export function validateIpcMinecraftBridgeStatus(value: unknown): Result<IpcMinecraftBridgeStatus> {
  const objRes = validateObjectKeys(
    value,
    "minecraftBridge",
    [
      "connected",
      "mode",
      "canonicalWorldId",
      "exclusiveEditingStatus",
      "ledgersHealthy",
      "readable",
      "productWriteReady",
    ],
    ["serverInstanceId", "worldName", "dimensionKey", "writeBlockReason"],
  );
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (typeof r["connected"] !== "boolean") {
    return errFrom("INVALID_INPUT", "minecraftBridge.connected must be a boolean");
  }
  if (!isNonEmptyString(r["mode"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.mode must be a non-empty string");
  }
  if (!isNonEmptyId(r["canonicalWorldId"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.canonicalWorldId must be a non-empty ID");
  }
  if (!isNonEmptyString(r["exclusiveEditingStatus"])) {
    return errFrom(
      "INVALID_INPUT",
      "minecraftBridge.exclusiveEditingStatus must be a non-empty string",
    );
  }
  if (typeof r["ledgersHealthy"] !== "boolean") {
    return errFrom("INVALID_INPUT", "minecraftBridge.ledgersHealthy must be a boolean");
  }
  if (typeof r["readable"] !== "boolean") {
    return errFrom("INVALID_INPUT", "minecraftBridge.readable must be a boolean");
  }
  if (typeof r["productWriteReady"] !== "boolean") {
    return errFrom("INVALID_INPUT", "minecraftBridge.productWriteReady must be a boolean");
  }
  if (r["serverInstanceId"] !== undefined && !isNonEmptyId(r["serverInstanceId"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.serverInstanceId must be a non-empty ID");
  }
  if (r["worldName"] !== undefined && !isNonEmptyString(r["worldName"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.worldName must be a non-empty string");
  }
  if (r["dimensionKey"] !== undefined && !isNonEmptyString(r["dimensionKey"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.dimensionKey must be a non-empty string");
  }
  if (r["writeBlockReason"] !== undefined && !isNonEmptyString(r["writeBlockReason"])) {
    return errFrom("INVALID_INPUT", "minecraftBridge.writeBlockReason must be a non-empty string");
  }
  return ok({
    connected: r["connected"],
    mode: r["mode"],
    canonicalWorldId: r["canonicalWorldId"],
    exclusiveEditingStatus: r["exclusiveEditingStatus"],
    ledgersHealthy: r["ledgersHealthy"],
    readable: r["readable"],
    productWriteReady: r["productWriteReady"],
    ...(typeof r["serverInstanceId"] === "string"
      ? { serverInstanceId: r["serverInstanceId"] }
      : {}),
    ...(typeof r["worldName"] === "string" ? { worldName: r["worldName"] } : {}),
    ...(typeof r["dimensionKey"] === "string" ? { dimensionKey: r["dimensionKey"] } : {}),
    ...(typeof r["writeBlockReason"] === "string"
      ? { writeBlockReason: r["writeBlockReason"] }
      : {}),
  });
}

export function validateIpcServiceStatusResult(value: unknown): Result<IpcServiceStatusResult> {
  const objRes = validateObjectKeys(
    value,
    "serviceStatus",
    ["state", "principalId", "protocolVersion", "startedAt", "worlds"],
    ["profile", "llmMode", "minecraftBridge", "llmProvider"],
  );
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
  let profile: IpcExecutionProfile | undefined;
  if (r["profile"] !== undefined) {
    if (typeof r["profile"] !== "string" || !IPC_PROFILE_SET.has(r["profile"])) {
      return errFrom("INVALID_INPUT", "serviceStatus.profile is invalid");
    }
    profile = r["profile"] as IpcExecutionProfile;
  }
  let llmMode: IpcLlmMode | undefined;
  if (r["llmMode"] !== undefined) {
    if (typeof r["llmMode"] !== "string" || !IPC_LLM_MODE_SET.has(r["llmMode"])) {
      return errFrom("INVALID_INPUT", "serviceStatus.llmMode is invalid");
    }
    llmMode = r["llmMode"] as IpcLlmMode;
  }
  const provider = r.llmProvider;
  if (
    provider !== undefined &&
    (!isLlmProviderStatus(provider) || (llmMode && llmMode !== provider.llmProfile))
  )
    return errFrom("INVALID_INPUT", "serviceStatus.llmProvider is invalid");
  let minecraftBridge: IpcMinecraftBridgeStatus | undefined;
  if (r["minecraftBridge"] !== undefined) {
    const bridgeRes = validateIpcMinecraftBridgeStatus(r["minecraftBridge"]);
    if (!bridgeRes.ok) {
      return bridgeRes;
    }
    minecraftBridge = bridgeRes.value;
  }
  return ok({
    state: r["state"] as ServiceLifecycleState,
    principalId: r["principalId"],
    protocolVersion: IPC_PROTOCOL_VERSION,
    startedAt: r["startedAt"],
    worlds,
    ...(profile !== undefined ? { profile } : {}),
    ...(provider !== undefined ? { llmProvider: provider } : {}),
    ...(llmMode !== undefined ? { llmMode } : {}),
    ...(minecraftBridge !== undefined ? { minecraftBridge } : {}),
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

export function validateIpcPlanPreviewDescriptor(
  value: unknown,
  label = "planPreview",
): Result<IpcPlanPreviewDescriptor> {
  const objRes = validateObjectKeys(
    value,
    label,
    [
      "taskId",
      "planHash",
      "revision",
      "schemaVersion",
      "kind",
      "worldId",
      "region",
      "snapshotHash",
      "policyVersion",
      "totalTargetCells",
      "totalOperations",
      "maxTargetPageItems",
      "maxOperationsPageItems",
    ],
    ["sourceTaskId"],
  );
  if (!objRes.ok) return objRes;
  const r = objRes.value;

  if (!isNonEmptyId(r["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty ID`);
  }
  if (!isSha256Hex(r["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a valid SHA-256 hex digest`);
  }
  if (!isPositiveSafeInteger(r["revision"])) {
    return errFrom("INVALID_INPUT", `${label}.revision must be a positive safe integer`);
  }
  if (r["schemaVersion"] !== SCHEMA_VERSION) {
    return errFrom("INVALID_INPUT", `${label}.schemaVersion must be "${SCHEMA_VERSION}"`);
  }
  if (!isPlanKind(r["kind"])) {
    return errFrom("INVALID_INPUT", `${label}.kind must be "BUILD" or "RECOVERY"`);
  }
  let sourceTaskId: string | undefined;
  if (hasOwn(r, "sourceTaskId")) {
    if (!isNonEmptyId(r["sourceTaskId"])) {
      return errFrom("INVALID_INPUT", `${label}.sourceTaskId must be a non-empty ID`);
    }
    sourceTaskId = r["sourceTaskId"];
  }
  if (!isNonEmptyId(r["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }
  const regionRes = validateRegion(r["region"], `${label}.region`);
  if (!regionRes.ok) return regionRes;
  if (!isSha256Hex(r["snapshotHash"])) {
    return errFrom("INVALID_INPUT", `${label}.snapshotHash must be a valid SHA-256 hex digest`);
  }
  if (!isNonEmptyId(r["policyVersion"])) {
    return errFrom("INVALID_INPUT", `${label}.policyVersion must be a non-empty ID`);
  }
  if (!isNonNegativeSafeInteger(r["totalTargetCells"])) {
    return errFrom("INVALID_INPUT", `${label}.totalTargetCells must be >= 0 integer`);
  }
  if (!isNonNegativeSafeInteger(r["totalOperations"])) {
    return errFrom("INVALID_INPUT", `${label}.totalOperations must be >= 0 integer`);
  }
  if (
    !isPositiveSafeInteger(r["maxTargetPageItems"]) ||
    r["maxTargetPageItems"] > IPC_MAX_PLAN_TARGET_PAGE_ITEMS
  ) {
    return errFrom("INVALID_INPUT", `${label}.maxTargetPageItems is invalid`);
  }
  if (
    !isPositiveSafeInteger(r["maxOperationsPageItems"]) ||
    r["maxOperationsPageItems"] > IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS
  ) {
    return errFrom("INVALID_INPUT", `${label}.maxOperationsPageItems is invalid`);
  }

  return ok({
    taskId: r["taskId"],
    planHash: r["planHash"],
    revision: r["revision"],
    schemaVersion: SCHEMA_VERSION,
    kind: r["kind"],
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
    worldId: r["worldId"],
    region: regionRes.value,
    snapshotHash: r["snapshotHash"],
    policyVersion: r["policyVersion"],
    totalTargetCells: r["totalTargetCells"],
    totalOperations: r["totalOperations"],
    maxTargetPageItems: r["maxTargetPageItems"],
    maxOperationsPageItems: r["maxOperationsPageItems"],
  });
}

export function validateIpcTaskGetResult(value: unknown): Result<IpcTaskGetResult> {
  const objRes = validateObjectKeys(
    value,
    "taskGetResult",
    ["taskView", "planInline"],
    ["planPreview"],
  );
  if (!objRes.ok) return objRes;
  const r = objRes.value;

  const viewRes = validateTaskView(r["taskView"], "taskGetResult.taskView");
  if (!viewRes.ok) return viewRes;
  if (typeof r["planInline"] !== "boolean") {
    return errFrom("INVALID_INPUT", "taskGetResult.planInline must be a boolean");
  }

  let planPreview: IpcPlanPreviewDescriptor | undefined;
  if (hasOwn(r, "planPreview")) {
    const prevRes = validateIpcPlanPreviewDescriptor(r["planPreview"], "taskGetResult.planPreview");
    if (!prevRes.ok) return prevRes;
    planPreview = prevRes.value;
    if (
      planPreview.taskId !== viewRes.value.taskId ||
      planPreview.revision !== viewRes.value.revision ||
      planPreview.planHash !== viewRes.value.planHash
    ) {
      return errFrom(
        "INVALID_INPUT",
        "taskGetResult.planPreview metadata does not match taskView taskId/revision/planHash",
      );
    }
  }

  if (!r["planInline"] && viewRes.value.planHash !== undefined && planPreview === undefined) {
    return errFrom(
      "INVALID_INPUT",
      "taskGetResult.planPreview is required when planInline is false and planHash is present",
    );
  }

  return ok({
    taskView: viewRes.value,
    planInline: r["planInline"],
    ...(planPreview !== undefined ? { planPreview } : {}),
  });
}

export function validateIpcTaskGetPlanPageResult(value: unknown): Result<IpcTaskGetPlanPageResult> {
  const objRes = validateObjectKeys(value, "taskPlanPage", [
    "taskId",
    "planHash",
    "revision",
    "section",
    "offset",
    "totalCount",
    "nextOffset",
    "items",
  ]);
  if (!objRes.ok) return objRes;
  const r = objRes.value;

  if (!isNonEmptyId(r["taskId"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.taskId must be a non-empty ID");
  }
  if (!isSha256Hex(r["planHash"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.planHash must be a valid SHA-256 hex digest");
  }
  if (!isPositiveSafeInteger(r["revision"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.revision must be a positive safe integer");
  }
  const section = r["section"];
  if (section !== "target" && section !== "operations") {
    return errFrom("INVALID_INPUT", 'taskPlanPage.section must be "target" or "operations"');
  }
  if (!isNonNegativeSafeInteger(r["offset"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.offset must be a non-negative integer");
  }
  if (!isNonNegativeSafeInteger(r["totalCount"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.totalCount must be a non-negative integer");
  }
  const nextOffsetRaw = r["nextOffset"];
  if (nextOffsetRaw !== null && !isNonNegativeSafeInteger(nextOffsetRaw)) {
    return errFrom("INVALID_INPUT", "taskPlanPage.nextOffset must be null or non-negative integer");
  }
  if (!Array.isArray(r["items"])) {
    return errFrom("INVALID_INPUT", "taskPlanPage.items must be an array");
  }

  if (section === "target") {
    const items: Cell[] = [];
    for (let i = 0; i < r["items"].length; i += 1) {
      const cRes = validateCell(r["items"][i], `taskPlanPage.items[${i}]`);
      if (!cRes.ok) return cRes;
      items.push(cRes.value);
    }
    return ok({
      taskId: r["taskId"],
      planHash: r["planHash"],
      revision: r["revision"],
      section: "target",
      offset: r["offset"],
      totalCount: r["totalCount"],
      nextOffset: nextOffsetRaw,
      items,
    });
  }

  const items: Operation[] = [];
  for (let i = 0; i < r["items"].length; i += 1) {
    const opRes = validateOperation(r["items"][i], `taskPlanPage.items[${i}]`);
    if (!opRes.ok) return opRes;
    items.push(opRes.value);
  }
  return ok({
    taskId: r["taskId"],
    planHash: r["planHash"],
    revision: r["revision"],
    section: "operations",
    offset: r["offset"],
    totalCount: r["totalCount"],
    nextOffset: nextOffsetRaw,
    items,
  });
}

export function validateIpcTaskApproveResult(value: unknown): Result<IpcTaskApproveResult> {
  return validateIssuedApprovalResult(value, "taskApproveResult");
}

export function validateIpcTaskExecuteResult(value: unknown): Result<IpcTaskExecuteResult> {
  const kindObj = validateObjectKeys(value, "taskExecuteResult", ["kind"], ["summary", "taskGet"]);
  if (!kindObj.ok) {
    return kindObj;
  }
  const kind = kindObj.value["kind"];
  if (kind === "SUMMARY") {
    const exact = validateObjectKeys(value, "taskExecuteResult", ["kind", "summary"]);
    if (!exact.ok) return exact;
    const sumRes = validateExecutionSummary(exact.value["summary"], "taskExecuteResult.summary");
    if (!sumRes.ok) return sumRes;
    return ok({ kind: "SUMMARY", summary: sumRes.value });
  }
  if (kind === "TASK_VIEW") {
    const exact = validateObjectKeys(value, "taskExecuteResult", ["kind", "taskGet"]);
    if (!exact.ok) return exact;
    const getRes = validateIpcTaskGetResult(exact.value["taskGet"]);
    if (!getRes.ok) return getRes;
    return ok({ kind: "TASK_VIEW", taskGet: getRes.value });
  }
  return errFrom("INVALID_INPUT", 'taskExecuteResult.kind must be "SUMMARY" or "TASK_VIEW"');
}

export function validateIpcServiceStopResult(value: unknown): Result<IpcServiceStopResult> {
  const objRes = validateObjectKeys(value, "serviceStopResult", ["stopping"]);
  if (!objRes.ok) {
    return objRes;
  }
  if (objRes.value["stopping"] !== true) {
    return errFrom("INVALID_INPUT", "serviceStopResult.stopping must be true");
  }
  return ok({ stopping: true });
}

export function validateIpcTaskReconcileResult(value: unknown): Result<IpcTaskReconcileResult> {
  const objRes = validateObjectKeys(value, "taskReconcileResult", [
    "taskId",
    "worldId",
    "reconciliation",
    "worldGate",
    "quarantineChecked",
    "quarantineReleased",
    "remainingQuarantinedCount",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;
  if (!isNonEmptyId(r["taskId"])) {
    return errFrom("INVALID_INPUT", "taskReconcileResult.taskId must be a non-empty ID");
  }
  if (!isNonEmptyId(r["worldId"])) {
    return errFrom("INVALID_INPUT", "taskReconcileResult.worldId must be a non-empty ID");
  }
  const reconRes = validateReconciliation(
    r["reconciliation"],
    "taskReconcileResult.reconciliation",
  );
  if (!reconRes.ok) {
    return reconRes;
  }
  const gateRes = validateWorldGate(r["worldGate"], "taskReconcileResult.worldGate");
  if (!gateRes.ok) {
    return gateRes;
  }
  if (typeof r["quarantineChecked"] !== "boolean") {
    return errFrom("INVALID_INPUT", "taskReconcileResult.quarantineChecked must be a boolean");
  }
  if (typeof r["quarantineReleased"] !== "boolean") {
    return errFrom("INVALID_INPUT", "taskReconcileResult.quarantineReleased must be a boolean");
  }
  if (!isNonNegativeSafeInteger(r["remainingQuarantinedCount"])) {
    return errFrom(
      "INVALID_INPUT",
      "taskReconcileResult.remainingQuarantinedCount must be >= 0 integer",
    );
  }
  return ok({
    taskId: r["taskId"],
    worldId: r["worldId"],
    reconciliation: reconRes.value,
    worldGate: gateRes.value,
    quarantineChecked: r["quarantineChecked"],
    quarantineReleased: r["quarantineReleased"],
    remainingQuarantinedCount: r["remainingQuarantinedCount"],
  });
}

export { validateTaskReceipt };
