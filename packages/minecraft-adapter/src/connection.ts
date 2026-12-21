import { randomBytes } from "node:crypto";
import net from "node:net";
import {
  createDomainError,
  errFrom,
  ok,
  type DomainError,
  type ErrorCode,
  type Result,
  type WriteDispatch,
  type WriteDispatchResult,
} from "@voxelmind/shared";
import { parseBridgeHandshakeValue, type BridgeHandshakeInfo } from "./capabilities.js";
import { readSecureHexSecretFile0600, validateSecureSocketFile0600 } from "./config.js";
import { safeErrnoCode } from "./errors.js";
import {
  MC_BRIDGE_MAX_MESSAGE_BYTES,
  encodeBridgeRequestFrame,
  parseBridgeResponseFrame,
  type BridgeMethod,
  type BridgeResponseEnvelope,
} from "./protocol.js";

export type BridgeConnectionState = "DISCONNECTED" | "CONNECTING" | "CONNECTED" | "CLOSED";

export type PinnedServerWorldIdentity = Readonly<{
  serverInstanceId: string;
  worldUid: string;
  dimensionKey: string;
  canonicalWorldId: string;
}>;

export type DispatchedTransportOutcome =
  | Readonly<{ kind: "PRE_SEND_ERROR"; error: DomainError }>
  | Readonly<{
      kind: "POST_SEND_UNKNOWN";
      reason: ErrorCode;
      message: string;
      backpressured: boolean;
    }>
  | Readonly<{ kind: "RESPONSE"; envelope: BridgeResponseEnvelope; backpressured: boolean }>;

export type BridgeConnectionStats = Readonly<{
  state: BridgeConnectionState;
  inFlightCount: number;
  connectCount: number;
  ignoredUnexpectedResponses: number;
  lastSessionEpoch?: number;
}>;

interface PendingRequest {
  readonly requestId: string;
  readonly resolve: (result: Result<BridgeResponseEnvelope>) => void;
  readonly timer: NodeJS.Timeout;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

export interface BridgeConnectionConfig {
  readonly socketPath: string;
  readonly tokenFilePath: string;
  readonly expectedCanonicalWorldId: string;
  readonly clientSessionIdPrefix: string;
  readonly connectTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly maxInFlightRequests: number;
  readonly mountInfoPath?: string;
}

export class BridgeUdsConnection {
  private readonly cfg: BridgeConnectionConfig;
  private socket: net.Socket | undefined;
  private state: BridgeConnectionState = "DISCONNECTED";
  private handshakeInfo: BridgeHandshakeInfo | undefined;
  private pinnedIdentity: PinnedServerWorldIdentity | undefined;
  private connectInFlight: Promise<Result<BridgeHandshakeInfo>> | undefined;
  private requestCounter = 0;
  private connectCount = 0;
  private ignoredUnexpectedResponses = 0;
  private readonly pending = new Map<string, PendingRequest>();

  private bufferedChunks: Buffer[] = [];
  private bufferedBytes = 0;

  constructor(cfg: BridgeConnectionConfig) {
    this.cfg = cfg;
  }

  public getState(): BridgeConnectionState {
    return this.state;
  }

  public getHandshakeInfo(): BridgeHandshakeInfo | undefined {
    return this.handshakeInfo;
  }

  public getPinnedIdentity(): PinnedServerWorldIdentity | undefined {
    return this.pinnedIdentity;
  }

  public getStats(): BridgeConnectionStats {
    return {
      state: this.state,
      inFlightCount: this.pending.size,
      connectCount: this.connectCount,
      ignoredUnexpectedResponses: this.ignoredUnexpectedResponses,
      ...(this.handshakeInfo !== undefined
        ? { lastSessionEpoch: this.handshakeInfo.sessionEpoch }
        : {}),
    };
  }

  public nextRequestId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}-${this.requestCounter}`;
  }

  public async ensureConnected(signal?: AbortSignal): Promise<Result<BridgeHandshakeInfo>> {
    if (this.state === "CLOSED") {
      return errFrom("WORLD_UNAVAILABLE", "Minecraft bridge adapter has been closed");
    }
    if (signal?.aborted === true) {
      return errFrom("CANCELLED", "Bridge connection aborted before connecting");
    }
    if (
      this.state === "CONNECTED" &&
      this.socket !== undefined &&
      !this.socket.destroyed &&
      this.handshakeInfo !== undefined
    ) {
      return ok(this.handshakeInfo);
    }
    if (this.connectInFlight !== undefined) {
      return this.connectInFlight;
    }

    const promise = this.connectInternal(signal);
    this.connectInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.connectInFlight === promise) {
        this.connectInFlight = undefined;
      }
    }
  }

  public async reconnect(signal?: AbortSignal): Promise<Result<BridgeHandshakeInfo>> {
    if (this.state === "CLOSED") {
      return errFrom("WORLD_UNAVAILABLE", "Minecraft bridge adapter has been closed");
    }
    this.tearDownSocket(
      createDomainError("WORLD_UNAVAILABLE", "Bridge connection reset for reconnect", true),
      "DISCONNECTED",
    );
    return this.ensureConnected(signal);
  }

  public close(): void {
    this.tearDownSocket(
      createDomainError("WORLD_UNAVAILABLE", "Minecraft bridge adapter disconnected", false),
      "CLOSED",
    );
  }

  public disconnect(): void {
    if (this.state === "CLOSED") {
      return;
    }
    this.tearDownSocket(
      createDomainError("WORLD_UNAVAILABLE", "Minecraft bridge adapter disconnected", true),
      "DISCONNECTED",
    );
  }

  public async call(
    method: BridgeMethod,
    payload: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    timeoutMsOverride?: number,
  ): Promise<Result<BridgeResponseEnvelope>> {
    if (signal.aborted) {
      return errFrom("CANCELLED", `Bridge call "${method}" cancelled before transmission`);
    }
    if (this.state !== "CONNECTED" || this.socket === undefined || this.socket.destroyed) {
      return errFrom("WORLD_UNAVAILABLE", `Bridge is not connected for "${method}"`, true);
    }
    if (this.pending.size >= this.cfg.maxInFlightRequests) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `In-flight bridge request limit (${this.cfg.maxInFlightRequests}) exceeded`,
      );
    }

    const requestId = this.nextRequestId("req");
    const encoded = encodeBridgeRequestFrame(requestId, method, payload);
    if (!encoded.ok) {
      return encoded;
    }

    const timeoutMs = Math.min(timeoutMsOverride ?? this.cfg.callTimeoutMs, this.cfg.callTimeoutMs);
    const responsePromise = this.registerPending(requestId, signal, timeoutMs);

    try {
      this.socket.write(encoded.value);
    } catch (error) {
      this.cancelPending(requestId);
      this.tearDownSocket(
        createDomainError(
          "WORLD_UNAVAILABLE",
          `Bridge socket write failed: ${safeErrnoCode(error)}`,
          true,
        ),
        "DISCONNECTED",
      );
      return errFrom(
        "WORLD_UNAVAILABLE",
        `Bridge socket write failed: ${safeErrnoCode(error)}`,
        true,
      );
    }

    return responsePromise;
  }

  /**
   * Executes a write request across the synchronous `WriteDispatch` boundary with ZERO `await`
   * between `dispatch()` validation and `socket.write(frameBuffer)`.
   */
  public async sendDispatchedFrame(
    requestId: string,
    frameBuffer: Buffer,
    dispatch: WriteDispatch,
    signal: AbortSignal,
  ): Promise<DispatchedTransportOutcome> {
    if (signal.aborted) {
      return {
        kind: "PRE_SEND_ERROR",
        error: createDomainError("CANCELLED", "Write aborted before WriteDispatch", false),
      };
    }
    if (this.state !== "CONNECTED" || this.socket === undefined || this.socket.destroyed) {
      return {
        kind: "PRE_SEND_ERROR",
        error: createDomainError(
          "WORLD_UNAVAILABLE",
          "Bridge is not connected before WriteDispatch",
          true,
        ),
      };
    }
    if (this.pending.size >= this.cfg.maxInFlightRequests) {
      return {
        kind: "PRE_SEND_ERROR",
        error: createDomainError(
          "LIMIT_EXCEEDED",
          `In-flight bridge request limit (${this.cfg.maxInFlightRequests}) exceeded`,
          false,
        ),
      };
    }

    const activeSocket = this.socket;
    const responsePromise = this.registerPending(requestId, signal, this.cfg.callTimeoutMs);

    let sendInvoked = false;
    let writeThrew = false;
    let writeErrno = "";
    let backpressured = false;
    let dispatchResult: Result<WriteDispatchResult>;

    try {
      dispatchResult = dispatch(() => {
        sendInvoked = true;
        try {
          const flushed = activeSocket.write(frameBuffer);
          if (!flushed) {
            backpressured = true;
          }
        } catch (error) {
          writeThrew = true;
          writeErrno = safeErrnoCode(error);
        }
        return undefined;
      });
    } catch {
      if (!sendInvoked) {
        this.cancelPending(requestId);
        return {
          kind: "PRE_SEND_ERROR",
          error: createDomainError("INTERNAL_ERROR", "WriteDispatch threw before send()", false),
        };
      }
      this.cancelPending(requestId);
      this.tearDownSocket(
        createDomainError("WRITE_UNKNOWN", "WriteDispatch threw after send()", false),
        "DISCONNECTED",
      );
      return {
        kind: "POST_SEND_UNKNOWN",
        reason: "WRITE_UNKNOWN",
        message: "WriteDispatch threw after socket.write() was invoked",
        backpressured,
      };
    }

    if (!sendInvoked) {
      this.cancelPending(requestId);
      if (!dispatchResult.ok) {
        return { kind: "PRE_SEND_ERROR", error: dispatchResult.error };
      }
      return {
        kind: "PRE_SEND_ERROR",
        error: createDomainError(
          "WRITE_UNKNOWN",
          "WriteDispatch returned ok without invoking synchronous send()",
          false,
        ),
      };
    }

    if (writeThrew) {
      this.cancelPending(requestId);
      this.tearDownSocket(
        createDomainError("WRITE_UNKNOWN", `Bridge socket.write threw: ${writeErrno}`, false),
        "DISCONNECTED",
      );
      return {
        kind: "POST_SEND_UNKNOWN",
        reason: "WRITE_UNKNOWN",
        message: `Synchronous socket.write threw (${writeErrno}); transmission outcome is unknown`,
        backpressured,
      };
    }

    // Even if dispatch returned an error AFTER invoking send(), bytes may already be in flight -> await / UNKNOWN
    const responseRes = await responsePromise;
    if (!responseRes.ok) {
      return {
        kind: "POST_SEND_UNKNOWN",
        reason: responseRes.error.code,
        message: `Write outcome unknown after transmission (${responseRes.error.code}): ${responseRes.error.message}`,
        backpressured,
      };
    }

    return {
      kind: "RESPONSE",
      envelope: responseRes.value,
      backpressured,
    };
  }

  private async connectInternal(signal?: AbortSignal): Promise<Result<BridgeHandshakeInfo>> {
    // 1. Validate socket permissions (0600), parent dir (0700), UTF-8 <= 107B, non-symlink, non-drvfs
    const sockCheck = validateSecureSocketFile0600(this.cfg.socketPath, this.cfg.mountInfoPath);
    if (!sockCheck.ok) {
      return sockCheck;
    }

    // 2. Read freshly rotated 0600 bridge.token (never log token value!)
    const tokenRes = readSecureHexSecretFile0600(
      this.cfg.tokenFilePath,
      "token",
      this.cfg.mountInfoPath,
    );
    if (!tokenRes.ok) {
      return tokenRes;
    }
    const token = tokenRes.value;

    if (signal?.aborted === true) {
      return errFrom("CANCELLED", "Bridge connection aborted before opening socket");
    }

    this.state = "CONNECTING";
    this.bufferedChunks = [];
    this.bufferedBytes = 0;

    const sockRes = await this.openRawSocket(sockCheck.value, signal);
    if (!sockRes.ok) {
      this.state = "DISCONNECTED";
      return sockRes;
    }

    const sock = sockRes.value;
    this.socket = sock;
    this.attachSocketHandlers(sock);

    // 3. Perform authenticated mc-bridge-v1 handshake
    const clientSessionId = `${this.cfg.clientSessionIdPrefix}-${randomBytes(8).toString("hex")}`;
    const hsReqId = this.nextRequestId("hs");
    const encoded = encodeBridgeRequestFrame(hsReqId, "bridge.handshake", {
      token,
      clientSessionId,
      expectedCanonicalWorldId: this.cfg.expectedCanonicalWorldId,
    });
    if (!encoded.ok) {
      this.tearDownSocket(encoded.error, "DISCONNECTED");
      return encoded;
    }

    const hsPromise = this.registerPending(hsReqId, signal, this.cfg.connectTimeoutMs);
    try {
      sock.write(encoded.value);
    } catch (error) {
      this.cancelPending(hsReqId);
      const err = createDomainError(
        "WORLD_UNAVAILABLE",
        `Failed sending bridge.handshake: ${safeErrnoCode(error)}`,
        true,
      );
      this.tearDownSocket(err, "DISCONNECTED");
      return { ok: false, error: err };
    }

    const hsEnvRes = await hsPromise;
    if (!hsEnvRes.ok) {
      this.tearDownSocket(hsEnvRes.error, "DISCONNECTED");
      return hsEnvRes;
    }

    if (!hsEnvRes.value.ok) {
      this.tearDownSocket(hsEnvRes.value.error, "DISCONNECTED");
      return { ok: false, error: hsEnvRes.value.error };
    }

    const parsedHs = parseBridgeHandshakeValue(hsEnvRes.value.value);
    if (!parsedHs.ok) {
      this.tearDownSocket(parsedHs.error, "DISCONNECTED");
      return parsedHs;
    }

    const hs = parsedHs.value;
    if (hs.canonicalWorldId !== this.cfg.expectedCanonicalWorldId) {
      const mismatch = createDomainError(
        "FORBIDDEN",
        "Connected Minecraft server canonicalWorldId does not match expectedCanonicalWorldId",
        false,
      );
      this.tearDownSocket(mismatch, "DISCONNECTED");
      return { ok: false, error: mismatch };
    }

    // Reconnection identity pinning: refuse if server instance or world identity changed!
    if (this.pinnedIdentity !== undefined) {
      if (
        hs.serverInstanceId !== this.pinnedIdentity.serverInstanceId ||
        hs.worldUid !== this.pinnedIdentity.worldUid ||
        hs.dimensionKey !== this.pinnedIdentity.dimensionKey ||
        hs.canonicalWorldId !== this.pinnedIdentity.canonicalWorldId
      ) {
        const pinErr = createDomainError(
          "FORBIDDEN",
          "Reconnected server/world identity does not match previously pinned serverInstanceId/worldUid",
          false,
        );
        this.tearDownSocket(pinErr, "DISCONNECTED");
        return { ok: false, error: pinErr };
      }
    } else {
      this.pinnedIdentity = {
        serverInstanceId: hs.serverInstanceId,
        worldUid: hs.worldUid,
        dimensionKey: hs.dimensionKey,
        canonicalWorldId: hs.canonicalWorldId,
      };
    }

    this.handshakeInfo = hs;
    this.state = "CONNECTED";
    this.connectCount += 1;
    return ok(hs);
  }

  private openRawSocket(socketPath: string, signal?: AbortSignal): Promise<Result<net.Socket>> {
    return new Promise((resolve) => {
      let settled = false;
      const sock = net.createConnection({ path: socketPath });

      const finish = (result: Result<net.Socket>): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
        sock.removeListener("connect", onConnect);
        sock.removeListener("error", onError);
        if (!result.ok && !sock.destroyed) {
          sock.destroy();
        }
        resolve(result);
      };

      const onConnect = (): void => {
        finish(ok(sock));
      };

      const onError = (error: Error): void => {
        finish(
          errFrom(
            "WORLD_UNAVAILABLE",
            `Failed connecting to Minecraft bridge UDS socket: ${safeErrnoCode(error)}`,
            true,
          ),
        );
      };

      const onAbort = (): void => {
        finish(errFrom("CANCELLED", "Bridge UDS connection aborted"));
      };

      const timer = setTimeout(() => {
        finish(
          errFrom(
            "TIMEOUT",
            `Timed out connecting to Minecraft bridge (${this.cfg.connectTimeoutMs}ms)`,
            true,
          ),
        );
      }, this.cfg.connectTimeoutMs);
      timer.unref?.();

      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      sock.once("connect", onConnect);
      sock.once("error", onError);
    });
  }

  private attachSocketHandlers(sock: net.Socket): void {
    sock.on("data", (chunk: Buffer) => {
      if (this.socket !== sock) {
        return;
      }
      this.handleInboundChunk(chunk);
    });

    sock.on("error", (error: Error) => {
      if (this.socket !== sock) {
        return;
      }
      this.tearDownSocket(
        createDomainError(
          "WORLD_UNAVAILABLE",
          `Bridge UDS socket error: ${safeErrnoCode(error)}`,
          true,
        ),
        this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED",
      );
    });

    sock.on("close", () => {
      if (this.socket !== sock) {
        return;
      }
      this.tearDownSocket(
        createDomainError("WORLD_UNAVAILABLE", "Bridge UDS connection closed by server", true),
        this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED",
      );
    });
  }

  private handleInboundChunk(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const nlIndex = chunk.indexOf(0x0a, offset);
      if (nlIndex === -1) {
        const remaining = chunk.subarray(offset);
        if (this.bufferedBytes + remaining.byteLength > MC_BRIDGE_MAX_MESSAGE_BYTES) {
          this.tearDownSocket(
            createDomainError(
              "LIMIT_EXCEEDED",
              `Inbound bridge frame exceeded ${MC_BRIDGE_MAX_MESSAGE_BYTES}-byte limit without newline`,
              false,
            ),
            this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED",
          );
          return;
        }
        this.bufferedChunks.push(remaining);
        this.bufferedBytes += remaining.byteLength;
        return;
      }

      const segment = chunk.subarray(offset, nlIndex);
      const totalLineBytes = this.bufferedBytes + segment.byteLength;
      if (totalLineBytes > MC_BRIDGE_MAX_MESSAGE_BYTES) {
        this.tearDownSocket(
          createDomainError(
            "LIMIT_EXCEEDED",
            `Inbound bridge frame (${totalLineBytes} bytes) exceeded ${MC_BRIDGE_MAX_MESSAGE_BYTES}-byte limit`,
            false,
          ),
          this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED",
        );
        return;
      }

      const lineBuf =
        this.bufferedChunks.length === 0
          ? segment
          : Buffer.concat([...this.bufferedChunks, segment], totalLineBytes);
      this.bufferedChunks = [];
      this.bufferedBytes = 0;
      offset = nlIndex + 1;

      this.handleCompleteLine(lineBuf);
      if (this.socket === undefined) {
        return;
      }
    }
  }

  private handleCompleteLine(lineBuf: Buffer): void {
    const parsed = parseBridgeResponseFrame(lineBuf);
    if (!parsed.ok) {
      // Malformed UTF-8 / JSON / protocol envelope -> fail closed & close socket
      this.tearDownSocket(parsed.error, this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED");
      return;
    }

    const env = parsed.value;
    if (env.ok) {
      const entry = this.pending.get(env.requestId);
      if (entry === undefined) {
        this.ignoredUnexpectedResponses += 1;
        return;
      }
      this.settlePending(env.requestId, ok(env));
      return;
    }

    if (env.requestId !== undefined) {
      const entry = this.pending.get(env.requestId);
      if (entry === undefined) {
        this.ignoredUnexpectedResponses += 1;
        return;
      }
      this.settlePending(env.requestId, ok(env));
      return;
    }

    // Request-unattributed protocol error (e.g. server rejected oversized/malformed frame)
    if (this.pending.size === 1) {
      const onlyKey = this.pending.keys().next().value;
      if (onlyKey !== undefined) {
        this.settlePending(onlyKey, ok(env));
      }
    }
    this.tearDownSocket(env.error, this.state === "CLOSED" ? "CLOSED" : "DISCONNECTED");
  }

  private registerPending(
    requestId: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<Result<BridgeResponseEnvelope>> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.settlePending(
          requestId,
          errFrom("TIMEOUT", `Bridge request "${requestId}" timed out after ${timeoutMs}ms`, true),
        );
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        this.settlePending(
          requestId,
          errFrom("CANCELLED", `Bridge request "${requestId}" cancelled`),
        );
      };

      const entry: PendingRequest = {
        requestId,
        resolve,
        timer,
        ...(signal !== undefined ? { signal, onAbort } : {}),
      };
      this.pending.set(requestId, entry);

      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });
  }

  private settlePending(requestId: string, result: Result<BridgeResponseEnvelope>): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    entry.resolve(result);
  }

  private cancelPending(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    // Resolve cleanly so no caller promise ever leaks or triggers unhandledRejection
    entry.resolve(errFrom("CANCELLED", `Bridge request "${requestId}" cancelled before send`));
  }

  private tearDownSocket(reason: DomainError, nextState: "DISCONNECTED" | "CLOSED"): void {
    const sock = this.socket;
    this.socket = undefined;
    this.state = nextState;
    this.bufferedChunks = [];
    this.bufferedBytes = 0;

    if (sock !== undefined) {
      sock.removeAllListeners();
      if (!sock.destroyed) {
        sock.destroy();
      }
    }

    const keys = [...this.pending.keys()];
    for (const key of keys) {
      this.settlePending(key, { ok: false, error: reason });
    }
  }
}
