import { randomUUID } from "node:crypto";
import type net from "node:net";
import {
  IPC_MAX_MESSAGE_BYTES,
  IPC_PROTOCOL_VERSION,
  errFrom,
  ok,
  validateIpcAuthenticateResult,
  validateIpcPingResult,
  validateIpcResponseEnvelope,
  validateIpcServiceStatusResult,
  validateIpcSessionCloseResult,
  validateIpcWorldStatusResult,
  type IpcAuthenticateResult,
  type IpcMethod,
  type IpcPingResult,
  type IpcRequestEnvelope,
  type IpcServiceStatusResult,
  type IpcSessionCloseResult,
  type IpcWorldStatusResult,
  type Result,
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
    return this.sendTypedRequest("service.status", {}, validateIpcServiceStatusResult);
  }

  async getWorldStatus(worldId: string): Promise<Result<IpcWorldStatusResult>> {
    return this.sendTypedRequest("world.status", { worldId }, validateIpcWorldStatusResult);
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
