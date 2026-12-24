import fs from "node:fs";
import net from "node:net";
import {
  containsProviderKey,
  IPC_MAX_MESSAGE_BYTES,
  IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS,
  IPC_MAX_PLAN_TARGET_PAGE_ITEMS,
  IPC_PROTOCOL_VERSION,
  err,
  errFrom,
  ok,
  validateIpcRequestEnvelope,
  type CancelTaskResult,
  type ExecutionSummary,
  type IpcAuthenticateResult,
  type IpcPingResult,
  type IpcPlanPageSection,
  type IpcPlanPreviewDescriptor,
  type IpcRequestEnvelope,
  type IpcServiceStatusResult,
  type IpcServiceStopResult,
  type IpcSessionCloseResult,
  type IpcTaskApprovePayload,
  type IpcTaskExecuteResult,
  type IpcTaskGetPlanPageResult,
  type IpcTaskGetResult,
  type IpcTaskReconcileResult,
  type IpcWorldStatusResult,
  type IssueApprovalInput,
  type IssuedApprovalResult,
  type Result,
  type TaskReceipt,
  type TaskRequest,
  type TaskView,
} from "@voxelmind/shared";
import { NdjsonLineDecoder } from "../ipc/framing.js";
import { encodeNdjsonMessage, makeIpcResponse, sanitizeIpcError } from "../ipc/protocol.js";
import { SOCKET_FILE_MODE } from "./runtime-paths.js";
import { type SessionTokenManager } from "./session.js";

export const DEFAULT_MAX_IPC_CONNECTIONS = 64;
export const DEFAULT_IDLE_CONNECTION_TIMEOUT_MS = 60_000;

export interface IpcServiceHandler {
  readonly principalId: string;
  getServiceStatus(): Promise<Result<IpcServiceStatusResult>>;
  getWorldStatus(worldId: string): Promise<Result<IpcWorldStatusResult>>;
  prepareTask?(
    request: TaskRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>>;
  prepareRecoveryTask?(
    taskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>>;
  getTask?(taskId: string): Promise<Result<TaskView>>;
  approveTask?(input: IssueApprovalInput): Promise<Result<IssuedApprovalResult>>;
  executeTask?(
    taskId: string,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<Result<ExecutionSummary | TaskView>>;
  cancelTask?(taskId: string): Promise<Result<CancelTaskResult>>;
  reconcileTask?(
    taskId: string,
    options?: Readonly<{ releaseQuarantine?: boolean }>,
  ): Promise<Result<IpcTaskReconcileResult>>;
  stopService?(): Promise<Result<IpcServiceStopResult>>;
}

export type UdsIpcServerOptions = Readonly<{
  socketPath: string;
  tokenManager: SessionTokenManager;
  handler: IpcServiceHandler;
  maxMessageBytes?: number;
  maxConnections?: number;
  idleTimeoutMs?: number;
  now?: () => string;
}>;

interface ClientConnectionState {
  readonly socket: net.Socket;
  readonly decoder: NdjsonLineDecoder;
  authenticated: boolean;
  inFlightCount: number;
  closing: boolean;
}

function getSafeCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "IO_ERROR";
}

/**
 * Local Unix Domain Socket NDJSON IPC server.
 * Caller MUST hold the exclusive service endpoint flock (<runtimeDir>/service.lock)
 * BEFORE calling start() so an active service's socket can never be overwritten.
 */
export class UdsIpcServer {
  private readonly socketPath: string;
  private readonly tokenManager: SessionTokenManager;
  private readonly handler: IpcServiceHandler;
  private readonly maxMessageBytes: number;
  private readonly maxConnections: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => string;

  private server: net.Server | undefined;
  private readonly connections = new Set<ClientConnectionState>();
  private accepting = false;
  private ownsSocketFile = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: UdsIpcServerOptions) {
    this.socketPath = options.socketPath;
    this.tokenManager = options.tokenManager;
    this.handler = options.handler;
    this.maxMessageBytes = options.maxMessageBytes ?? IPC_MAX_MESSAGE_BYTES;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_IPC_CONNECTIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_CONNECTION_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getActiveConnectionCount(): number {
    return this.connections.size;
  }

  hasOwnedSocketFile(): boolean {
    return this.ownsSocketFile;
  }

  /**
   * Cleans up a provably stale socket (ONLY called while service.lock is exclusively held!)
   * and binds the 0600 Unix domain socket. Never opens any TCP port.
   */
  async start(): Promise<Result<true>> {
    if (this.server !== undefined) {
      return ok(true);
    }

    // Safely inspect & remove stale socket file ONLY if it is an actual socket owned by this user
    try {
      const st = fs.lstatSync(this.socketPath);
      if (st.isSymbolicLink()) {
        return errFrom("FORBIDDEN", "Refusing to bind UDS server: socket path is a symbolic link");
      }
      if (!st.isSocket()) {
        return errFrom(
          "FORBIDDEN",
          "Refusing to bind UDS server: existing file at service.sock is not a Unix socket",
        );
      }
      const expectedUid = typeof process.geteuid === "function" ? process.geteuid() : 0;
      if (st.uid !== expectedUid) {
        return errFrom("FORBIDDEN", "Refusing to remove stale socket owned by a different OS user");
      }
      fs.unlinkSync(this.socketPath);
    } catch (error) {
      if (getSafeCode(error) !== "ENOENT") {
        return errFrom(
          "JOURNAL_ERROR",
          `Failed to inspect or clean stale UDS socket: ${getSafeCode(error)}`,
        );
      }
    }

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    const listenRes = await new Promise<Result<true>>((resolve) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        resolve(errFrom("JOURNAL_ERROR", `Failed to bind UDS socket: ${getSafeCode(error)}`));
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        try {
          fs.chmodSync(this.socketPath, SOCKET_FILE_MODE);
          resolve(ok(true));
        } catch (chmodError) {
          server.close();
          resolve(
            errFrom(
              "JOURNAL_ERROR",
              `Failed to set 0600 permissions on UDS socket: ${getSafeCode(chmodError)}`,
            ),
          );
        }
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    if (!listenRes.ok) {
      return listenRes;
    }

    this.server = server;
    this.ownsSocketFile = true;
    this.accepting = true;
    return ok(true);
  }

  /**
   * Stops accepting new requests, drains in-flight requests briefly, closes sockets,
   * and unlinks ONLY the socket file created by this server instance.
   */
  async stop(options?: Readonly<{ drainTimeoutMs?: number }>): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }

    this.closePromise = (async (): Promise<void> => {
      this.accepting = false;
      const drainTimeoutMs = options?.drainTimeoutMs ?? 500;

      // Wait briefly for in-flight requests to emit their responses before destroying sockets
      const deadline = Date.now() + drainTimeoutMs;
      while (this.hasInFlightRequests() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      for (const conn of this.connections) {
        conn.closing = true;
        conn.socket.end();
        conn.socket.destroy();
      }
      this.connections.clear();

      if (this.server !== undefined) {
        const srv = this.server;
        this.server = undefined;
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
        });
      }

      if (this.ownsSocketFile) {
        this.ownsSocketFile = false;
        try {
          const st = fs.lstatSync(this.socketPath);
          if (st.isSocket()) {
            fs.unlinkSync(this.socketPath);
          }
        } catch {
          // Ignore ENOENT during shutdown cleanup
        }
      }
    })();

    return this.closePromise;
  }

  private hasInFlightRequests(): boolean {
    for (const conn of this.connections) {
      if (conn.inFlightCount > 0) {
        return true;
      }
    }
    return false;
  }

  private handleConnection(socket: net.Socket): void {
    if (!this.accepting || this.connections.size >= this.maxConnections) {
      this.writeEnvelope(
        socket,
        "system",
        err(
          sanitizeIpcError(
            errFrom(
              this.accepting ? "BUSY" : "WORLD_UNAVAILABLE",
              this.accepting
                ? "Maximum concurrent IPC connections reached"
                : "Local service is shutting down",
            ).error,
            this.tokenManager.getSecretForRedaction(),
          ),
        ),
      );
      socket.end();
      socket.destroy();
      return;
    }

    const conn: ClientConnectionState = {
      socket,
      decoder: new NdjsonLineDecoder(this.maxMessageBytes),
      authenticated: false,
      inFlightCount: 0,
      closing: false,
    };
    this.connections.add(conn);

    if (this.idleTimeoutMs > 0) {
      socket.setTimeout(this.idleTimeoutMs, () => {
        conn.closing = true;
        socket.end();
        socket.destroy();
      });
    }

    socket.on("data", (chunk: Buffer) => {
      const events = conn.decoder.push(chunk);
      for (const ev of events) {
        if (ev.kind === "error") {
          this.writeEnvelope(
            socket,
            "unknown",
            err(sanitizeIpcError(ev.error, this.tokenManager.getSecretForRedaction())),
          );
          if (ev.fatal) {
            conn.closing = true;
            socket.end();
            socket.destroy();
            return;
          }
          continue;
        }
        void this.dispatchRawMessage(conn, ev.value);
      }
    });

    socket.on("error", () => {
      // Abrupt client disconnect is normal; clean up connection state safely
      this.connections.delete(conn);
    });

    socket.on("close", () => {
      this.connections.delete(conn);
    });
  }

  private async dispatchRawMessage(conn: ClientConnectionState, raw: unknown): Promise<void> {
    const rawRequestId =
      typeof raw === "object" &&
      raw !== null &&
      "requestId" in raw &&
      typeof (raw as { requestId?: unknown }).requestId === "string" &&
      (raw as { requestId: string }).requestId.trim().length > 0
        ? (raw as { requestId: string }).requestId.trim()
        : "unknown";

    if (containsProviderKey(rawRequestId)) {
      this.writeEnvelope(
        conn.socket,
        "unknown",
        errFrom("FORBIDDEN", "안전하지 않은 요청 식별자입니다."),
      );
      return;
    }
    if (!this.accepting || conn.closing) {
      this.writeEnvelope(
        conn.socket,
        rawRequestId,
        errFrom("WORLD_UNAVAILABLE", "Local service is shutting down"),
      );
      return;
    }

    const validated = validateIpcRequestEnvelope(raw);
    if (!validated.ok) {
      this.writeEnvelope(
        conn.socket,
        rawRequestId,
        err(sanitizeIpcError(validated.error, this.tokenManager.getSecretForRedaction())),
      );
      return;
    }

    const req = validated.value;
    if (containsProviderKey(JSON.stringify(req.payload))) {
      this.writeEnvelope(
        conn.socket,
        req.requestId,
        errFrom("FORBIDDEN", "IPC로 공급자 키를 전달할 수 없습니다."),
      );
      return;
    }
    conn.inFlightCount += 1;
    try {
      const responseResult = await this.handleValidatedRequest(conn, req);
      const safeResult = responseResult.ok
        ? responseResult
        : err(sanitizeIpcError(responseResult.error, this.tokenManager.getSecretForRedaction()));

      this.writeEnvelope(conn.socket, req.requestId, safeResult);

      if (req.method === "session.close" && responseResult.ok) {
        conn.closing = true;
        conn.socket.end();
      }
    } catch {
      this.writeEnvelope(
        conn.socket,
        req.requestId,
        errFrom("INTERNAL_ERROR", "Unexpected internal error handling IPC request"),
      );
    } finally {
      conn.inFlightCount -= 1;
    }
  }

  private async handleValidatedRequest(
    conn: ClientConnectionState,
    req: IpcRequestEnvelope,
  ): Promise<Result<unknown>> {
    if (req.method === "session.authenticate") {
      const token = String(req.payload["token"] ?? "");
      if (!this.tokenManager.verify(token)) {
        return errFrom("FORBIDDEN", "Session authentication failed");
      }
      conn.authenticated = true;
      const authValue: IpcAuthenticateResult = {
        authenticated: true,
        principalId: this.handler.principalId,
        protocolVersion: IPC_PROTOCOL_VERSION,
      };
      return ok(authValue);
    }

    if (!conn.authenticated) {
      return errFrom("FORBIDDEN", "Unauthenticated IPC connection; authenticate first");
    }

    switch (req.method) {
      case "service.ping": {
        const pingValue: IpcPingResult = {
          pong: true,
          protocolVersion: IPC_PROTOCOL_VERSION,
          serverTime: this.now(),
        };
        return ok(pingValue);
      }
      case "service.status": {
        const status = await this.handler.getServiceStatus();
        if (!status.ok || req.payload.includeLlm === true) return status;
        const legacy = { ...status.value };
        delete legacy.llmProvider;
        return ok(legacy);
      }
      case "service.stop": {
        if (this.handler.stopService === undefined) {
          return errFrom("UNSUPPORTED", "service.stop is not enabled on this service");
        }
        return this.handler.stopService();
      }
      case "world.status": {
        const worldId = String(req.payload["worldId"] ?? "");
        return this.handler.getWorldStatus(worldId);
      }
      case "task.prepare": {
        if (this.handler.prepareTask === undefined) {
          return errFrom("UNSUPPORTED", "task.prepare is not enabled on this service");
        }
        const request = req.payload["request"] as TaskRequest;
        const requestId = String(req.payload["requestId"] ?? "");
        // Per INTERFACES.md §4: connection drop after registration commit does NOT cancel task.
        // Background preparation uses its own AbortController inside AgentCoreService.
        const preCommitController = new AbortController();
        return this.handler.prepareTask(request, requestId, preCommitController.signal);
      }
      case "task.prepareRecovery": {
        if (this.handler.prepareRecoveryTask === undefined) {
          return errFrom("UNSUPPORTED", "task.prepareRecovery is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        const requestId = String(req.payload["requestId"] ?? "");
        const preCommitController = new AbortController();
        return this.handler.prepareRecoveryTask(taskId, requestId, preCommitController.signal);
      }
      case "task.get": {
        if (this.handler.getTask === undefined) {
          return errFrom("UNSUPPORTED", "task.get is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        const viewRes = await this.handler.getTask(taskId);
        if (!viewRes.ok) {
          return viewRes;
        }
        return this.formatTaskGetResult(req.requestId, viewRes.value);
      }
      case "task.getPlanPage": {
        if (this.handler.getTask === undefined) {
          return errFrom("UNSUPPORTED", "task.getPlanPage is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        const planHash = String(req.payload["planHash"] ?? "");
        const revision = Number(req.payload["revision"]);
        const section = req.payload["section"] as IpcPlanPageSection;
        const offset = Number(req.payload["offset"]);
        const limit = Number(req.payload["limit"]);
        const viewRes = await this.handler.getTask(taskId);
        if (!viewRes.ok) {
          return viewRes;
        }
        return this.buildPlanPageResult(viewRes.value, {
          taskId,
          planHash,
          revision,
          section,
          offset,
          limit,
        });
      }
      case "task.approve": {
        if (this.handler.approveTask === undefined) {
          return errFrom("UNSUPPORTED", "task.approve is not enabled on this service");
        }
        const approveInput = req.payload as unknown as IpcTaskApprovePayload;
        return this.handler.approveTask(approveInput);
      }
      case "task.execute": {
        if (this.handler.executeTask === undefined) {
          return errFrom("UNSUPPORTED", "task.execute is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        const approvalId = String(req.payload["approvalId"] ?? "");
        const preCommitController = new AbortController();
        const execRes = await this.handler.executeTask(
          taskId,
          approvalId,
          preCommitController.signal,
        );
        if (!execRes.ok) {
          return execRes;
        }
        const val = execRes.value;
        if ("phase" in val) {
          const getRes = this.formatTaskGetResult(req.requestId, val);
          if (!getRes.ok) {
            return getRes;
          }
          const wrapped: IpcTaskExecuteResult = {
            kind: "TASK_VIEW",
            taskGet: getRes.value,
          };
          return ok(wrapped);
        }
        const wrapped: IpcTaskExecuteResult = {
          kind: "SUMMARY",
          summary: val,
        };
        return ok(wrapped);
      }
      case "task.cancel": {
        if (this.handler.cancelTask === undefined) {
          return errFrom("UNSUPPORTED", "task.cancel is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        return this.handler.cancelTask(taskId);
      }
      case "task.reconcile": {
        if (this.handler.reconcileTask === undefined) {
          return errFrom("UNSUPPORTED", "task.reconcile is not enabled on this service");
        }
        const taskId = String(req.payload["taskId"] ?? "");
        const releaseQuarantine =
          typeof req.payload["releaseQuarantine"] === "boolean"
            ? req.payload["releaseQuarantine"]
            : undefined;
        return this.handler.reconcileTask(
          taskId,
          releaseQuarantine !== undefined ? { releaseQuarantine } : undefined,
        );
      }
      case "session.close": {
        const closeValue: IpcSessionCloseResult = { closing: true };
        return ok(closeValue);
      }
    }
  }

  private formatTaskGetResult(requestId: string, view: TaskView): Result<IpcTaskGetResult> {
    const inlineCandidate: IpcTaskGetResult = {
      taskView: view,
      planInline: true,
    };
    const inlineEncoded = encodeNdjsonMessage(
      makeIpcResponse(requestId, ok(inlineCandidate)),
      this.maxMessageBytes,
    );
    if (inlineEncoded.ok || view.plan === undefined) {
      return ok(inlineCandidate);
    }

    // Inline plan exceeds bounded 64 KiB frame: never silently omit target/operations;
    // return compact TaskView + explicit planPreview bound to (taskId, planHash, revision).
    const { plan, ...viewWithoutPlan } = view;
    const planPreview: IpcPlanPreviewDescriptor = {
      taskId: view.taskId,
      planHash: plan.hash,
      revision: view.revision,
      schemaVersion: plan.schemaVersion,
      kind: plan.kind,
      ...(plan.sourceTaskId !== undefined ? { sourceTaskId: plan.sourceTaskId } : {}),
      worldId: plan.worldId,
      region: plan.region,
      snapshotHash: plan.snapshotHash,
      policyVersion: plan.policyVersion,
      totalTargetCells: plan.target.length,
      totalOperations: plan.operations.length,
      maxTargetPageItems: IPC_MAX_PLAN_TARGET_PAGE_ITEMS,
      maxOperationsPageItems: IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS,
    };
    return ok({
      taskView: viewWithoutPlan,
      planInline: false,
      planPreview,
    });
  }

  private buildPlanPageResult(
    view: TaskView,
    params: Readonly<{
      taskId: string;
      planHash: string;
      revision: number;
      section: IpcPlanPageSection;
      offset: number;
      limit: number;
    }>,
  ): Result<IpcTaskGetPlanPageResult> {
    if (view.plan === undefined) {
      return errFrom("INVALID_INPUT", `Task "${params.taskId}" does not have a stored plan`);
    }
    if (view.plan.hash !== params.planHash) {
      return errFrom(
        "STALE_PLAN",
        `Requested planHash does not match current stored plan on task "${params.taskId}"`,
      );
    }
    if (view.revision !== params.revision) {
      return errFrom(
        "REVISION_CONFLICT",
        `Requested revision ${params.revision} does not match current task revision ${view.revision}`,
      );
    }

    if (params.section === "target") {
      const totalCount = view.plan.target.length;
      if (params.offset > totalCount) {
        return errFrom(
          "INVALID_INPUT",
          `Page offset ${params.offset} exceeds target length ${totalCount}`,
        );
      }
      const items = view.plan.target.slice(params.offset, params.offset + params.limit);
      const next = params.offset + items.length;
      return ok({
        taskId: view.taskId,
        planHash: view.plan.hash,
        revision: view.revision,
        section: "target",
        offset: params.offset,
        totalCount,
        nextOffset: next < totalCount ? next : null,
        items,
      });
    }

    const totalCount = view.plan.operations.length;
    if (params.offset > totalCount) {
      return errFrom(
        "INVALID_INPUT",
        `Page offset ${params.offset} exceeds operations length ${totalCount}`,
      );
    }
    const items = view.plan.operations.slice(params.offset, params.offset + params.limit);
    const next = params.offset + items.length;
    return ok({
      taskId: view.taskId,
      planHash: view.plan.hash,
      revision: view.revision,
      section: "operations",
      offset: params.offset,
      totalCount,
      nextOffset: next < totalCount ? next : null,
      items,
    });
  }

  private writeEnvelope(socket: net.Socket, requestId: string, result: Result<unknown>): void {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    const envelope = makeIpcResponse(requestId, result);
    const encoded = encodeNdjsonMessage(envelope, this.maxMessageBytes);
    if (!encoded.ok) {
      const fallback = encodeNdjsonMessage(
        makeIpcResponse(requestId, errFrom("INTERNAL_ERROR", "Response exceeded IPC frame limit")),
        this.maxMessageBytes,
      );
      if (fallback.ok) {
        socket.write(fallback.value);
      }
      return;
    }
    socket.write(encoded.value);
  }
}
