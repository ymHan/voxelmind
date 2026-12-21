import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AIR_BLOCK_ID,
  EVIDENCE_CONTRACT_VERSION,
  computeSnapshotHash,
  type BlockId,
  type Cell,
  type Region,
  type Vec3,
} from "@voxelmind/shared";
import {
  MC_BRIDGE_PROTOCOL_VERSION,
  MC_OWN_V2_PREFIX,
  computeMinecraftClosureEvidence,
  computeMinecraftObservationProvenance,
} from "../src/index.js";

export type MockBridgeFaultMode =
  | "NONE"
  | "DROP_AFTER_RECEIVE_WITHOUT_REPLY"
  | "HANG_RESPONSE"
  | "INVALID_UTF8_RESPONSE"
  | "MALFORMED_JSON_RESPONSE"
  | "OVERSIZED_RESPONSE"
  | "SPLIT_FRAME_CHUNKS"
  | "COALESCED_DUPLICATE_AND_UNKNOWN_ID"
  | "FORGE_CLOSURE_HMAC"
  | "FORGE_OBSERVATION_HMAC"
  | "RETURN_PENDING_ON_RESOLVE";

interface StoredWrite {
  operationId: string;
  taskId: string;
  executionId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
  causalSeq: number;
  closedAt: string;
  closureEvidence: string;
  ownershipEvidence?: string;
}

interface StoredOwnership {
  sourceTaskId: string;
  sourceOperationId: string;
  position: Vec3;
  block: BlockId;
  evidence: string;
  generationSeq: number;
  valid: boolean;
}

export class MockBridgeUdsServer {
  public readonly tempRoot: string;
  public readonly runtimeDir: string;
  public readonly dataDir: string;
  public readonly socketPath: string;
  public readonly tokenFilePath: string;
  public readonly secretFilePath: string;
  public serverInstanceId: string;
  public worldUid: string;
  public dimensionKey: string;
  public canonicalWorldId: string;
  public readonly bridgeSecret: string;
  public readonly authorizedPlanId = "test-approved-plan-07";
  public readonly writeApprovalToken: string;

  public bridgeToken: string;
  public mode: "bridge-v1" | "read-only" | "poc-03" = "bridge-v1";
  public exclusiveEditingIntact = true;
  public ledgersHealthy = true;
  public faultMode: MockBridgeFaultMode = "NONE";

  public receivedApplyFrames = 0;
  public mutatedBlocksCount = 0;

  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private sessionEpochCounter = 0;
  private minAcceptedSessionEpoch = 1;
  private causalSeq = 0;
  private genSeq = 0;
  private readonly blocks = new Map<string, BlockId>();
  private readonly writes = new Map<string, StoredWrite>();
  private readonly ownerships = new Map<string, StoredOwnership>();

  constructor(opts?: { serverInstanceId?: string; worldUid?: string; dimensionKey?: string }) {
    // Keep socket path short (< 107B) under os.tmpdir()
    this.tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vm-mc07-"));
    this.runtimeDir = path.join(this.tempRoot, "rt");
    this.dataDir = path.join(this.tempRoot, "data");
    fs.mkdirSync(this.runtimeDir, { mode: 0o700 });
    fs.mkdirSync(this.dataDir, { mode: 0o700 });
    fs.chmodSync(this.runtimeDir, 0o700);
    fs.chmodSync(this.dataDir, 0o700);

    this.socketPath = path.join(this.runtimeDir, "bridge.sock");
    this.tokenFilePath = path.join(this.runtimeDir, "bridge.token");
    this.secretFilePath = path.join(this.dataDir, "bridge.secret");

    this.serverInstanceId = opts?.serverInstanceId ?? "11111111-2222-3333-4444-555555555555";
    this.worldUid = opts?.worldUid ?? "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    this.dimensionKey = opts?.dimensionKey ?? "minecraft:overworld";
    this.canonicalWorldId = `mc-paper:${this.serverInstanceId}:${this.worldUid}:${this.dimensionKey}`;

    this.bridgeSecret = randomBytes(32).toString("hex");
    this.bridgeToken = randomBytes(32).toString("hex");
    this.writeApprovalToken = randomBytes(32).toString("hex");

    fs.writeFileSync(this.secretFilePath, `${this.bridgeSecret}\n`, { mode: 0o600 });
    fs.chmodSync(this.secretFilePath, 0o600);
    this.rotateToken();
  }

  public rotateToken(): string {
    this.bridgeToken = randomBytes(32).toString("hex");
    fs.writeFileSync(this.tokenFilePath, `${this.bridgeToken}\n`, { mode: 0o600 });
    fs.chmodSync(this.tokenFilePath, 0o600);
    return this.bridgeToken;
  }

  public setBlock(pos: Vec3, block: BlockId): void {
    this.blocks.set(`${pos.x},${pos.y},${pos.z}`, block);
  }

  public getBlock(pos: Vec3): BlockId {
    return this.blocks.get(`${pos.x},${pos.y},${pos.z}`) ?? AIR_BLOCK_ID;
  }

  public externalMutateAndInvalidate(pos: Vec3, newBlock: BlockId): void {
    this.setBlock(pos, newBlock);
    for (const own of this.ownerships.values()) {
      if (own.position.x === pos.x && own.position.y === pos.y && own.position.z === pos.z) {
        own.valid = false;
      }
    }
  }

  public async start(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
    this.server = net.createServer((sock) => this.handleClient(sock));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.socketPath, () => {
        fs.chmodSync(this.socketPath, 0o600);
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    if (this.server !== undefined) {
      const s = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
  }

  public async cleanup(): Promise<void> {
    await this.stop();
    fs.rmSync(this.tempRoot, { recursive: true, force: true });
  }

  private handleClient(sock: net.Socket): void {
    this.sockets.add(sock);
    let authenticated = false;
    let sessionEpoch = 0;
    let buf = Buffer.alloc(0);

    sock.on("close", () => {
      this.sockets.delete(sock);
    });

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let nl: number;
      while ((nl = buf.indexOf(0x0a)) !== -1) {
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line.length === 0) continue;

        const req = JSON.parse(line) as {
          protocolVersion: string;
          requestId: string;
          method: string;
          payload: Record<string, unknown>;
        };

        if (req.method === "bridge.handshake") {
          if (req.payload["token"] !== this.bridgeToken) {
            this.sendError(sock, req.requestId, "FORBIDDEN", "Invalid token");
            sock.destroy();
            return;
          }
          if (req.payload["expectedCanonicalWorldId"] !== this.canonicalWorldId) {
            this.sendError(sock, req.requestId, "FORBIDDEN", "World mismatch");
            sock.destroy();
            return;
          }
          authenticated = true;
          this.sessionEpochCounter += 1;
          sessionEpoch = this.sessionEpochCounter;
          const writable =
            this.mode === "bridge-v1" && this.exclusiveEditingIntact && this.ledgersHealthy;
          this.sendOk(sock, req.requestId, {
            protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
            mode: this.mode,
            pocMode: this.mode === "poc-03",
            serverInstanceId: this.serverInstanceId,
            worldUid: this.worldUid,
            dimensionKey: this.dimensionKey,
            canonicalWorldId: this.canonicalWorldId,
            worldName: "mock_world",
            sessionEpoch,
            minAcceptedSessionEpoch: this.minAcceptedSessionEpoch,
            exclusiveEditingStatus: this.exclusiveEditingIntact ? "INTACT" : "BROKEN",
            ledgersHealthy: this.ledgersHealthy,
            minY: -64,
            maxY: 320,
            causalSeq: this.causalSeq,
            capabilities: {
              conditionalWrite: writable,
              exclusiveEditing: this.exclusiveEditingIntact,
              placementWithoutSupport: writable,
              readableBlocks: ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
              writableBlocks: writable ? ["minecraft:stone", "minecraft:oak_planks"] : [],
              stage06DurableLedgerReady: this.mode === "bridge-v1" && this.ledgersHealthy,
              stage06ClosureEvidenceReady: this.mode === "bridge-v1" && this.ledgersHealthy,
              stage06OwnershipLedgerReady: this.mode === "bridge-v1" && this.ledgersHealthy,
              stage07WorldPortAdapterReady: false,
              stage08CliIntegrationReady: false,
              productWriteReady: false,
            },
          });
          continue;
        }

        if (!authenticated || sessionEpoch < this.minAcceptedSessionEpoch) {
          this.sendError(sock, req.requestId, "FORBIDDEN", "Unauthenticated or fenced session");
          sock.destroy();
          return;
        }

        if (req.method === "bridge.health") {
          this.sendOk(sock, req.requestId, {
            ready: true,
            mode: this.mode,
            sessionEpoch,
            canonicalWorldId: this.canonicalWorldId,
            worldUid: this.worldUid,
            dimensionKey: this.dimensionKey,
            exclusiveEditing: this.exclusiveEditingIntact,
            exclusiveEditingStatus: this.exclusiveEditingIntact ? "INTACT" : "BROKEN",
            ledgersHealthy: this.ledgersHealthy,
            causalSeq: this.causalSeq,
            pluginCount: 1,
            unexpectedPluginCount: 0,
            worldLoaded: true,
            productWriteReady: false,
          });
          continue;
        }

        if (req.method === "world.readRegion") {
          this.handleReadRegion(sock, req.requestId, req.payload);
          continue;
        }

        if (req.method === "world.applyBlock") {
          this.handleApplyBlock(sock, req.requestId, req.payload);
          continue;
        }

        if (req.method === "world.resolveWrite") {
          this.handleResolveWrite(sock, req.requestId, req.payload, sessionEpoch);
          continue;
        }

        if (req.method === "world.verifyOwnership") {
          this.handleVerifyOwnership(sock, req.requestId, req.payload);
          continue;
        }

        this.sendError(sock, req.requestId, "UNSUPPORTED", `Unsupported method: ${req.method}`);
      }
    });
  }

  private handleReadRegion(
    sock: net.Socket,
    requestId: string,
    payload: Record<string, unknown>,
  ): void {
    if (this.faultMode === "INVALID_UTF8_RESPONSE") {
      sock.write(Buffer.from([0xff, 0xfe, 0x0a]));
      return;
    }
    if (this.faultMode === "MALFORMED_JSON_RESPONSE") {
      sock.write("{bad-json\n", "utf8");
      return;
    }
    if (this.faultMode === "OVERSIZED_RESPONSE") {
      sock.write(`${"a".repeat(262_145)}\n`, "utf8");
      return;
    }

    const region = payload["region"] as Region;
    const observationId = payload["observationId"] as string;
    const startedAt = payload["startedAt"] as string;
    const cells: Cell[] = [];
    for (let y = region.min.y; y <= region.max.y; y += 1) {
      for (let x = region.min.x; x <= region.max.x; x += 1) {
        for (let z = region.min.z; z <= region.max.z; z += 1) {
          cells.push({
            position: { x, y, z },
            block: this.getBlock({ x, y, z }),
          });
        }
      }
    }
    this.causalSeq += 1;
    const observedAt = new Date().toISOString();
    const snapshotHash = computeSnapshotHash({
      worldId: this.canonicalWorldId,
      region,
      cells,
    });
    const provenance =
      this.faultMode === "FORGE_OBSERVATION_HMAC"
        ? `mcobs-v2-${"0".repeat(64)}`
        : computeMinecraftObservationProvenance(this.bridgeSecret, {
            serverInstanceId: this.serverInstanceId,
            canonicalWorldId: this.canonicalWorldId,
            observationId,
            region,
            snapshotHash,
            startedAt,
            observedAt,
            causalSeq: this.causalSeq,
          });

    this.sendOk(sock, requestId, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      serverInstanceId: this.serverInstanceId,
      canonicalWorldId: this.canonicalWorldId,
      worldUid: this.worldUid,
      dimensionKey: this.dimensionKey,
      observationId,
      region,
      cells,
      snapshotHash,
      startedAt,
      observedAt,
      causalSeq: this.causalSeq,
      adapterProvenance: provenance,
      worldTick: 100,
      scanDurationNanos: 1000,
      chunkCount: 1,
      executedOnPrimaryThread: true,
    });
  }

  private handleApplyBlock(
    sock: net.Socket,
    requestId: string,
    payload: Record<string, unknown>,
  ): void {
    this.receivedApplyFrames += 1;

    if (payload["writeApprovalToken"] !== this.writeApprovalToken) {
      this.sendError(sock, requestId, "APPROVAL_REQUIRED", "Invalid approval token");
      return;
    }

    const opId = payload["operationId"] as string;
    const taskId = payload["taskId"] as string;
    const executionId = payload["executionId"] as string;
    const pos = payload["position"] as Vec3;
    const before = payload["before"] as BlockId;
    const after = payload["after"] as BlockId;
    const recGuard = payload["recoveryGuard"] as
      { sourceTaskId: string; sourceOperationId: string; ownershipEvidence: string } | undefined;

    if (this.faultMode === "DROP_AFTER_RECEIVE_WITHOUT_REPLY") {
      // Mutate silently & drop socket before sending response (simulates lost response!)
      if (this.getBlock(pos) === before) {
        this.setBlock(pos, after);
        this.mutatedBlocksCount += 1;
        this.causalSeq += 1;
        this.genSeq += 1;
        const closedAt = new Date().toISOString();
        const ownEv = this.signOwn(taskId, opId, pos, before, after, this.genSeq);
        const clsEv = computeMinecraftClosureEvidence(this.bridgeSecret, {
          serverInstanceId: this.serverInstanceId,
          canonicalWorldId: this.canonicalWorldId,
          operationId: opId,
          outcome: "APPLIED",
          closedAt,
          causalSeq: this.causalSeq,
          ownershipEvidence: ownEv,
        });
        this.writes.set(opId, {
          operationId: opId,
          taskId,
          executionId,
          position: pos,
          before,
          after,
          outcome: "APPLIED",
          causalSeq: this.causalSeq,
          closedAt,
          closureEvidence: clsEv,
          ownershipEvidence: ownEv,
        });
        this.ownerships.set(opId, {
          sourceTaskId: taskId,
          sourceOperationId: opId,
          position: pos,
          block: after,
          evidence: ownEv,
          generationSeq: this.genSeq,
          valid: true,
        });
      }
      sock.destroy();
      return;
    }

    if (this.faultMode === "HANG_RESPONSE") {
      return;
    }

    const existing = this.writes.get(opId);
    if (existing !== undefined) {
      this.sendOk(sock, requestId, {
        outcome: existing.outcome,
        canonicalWorldId: this.canonicalWorldId,
        operationId: opId,
        causalSeq: existing.causalSeq,
        closedAt: existing.closedAt,
        closureEvidence: existing.closureEvidence,
        ...(existing.ownershipEvidence !== undefined
          ? { ownershipEvidence: existing.ownershipEvidence }
          : {}),
        deduplicatedReplay: true,
      });
      return;
    }

    if (recGuard !== undefined) {
      const own = this.ownerships.get(recGuard.sourceOperationId);
      if (
        own === undefined ||
        !own.valid ||
        own.sourceTaskId !== recGuard.sourceTaskId ||
        own.evidence !== recGuard.ownershipEvidence ||
        own.position.x !== pos.x ||
        own.position.y !== pos.y ||
        own.position.z !== pos.z
      ) {
        this.causalSeq += 1;
        const closedAt = new Date().toISOString();
        this.sendOk(sock, requestId, {
          outcome: "NOT_APPLIED",
          errorCode: "OWNERSHIP_UNPROVEN",
          errorMessage: "Ownership is invalid or unproven",
          canonicalWorldId: this.canonicalWorldId,
          operationId: opId,
          causalSeq: this.causalSeq,
          closedAt,
        });
        return;
      }
    }

    const cur = this.getBlock(pos);
    if (cur !== before) {
      this.causalSeq += 1;
      const closedAt = new Date().toISOString();
      const clsEv = computeMinecraftClosureEvidence(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        operationId: opId,
        outcome: "NOT_APPLIED",
        closedAt,
        causalSeq: this.causalSeq,
        ownershipEvidence: null,
      });
      this.writes.set(opId, {
        operationId: opId,
        taskId,
        executionId,
        position: pos,
        before,
        after,
        outcome: "NOT_APPLIED",
        causalSeq: this.causalSeq,
        closedAt,
        closureEvidence: clsEv,
      });
      this.sendOk(sock, requestId, {
        outcome: "NOT_APPLIED",
        errorCode: "WORLD_CONFLICT",
        errorMessage: `Expected ${before}, got ${cur}`,
        canonicalWorldId: this.canonicalWorldId,
        operationId: opId,
        causalSeq: this.causalSeq,
        closedAt,
        closureEvidence: clsEv,
      });
      return;
    }

    this.setBlock(pos, after);
    this.mutatedBlocksCount += 1;
    this.causalSeq += 1;
    const closedAt = new Date().toISOString();

    let ownEv: string | undefined;
    if (recGuard === undefined) {
      this.genSeq += 1;
      ownEv = this.signOwn(taskId, opId, pos, before, after, this.genSeq);
      this.ownerships.set(opId, {
        sourceTaskId: taskId,
        sourceOperationId: opId,
        position: pos,
        block: after,
        evidence: ownEv,
        generationSeq: this.genSeq,
        valid: true,
      });
    } else {
      const own = this.ownerships.get(recGuard.sourceOperationId);
      if (own !== undefined) {
        own.valid = false;
      }
    }

    const clsEv =
      this.faultMode === "FORGE_CLOSURE_HMAC"
        ? `mccls-v2-${"0".repeat(64)}`
        : computeMinecraftClosureEvidence(this.bridgeSecret, {
            serverInstanceId: this.serverInstanceId,
            canonicalWorldId: this.canonicalWorldId,
            operationId: opId,
            outcome: "APPLIED",
            closedAt,
            causalSeq: this.causalSeq,
            ownershipEvidence: ownEv ?? null,
          });

    this.writes.set(opId, {
      operationId: opId,
      taskId,
      executionId,
      position: pos,
      before,
      after,
      outcome: "APPLIED",
      causalSeq: this.causalSeq,
      closedAt,
      closureEvidence: clsEv,
      ...(ownEv !== undefined ? { ownershipEvidence: ownEv } : {}),
    });

    this.sendOk(sock, requestId, {
      outcome: "APPLIED",
      canonicalWorldId: this.canonicalWorldId,
      operationId: opId,
      causalSeq: this.causalSeq,
      closedAt,
      closureEvidence: clsEv,
      ...(ownEv !== undefined ? { ownershipEvidence: ownEv } : {}),
      deduplicatedReplay: false,
    });
  }

  private handleResolveWrite(
    sock: net.Socket,
    requestId: string,
    payload: Record<string, unknown>,
    callerEpoch: number,
  ): void {
    const opId = payload["operationId"] as string;
    const fence = payload["fencePriorSessions"] === true;
    if (this.faultMode === "RETURN_PENDING_ON_RESOLVE") {
      this.sendOk(sock, requestId, {
        operationId: opId,
        processing: "PENDING",
        outcome: "UNKNOWN",
      });
      return;
    }

    if (fence) {
      this.minAcceptedSessionEpoch = Math.max(this.minAcceptedSessionEpoch, callerEpoch);
    }

    const existing = this.writes.get(opId);
    if (existing !== undefined) {
      this.sendOk(sock, requestId, {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        worldId: this.canonicalWorldId,
        operationId: opId,
        processing: "CLOSED",
        outcome: existing.outcome,
        closureEvidence:
          this.faultMode === "FORGE_CLOSURE_HMAC"
            ? `mccls-v2-${"0".repeat(64)}`
            : existing.closureEvidence,
        closedAt: existing.closedAt,
        causalSeq: existing.causalSeq,
        ...(existing.outcome === "APPLIED" && existing.ownershipEvidence !== undefined
          ? { ownershipEvidence: existing.ownershipEvidence }
          : {}),
      });
      return;
    }

    if (!fence) {
      this.sendOk(sock, requestId, {
        operationId: opId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
      return;
    }

    this.causalSeq += 1;
    const closedAt = new Date().toISOString();
    const clsEv =
      this.faultMode === "FORGE_CLOSURE_HMAC"
        ? `mccls-v2-${"0".repeat(64)}`
        : computeMinecraftClosureEvidence(this.bridgeSecret, {
            serverInstanceId: this.serverInstanceId,
            canonicalWorldId: this.canonicalWorldId,
            operationId: opId,
            outcome: "NOT_APPLIED",
            closedAt,
            causalSeq: this.causalSeq,
            ownershipEvidence: null,
          });
    this.writes.set(opId, {
      operationId: opId,
      taskId: "",
      executionId: "",
      position: { x: 0, y: 0, z: 0 },
      before: AIR_BLOCK_ID,
      after: AIR_BLOCK_ID,
      outcome: "NOT_APPLIED",
      causalSeq: this.causalSeq,
      closedAt,
      closureEvidence: clsEv,
    });
    this.sendOk(sock, requestId, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: this.canonicalWorldId,
      operationId: opId,
      processing: "CLOSED",
      outcome: "NOT_APPLIED",
      closureEvidence: clsEv,
      closedAt,
      causalSeq: this.causalSeq,
    });
  }

  private handleVerifyOwnership(
    sock: net.Socket,
    requestId: string,
    payload: Record<string, unknown>,
  ): void {
    const sourceTaskId = payload["sourceTaskId"] as string;
    const sourceOpId = payload["sourceOperationId"] as string;
    const pos = payload["position"] as Vec3;
    const block = payload["block"] as BlockId;
    const ev = payload["ownershipEvidence"] as string;

    const own = this.ownerships.get(sourceOpId);
    const owned =
      this.exclusiveEditingIntact &&
      own !== undefined &&
      own.valid &&
      own.sourceTaskId === sourceTaskId &&
      own.position.x === pos.x &&
      own.position.y === pos.y &&
      own.position.z === pos.z &&
      own.block === block &&
      own.evidence === ev &&
      this.getBlock(pos) === block;

    this.sendOk(sock, requestId, {
      owned,
      canonicalWorldId: this.canonicalWorldId,
      sourceTaskId,
      sourceOperationId: sourceOpId,
      ...(!owned ? { reason: "OWNERSHIP_UNPROVEN" } : {}),
    });
  }

  private signOwn(
    taskId: string,
    opId: string,
    pos: Vec3,
    before: BlockId,
    after: BlockId,
    genSeq: number,
  ): string {
    const payload = JSON.stringify([
      "mc-own-v2",
      this.serverInstanceId,
      this.canonicalWorldId,
      taskId,
      opId,
      { x: pos.x, y: pos.y, z: pos.z },
      before,
      after,
      genSeq,
    ]);
    return `${MC_OWN_V2_PREFIX}${createHmac("sha256", this.bridgeSecret).update(payload, "utf8").digest("hex")}`;
  }

  private sendOk(sock: net.Socket, requestId: string, value: Record<string, unknown>): void {
    const line = `${JSON.stringify({
      protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
      requestId,
      ok: true,
      value,
    })}\n`;

    if (this.faultMode === "SPLIT_FRAME_CHUNKS") {
      const buf = Buffer.from(line, "utf8");
      const mid = Math.floor(buf.byteLength / 2);
      sock.write(buf.subarray(0, mid));
      setTimeout(() => {
        if (!sock.destroyed) sock.write(buf.subarray(mid));
      }, 15);
      return;
    }

    if (this.faultMode === "COALESCED_DUPLICATE_AND_UNKNOWN_ID") {
      const unknownFrame = `${JSON.stringify({
        protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
        requestId: "unknown-req-999",
        ok: true,
        value: { ignored: true },
      })}\n`;
      // Coalesce unknown + real + duplicate response in one TCP/UDS packet
      sock.write(Buffer.from(unknownFrame + line + line, "utf8"));
      return;
    }

    sock.write(line, "utf8");
  }

  private sendError(sock: net.Socket, requestId: string, code: string, message: string): void {
    sock.write(
      `${JSON.stringify({
        protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
        requestId,
        ok: false,
        error: { code, message, retryable: false },
      })}\n`,
      "utf8",
    );
  }
}
