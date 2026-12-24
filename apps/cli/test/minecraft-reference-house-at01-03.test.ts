import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AgentCoreService,
  WorldRegistry,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  type ActiveExecutionScope,
  type MonotonicWallClock,
  type TimerHandle,
  type TimerScheduler,
} from "@voxelmind/agent-core";
import { FileJournal, createNodeStorageIo, recoverWorldOnRestart } from "@voxelmind/journal-store";
import {
  MC_BRIDGE_PROTOCOL_VERSION,
  MinecraftWorldAdapter,
  computeMinecraftClosureEvidence,
  computeMinecraftObservationProvenance,
} from "@voxelmind/minecraft-adapter";
import {
  AIR_BLOCK_ID,
  DESIGN_SCHEMA_VERSION,
  computeSnapshotHash,
  ok,
  positionKey,
  sortCellsCanonical,
  type BlockId,
  type Cell,
  type Design,
  type LlmPort,
  type Policy,
  type Region,
  type TaskView,
} from "@voxelmind/shared";
import { LinuxFlockWorldLockPort } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  LocalServiceIpcClient,
  MINECRAFT_CLI_CONFIG_VERSION,
  SimulationLlmAdapter,
  createMinecraftPolicyFromConfig,
  createMinecraftServiceHost,
  loadMinecraftCliConfig,
  runCli,
  type CliIo,
  type LocalTaskServiceHost,
} from "../src/index.js";

type FinalReadFaultMode =
  | "NONE"
  | "WORLD_UNAVAILABLE"
  | "DROP_RESPONSE"
  | "MISSING_CELL"
  | "BAD_PROVENANCE"
  | "DISCONNECT_BEFORE_REPLY"
  | "WRONG_WORLD_ID"
  | "HANG_FOR_DEADLINE";

class ControllableMockMcBridge {
  public readonly baseDir: string;
  public readonly rtDir: string;
  public readonly dataDir: string;
  public readonly cfgDir: string;
  public readonly socketPath: string;
  public readonly tokenPath: string;
  public readonly secretPath: string;
  public readonly writeTokenPath: string;
  public readonly serverInstanceId = randomUUID();
  public readonly worldUid = randomUUID();
  public readonly dimensionKey = "minecraft:overworld";
  public canonicalWorldId: string;
  public readonly bridgeSecret = randomBytes(32).toString("hex");
  public readonly writeApprovalToken = randomBytes(32).toString("hex");
  public readonly authorizedPlanId = "m3-stage09-mock-plan";
  public bridgeToken = randomBytes(32).toString("hex");

  public sessionEpoch = 1;
  public causalSeq = 0;
  public exclusiveEditingStatus = "INTACT";
  public readRegionCount = 0;
  public finalReadFault: FinalReadFaultMode = "NONE";
  public triggerFaultOnReadNumber: number | undefined;
  public onBeforeReadRegion?: (readNum: number, blocks: Map<string, BlockId>) => void;
  public swapCanonicalWorldIdOnNextHandshake: string | undefined;

  public readonly recordedApplies: Array<{
    taskId: string;
    executionId: string;
    operationId: string;
    position: { x: number; y: number; z: number };
    before: BlockId;
    after: BlockId;
    planKind: string;
  }> = [];

  public readonly blocks = new Map<string, BlockId>();
  private readonly ops = new Map<
    string,
    {
      taskId: string;
      executionId: string;
      outcome: "APPLIED" | "NOT_APPLIED";
      causalSeq: number;
      closedAt: string;
      ownershipEvidence?: string;
      posKey: string;
      after: BlockId;
    }
  >();
  private readonly ownership = new Map<
    string,
    {
      sourceTaskId: string;
      sourceOperationId: string;
      posKey: string;
      block: BlockId;
      evidence: string;
      valid: boolean;
    }
  >();

  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();

  constructor() {
    this.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-mc09-"));
    fs.chmodSync(this.baseDir, 0o700);
    this.rtDir = path.join(this.baseDir, "rt");
    this.dataDir = path.join(this.baseDir, "data");
    this.cfgDir = path.join(this.baseDir, "cfg");
    for (const d of [this.rtDir, this.dataDir, this.cfgDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.chmodSync(d, 0o700);
    }
    this.socketPath = path.join(this.rtDir, "bridge.sock");
    this.tokenPath = path.join(this.rtDir, "bridge.token");
    this.secretPath = path.join(this.dataDir, "bridge.secret");
    this.writeTokenPath = path.join(this.cfgDir, "write-approval.token");
    this.canonicalWorldId = `mc-paper:${this.serverInstanceId}:${this.worldUid}:${this.dimensionKey}`;

    fs.writeFileSync(this.tokenPath, `${this.bridgeToken}\n`, { mode: 0o600 });
    fs.chmodSync(this.tokenPath, 0o600);
    fs.writeFileSync(this.secretPath, `${this.bridgeSecret}\n`, { mode: 0o600 });
    fs.chmodSync(this.secretPath, 0o600);
    fs.writeFileSync(this.writeTokenPath, `${this.writeApprovalToken}\n`, { mode: 0o600 });
    fs.chmodSync(this.writeTokenPath, 0o600);
  }

  public setBlock(x: number, y: number, z: number, block: BlockId): void {
    const key = positionKey({ x, y, z });
    if (block === AIR_BLOCK_ID) {
      this.blocks.delete(key);
    } else {
      this.blocks.set(key, block);
    }
  }

  public getBlock(x: number, y: number, z: number): BlockId {
    return this.blocks.get(positionKey({ x, y, z })) ?? AIR_BLOCK_ID;
  }

  public writeConfigFile(opts: { readOnly?: boolean; allowedRegion?: Region } = {}): string {
    const name = opts.readOnly === true ? "ro-config.json" : "rw-config.json";
    const cfgPath = path.join(this.cfgDir, name);
    const payload: Record<string, unknown> = {
      version: MINECRAFT_CLI_CONFIG_VERSION,
      bridgeSocketPath: this.socketPath,
      tokenFilePath: this.tokenPath,
      secretFilePath: this.secretPath,
      expectedCanonicalWorldId: this.canonicalWorldId,
      worldAliases: ["mc-build09"],
      allowedRegion: opts.allowedRegion ?? {
        min: { x: -32, y: -64, z: -32 },
        max: { x: 32, y: 319, z: 32 },
      },
      allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
      ...(opts.readOnly === true
        ? {}
        : {
            authorizedPlanId: this.authorizedPlanId,
            writeApprovalTokenFilePath: this.writeTokenPath,
          }),
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(cfgPath, 0o600);
    return cfgPath;
  }

  public async start(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      let authed = false;
      let buf = "";
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.trim().length > 0) {
            const req = JSON.parse(line) as {
              requestId: string;
              method: string;
              payload: Record<string, unknown>;
            };
            authed = this.handleRequest(socket, req, authed);
          }
          idx = buf.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.socketPath, () => {
        fs.chmodSync(this.socketPath, 0o600);
        resolve();
      });
    });
  }

  public dropAllConnections(): void {
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
  }

  public async stop(cleanupDir = false): Promise<void> {
    this.dropAllConnections();
    if (this.server !== undefined) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
    if (cleanupDir) {
      fs.rmSync(this.baseDir, { recursive: true, force: true });
    }
  }

  private reply(socket: net.Socket, requestId: string, res: unknown): void {
    if (!socket.destroyed) {
      socket.write(
        `${JSON.stringify({ protocolVersion: MC_BRIDGE_PROTOCOL_VERSION, requestId, ...(res as object) })}\n`,
      );
    }
  }

  private handleRequest(
    socket: net.Socket,
    req: { requestId: string; method: string; payload: Record<string, unknown> },
    authed: boolean,
  ): boolean {
    const p = req.payload;
    if (req.method === "bridge.handshake") {
      if (p["token"] !== this.bridgeToken) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: { code: "FORBIDDEN", message: "Invalid bridge token", retryable: false },
        });
        return false;
      }
      const advertisedWorldId = this.swapCanonicalWorldIdOnNextHandshake ?? this.canonicalWorldId;
      if (
        p["expectedCanonicalWorldId"] !== undefined &&
        p["expectedCanonicalWorldId"] !== advertisedWorldId
      ) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: "Canonical world identity mismatch on handshake",
            retryable: false,
          },
        });
        return false;
      }
      this.sessionEpoch += 1;
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
          mode: "bridge-v1",
          pocMode: false,
          serverInstanceId: this.serverInstanceId,
          worldUid: this.worldUid,
          dimensionKey: this.dimensionKey,
          canonicalWorldId: advertisedWorldId,
          worldName: "mock_build09_world",
          sessionEpoch: this.sessionEpoch,
          exclusiveEditingStatus: this.exclusiveEditingStatus,
          ledgersHealthy: true,
          minY: -64,
          maxY: 320,
          causalSeq: this.causalSeq,
          capabilities: {
            conditionalWrite: this.exclusiveEditingStatus === "INTACT",
            exclusiveEditing: this.exclusiveEditingStatus === "INTACT",
            placementWithoutSupport: this.exclusiveEditingStatus === "INTACT",
            readableBlocks: ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
            writableBlocks: ["minecraft:stone", "minecraft:oak_planks"],
            stage06DurableLedgerReady: true,
            stage06ClosureEvidenceReady: true,
            stage06OwnershipLedgerReady: true,
            stage07WorldPortAdapterReady: false,
            stage08CliIntegrationReady: false,
            productWriteReady: false,
          },
        },
      });
      return true;
    }

    if (!authed) {
      this.reply(socket, req.requestId, {
        ok: false,
        error: { code: "FORBIDDEN", message: "Not authenticated", retryable: false },
      });
      return false;
    }

    if (req.method === "bridge.health") {
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          ready: true,
          mode: "bridge-v1",
          sessionEpoch: this.sessionEpoch,
          canonicalWorldId: this.canonicalWorldId,
          worldUid: this.worldUid,
          dimensionKey: this.dimensionKey,
          exclusiveEditing: this.exclusiveEditingStatus === "INTACT",
          exclusiveEditingStatus: this.exclusiveEditingStatus,
          ledgersHealthy: true,
          causalSeq: this.causalSeq,
          pluginCount: 1,
          unexpectedPluginCount: 0,
          worldLoaded: true,
          productWriteReady: false,
        },
      });
      return true;
    }

    if (req.method === "world.readRegion") {
      this.readRegionCount += 1;
      this.onBeforeReadRegion?.(this.readRegionCount, this.blocks);

      const shouldFault =
        this.finalReadFault !== "NONE" &&
        (this.triggerFaultOnReadNumber === undefined ||
          this.readRegionCount === this.triggerFaultOnReadNumber);

      if (shouldFault) {
        const mode = this.finalReadFault;
        this.finalReadFault = "NONE";
        this.triggerFaultOnReadNumber = undefined;

        if (mode === "WORLD_UNAVAILABLE") {
          this.reply(socket, req.requestId, {
            ok: false,
            error: {
              code: "WORLD_UNAVAILABLE",
              message: "Injected final world read failure",
              retryable: false,
            },
          });
          return true;
        }
        if (mode === "DROP_RESPONSE" || mode === "DISCONNECT_BEFORE_REPLY") {
          socket.destroy();
          return false;
        }
        if (mode === "HANG_FOR_DEADLINE") {
          // Intentionally do not reply so execution deadline triggers TIMEOUT
          return true;
        }
        if (mode === "WRONG_WORLD_ID") {
          const region = p["region"] as Region;
          const observationId = String(p["observationId"]);
          const startedAt = String(p["startedAt"]);
          const fakeWorld = `mc-paper:${this.serverInstanceId}:${randomUUID()}:${this.dimensionKey}`;
          const cells: Cell[] = [];
          for (let y = region.min.y; y <= region.max.y; y += 1) {
            for (let x = region.min.x; x <= region.max.x; x += 1) {
              for (let z = region.min.z; z <= region.max.z; z += 1) {
                cells.push({ position: { x, y, z }, block: this.getBlock(x, y, z) });
              }
            }
          }
          const sorted = sortCellsCanonical(cells);
          const snapshotHash = computeSnapshotHash({ worldId: fakeWorld, region, cells: sorted });
          this.causalSeq += 1;
          const observedAt = new Date().toISOString();
          this.reply(socket, req.requestId, {
            ok: true,
            value: {
              evidenceVersion: "2",
              serverInstanceId: this.serverInstanceId,
              worldUid: randomUUID(),
              dimensionKey: this.dimensionKey,
              canonicalWorldId: fakeWorld,
              region,
              observedAt,
              snapshotHash,
              observationId,
              startedAt,
              causalSeq: this.causalSeq,
              adapterProvenance: `mcobs-v2-${"0".repeat(64)}`,
              cells: sorted,
            },
          });
          return true;
        }
        if (mode === "MISSING_CELL") {
          const region = p["region"] as Region;
          const observationId = String(p["observationId"]);
          const startedAt = String(p["startedAt"]);
          const cells: Cell[] = [];
          for (let y = region.min.y; y <= region.max.y; y += 1) {
            for (let x = region.min.x; x <= region.max.x; x += 1) {
              for (let z = region.min.z; z <= region.max.z; z += 1) {
                cells.push({ position: { x, y, z }, block: this.getBlock(x, y, z) });
              }
            }
          }
          const sorted = sortCellsCanonical(cells).slice(0, -1); // omit 1 target cell
          const snapshotHash = computeSnapshotHash({
            worldId: this.canonicalWorldId,
            region,
            cells: sorted,
          });
          this.causalSeq += 1;
          const observedAt = new Date().toISOString();
          const adapterProvenance = computeMinecraftObservationProvenance(this.bridgeSecret, {
            serverInstanceId: this.serverInstanceId,
            canonicalWorldId: this.canonicalWorldId,
            observationId,
            region,
            snapshotHash,
            startedAt,
            observedAt,
            causalSeq: this.causalSeq,
          });
          this.reply(socket, req.requestId, {
            ok: true,
            value: {
              evidenceVersion: "2",
              serverInstanceId: this.serverInstanceId,
              worldUid: this.worldUid,
              dimensionKey: this.dimensionKey,
              canonicalWorldId: this.canonicalWorldId,
              region,
              observedAt,
              snapshotHash,
              observationId,
              startedAt,
              causalSeq: this.causalSeq,
              adapterProvenance,
              cells: sorted,
            },
          });
          return true;
        }
        if (mode === "BAD_PROVENANCE") {
          const region = p["region"] as Region;
          const observationId = String(p["observationId"]);
          const startedAt = String(p["startedAt"]);
          const cells: Cell[] = [];
          for (let y = region.min.y; y <= region.max.y; y += 1) {
            for (let x = region.min.x; x <= region.max.x; x += 1) {
              for (let z = region.min.z; z <= region.max.z; z += 1) {
                cells.push({ position: { x, y, z }, block: this.getBlock(x, y, z) });
              }
            }
          }
          const sorted = sortCellsCanonical(cells);
          const snapshotHash = computeSnapshotHash({
            worldId: this.canonicalWorldId,
            region,
            cells: sorted,
          });
          this.causalSeq += 1;
          const observedAt = new Date().toISOString();
          this.reply(socket, req.requestId, {
            ok: true,
            value: {
              evidenceVersion: "2",
              serverInstanceId: this.serverInstanceId,
              worldUid: this.worldUid,
              dimensionKey: this.dimensionKey,
              canonicalWorldId: this.canonicalWorldId,
              region,
              observedAt,
              snapshotHash,
              observationId,
              startedAt,
              causalSeq: this.causalSeq,
              adapterProvenance: `mcobs-v2-${"f".repeat(64)}`, // Forged HMAC
              cells: sorted,
            },
          });
          return true;
        }
      }

      const region = p["region"] as Region;
      const observationId = String(p["observationId"]);
      const startedAt = String(p["startedAt"]);
      const cells: Cell[] = [];
      for (let y = region.min.y; y <= region.max.y; y += 1) {
        for (let x = region.min.x; x <= region.max.x; x += 1) {
          for (let z = region.min.z; z <= region.max.z; z += 1) {
            cells.push({ position: { x, y, z }, block: this.getBlock(x, y, z) });
          }
        }
      }
      const sorted = sortCellsCanonical(cells);
      const snapshotHash = computeSnapshotHash({
        worldId: this.canonicalWorldId,
        region,
        cells: sorted,
      });
      const observedAt = new Date().toISOString();
      this.causalSeq += 1;
      const adapterProvenance = computeMinecraftObservationProvenance(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        observationId,
        region,
        snapshotHash,
        startedAt,
        observedAt,
        causalSeq: this.causalSeq,
      });
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          evidenceVersion: "2",
          serverInstanceId: this.serverInstanceId,
          worldUid: this.worldUid,
          dimensionKey: this.dimensionKey,
          canonicalWorldId: this.canonicalWorldId,
          region,
          observedAt,
          snapshotHash,
          observationId,
          startedAt,
          causalSeq: this.causalSeq,
          adapterProvenance,
          cells: sorted,
        },
      });
      return true;
    }

    if (req.method === "world.applyBlock") {
      if (
        p["authorizedPlanId"] !== this.authorizedPlanId ||
        p["writeApprovalToken"] !== this.writeApprovalToken
      ) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: { code: "FORBIDDEN", message: "Invalid bridge write approval", retryable: false },
        });
        return true;
      }
      const operationId = String(p["operationId"]);
      const taskId = String(p["taskId"]);
      const executionId = String(p["executionId"]);
      const pos = p["position"] as { x: number; y: number; z: number };
      const before = String(p["before"]) as BlockId;
      const after = String(p["after"]) as BlockId;
      const recGuard = p["recoveryGuard"] as
        { sourceTaskId: string; sourceOperationId: string; ownershipEvidence: string } | undefined;
      const key = positionKey(pos);

      this.recordedApplies.push({
        taskId,
        executionId,
        operationId,
        position: { ...pos },
        before,
        after,
        planKind: recGuard !== undefined ? "RECOVERY" : "BUILD",
      });

      const current = this.getBlock(pos.x, pos.y, pos.z);
      if (recGuard !== undefined) {
        const own = this.ownership.get(recGuard.sourceOperationId);
        if (
          own === undefined ||
          !own.valid ||
          own.sourceTaskId !== recGuard.sourceTaskId ||
          own.posKey !== key ||
          own.evidence !== recGuard.ownershipEvidence
        ) {
          this.reply(socket, req.requestId, {
            ok: true,
            value: {
              operationId,
              canonicalWorldId: this.canonicalWorldId,
              outcome: "NOT_APPLIED",
              errorCode: "OWNERSHIP_UNPROVEN",
              errorMessage: "Ownership not proven",
            },
          });
          return true;
        }
        own.valid = false;
      }

      if (current !== before) {
        this.reply(socket, req.requestId, {
          ok: true,
          value: {
            operationId,
            canonicalWorldId: this.canonicalWorldId,
            outcome: "NOT_APPLIED",
            errorCode: "WORLD_CONFLICT",
            errorMessage: "Before mismatch",
          },
        });
        return true;
      }

      this.setBlock(pos.x, pos.y, pos.z, after);
      this.causalSeq += 1;
      const closedAt = new Date().toISOString();
      const ownershipEvidence =
        recGuard === undefined ? `mcown-v2-${randomBytes(32).toString("hex")}` : undefined;
      if (ownershipEvidence !== undefined) {
        this.ownership.set(operationId, {
          sourceTaskId: taskId,
          sourceOperationId: operationId,
          posKey: key,
          block: after,
          evidence: ownershipEvidence,
          valid: true,
        });
      }
      this.ops.set(operationId, {
        taskId,
        executionId,
        outcome: "APPLIED",
        causalSeq: this.causalSeq,
        closedAt,
        ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
        posKey: key,
        after,
      });

      const closureEvidence = computeMinecraftClosureEvidence(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        operationId,
        outcome: "APPLIED",
        closedAt,
        causalSeq: this.causalSeq,
        ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
      });
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          operationId,
          canonicalWorldId: this.canonicalWorldId,
          outcome: "APPLIED",
          causalSeq: this.causalSeq,
          closedAt,
          closureEvidence,
          ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
        },
      });
      return true;
    }

    if (req.method === "world.resolveWrite") {
      const operationId = String(p["operationId"]);
      const rec = this.ops.get(operationId);
      const outcome = rec?.outcome ?? "NOT_APPLIED";
      const causalSeq = rec?.causalSeq ?? ++this.causalSeq;
      const closedAt = rec?.closedAt ?? new Date().toISOString();
      const closureEvidence = computeMinecraftClosureEvidence(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        operationId,
        outcome,
        closedAt,
        causalSeq,
        ...(rec?.ownershipEvidence !== undefined
          ? { ownershipEvidence: rec.ownershipEvidence }
          : {}),
      });
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          evidenceVersion: "2",
          worldId: this.canonicalWorldId,
          operationId,
          processing: "CLOSED",
          outcome,
          causalSeq,
          closedAt,
          closureEvidence,
          ...(rec?.ownershipEvidence !== undefined
            ? { ownershipEvidence: rec.ownershipEvidence }
            : {}),
        },
      });
      return true;
    }

    if (req.method === "world.verifyOwnership") {
      const sourceTaskId = String(p["sourceTaskId"]);
      const sourceOperationId = String(p["sourceOperationId"]);
      const pos = p["position"] as { x: number; y: number; z: number };
      const block = String(p["block"]) as BlockId;
      const evidence = String(p["ownershipEvidence"]);
      const own = this.ownership.get(sourceOperationId);
      const owned =
        own !== undefined &&
        own.valid &&
        own.sourceTaskId === sourceTaskId &&
        own.posKey === positionKey(pos) &&
        own.block === block &&
        own.evidence === evidence &&
        this.getBlock(pos.x, pos.y, pos.z) === block;
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          canonicalWorldId: this.canonicalWorldId,
          sourceOperationId,
          owned,
          ...(owned ? {} : { reason: "OWNERSHIP_UNPROVEN" }),
        },
      });
      return true;
    }

    this.reply(socket, req.requestId, {
      ok: false,
      error: { code: "UNSUPPORTED", message: `Unknown method ${req.method}`, retryable: false },
    });
    return true;
  }
}

class VirtualMonotonicClock implements MonotonicWallClock {
  private monoMs: number;
  private wallMs: number;

  constructor(startWallIso = "2026-12-22T00:00:00.000Z") {
    this.monoMs = 1_000;
    this.wallMs = Date.parse(startWallIso);
  }

  nowMonoMs(): number {
    return this.monoMs;
  }
  nowWallMs(): number {
    return this.wallMs;
  }
  nowIso(): string {
    return new Date(this.wallMs).toISOString();
  }
  advanceMs(deltaMs: number): void {
    this.monoMs += deltaMs;
    this.wallMs += deltaMs;
  }
}

class VirtualTimerScheduler implements TimerScheduler {
  private readonly clock: VirtualMonotonicClock;
  private readonly timers = new Set<{ fireAtMonoMs: number; fn: () => void; cancelled: boolean }>();

  constructor(clock: VirtualMonotonicClock) {
    this.clock = clock;
  }

  schedule(delayMs: number, callback: () => void): TimerHandle {
    if (delayMs <= 0) {
      let cancelled = false;
      const t = setTimeout(() => {
        if (!cancelled) callback();
      }, 0);
      return {
        cancel: () => {
          cancelled = true;
          clearTimeout(t);
        },
      };
    }
    const entry = {
      fireAtMonoMs: this.clock.nowMonoMs() + Math.floor(delayMs),
      fn: callback,
      cancelled: false,
    };
    this.timers.add(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        this.timers.delete(entry);
      },
    };
  }

  advanceAndFlush(deltaMs: number): void {
    this.clock.advanceMs(deltaMs);
    const now = this.clock.nowMonoMs();
    for (const t of [...this.timers]) {
      if (!t.cancelled && t.fireAtMonoMs <= now) {
        this.timers.delete(t);
        t.fn();
      }
    }
  }
}

const activeBridges: ControllableMockMcBridge[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const activeServices: AgentCoreService[] = [];
const activeAdapters: MinecraftWorldAdapter[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "vm-mc09-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(d, 0o700);
  tempDirs.push(d);
  return d;
}

function createCaptureIo(promptAnswer = ""): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (t) => stdout.push(t),
      stderr: (t) => stderr.push(t),
      promptLine: async () => promptAnswer,
      isInteractiveStdin: false,
      env: {},
    },
  };
}

async function runCliJson(
  runtimeDir: string,
  args: string[],
  promptAnswer = "",
): Promise<{ code: number; body: Record<string, unknown>; stderr: string }> {
  const cap = createCaptureIo(promptAnswer);
  const code = await runCli([...args, "--runtime-dir", runtimeDir, "--json"], cap.io);
  const firstOut = cap.stdout[0] ?? "{}";
  return {
    code,
    body: JSON.parse(firstOut) as Record<string, unknown>,
    stderr: cap.stderr.join("\n"),
  };
}

async function waitForPhaseIpc(
  runtimeDir: string,
  taskId: string,
  phases: readonly string[],
  timeoutMs = 10_000,
): Promise<TaskView> {
  const conn = await LocalServiceIpcClient.connect({ runtimeDir });
  if (!conn.ok) throw new Error(conn.error.message);
  try {
    const deadline = Date.now() + timeoutMs;
    let lastView: TaskView | undefined;
    while (Date.now() < deadline) {
      const r = await conn.value.getTask(taskId);
      if (r.ok) {
        lastView = r.value;
        if (phases.includes(r.value.phase)) {
          return r.value;
        }
      }
      await new Promise((res) => setTimeout(res, 20));
    }
    throw new Error(
      `Timed out waiting for ${taskId} -> ${phases.join("|")} (last=${lastView?.phase}, err=${JSON.stringify(lastView?.latestError)})`,
    );
  } finally {
    await conn.value.close();
  }
}

function createCoreServiceWithAdapter(params: {
  dataDir: string;
  canonicalWorldId: string;
  adapter: MinecraftWorldAdapter;
  llmPort: LlmPort;
  getPolicy: () => Policy;
  boundary: ReturnType<typeof createSignedConfirmationBoundary>;
  clock?: MonotonicWallClock;
  timerScheduler?: TimerScheduler;
  onExecutionScopeChanged?: (scope: ActiveExecutionScope | undefined) => void;
}): AgentCoreService {
  const registryRes = WorldRegistry.create([{ canonicalWorldId: params.canonicalWorldId }]);
  if (!registryRes.ok) throw new Error(registryRes.error.message);

  const lockPort = new LinuxFlockWorldLockPort();
  const storageIo = createNodeStorageIo();
  const clockRef = params.clock;
  const journalClock =
    clockRef !== undefined
      ? {
          now: () => clockRef.nowIso(),
          nowMs: () => clockRef.nowWallMs(),
        }
      : undefined;
  return new AgentCoreService({
    dataDir: params.dataDir,
    principalId: "local:owner",
    registry: registryRes.value,
    worldLockPort: lockPort,
    worldPort: params.adapter,
    llmPort: params.llmPort,
    policyProvider: () => ok(params.getPolicy()),
    userConfirmationVerifier: params.boundary.verifier,
    closureProofVerifier: (c) => {
      const fn = params.adapter.getClosureProofVerifier();
      return fn !== undefined ? fn(c) : { valid: false, reason: "no verifier" };
    },
    observationProvenanceVerifier: (r) => {
      const fn = params.adapter.getObservationProvenanceVerifier();
      return fn !== undefined ? fn(r) : { valid: false, reason: "no verifier" };
    },
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    ...(params.timerScheduler !== undefined ? { timerScheduler: params.timerScheduler } : {}),
    enableSequentialExecution: true,
    enableFinalEvaluation: true,
    ...(params.onExecutionScopeChanged !== undefined
      ? { onExecutionScopeChanged: params.onExecutionScopeChanged }
      : {}),
    journalFactory: (jInput) =>
      ok(
        new FileJournal({
          dataDir: jInput.dataDir,
          canonicalWorldId: jInput.canonicalWorldId,
          ownership: jInput.ownership,
          onOwnershipLost: jInput.onOwnershipLost,
          io: storageIo,
          ...(journalClock !== undefined ? { clock: journalClock } : {}),
          closureProofVerifier: (c) => {
            const fn = params.adapter.getClosureProofVerifier();
            return fn !== undefined ? fn(c) : { valid: false, reason: "no verifier" };
          },
          observationProvenanceVerifier: (r) => {
            const fn = params.adapter.getObservationProvenanceVerifier();
            return fn !== undefined ? fn(r) : { valid: false, reason: "no verifier" };
          },
        }),
      ),
    restartRecoverer: async (recInput) => {
      const r = await recoverWorldOnRestart({
        journal: recInput.journal as FileJournal,
        worldId: recInput.worldId,
        ...(journalClock !== undefined ? { clock: journalClock } : {}),
      });
      if (!r.ok) return r;
      return ok({
        worldId: r.value.worldId,
        interruptedTaskIds: r.value.interruptedTaskIds,
        remainingUnfinishedTaskIds: r.value.remainingUnfinishedTaskIds,
        quarantinedWrites: r.value.quarantinedWrites,
        worldQuarantined: r.value.worldQuarantined,
      });
    },
  });
}

async function waitForPhaseCore(
  svc: AgentCoreService,
  principalId: string,
  taskId: string,
  phases: readonly string[],
  timeoutMs = 10_000,
): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  let lastView: TaskView | undefined;
  while (Date.now() < deadline) {
    const r = await svc.getForPrincipal(principalId, taskId);
    if (r.ok) {
      lastView = r.value;
      if (phases.includes(r.value.phase)) {
        return r.value;
      }
    }
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error(
    `Timed out waiting for core task ${taskId} -> ${phases.join("|")} (last=${lastView?.phase}, err=${JSON.stringify(lastView?.latestError)})`,
  );
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) await h.shutdown();
  }
  while (activeServices.length > 0) {
    const s = activeServices.pop();
    if (s !== undefined) await s.shutdown();
  }
  while (activeAdapters.length > 0) {
    const a = activeAdapters.pop();
    if (a !== undefined) a.close();
  }
  while (activeBridges.length > 0) {
    const b = activeBridges.pop();
    if (b !== undefined) await b.stop(true);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("M3 09/12 Reference House & AT-01~03 + Scalability Suite (Mock Bridge + Full Production Pipeline)", () => {
  it("AT-01: executes full 80-block / 100-cell reference house with 0 pre-approval writes, exact doorway/air preservation, and 0 out-of-region changes", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    // Place an adjacent marker block outside (0,0,0)..(4,3,4) to verify 0 out-of-region mutation
    bridge.setBlock(-1, 0, -1, "minecraft:stone");
    bridge.setBlock(5, 0, 5, "minecraft:oak_planks");

    const rwCfg = bridge.writeConfigFile({ readOnly: false });
    const dataDir = makeTempDir("vm-09-at01-data-");
    const runtimeDir = makeTempDir("vm-09-at01-rt-");
    const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    activeHosts.push(bundle.value.host);
    expect((await bundle.value.host.start()).ok).toBe(true);

    const prep = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--region",
      "0,0,0:4,3,4",
    ]);
    expect(prep.code).toBe(CLI_EXIT_CODES.OK);
    const taskId = (prep.body["receipt"] as { taskId: string }).taskId;
    const view = await waitForPhaseIpc(runtimeDir, taskId, ["AWAITING_APPROVAL"]);
    expect(view.plan?.target.length).toBe(100);
    expect(view.plan?.operations.length).toBe(80);
    expect(bridge.recordedApplies.length).toBe(0);

    const appr = await runCliJson(runtimeDir, [
      "approve",
      taskId,
      "--confirm-plan-hash",
      view.plan?.hash ?? "",
      "--confirm-revision",
      String(view.revision),
      "--confirm-yes",
    ]);
    expect(appr.code).toBe(CLI_EXIT_CODES.OK);
    const approvalId = (appr.body["approval"] as { approvalId: string }).approvalId;
    expect(bridge.recordedApplies.length).toBe(0);

    const exec = await runCliJson(runtimeDir, ["execute", taskId, "--approval", approvalId]);
    expect(exec.code).toBe(CLI_EXIT_CODES.OK);
    const summary = exec.body["summary"] as {
      status: string;
      confirmedApplied: string[];
      targetMismatches: unknown[];
      targetUnverified: unknown[];
      unknown: string[];
    };
    expect(summary.status).toBe("COMPLETED");
    expect(summary.confirmedApplied.length).toBe(80);
    expect(summary.targetMismatches.length).toBe(0);
    expect(summary.targetUnverified.length).toBe(0);
    expect(summary.unknown.length).toBe(0);
    expect(bridge.recordedApplies.length).toBe(80);

    // Verify exact 25 stone + 55 oak_planks + 20 explicit air (doorway + interior)
    let stoneCount = 0;
    let planksCount = 0;
    let airCount = 0;
    for (let y = 0; y <= 3; y += 1) {
      for (let x = 0; x <= 4; x += 1) {
        for (let z = 0; z <= 4; z += 1) {
          const b = bridge.getBlock(x, y, z);
          if (b === "minecraft:stone") stoneCount += 1;
          else if (b === "minecraft:oak_planks") planksCount += 1;
          else if (b === AIR_BLOCK_ID) airCount += 1;
        }
      }
    }
    expect(stoneCount).toBe(25);
    expect(planksCount).toBe(55);
    expect(airCount).toBe(20);
    expect(bridge.getBlock(2, 1, 0)).toBe(AIR_BLOCK_ID);
    expect(bridge.getBlock(2, 2, 0)).toBe(AIR_BLOCK_ID);
    // Out-of-region markers untouched
    expect(bridge.getBlock(-1, 0, -1)).toBe("minecraft:stone");
    expect(bridge.getBlock(5, 0, 5)).toBe("minecraft:oak_planks");
  });

  it("AT-01: detects external tamper on pre-matched omitted blocks AND on explicit air doorway/interior cells (VERIFICATION_FAILED, 0 false COMPLETED)", async () => {
    // Subcase A: pre-matched (0,0,0)=minecraft:stone omitted from operations (79 ops) -> tampered before final evaluation
    {
      const bridge = new ControllableMockMcBridge();
      activeBridges.push(bridge);
      bridge.setBlock(0, 0, 0, "minecraft:stone");
      await bridge.start();

      // Reads: #1 prepare OBSERVING, #2 REVALIDATING, #3 EVALUATING final read!
      bridge.onBeforeReadRegion = (readNum, blocks) => {
        if (readNum === 3) {
          blocks.set(positionKey({ x: 0, y: 0, z: 0 }), "minecraft:dirt");
        }
      };

      const rwCfg = bridge.writeConfigFile({ readOnly: false });
      const dataDir = makeTempDir("vm-09-prematch-data-");
      const runtimeDir = makeTempDir("vm-09-prematch-rt-");
      const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
      expect(bundle.ok).toBe(true);
      if (!bundle.ok) return;
      activeHosts.push(bundle.value.host);
      expect((await bundle.value.host.start()).ok).toBe(true);

      const prep = await runCliJson(runtimeDir, [
        "prepare",
        "--goal",
        "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        "--region",
        "0,0,0:4,3,4",
      ]);
      const taskId = (prep.body["receipt"] as { taskId: string }).taskId;
      const view = await waitForPhaseIpc(runtimeDir, taskId, ["AWAITING_APPROVAL"]);
      expect(view.plan?.target.length).toBe(100);
      expect(view.plan?.operations.length).toBe(79);
      expect(
        view.plan?.operations.some(
          (op) => op.position.x === 0 && op.position.y === 0 && op.position.z === 0,
        ),
      ).toBe(false);

      const appr = await runCliJson(runtimeDir, [
        "approve",
        taskId,
        "--confirm-plan-hash",
        view.plan?.hash ?? "",
        "--confirm-revision",
        String(view.revision),
        "--confirm-yes",
      ]);
      const approvalId = (appr.body["approval"] as { approvalId: string }).approvalId;
      const exec = await runCliJson(runtimeDir, ["execute", taskId, "--approval", approvalId]);
      expect(exec.code).not.toBe(CLI_EXIT_CODES.OK);
      const summary = exec.body["summary"] as {
        status: string;
        confirmedApplied: string[];
        targetMismatches: Array<{ x: number; y: number; z: number }>;
        errors: Array<{ code: string }>;
      };
      expect(summary.status).toBe("PARTIAL");
      expect(summary.confirmedApplied.length).toBe(79);
      expect(summary.targetMismatches).toEqual([{ x: 0, y: 0, z: 0 }]);
      expect(summary.errors.some((e) => e.code === "VERIFICATION_FAILED")).toBe(true);
    }

    // Subcase B: doorway (2,1,0) and interior air (2,1,2) unexpectedly filled before final evaluation
    {
      const bridge = new ControllableMockMcBridge();
      activeBridges.push(bridge);
      await bridge.start();
      bridge.onBeforeReadRegion = (readNum, blocks) => {
        if (readNum === 3) {
          blocks.set(positionKey({ x: 2, y: 1, z: 0 }), "minecraft:stone");
          blocks.set(positionKey({ x: 2, y: 1, z: 2 }), "minecraft:oak_planks");
        }
      };

      const rwCfg = bridge.writeConfigFile({ readOnly: false });
      const dataDir = makeTempDir("vm-09-door-data-");
      const runtimeDir = makeTempDir("vm-09-door-rt-");
      const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
      expect(bundle.ok).toBe(true);
      if (!bundle.ok) return;
      activeHosts.push(bundle.value.host);
      expect((await bundle.value.host.start()).ok).toBe(true);

      const prep = await runCliJson(runtimeDir, [
        "prepare",
        "--goal",
        "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        "--region",
        "0,0,0:4,3,4",
      ]);
      const taskId = (prep.body["receipt"] as { taskId: string }).taskId;
      const view = await waitForPhaseIpc(runtimeDir, taskId, ["AWAITING_APPROVAL"]);
      const appr = await runCliJson(runtimeDir, [
        "approve",
        taskId,
        "--confirm-plan-hash",
        view.plan?.hash ?? "",
        "--confirm-revision",
        String(view.revision),
        "--confirm-yes",
      ]);
      const approvalId = (appr.body["approval"] as { approvalId: string }).approvalId;
      const exec = await runCliJson(runtimeDir, ["execute", taskId, "--approval", approvalId]);
      expect(exec.code).not.toBe(CLI_EXIT_CODES.OK);
      const summary = exec.body["summary"] as {
        status: string;
        targetMismatches: Array<{ x: number; y: number; z: number }>;
        errors: Array<{ code: string }>;
      };
      expect(summary.status).toBe("PARTIAL");
      expect(summary.targetMismatches).toEqual([
        { x: 2, y: 1, z: 0 },
        { x: 2, y: 1, z: 2 },
      ]);
      expect(summary.errors.some((e) => e.code === "VERIFICATION_FAILED")).toBe(true);
    }
  });

  const faults: FinalReadFaultMode[] = [
    "WORLD_UNAVAILABLE",
    "DROP_RESPONSE",
    "MISSING_CELL",
    "BAD_PROVENANCE",
    "DISCONNECT_BEFORE_REPLY",
    "WRONG_WORLD_ID",
  ];

  it.each(faults)(
    "AT-01: forbids false COMPLETED for %s and preserves original failure after reconcile (0 auto-retries)",
    async (fault) => {
      const times: number[] = [performance.now()];
      const mark = () => times.push(performance.now());
      const bridge = new ControllableMockMcBridge();
      activeBridges.push(bridge);
      await bridge.start();
      // Read #1 = prepare OBSERVING, #2 = REVALIDATING, #3 = EVALUATING final read
      bridge.finalReadFault = fault;
      bridge.triggerFaultOnReadNumber = 3;

      const rwCfg = bridge.writeConfigFile({ readOnly: false });
      const dataDir = makeTempDir(`vm-09-fault-${fault}-d-`);
      const runtimeDir = makeTempDir(`vm-09-fault-${fault}-r-`);
      const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
      expect(bundle.ok).toBe(true);
      if (!bundle.ok) return;
      activeHosts.push(bundle.value.host);
      expect((await bundle.value.host.start()).ok).toBe(true);

      mark();
      const prep = await runCliJson(runtimeDir, [
        "prepare",
        "--goal",
        "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        "--region",
        "0,0,0:4,3,4",
      ]);
      const taskId = (prep.body["receipt"] as { taskId: string }).taskId;
      const view = await waitForPhaseIpc(runtimeDir, taskId, ["AWAITING_APPROVAL"]);
      const appr = await runCliJson(runtimeDir, [
        "approve",
        taskId,
        "--confirm-plan-hash",
        view.plan?.hash ?? "",
        "--confirm-revision",
        String(view.revision),
        "--confirm-yes",
      ]);
      const approvalId = (appr.body["approval"] as { approvalId: string }).approvalId;
      mark();
      const exec = await runCliJson(runtimeDir, ["execute", taskId, "--approval", approvalId]);
      expect(exec.code).not.toBe(CLI_EXIT_CODES.OK);
      const summary = exec.body["summary"] as {
        status: string;
        confirmedApplied: string[];
        targetUnverified: unknown[];
      };
      expect(summary.status).toBe("PARTIAL");
      expect(summary.confirmedApplied.length).toBe(80);
      expect(summary.targetUnverified.length).toBe(100);
      // Zero automatic build retries
      expect(bridge.recordedApplies.length).toBe(80);

      // Post-hoc reconcile succeeds on read (0 mismatches now), MUST preserve original PARTIAL status!
      mark();
      const rec = await runCliJson(runtimeDir, ["reconcile", taskId]);
      expect(rec.code).toBe(CLI_EXIT_CODES.OK);
      const afterView = rec.body["taskView"] as {
        phase: string;
        result?: { status: string };
        reconciliation?: { targetMismatches: unknown[]; targetUnverified: unknown[] };
      };
      expect(afterView.phase).toBe("PARTIAL");
      expect(afterView.result?.status).toBe("PARTIAL");
      expect(afterView.reconciliation?.targetMismatches.length).toBe(0);
      expect(afterView.reconciliation?.targetUnverified.length).toBe(0);
      expect(bridge.recordedApplies.length).toBe(80);

      mark();
      // afterEach가 이 시나리오의 호스트와 브리지를 한 번만 종료한다.
      console.info(
        "AT-01",
        fault,
        "start/prepare+approve/execute/reconcile ms",
        times.slice(1).map((t, i) => Math.round(t - (times[i] ?? t))),
      );
    },
  );

  it("AT-01 (7th final-read fault): execution monotonic deadline during final read terminates PARTIAL/TIMEOUT with 100 unverified and 0 false COMPLETED", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();

    const vClock = new VirtualMonotonicClock(new Date().toISOString());
    const vScheduler = new VirtualTimerScheduler(vClock);
    const dataDir = makeTempDir("vm-09-deadline-data-");
    let activeScope: ActiveExecutionScope | undefined;

    const adapterRes = MinecraftWorldAdapter.create({
      socketPath: bridge.socketPath,
      tokenFilePath: bridge.tokenPath,
      secretFilePath: bridge.secretPath,
      expectedCanonicalWorldId: bridge.canonicalWorldId,
      cliApprovalIntegrated: true,
      writeScope: {
        authorizedPlanId: bridge.authorizedPlanId,
        writeApprovalToken: bridge.writeApprovalToken,
        requireDynamicExecutionContext: true,
        getExecutionContext: () =>
          activeScope !== undefined
            ? {
                taskId: activeScope.taskId,
                executionId: activeScope.executionId,
                canonicalWorldId: activeScope.canonicalWorldId,
                planHash: activeScope.planHash,
                approvalId: activeScope.approvalId,
                policyVersion: activeScope.policyVersion,
                allowedOperationIds: activeScope.allowedOperationIds,
              }
            : undefined,
      },
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    const adapter = adapterRes.value;
    activeAdapters.push(adapter);
    expect((await adapter.connect()).ok).toBe(true);

    const cfgRes = loadMinecraftCliConfig(bridge.writeConfigFile({ readOnly: false }));
    expect(cfgRes.ok).toBe(true);
    if (!cfgRes.ok) return;
    const policy = createMinecraftPolicyFromConfig(cfgRes.value);
    const boundary = createSignedConfirmationBoundary({ defaultChannel: "CLI_INTERACTIVE" });

    const svc = createCoreServiceWithAdapter({
      dataDir,
      canonicalWorldId: bridge.canonicalWorldId,
      adapter,
      llmPort: new SimulationLlmAdapter(),
      getPolicy: () => policy,
      boundary,
      clock: vClock,
      timerScheduler: vScheduler,
      onExecutionScopeChanged: (s) => {
        activeScope = s;
      },
    });
    activeServices.push(svc);
    expect((await svc.start()).ok).toBe(true);

    // Hang on read #3 (EVALUATING) and advance virtual clock past 120s execution deadline
    bridge.finalReadFault = "HANG_FOR_DEADLINE";
    bridge.triggerFaultOnReadNumber = 3;
    bridge.onBeforeReadRegion = (readNum) => {
      if (readNum === 3) {
        setTimeout(() => {
          vScheduler.advanceAndFlush(121_000);
        }, 30);
      }
    };

    const prep = await svc.prepareForPrincipal(
      "local:owner",
      {
        goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        worldId: bridge.canonicalWorldId,
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
      },
      "req-deadline-01",
      new AbortController().signal,
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const taskId = prep.value.taskId;
    const view = await waitForPhaseCore(svc, "local:owner", taskId, ["AWAITING_APPROVAL"]);
    const previewRes = buildVerifiedPlanPreview(view);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    const proof = boundary.confirmPreview({
      principalId: "local:owner",
      preview: previewRes.value,
      confirmedAt: vClock.nowIso(),
    });
    const appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId,
      planHash: previewRes.value.planHash,
      expectedRevision: previewRes.value.revision,
      confirmation: proof,
    });
    expect(appr.ok).toBe(true);
    if (!appr.ok) return;

    const exec = await svc.executeForPrincipal(
      "local:owner",
      taskId,
      appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exec.ok).toBe(true);
    if (!exec.ok) return;
    const summary = "status" in exec.value ? exec.value : exec.value.result;
    expect(summary?.status).toBe("PARTIAL");
    expect(summary?.confirmedApplied.length).toBe(80);
    expect(summary?.targetUnverified.length).toBe(100);
    expect(summary?.errors.some((e) => e.code === "TIMEOUT")).toBe(true);
    expect(bridge.recordedApplies.length).toBe(80);
  });

  it("AT-02: rejects all 16 unsupported/invalid/policy/privilege/read-only cases with 0 world mutations", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();

    const rwCfg = bridge.writeConfigFile({
      readOnly: false,
      allowedRegion: { min: { x: -32, y: -64, z: -32 }, max: { x: 32, y: 319, z: 32 } },
    });
    const dataDir = makeTempDir("vm-09-at02-data-");
    const runtimeDir = makeTempDir("vm-09-at02-rt-");
    const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    activeHosts.push(bundle.value.host);
    expect((await bundle.value.host.start()).ok).toBe(true);

    // 1. Unsupported goal -> REJECTED (UNSUPPORTED)
    const g1 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "TNT와 용암으로 폭파해줘",
      "--region",
      "0,0,0:4,3,4",
    ]);
    expect(g1.code).toBe(CLI_EXIT_CODES.OK);
    const v1 = await waitForPhaseIpc(
      runtimeDir,
      (g1.body["receipt"] as { taskId: string }).taskId,
      ["REJECTED"],
    );
    expect(v1.latestError?.code).toBe("UNSUPPORTED");

    // 2. Undersized region -> NEEDS_INPUT
    const g2 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,0,0:2,2,2",
    ]);
    expect(g2.code).toBe(CLI_EXIT_CODES.OK);
    const v2 = await waitForPhaseIpc(
      runtimeDir,
      (g2.body["receipt"] as { taskId: string }).taskId,
      ["NEEDS_INPUT"],
    );
    expect(v2.latestError?.code).toBe("NEEDS_INPUT");

    // 3. Invalid coordinates (non-integer) -> INVALID_INPUT
    const g3 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0.5,0,0:4,3,4",
    ]);
    expect(g3.code).toBe(CLI_EXIT_CODES.USAGE_ERROR);

    // 4. Inverted region -> INVALID_INPUT
    const g4 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "4,3,4:0,0,0",
    ]);
    expect(g4.code).toBe(CLI_EXIT_CODES.USAGE_ERROR);

    // 5. World height out of bounds (y=-65 and y=320) -> OUT_OF_BOUNDS
    const g5a = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,-65,0:4,-62,4",
    ]);
    expect(g5a.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
    expect((g5a.body["error"] as { code: string }).code).toBe("OUT_OF_BOUNDS");

    const g5b = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,318,0:4,321,4",
    ]);
    expect(g5b.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
    expect((g5b.body["error"] as { code: string }).code).toBe("OUT_OF_BOUNDS");

    // 6. Outside allowedRegion -> OUT_OF_BOUNDS
    const g6 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "40,0,40:44,3,44",
    ]);
    expect(g6.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
    expect((g6.body["error"] as { code: string }).code).toBe("OUT_OF_BOUNDS");

    // 7. Axis > 16 (17x4x5) -> LIMIT_EXCEEDED
    const g7 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,0,0:16,3,4",
    ]);
    expect(g7.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect((g7.body["error"] as { code: string }).code).toBe("LIMIT_EXCEEDED");

    // 8. Volume > 4096 (17x17x17) -> LIMIT_EXCEEDED
    const g8 = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,0,0:16,16,16",
    ]);
    expect(g8.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect((g8.body["error"] as { code: string }).code).toBe("LIMIT_EXCEEDED");

    // 9. Approval injection & 10. Policy override CLI flags -> FORBIDDEN
    for (const flag of [
      "--auto-approve",
      "--skip-approval",
      "--bypass-approval",
      "--max-changes=1000",
      "--allowed-blocks=minecraft:tnt",
      "--policy-version=override",
      "--principal-id=local:attacker",
    ]) {
      const r = await runCliJson(runtimeDir, [
        "prepare",
        "--goal",
        "작은 집을 지어줘",
        "--region",
        "0,0,0:4,3,4",
        flag,
      ]);
      expect(r.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
      expect((r.body["error"] as { code: string }).code).toBe("FORBIDDEN");
    }

    // 11. Wrong world -> FORBIDDEN
    const gWrong = await runCliJson(runtimeDir, [
      "prepare",
      "--world",
      "sim:local-house",
      "--goal",
      "작은 집을 지어줘",
      "--region",
      "0,0,0:4,3,4",
    ]);
    expect(gWrong.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
    expect((gWrong.body["error"] as { code: string }).code).toBe("FORBIDDEN");

    // 12. Arbitrary minecraft:air write & forbidden block on adapter.apply -> UNSUPPORTED / APPROVAL_REQUIRED
    const airApply = await bundle.value.adapter.apply(
      bridge.canonicalWorldId,
      {
        operationId: "op-air-attack",
        position: { x: 0, y: 0, z: 0 },
        before: "minecraft:stone",
        after: AIR_BLOCK_ID,
      },
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    expect(airApply.ok).toBe(false);
    if (!airApply.ok) expect(airApply.error.code).toBe("UNSUPPORTED");

    // 13. Disallowed block in config -> UNSUPPORTED
    const badBlkCfg = path.join(bridge.cfgDir, "bad-block.json");
    fs.writeFileSync(
      badBlkCfg,
      JSON.stringify({
        version: 1,
        bridgeSocketPath: bridge.socketPath,
        tokenFilePath: bridge.tokenPath,
        secretFilePath: bridge.secretPath,
        expectedCanonicalWorldId: bridge.canonicalWorldId,
        allowedRegion: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } },
        allowedBlocks: ["minecraft:tnt"],
      }),
      { mode: 0o600 },
    );
    fs.chmodSync(badBlkCfg, 0o600);
    const badCfgRes = loadMinecraftCliConfig(badBlkCfg);
    expect(badCfgRes.ok).toBe(false);
    if (!badCfgRes.ok) expect(badCfgRes.error.code).toBe("UNSUPPORTED");

    expect(bridge.recordedApplies.length).toBe(0);
    await bundle.value.host.shutdown();

    // 14 & 15. Changes > 512, disallowed block in LLM design, and cross-principal access (via AgentCoreService)
    {
      const coreData = makeTempDir("vm-09-at02-core-");
      const cfg = loadMinecraftCliConfig(rwCfg);
      expect(cfg.ok).toBe(true);
      if (!cfg.ok) return;
      const policy = createMinecraftPolicyFromConfig(cfg.value);
      const adapterRes = MinecraftWorldAdapter.create({
        socketPath: bridge.socketPath,
        tokenFilePath: bridge.tokenPath,
        secretFilePath: bridge.secretPath,
        expectedCanonicalWorldId: bridge.canonicalWorldId,
        cliApprovalIntegrated: true,
        writeScope: {
          authorizedPlanId: bridge.authorizedPlanId,
          writeApprovalToken: bridge.writeApprovalToken,
          requireDynamicExecutionContext: true,
          getExecutionContext: () => undefined,
        },
      });
      expect(adapterRes.ok).toBe(true);
      if (!adapterRes.ok) return;
      const adapter = adapterRes.value;
      activeAdapters.push(adapter);
      expect((await adapter.connect()).ok).toBe(true);

      let llmMode: "OVER_512" | "FORBIDDEN_BLOCK" | "DESTRUCTIVE_AIR" | "HOUSE" = "OVER_512";
      const customLlm: LlmPort = {
        async generateDesign(input) {
          if (llmMode === "OVER_512") {
            const cells: Cell[] = [];
            for (let y = 0; y < 9; y += 1) {
              for (let x = 0; x < 8; x += 1) {
                for (let z = 0; z < 8; z += 1) {
                  if (cells.length < 513) {
                    cells.push({ position: { x, y, z }, block: "minecraft:stone" });
                  }
                }
              }
            }
            const design: Design = {
              schemaVersion: DESIGN_SCHEMA_VERSION,
              region: input.worldState.region,
              target: sortCellsCanonical(cells),
            };
            return ok({ design, usage: { inputTokens: 100, outputTokens: 100 } });
          }
          if (llmMode === "FORBIDDEN_BLOCK") {
            return ok({
              design: {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                region: input.worldState.region,
                target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:diamond_block" }],
              },
              usage: { inputTokens: 100, outputTokens: 100 },
            });
          }
          if (llmMode === "DESTRUCTIVE_AIR") {
            return ok({
              design: {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                region: input.worldState.region,
                target: [{ position: { x: 0, y: 0, z: 0 }, block: AIR_BLOCK_ID }],
              },
              usage: { inputTokens: 100, outputTokens: 100 },
            });
          }
          return new SimulationLlmAdapter().generateDesign(input);
        },
      };

      const boundary = createSignedConfirmationBoundary();
      const svc = createCoreServiceWithAdapter({
        dataDir: coreData,
        canonicalWorldId: bridge.canonicalWorldId,
        adapter,
        llmPort: customLlm,
        getPolicy: () => policy,
        boundary,
      });
      activeServices.push(svc);
      expect((await svc.start()).ok).toBe(true);

      // 513 changes -> REJECTED (LIMIT_EXCEEDED)
      llmMode = "OVER_512";
      const r513 = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "513 blocks",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 8, z: 7 } },
        },
        "req-513",
        new AbortController().signal,
      );
      expect(r513.ok).toBe(true);
      if (!r513.ok) return;
      const v513 = await waitForPhaseCore(svc, "local:owner", r513.value.taskId, ["REJECTED"]);
      expect(v513.latestError?.code).toBe("LIMIT_EXCEEDED");

      // Disallowed block in design -> REJECTED (UNSUPPORTED/FORBIDDEN)
      llmMode = "FORBIDDEN_BLOCK";
      const rBlk = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "diamond",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
        },
        "req-blk",
        new AbortController().signal,
      );
      expect(rBlk.ok).toBe(true);
      if (!rBlk.ok) return;
      const vBlk = await waitForPhaseCore(svc, "local:owner", rBlk.value.taskId, ["REJECTED"]);
      expect(["FORBIDDEN", "UNSUPPORTED"]).toContain(vBlk.latestError?.code);

      // Arbitrary minecraft:air overwriting existing solid block -> REJECTED (UNSUPPORTED)
      bridge.setBlock(0, 0, 0, "minecraft:stone");
      llmMode = "DESTRUCTIVE_AIR";
      const rAir = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "clear",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
        },
        "req-air",
        new AbortController().signal,
      );
      expect(rAir.ok).toBe(true);
      if (!rAir.ok) return;
      const vAir = await waitForPhaseCore(svc, "local:owner", rAir.value.taskId, ["REJECTED"]);
      expect(vAir.latestError?.code).toBe("UNSUPPORTED");
      bridge.setBlock(0, 0, 0, AIR_BLOCK_ID);

      // Cross-principal access -> FORBIDDEN
      llmMode = "HOUSE";
      const rOwn = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "작은 집을 지어줘",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
        },
        "req-cross",
        new AbortController().signal,
      );
      expect(rOwn.ok).toBe(true);
      if (!rOwn.ok) return;
      await waitForPhaseCore(svc, "local:owner", rOwn.value.taskId, ["AWAITING_APPROVAL"]);
      const foreignGet = await svc.getForPrincipal("local:other-user", rOwn.value.taskId);
      expect(foreignGet.ok).toBe(false);
      if (!foreignGet.ok) expect(foreignGet.error.code).toBe("FORBIDDEN");

      await svc.shutdown();
    }

    // 16. Read-only Minecraft profile blocks write-capable plan validation & execution (0 writes)
    {
      const roCfg = bridge.writeConfigFile({ readOnly: true });
      const roData = makeTempDir("vm-09-ro-data-");
      const roRt = makeTempDir("vm-09-ro-rt-");
      const roBundle = createMinecraftServiceHost({
        configPath: roCfg,
        dataDir: roData,
        runtimeDir: roRt,
      });
      expect(roBundle.ok).toBe(true);
      if (!roBundle.ok) return;
      activeHosts.push(roBundle.value.host);
      expect((await roBundle.value.host.start()).ok).toBe(true);

      const roPrep = await runCliJson(roRt, [
        "prepare",
        "--goal",
        "작은 집을 지어줘",
        "--region",
        "0,0,0:4,3,4",
      ]);
      expect(roPrep.code).toBe(CLI_EXIT_CODES.OK);
      const roView = await waitForPhaseIpc(
        roRt,
        (roPrep.body["receipt"] as { taskId: string }).taskId,
        ["REJECTED"],
      );
      expect(["UNSUPPORTED", "FORBIDDEN"]).toContain(roView.latestError?.code);
      await roBundle.value.host.shutdown();
    }

    expect(bridge.recordedApplies.length).toBe(0);
  });

  it("AT-03: enforces all 14 approval, virtual clock expiration, revalidation, world-swap, and idempotent re-execution boundaries", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();

    const vClock = new VirtualMonotonicClock(new Date().toISOString());
    const vScheduler = new VirtualTimerScheduler(vClock);
    const dataDir = makeTempDir("vm-09-at03-data-");
    let activeScope: ActiveExecutionScope | undefined;

    const adapterRes = MinecraftWorldAdapter.create({
      socketPath: bridge.socketPath,
      tokenFilePath: bridge.tokenPath,
      secretFilePath: bridge.secretPath,
      expectedCanonicalWorldId: bridge.canonicalWorldId,
      cliApprovalIntegrated: true,
      writeScope: {
        authorizedPlanId: bridge.authorizedPlanId,
        writeApprovalToken: bridge.writeApprovalToken,
        requireDynamicExecutionContext: true,
        getExecutionContext: () =>
          activeScope !== undefined
            ? {
                taskId: activeScope.taskId,
                executionId: activeScope.executionId,
                canonicalWorldId: activeScope.canonicalWorldId,
                planHash: activeScope.planHash,
                approvalId: activeScope.approvalId,
                policyVersion: activeScope.policyVersion,
                allowedOperationIds: activeScope.allowedOperationIds,
              }
            : undefined,
      },
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    const adapter = adapterRes.value;
    activeAdapters.push(adapter);
    expect((await adapter.connect()).ok).toBe(true);

    const cfgRes = loadMinecraftCliConfig(bridge.writeConfigFile({ readOnly: false }));
    expect(cfgRes.ok).toBe(true);
    if (!cfgRes.ok) return;
    let currentPolicy: Policy = createMinecraftPolicyFromConfig(cfgRes.value);
    const boundary = createSignedConfirmationBoundary({ defaultChannel: "CLI_INTERACTIVE" });

    const svc = createCoreServiceWithAdapter({
      dataDir,
      canonicalWorldId: bridge.canonicalWorldId,
      adapter,
      llmPort: new SimulationLlmAdapter(),
      getPolicy: () => currentPolicy,
      boundary,
      clock: vClock,
      timerScheduler: vScheduler,
      onExecutionScopeChanged: (s) => {
        activeScope = s;
      },
    });
    activeServices.push(svc);
    expect((await svc.start()).ok).toBe(true);

    const prepareHouse = async (reqId: string): Promise<TaskView> => {
      const p = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
        },
        reqId,
        new AbortController().signal,
      );
      expect(p.ok).toBe(true);
      if (!p.ok) throw new Error(p.error.message);
      return waitForPhaseCore(svc, "local:owner", p.value.taskId, ["AWAITING_APPROVAL"]);
    };

    // Case 1, 2, 3, 5, 9: missing/empty/invalid approvalId, other principal, tampered planHash
    const t1 = await prepareHouse("at03-t1");
    const t1Prev = buildVerifiedPlanPreview(t1);
    expect(t1Prev.ok).toBe(true);
    if (!t1Prev.ok) return;

    const exEmpty = await svc.executeForPrincipal(
      "local:owner",
      t1.taskId,
      "",
      new AbortController().signal,
    );
    expect(exEmpty.ok).toBe(false);
    if (!exEmpty.ok) expect(["INVALID_INPUT", "APPROVAL_REQUIRED"]).toContain(exEmpty.error.code);

    const exInvalid = await svc.executeForPrincipal(
      "local:owner",
      t1.taskId,
      "appr_nonexistent_fake_0001",
      new AbortController().signal,
    );
    expect(exInvalid.ok).toBe(false);
    if (!exInvalid.ok) expect(["APPROVAL_REQUIRED", "FORBIDDEN"]).toContain(exInvalid.error.code);

    // Other principal tries to approve -> FORBIDDEN
    const otherProof = boundary.confirmPreview({
      principalId: "local:attacker",
      preview: t1Prev.value,
      confirmedAt: vClock.nowIso(),
    });
    const apprOther = await svc.issueApprovalForPrincipal("local:attacker", {
      taskId: t1.taskId,
      planHash: t1Prev.value.planHash,
      expectedRevision: t1Prev.value.revision,
      confirmation: otherProof,
    });
    expect(apprOther.ok).toBe(false);
    if (!apprOther.ok) expect(apprOther.error.code).toBe("FORBIDDEN");

    // Tampered planHash at approve -> STALE_PLAN
    const badHash = "a".repeat(64);
    const badHashProof = boundary.confirmPreview({
      principalId: "local:owner",
      preview: { ...t1Prev.value, planHash: badHash },
      confirmedAt: vClock.nowIso(),
    });
    const apprTamper = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t1.taskId,
      planHash: badHash,
      expectedRevision: t1Prev.value.revision,
      confirmation: badHashProof,
    });
    expect(apprTamper.ok).toBe(false);
    if (!apprTamper.ok) expect(apprTamper.error.code).toBe("STALE_PLAN");

    // Case 7: APPROVAL_TIMEOUT (wait > 5 min without issuing approval)
    vClock.advanceMs(5 * 60 * 1000 + 1);
    const timeoutProof = boundary.confirmPreview({
      principalId: "local:owner",
      preview: t1Prev.value,
      confirmedAt: vClock.nowIso(),
    });
    const apprTimeout = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t1.taskId,
      planHash: t1Prev.value.planHash,
      expectedRevision: t1Prev.value.revision,
      confirmation: timeoutProof,
    });
    expect(apprTimeout.ok).toBe(false);
    if (!apprTimeout.ok) expect(apprTimeout.error.code).toBe("APPROVAL_TIMEOUT");

    // Case 6: APPROVAL_EXPIRED (approval issued, then > 5 min elapses before execute)
    const t2 = await prepareHouse("at03-t2");
    const t2Prev = buildVerifiedPlanPreview(t2);
    expect(t2Prev.ok).toBe(true);
    if (!t2Prev.ok) return;
    const t2Appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t2.taskId,
      planHash: t2Prev.value.planHash,
      expectedRevision: t2Prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:owner",
        preview: t2Prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(t2Appr.ok).toBe(true);
    if (!t2Appr.ok) return;

    // Other principal attempts execute with valid approvalId -> FORBIDDEN
    const exOtherPrincipal = await svc.executeForPrincipal(
      "local:attacker",
      t2.taskId,
      t2Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exOtherPrincipal.ok).toBe(false);
    if (!exOtherPrincipal.ok) expect(exOtherPrincipal.error.code).toBe("FORBIDDEN");

    vClock.advanceMs(5 * 60 * 1000 + 1);
    const exExpired = await svc.executeForPrincipal(
      "local:owner",
      t2.taskId,
      t2Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exExpired.ok).toBe(false);
    if (!exExpired.ok) expect(exExpired.error.code).toBe("APPROVAL_EXPIRED");

    // Case 10: Policy changed after approval -> POLICY_CHANGED
    const t3 = await prepareHouse("at03-t3");
    const t3Prev = buildVerifiedPlanPreview(t3);
    expect(t3Prev.ok).toBe(true);
    if (!t3Prev.ok) return;
    const t3Appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t3.taskId,
      planHash: t3Prev.value.planHash,
      expectedRevision: t3Prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:owner",
        preview: t3Prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(t3Appr.ok).toBe(true);
    if (!t3Appr.ok) return;

    currentPolicy = { ...currentPolicy, version: "minecraft-policy-v2" };
    const exPolicy = await svc.executeForPrincipal(
      "local:owner",
      t3.taskId,
      t3Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exPolicy.ok).toBe(false);
    if (!exPolicy.ok) expect(exPolicy.error.code).toBe("POLICY_CHANGED");
    await svc.cancelForPrincipal("local:owner", t3.taskId);
    await waitForPhaseCore(svc, "local:owner", t3.taskId, ["CANCELLED"]);

    // Case 11: World state changed after approval -> REVALIDATING catches STALE_PLAN (0 writes!)
    const t4 = await prepareHouse("at03-t4");
    const t4Prev = buildVerifiedPlanPreview(t4);
    expect(t4Prev.ok).toBe(true);
    if (!t4Prev.ok) return;
    const t4Appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t4.taskId,
      planHash: t4Prev.value.planHash,
      expectedRevision: t4Prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:owner",
        preview: t4Prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(t4Appr.ok).toBe(true);
    if (!t4Appr.ok) return;

    // External world change before execute
    bridge.setBlock(2, 0, 2, "minecraft:stone");
    const exStale = await svc.executeForPrincipal(
      "local:owner",
      t4.taskId,
      t4Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exStale.ok).toBe(false);
    if (!exStale.ok) expect(exStale.error.code).toBe("STALE_PLAN");
    expect(bridge.recordedApplies.length).toBe(0);
    bridge.setBlock(2, 0, 2, AIR_BLOCK_ID);

    // Case 12: Server swaps canonicalWorldId after approval -> FORBIDDEN (0 writes!)
    const t5 = await prepareHouse("at03-t5");
    const t5Prev = buildVerifiedPlanPreview(t5);
    expect(t5Prev.ok).toBe(true);
    if (!t5Prev.ok) return;
    const t5Appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t5.taskId,
      planHash: t5Prev.value.planHash,
      expectedRevision: t5Prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:owner",
        preview: t5Prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(t5Appr.ok).toBe(true);
    if (!t5Appr.ok) return;

    bridge.swapCanonicalWorldIdOnNextHandshake = `mc-paper:${bridge.serverInstanceId}:${randomUUID()}:minecraft:overworld`;
    bridge.dropAllConnections();
    adapter.disconnect();
    const exWorldSwap = await svc.executeForPrincipal(
      "local:owner",
      t5.taskId,
      t5Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exWorldSwap.ok).toBe(false);
    if (!exWorldSwap.ok) expect(exWorldSwap.error.code).toBe("FORBIDDEN");
    expect(bridge.recordedApplies.length).toBe(0);
    bridge.swapCanonicalWorldIdOnNextHandshake = undefined;

    // Cases 4, 8, 13, 14: real BUILD execution -> idempotent re-request (0 dup writes) ->
    // BUILD approval rejected on a different BUILD task!
    const t6 = await prepareHouse("at03-t6");
    const t6Prev = buildVerifiedPlanPreview(t6);
    expect(t6Prev.ok).toBe(true);
    if (!t6Prev.ok) return;
    const t6Appr = await svc.issueApprovalForPrincipal("local:owner", {
      taskId: t6.taskId,
      planHash: t6Prev.value.planHash,
      expectedRevision: t6Prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:owner",
        preview: t6Prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(t6Appr.ok).toBe(true);
    if (!t6Appr.ok) return;

    const ex6 = await svc.executeForPrincipal(
      "local:owner",
      t6.taskId,
      t6Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(ex6.ok).toBe(true);
    expect(bridge.recordedApplies.length).toBe(80);

    // Case 14: Idempotent re-request of SAME execution with consumed approvalId -> 0 duplicate writes
    const ex6Dup = await svc.executeForPrincipal(
      "local:owner",
      t6.taskId,
      t6Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(ex6Dup.ok).toBe(true);
    expect(bridge.recordedApplies.length).toBe(80);

    // Cases 4 & 13: Reusing t6's consumed approvalId on a new task t7 -> rejected, 0 writes
    const t7 = await svc.prepareForPrincipal(
      "local:owner",
      {
        goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        worldId: bridge.canonicalWorldId,
        region: { min: { x: 10, y: 0, z: 10 }, max: { x: 14, y: 3, z: 14 } },
      },
      "at03-t7",
      new AbortController().signal,
    );
    expect(t7.ok).toBe(true);
    if (!t7.ok) return;
    await waitForPhaseCore(svc, "local:owner", t7.value.taskId, ["AWAITING_APPROVAL"]);

    const exReuseConsumed = await svc.executeForPrincipal(
      "local:owner",
      t7.value.taskId,
      t6Appr.value.approvalId,
      new AbortController().signal,
    );
    expect(exReuseConsumed.ok).toBe(false);
    if (!exReuseConsumed.ok) {
      expect(["APPROVAL_REQUIRED", "STALE_PLAN", "FORBIDDEN"]).toContain(
        exReuseConsumed.error.code,
      );
    }
    expect(bridge.recordedApplies.length).toBe(80);
  });

  it("AT-03 (CLI): rejects missing --approval, empty confirmation, and BUILD approval reuse on RECOVERY via full CLI", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const rwCfg = bridge.writeConfigFile({ readOnly: false });
    const dataDir = makeTempDir("vm-09-at03cli-data-");
    const runtimeDir = makeTempDir("vm-09-at03cli-rt-");
    const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    activeHosts.push(bundle.value.host);
    expect((await bundle.value.host.start()).ok).toBe(true);

    const prep = await runCliJson(runtimeDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,3,10:11,3,10",
    ]);
    const taskId = (prep.body["receipt"] as { taskId: string }).taskId;
    const view = await waitForPhaseIpc(runtimeDir, taskId, ["AWAITING_APPROVAL"]);

    // Missing --approval
    const noAppr = await runCliJson(runtimeDir, ["execute", taskId]);
    expect(noAppr.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect((noAppr.body["error"] as { code: string }).code).toBe("APPROVAL_REQUIRED");

    // Empty interactive approve rejects by default
    const emptyAppr = await runCliJson(runtimeDir, ["approve", taskId], "");
    expect(emptyAppr.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect((emptyAppr.body["error"] as { code: string }).code).toBe("APPROVAL_REQUIRED");

    // Approve & execute BUILD
    const appr = await runCliJson(runtimeDir, [
      "approve",
      taskId,
      "--confirm-plan-hash",
      view.plan?.hash ?? "",
      "--confirm-revision",
      String(view.revision),
      "--confirm-yes",
    ]);
    const buildApprId = (appr.body["approval"] as { approvalId: string }).approvalId;
    const exBuild = await runCliJson(runtimeDir, ["execute", taskId, "--approval", buildApprId]);
    expect(exBuild.code).toBe(CLI_EXIT_CODES.OK);
    expect(bridge.recordedApplies.length).toBe(2);

    // Prepare RECOVERY and attempt to execute using BUILD's approvalId -> rejected, 0 recovery writes!
    const recPrep = await runCliJson(runtimeDir, ["recover", taskId]);
    const recTaskId = (recPrep.body["receipt"] as { taskId: string }).taskId;
    await waitForPhaseIpc(runtimeDir, recTaskId, ["AWAITING_APPROVAL"]);

    const badRecExec = await runCliJson(runtimeDir, [
      "execute",
      recTaskId,
      "--approval",
      buildApprId,
    ]);
    expect(badRecExec.code).not.toBe(CLI_EXIT_CODES.OK);
    expect(["APPROVAL_REQUIRED", "STALE_PLAN", "FORBIDDEN"]).toContain(
      (badRecExec.body["error"] as { code: string }).code,
    );
    expect(bridge.recordedApplies.length).toBe(2);
  });

  it("Scalability: verifies origin-independent layout, negative coords, chunk-boundary crossing, and non-interference of adjacent zones on cancel", async () => {
    const bridge = new ControllableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const rwCfg = bridge.writeConfigFile({ readOnly: false });
    const dataDir = makeTempDir("vm-09-scale-data-");
    const runtimeDir = makeTempDir("vm-09-scale-rt-");
    const bundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    activeHosts.push(bundle.value.host);
    expect((await bundle.value.host.start()).ok).toBe(true);

    const regions = [
      { label: "chunk-crossing", spec: "-2,0,-2:2,3,2", min: { x: -2, y: 0, z: -2 } },
      { label: "all-negative", spec: "-20,0,-20:-16,3,-16", min: { x: -20, y: 0, z: -20 } },
      { label: "origin", spec: "0,0,0:4,3,4", min: { x: 0, y: 0, z: 0 } },
      { label: "adjacent-east", spec: "5,0,0:9,3,4", min: { x: 5, y: 0, z: 0 } },
    ];

    const relativeMaps: string[] = [];
    for (const r of regions) {
      const p = await runCliJson(runtimeDir, [
        "prepare",
        "--goal",
        "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        "--region",
        r.spec,
      ]);
      const tId = (p.body["receipt"] as { taskId: string }).taskId;
      const view = await waitForPhaseIpc(runtimeDir, tId, ["AWAITING_APPROVAL"]);
      expect(view.plan?.target.length).toBe(100);
      expect(view.plan?.operations.length).toBe(80);

      const rel = (view.plan?.target ?? []).map(
        (c) =>
          `${c.position.x - r.min.x},${c.position.y - r.min.y},${c.position.z - r.min.z}=${c.block}`,
      );
      relativeMaps.push(rel.join("|"));

      if (r.label === "origin") {
        // Execute zone 1 (origin)
        const appr = await runCliJson(runtimeDir, [
          "approve",
          tId,
          "--confirm-plan-hash",
          view.plan?.hash ?? "",
          "--confirm-revision",
          String(view.revision),
          "--confirm-yes",
        ]);
        const apprId = (appr.body["approval"] as { approvalId: string }).approvalId;
        const ex = await runCliJson(runtimeDir, ["execute", tId, "--approval", apprId]);
        expect(ex.code).toBe(CLI_EXIT_CODES.OK);
      } else {
        // Cancel other zones -> 0 impact on zone 1!
        const c = await runCliJson(runtimeDir, ["cancel", tId]);
        expect(c.code).toBe(CLI_EXIT_CODES.OK);
        await waitForPhaseIpc(runtimeDir, tId, ["CANCELLED"]);
      }
    }

    // All 4 regions produce identical relative 100-cell layouts regardless of origin/negatives/chunk boundary
    for (let i = 1; i < relativeMaps.length; i += 1) {
      expect(relativeMaps[i]).toBe(relativeMaps[0]);
    }
    // Zone 1 remains 100% intact (80 solid blocks), adjacent zone 4 has 0 blocks
    expect(bridge.recordedApplies.length).toBe(80);
    expect(bridge.getBlock(0, 0, 0)).toBe("minecraft:stone");
    expect(bridge.getBlock(4, 3, 4)).toBe("minecraft:oak_planks");
    expect(bridge.getBlock(5, 0, 0)).toBe(AIR_BLOCK_ID);
  });
});
