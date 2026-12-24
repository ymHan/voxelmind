import { randomUUID } from "node:crypto";
import type net from "node:net";
import {
  IPC_MAX_MESSAGE_BYTES,
  IPC_PROTOCOL_VERSION,
  errFrom,
  ok,
  reassembleBuildPlanFromPages,
  validateCancelTaskResult,
  validateIpcAuthenticateResult,
  validateIpcPingResult,
  validateIpcResponseEnvelope,
  validateIpcServiceStatusResult,
  validateIpcServiceStopResult,
  validateIpcSessionCloseResult,
  validateIpcTaskApproveResult,
  validateIpcTaskExecuteResult,
  validateIpcTaskGetPlanPageResult,
  validateIpcTaskGetResult,
  validateIpcTaskReconcileResult,
  validateIpcWorldStatusResult,
  validateTaskReceipt,
  type CancelTaskResult,
  type ExecutionSummary,
  type IpcAuthenticateResult,
  type IpcMethod,
  type IpcPingResult,
  type IpcRequestEnvelope,
  type IpcServiceStatusResult,
  type IpcServiceStopResult,
  type IpcSessionCloseResult,
  type IpcTaskGetPlanPagePayload,
  type IpcTaskGetPlanPageResult,
  type IpcTaskGetResult,
  type IpcTaskReconcileResult,
  type IpcWorldStatusResult,
  type IssueApprovalInput,
  type IssuedApprovalResult,
  type OperationsPlanPage,
  type Result,
  type TargetPlanPage,
  type TaskReceipt,
  type TaskRequest,
  type TaskView,
} from "@voxelmind/shared";
import { NdjsonLineDecoder } from "../ipc/framing.js";
import { encodeNdjsonMessage } from "../ipc/protocol.js";
import {
  dialLocalUdsSocket,
  prepareClientConnectionTarget,
  type ConnectUdsOptions,
} from "./connection.js";

export type LocalServiceIpcClientOptions = ConnectUdsOptions &
  Readonly<{
    requestTimeoutMs?: number;
    maxMessageBytes?: number;
  }>;

interface PendingRequest {
  readonly resolve: (rawResponse: Result<unknown>) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Local CLI IPC client communicating strictly over NDJSON Unix Domain Socket.
 * Never imports or accesses FileJournal, WorldLockPort, or AgentCoreService.
 */
export class LocalServiceIpcClient {
  private readonly socket: net.Socket;
  private readonly decoder: NdjsonLineDecoder;
  private readonly maxMessageBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  private authenticatedPrincipalId: string | undefined;

  private constructor(socket: net.Socket, maxMessageBytes: number, requestTimeoutMs: number) {
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    this.requestTimeoutMs = requestTimeoutMs;
    this.decoder = new NdjsonLineDecoder(maxMessageBytes);

    socket.on("data", (chunk: Buffer) => {
      const events = this.decoder.push(chunk);
      for (const ev of events) {
        if (ev.kind === "error") {
          this.failAllPending(ev.error.message);
          if (ev.fatal) {
            this.destroy();
          }
          return;
        }
        this.routeResponse(ev.value);
      }
    });

    socket.on("error", () => {
      this.failAllPending("IPC socket error while awaiting response");
      this.closed = true;
    });

    socket.on("close", () => {
      this.closed = true;
      this.failAllPending("IPC connection closed before response arrived");
    });
  }

  static async connect(
    options: LocalServiceIpcClientOptions,
  ): Promise<Result<LocalServiceIpcClient>> {
    const targetRes = prepareClientConnectionTarget(options);
    if (!targetRes.ok) {
      return targetRes;
    }
    const { runtimePaths, sessionToken } = targetRes.value;

    const sockRes = await dialLocalUdsSocket(
      runtimePaths.socketPath,
      options.connectTimeoutMs ?? 5_000,
    );
    if (!sockRes.ok) {
      return sockRes;
    }

    const client = new LocalServiceIpcClient(
      sockRes.value,
      options.maxMessageBytes ?? IPC_MAX_MESSAGE_BYTES,
      options.requestTimeoutMs ?? 5_000,
    );

    const authRes = await client.authenticate(sessionToken);
    if (!authRes.ok) {
      client.destroy();
      return authRes;
    }

    client.authenticatedPrincipalId = authRes.value.principalId;
    return ok(client);
  }

  /**
   * Connects to the UDS socket WITHOUT authenticating (used for testing unauthenticated rejection).
   */
  static async connectUnauthenticated(
    options: LocalServiceIpcClientOptions,
  ): Promise<Result<LocalServiceIpcClient>> {
    const targetRes = prepareClientConnectionTarget({
      ...options,
      tokenOverride: "unused",
    });
    if (!targetRes.ok) {
      return targetRes;
    }
    const sockRes = await dialLocalUdsSocket(
      targetRes.value.runtimePaths.socketPath,
      options.connectTimeoutMs ?? 5_000,
    );
    if (!sockRes.ok) {
      return sockRes;
    }
    return ok(
      new LocalServiceIpcClient(
        sockRes.value,
        options.maxMessageBytes ?? IPC_MAX_MESSAGE_BYTES,
        options.requestTimeoutMs ?? 5_000,
      ),
    );
  }

  getPrincipalId(): string | undefined {
    return this.authenticatedPrincipalId;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async authenticate(token: string): Promise<Result<IpcAuthenticateResult>> {
    return this.sendTypedRequest("session.authenticate", { token }, validateIpcAuthenticateResult);
  }

  async ping(): Promise<Result<IpcPingResult>> {
    return this.sendTypedRequest("service.ping", {}, validateIpcPingResult);
  }

  async getServiceStatus(): Promise<Result<IpcServiceStatusResult>> {
    const result = await this.sendTypedRequest(
      "service.status",
      { includeLlm: true },
      validateIpcServiceStatusResult,
    );
    // 구형 서버의 닫힌 payload 스키마에만 빈 요청으로 재질의한다.
    if (
      !result.ok &&
      result.error.code === "INVALID_INPUT" &&
      result.error.message === 'payload contains unknown field "includeLlm"'
    )
      return this.sendTypedRequest("service.status", {}, validateIpcServiceStatusResult);
    return result;
  }

  async stopService(): Promise<Result<IpcServiceStopResult>> {
    return this.sendTypedRequest("service.stop", {}, validateIpcServiceStopResult);
  }

  async getWorldStatus(worldId: string): Promise<Result<IpcWorldStatusResult>> {
    return this.sendTypedRequest("world.status", { worldId }, validateIpcWorldStatusResult);
  }

  async prepare(request: TaskRequest, requestId: string): Promise<Result<TaskReceipt>> {
    return this.sendTypedRequest("task.prepare", { request, requestId }, validateTaskReceipt);
  }

  async prepareRecovery(taskId: string, requestId: string): Promise<Result<TaskReceipt>> {
    return this.sendTypedRequest(
      "task.prepareRecovery",
      { taskId, requestId },
      validateTaskReceipt,
    );
  }

  async getTaskRaw(taskId: string): Promise<Result<IpcTaskGetResult>> {
    return this.sendTypedRequest("task.get", { taskId }, validateIpcTaskGetResult);
  }

  async getPlanPage(payload: IpcTaskGetPlanPagePayload): Promise<Result<IpcTaskGetPlanPageResult>> {
    return this.sendTypedRequest(
      "task.getPlanPage",
      payload as unknown as Readonly<Record<string, unknown>>,
      validateIpcTaskGetPlanPageResult,
    );
  }

  /**
   * Retrieves a complete authoritative TaskView over UDS IPC.
   * When a large BuildPlan exceeds the 64 KiB single-frame limit, automatically fetches
   * bounded target & operations pages pinned to (taskId, planHash, revision) and verifies
   * canonical BuildPlan SHA-256 integrity before returning.
   */
  async getTask(taskId: string): Promise<Result<TaskView>> {
    const rawRes = await this.getTaskRaw(taskId);
    if (!rawRes.ok) {
      return rawRes;
    }
    return this.materializeTaskGetResult(rawRes.value);
  }

  async approveTask(input: IssueApprovalInput): Promise<Result<IssuedApprovalResult>> {
    return this.sendTypedRequest(
      "task.approve",
      input as unknown as Readonly<Record<string, unknown>>,
      validateIpcTaskApproveResult,
    );
  }

  async executeTask(
    taskId: string,
    approvalId: string,
  ): Promise<Result<ExecutionSummary | TaskView>> {
    const res = await this.sendTypedRequest(
      "task.execute",
      { taskId, approvalId },
      validateIpcTaskExecuteResult,
    );
    if (!res.ok) {
      return res;
    }
    if (res.value.kind === "SUMMARY") {
      return ok(res.value.summary);
    }
    return this.materializeTaskGetResult(res.value.taskGet);
  }

  private async materializeTaskGetResult(raw: IpcTaskGetResult): Promise<Result<TaskView>> {
    const { taskView, planInline, planPreview } = raw;
    if (planInline || planPreview === undefined) {
      return ok(taskView);
    }

    const targetPages: TargetPlanPage[] = [];
    let targetOffset = 0;
    let targetItemsFetched = 0;
    while (targetItemsFetched < planPreview.totalTargetCells) {
      const pageRes = await this.getPlanPage({
        taskId: planPreview.taskId,
        planHash: planPreview.planHash,
        revision: planPreview.revision,
        section: "target",
        offset: targetOffset,
        limit: planPreview.maxTargetPageItems,
      });
      if (!pageRes.ok) {
        return pageRes;
      }
      if (pageRes.value.section !== "target") {
        return errFrom("STALE_PLAN", "Received non-target page when fetching target section");
      }
      if (pageRes.value.items.length === 0) {
        return errFrom(
          "JOURNAL_ERROR",
          "Received empty target page before reaching totalTargetCells",
        );
      }
      targetPages.push(pageRes.value);
      targetItemsFetched += pageRes.value.items.length;
      if (pageRes.value.nextOffset === null) {
        break;
      }
      targetOffset = pageRes.value.nextOffset;
    }

    const operationPages: OperationsPlanPage[] = [];
    let opsOffset = 0;
    let opsItemsFetched = 0;
    while (opsItemsFetched < planPreview.totalOperations) {
      const pageRes = await this.getPlanPage({
        taskId: planPreview.taskId,
        planHash: planPreview.planHash,
        revision: planPreview.revision,
        section: "operations",
        offset: opsOffset,
        limit: planPreview.maxOperationsPageItems,
      });
      if (!pageRes.ok) {
        return pageRes;
      }
      if (pageRes.value.section !== "operations") {
        return errFrom(
          "STALE_PLAN",
          "Received non-operations page when fetching operations section",
        );
      }
      if (pageRes.value.items.length === 0) {
        return errFrom(
          "JOURNAL_ERROR",
          "Received empty operations page before reaching totalOperations",
        );
      }
      operationPages.push(pageRes.value);
      opsItemsFetched += pageRes.value.items.length;
      if (pageRes.value.nextOffset === null) {
        break;
      }
      opsOffset = pageRes.value.nextOffset;
    }

    const planRes = reassembleBuildPlanFromPages(planPreview, targetPages, operationPages);
    if (!planRes.ok) {
      return planRes;
    }

    return ok({
      ...taskView,
      plan: planRes.value,
    });
  }

  async cancelTask(taskId: string): Promise<Result<CancelTaskResult>> {
    return this.sendTypedRequest("task.cancel", { taskId }, validateCancelTaskResult);
  }

  async reconcileTask(
    taskId: string,
    options?: Readonly<{ releaseQuarantine?: boolean }>,
  ): Promise<Result<IpcTaskReconcileResult>> {
    const payload: Record<string, unknown> = { taskId };
    if (options?.releaseQuarantine !== undefined) {
      payload["releaseQuarantine"] = options.releaseQuarantine;
    }
    return this.sendTypedRequest("task.reconcile", payload, validateIpcTaskReconcileResult);
  }

  async close(): Promise<Result<IpcSessionCloseResult>> {
    if (this.closed) {
      return ok({ closing: true });
    }
    const res = await this.sendTypedRequest("session.close", {}, validateIpcSessionCloseResult);
    this.destroy();
    return res;
  }

  destroy(): void {
    this.closed = true;
    this.failAllPending("IPC client closed");
    if (!this.socket.destroyed) {
      this.socket.end();
      this.socket.destroy();
    }
  }

  private async sendTypedRequest<T>(
    method: IpcMethod,
    payload: Readonly<Record<string, unknown>>,
    validateValue: (candidate: unknown) => Result<T>,
  ): Promise<Result<T>> {
    if (this.closed || this.socket.destroyed) {
      return errFrom("WORLD_UNAVAILABLE", "IPC client connection is closed");
    }

    const requestId = `ipc-${randomUUID()}`;
    const envelope: IpcRequestEnvelope = {
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId,
      method,
      payload,
    };

    const encoded = encodeNdjsonMessage(envelope, this.maxMessageBytes);
    if (!encoded.ok) {
      return encoded;
    }

    const rawRes = await new Promise<Result<unknown>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(errFrom("TIMEOUT", `IPC request "${method}" timed out`));
      }, this.requestTimeoutMs);

      this.pending.set(requestId, { resolve, timer });
      this.socket.write(encoded.value, (writeErr) => {
        if (writeErr !== null && writeErr !== undefined) {
          const p = this.pending.get(requestId);
          if (p !== undefined) {
            clearTimeout(p.timer);
            this.pending.delete(requestId);
            resolve(errFrom("WORLD_UNAVAILABLE", "Failed to write IPC request to UDS socket"));
          }
        }
      });
    });

    if (!rawRes.ok) {
      return rawRes;
    }

    const parsed = validateIpcResponseEnvelope(rawRes.value, validateValue);
    if (!parsed.ok) {
      return parsed;
    }
    return parsed.value.result;
  }

  private routeResponse(raw: unknown): void {
    if (
      typeof raw !== "object" ||
      raw === null ||
      !("requestId" in raw) ||
      typeof (raw as { requestId?: unknown }).requestId !== "string"
    ) {
      return;
    }
    const requestId = (raw as { requestId: string }).requestId;
    const entry = this.pending.get(requestId);
    if (entry === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve(ok(raw));
  }

  private failAllPending(message: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(errFrom("WORLD_UNAVAILABLE", message));
    }
  }
}
