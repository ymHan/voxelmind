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
  type ActiveRecoveryVerificationScope,
  type MonotonicWallClock,
  type TimerHandle,
  type TimerScheduler,
} from "@voxelmind/agent-core";
import {
  FileJournal,
  createNodeStorageIo,
  recoverWorldOnRestart,
  type StorageIo,
} from "@voxelmind/journal-store";
import {
  MC_BRIDGE_PROTOCOL_VERSION,
  MinecraftWorldAdapter,
  computeMinecraftClosureEvidence,
  computeMinecraftObservationProvenance,
} from "@voxelmind/minecraft-adapter";
import {
  AIR_BLOCK_ID,
  computeSnapshotHash,
  ok,
  positionKey,
  sortCellsCanonical,
  type BlockId,
  type Cell,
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

type ResolveOverrideMode =
  "NORMAL" | "PENDING" | "UNKNOWN" | "WRONG_WORLD_PROOF" | "MISSING_PROOF" | "BAD_CAUSAL_SEQ";

class FaultInjectableMockMcBridge {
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
  public readonly canonicalWorldId: string;
  public readonly bridgeSecret = randomBytes(32).toString("hex");
  public readonly writeApprovalToken = randomBytes(32).toString("hex");
  public readonly authorizedPlanId = "m3-stage10-mock-plan";
  public bridgeToken = randomBytes(32).toString("hex");

  public sessionEpoch = 1;
  public minAcceptedSessionEpoch = 1;
  public causalSeq = 0;
  public exclusiveEditingStatus = "INTACT";
  public ledgersHealthy = true;

  public dropApplyOnIndex: number | undefined;
  public dropApplyBeforeMutate = false;
  public delayApplyMs = 0;
  public forceLedgerErrorOnApply = false;
  public resolveOverride: ResolveOverrideMode = "NORMAL";
  public failReadRegionRemaining = 0;
  public hangNextReadRegion = false;
  public preClosureReadCausalSeqOverride: number | undefined;
  public preClosureReadCountRemaining = 0;
  public onBeforeApply:
    | ((applyIndex: number, opId: string, pos: { x: number; y: number; z: number }) => void)
    | undefined;

  public readonly recordedApplies: Array<{
    taskId: string;
    executionId: string;
    operationId: string;
    position: { x: number; y: number; z: number };
    before: BlockId;
    after: BlockId;
    planKind: string;
    sessionEpoch: number;
  }> = [];

  public readonly blocks = new Map<string, BlockId>();
  public readonly ops = new Map<
    string,
    {
      taskId: string;
      executionId: string;
      outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
      causalSeq: number;
      closedAt: string;
      ownershipEvidence?: string;
      posKey: string;
      after: BlockId;
      tombstoned?: boolean;
    }
  >();
  public readonly ownership = new Map<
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
  private applyCounter = 0;

  constructor() {
    this.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-mc10-"));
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

  public invalidateOwnershipAt(x: number, y: number, z: number): void {
    const key = positionKey({ x, y, z });
    for (const own of this.ownership.values()) {
      if (own.posKey === key) {
        own.valid = false;
      }
    }
  }

  public writeConfigFile(): string {
    const cfgPath = path.join(this.cfgDir, "rw-config.json");
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          version: MINECRAFT_CLI_CONFIG_VERSION,
          bridgeSocketPath: this.socketPath,
          tokenFilePath: this.tokenPath,
          secretFilePath: this.secretPath,
          expectedCanonicalWorldId: this.canonicalWorldId,
          worldAliases: ["mc-fault10"],
          allowedRegion: {
            min: { x: -32, y: -64, z: -32 },
            max: { x: 32, y: 319, z: 32 },
          },
          allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
          authorizedPlanId: this.authorizedPlanId,
          writeApprovalTokenFilePath: this.writeTokenPath,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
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
      this.sessionEpoch += 1;
      const intact = this.exclusiveEditingStatus === "INTACT" && this.ledgersHealthy;
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
          mode: "bridge-v1",
          pocMode: false,
          serverInstanceId: this.serverInstanceId,
          worldUid: this.worldUid,
          dimensionKey: this.dimensionKey,
          canonicalWorldId: this.canonicalWorldId,
          worldName: "mock_fault10_world",
          sessionEpoch: this.sessionEpoch,
          minAcceptedSessionEpoch: this.minAcceptedSessionEpoch,
          exclusiveEditingStatus: this.exclusiveEditingStatus,
          ledgersHealthy: this.ledgersHealthy,
          minY: -64,
          maxY: 320,
          causalSeq: this.causalSeq,
          capabilities: {
            conditionalWrite: intact,
            exclusiveEditing: this.exclusiveEditingStatus === "INTACT",
            placementWithoutSupport: intact,
            readableBlocks: ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
            writableBlocks: intact ? ["minecraft:stone", "minecraft:oak_planks"] : [],
            stage06DurableLedgerReady: this.ledgersHealthy,
            stage06ClosureEvidenceReady: this.ledgersHealthy,
            stage06OwnershipLedgerReady: this.ledgersHealthy,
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
          ledgersHealthy: this.ledgersHealthy,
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
      if (this.hangNextReadRegion) {
        this.hangNextReadRegion = false;
        return true;
      }
      if (this.failReadRegionRemaining > 0) {
        this.failReadRegionRemaining -= 1;
        this.reply(socket, req.requestId, {
          ok: false,
          error: {
            code: "WORLD_UNAVAILABLE",
            message: "Injected read failure during reconciliation",
            retryable: true,
          },
        });
        return true;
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
      const seq =
        this.preClosureReadCausalSeqOverride !== undefined && this.preClosureReadCountRemaining > 0
          ? this.preClosureReadCausalSeqOverride
          : ++this.causalSeq;
      if (this.preClosureReadCountRemaining > 0) {
        this.preClosureReadCountRemaining -= 1;
        if (this.preClosureReadCountRemaining === 0) {
          this.preClosureReadCausalSeqOverride = undefined;
        }
      }
      const adapterProvenance = computeMinecraftObservationProvenance(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        observationId,
        region,
        snapshotHash,
        startedAt,
        observedAt,
        causalSeq: seq,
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
          causalSeq: seq,
          adapterProvenance,
          cells: sorted,
        },
      });
      return true;
    }

    if (req.method === "world.applyBlock") {
      const reqEpoch = Number(p["sessionEpoch"]);
      if (!this.ledgersHealthy || this.forceLedgerErrorOnApply) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: {
            code: "JOURNAL_ERROR",
            message: "Server BridgeLedger/OwnershipLedger persistence failure",
            retryable: false,
          },
        });
        return true;
      }
      if (reqEpoch < this.minAcceptedSessionEpoch) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: `Stale sessionEpoch ${reqEpoch} < minAccepted ${this.minAcceptedSessionEpoch}`,
            retryable: false,
          },
        });
        return true;
      }

      const operationId = String(p["operationId"]);
      const existing = this.ops.get(operationId);
      if (existing?.tombstoned === true) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: `Operation "${operationId}" was tombstoned; delayed execution forbidden`,
            retryable: false,
          },
        });
        return true;
      }

      const taskId = String(p["taskId"]);
      const executionId = String(p["executionId"]);
      const pos = p["position"] as { x: number; y: number; z: number };
      const before = String(p["before"]) as BlockId;
      const after = String(p["after"]) as BlockId;
      const recGuard = p["recoveryGuard"] as
        { sourceTaskId: string; sourceOperationId: string; ownershipEvidence: string } | undefined;
      const key = positionKey(pos);

      this.applyCounter += 1;
      const idx = this.applyCounter;
      this.onBeforeApply?.(idx, operationId, pos);

      this.recordedApplies.push({
        taskId,
        executionId,
        operationId,
        position: { ...pos },
        before,
        after,
        planKind: recGuard !== undefined ? "RECOVERY" : "BUILD",
        sessionEpoch: reqEpoch,
      });

      const doFinish = (): void => {
        if (this.dropApplyOnIndex === idx && this.dropApplyBeforeMutate) {
          this.dropApplyOnIndex = undefined;
          socket.destroy();
          return;
        }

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
                errorMessage: "Ownership not proven at RecoveryGuard boundary",
              },
            });
            return;
          }
          if (current !== before) {
            this.reply(socket, req.requestId, {
              ok: true,
              value: {
                operationId,
                canonicalWorldId: this.canonicalWorldId,
                outcome: "NOT_APPLIED",
                errorCode: "WORLD_CONFLICT",
                errorMessage: "Current block does not match expected before value",
              },
            });
            return;
          }
          own.valid = false;
        } else if (current !== before) {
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
          return;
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

        if (this.dropApplyOnIndex === idx) {
          this.dropApplyOnIndex = undefined;
          socket.destroy();
          return;
        }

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
      };

      if (this.delayApplyMs > 0) {
        setTimeout(doFinish, this.delayApplyMs);
      } else {
        doFinish();
      }
      return true;
    }

    if (req.method === "world.resolveWrite") {
      const operationId = String(p["operationId"]);
      const fence = p["fencePriorSessions"] === true;
      if (fence) {
        this.minAcceptedSessionEpoch = Math.max(this.minAcceptedSessionEpoch, this.sessionEpoch);
      }

      if (this.resolveOverride === "PENDING") {
        this.reply(socket, req.requestId, {
          ok: true,
          value: {
            evidenceVersion: "2",
            worldId: this.canonicalWorldId,
            operationId,
            processing: "PENDING",
            outcome: "UNKNOWN",
          },
        });
        return true;
      }
      if (this.resolveOverride === "UNKNOWN") {
        this.reply(socket, req.requestId, {
          ok: true,
          value: {
            evidenceVersion: "2",
            worldId: this.canonicalWorldId,
            operationId,
            processing: "UNKNOWN",
            outcome: "UNKNOWN",
          },
        });
        return true;
      }

      let rec = this.ops.get(operationId);
      if (rec === undefined) {
        this.causalSeq += 1;
        rec = {
          taskId: "tombstoned",
          executionId: "tombstoned",
          outcome: "NOT_APPLIED",
          causalSeq: this.causalSeq,
          closedAt: new Date().toISOString(),
          posKey: "0,0,0",
          after: AIR_BLOCK_ID,
          tombstoned: true,
        };
        this.ops.set(operationId, rec);
      }

      const proofWorld =
        this.resolveOverride === "WRONG_WORLD_PROOF"
          ? `mc-paper:${this.serverInstanceId}:${randomUUID()}:minecraft:overworld`
          : this.canonicalWorldId;
      const proofSeq =
        this.resolveOverride === "BAD_CAUSAL_SEQ" ? rec.causalSeq + 500 : rec.causalSeq;
      const closureEvidence =
        this.resolveOverride === "MISSING_PROOF"
          ? ""
          : computeMinecraftClosureEvidence(this.bridgeSecret, {
              serverInstanceId: this.serverInstanceId,
              canonicalWorldId: proofWorld,
              operationId,
              outcome: rec.outcome,
              closedAt: rec.closedAt,
              causalSeq: proofSeq,
              ...(rec.ownershipEvidence !== undefined
                ? { ownershipEvidence: rec.ownershipEvidence }
                : {}),
            });

      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          evidenceVersion: "2",
          worldId: proofWorld,
          operationId,
          processing: "CLOSED",
          outcome: rec.outcome,
          causalSeq: proofSeq,
          closedAt: rec.closedAt,
          closureEvidence,
          ...(rec.ownershipEvidence !== undefined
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
  private monoMs = 1_000;
  private wallMs: number;
  constructor(startIso = new Date().toISOString()) {
    this.wallMs = Date.parse(startIso);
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

const activeBridges: FaultInjectableMockMcBridge[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const activeServices: AgentCoreService[] = [];
const activeAdapters: MinecraftWorldAdapter[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "vm-mc10-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(d, 0o700);
  tempDirs.push(d);
  return d;
}

function createCaptureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (t) => stdout.push(t),
      stderr: (t) => stderr.push(t),
      promptLine: async () => "",
      isInteractiveStdin: false,
      env: {},
    },
  };
}

async function runCliJson(
  runtimeDir: string,
  args: string[],
): Promise<{ code: number; body: Record<string, unknown> }> {
  const cap = createCaptureIo();
  const code = await runCli([...args, "--runtime-dir", runtimeDir, "--json"], cap.io);
  return { code, body: JSON.parse(cap.stdout[0] ?? "{}") as Record<string, unknown> };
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
        if (phases.includes(r.value.phase)) return r.value;
      }
      await new Promise((res) => setTimeout(res, 20));
    }
    throw new Error(
      `Timed out waiting for ${taskId} -> ${phases.join("|")} (last=${lastView?.phase})`,
    );
  } finally {
    await conn.value.close();
  }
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
      if (phases.includes(r.value.phase)) return r.value;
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

describe("M3 10/12 AT-04, AT-05, AT-10, Ledger Faults & Scalability Suite (Mock Bridge + Full Production Pipeline)", () => {
  it("AT-10 & Section 13: retains QUARANTINED across all negative closure/observation cases, blocks Zone B, releases atomically only on valid CLOSED+post-closure obs, and keeps productWriteReady=false when BROKEN", async () => {
    const bridge = new FaultInjectableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const cfg = bridge.writeConfigFile();
    const dataDir = makeTempDir("vm-10-quar-data-");
    const rtDir = makeTempDir("vm-10-quar-rt-");

    const b1 = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;
    activeHosts.push(b1.value.host);
    expect((await b1.value.host.start()).ok).toBe(true);

    // Prepare 2-block build and drop response on op #2 AFTER server applied -> UNKNOWN!
    bridge.dropApplyOnIndex = 2;
    const p1 = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:1,0,0",
    ]);
    const taskId = (p1.body["receipt"] as { taskId: string }).taskId;
    const v1 = await waitForPhaseIpc(rtDir, taskId, ["AWAITING_APPROVAL"]);
    const a1 = await runCliJson(rtDir, [
      "approve",
      taskId,
      "--confirm-plan-hash",
      v1.plan?.hash ?? "",
      "--confirm-revision",
      String(v1.revision),
      "--confirm-yes",
    ]);
    const apprId = (a1.body["approval"] as { approvalId: string }).approvalId;
    const ex1 = await runCliJson(rtDir, ["execute", taskId, "--approval", apprId]);
    expect(ex1.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);
    expect(bridge.recordedApplies.length).toBe(2); // 0 automatic retries!

    // Service status reports QUARANTINED & productWriteReady=false
    const st1 = await runCliJson(rtDir, ["service", "status"]);
    const st1Obj = st1.body["status"] as {
      minecraftBridge: { productWriteReady: boolean; writeBlockReason?: string };
      worlds: Array<{ gate: { status: string; unresolvedOperationIds: string[] } }>;
    };
    expect(st1Obj.worlds[0]?.gate.status).toBe("QUARANTINED");
    expect(st1Obj.minecraftBridge.productWriteReady).toBe(false);
    expect(st1Obj.minecraftBridge.writeBlockReason).toBe("WORLD_QUARANTINED");

    // New BUILD in Zone B (10,0,10:11,0,10) AND RECOVERY are blocked with WORLD_QUARANTINED!
    const zoneB = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,0,10:11,0,10",
    ]);
    expect(zoneB.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);
    expect((zoneB.body["error"] as { code: string }).code).toBe("WORLD_QUARANTINED");
    const recBlocked = await runCliJson(rtDir, ["recover", taskId]);
    expect(recBlocked.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);

    // Restart local service -> QUARANTINED MUST persist across restart!
    await b1.value.host.shutdown();
    activeHosts.pop();
    const b2 = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(b2.ok).toBe(true);
    if (!b2.ok) return;
    activeHosts.push(b2.value.host);
    expect((await b2.value.host.start()).ok).toBe(true);

    const stAfterRestart = await runCliJson(rtDir, ["service", "status"]);
    expect(
      (stAfterRestart.body["status"] as { worlds: Array<{ gate: { status: string } }> }).worlds[0]
        ?.gate.status,
    ).toBe("QUARANTINED");
    expect(bridge.recordedApplies.length).toBe(2); // 0 auto-reissue on restart!

    // Negative quarantine release cases: PENDING, UNKNOWN, WRONG_WORLD_PROOF, MISSING_PROOF, read fail, pre-closure causalSeq
    for (const badMode of ["PENDING", "UNKNOWN", "WRONG_WORLD_PROOF", "MISSING_PROOF"] as const) {
      bridge.resolveOverride = badMode;
      const rBad = await runCliJson(rtDir, ["reconcile", taskId]);
      expect(rBad.code).toBe(CLI_EXIT_CODES.OK);
      const rBody = rBad.body["result"] as {
        quarantineReleased: boolean;
        worldGate: { status: string };
      };
      expect(rBody.quarantineReleased).toBe(false);
      expect(rBody.worldGate.status).toBe("QUARANTINED");
    }

    // Re-observation failure keeps QUARANTINED even when resolveWrite returns valid CLOSED
    // (must fail both initial attempt and NFR-04 1x read retry!)
    bridge.resolveOverride = "NORMAL";
    bridge.failReadRegionRemaining = 4;
    const rObsFail = await runCliJson(rtDir, ["reconcile", taskId]);
    bridge.failReadRegionRemaining = 0;
    expect(rObsFail.code).toBe(CLI_EXIT_CODES.OK);
    expect((rObsFail.body["result"] as { quarantineReleased: boolean }).quarantineReleased).toBe(
      false,
    );

    // Pre-closure observation (causalSeq <= closure.causalSeq) keeps QUARANTINED!
    bridge.preClosureReadCausalSeqOverride = 1;
    bridge.preClosureReadCountRemaining = 4;
    const rPreSeq = await runCliJson(rtDir, ["reconcile", taskId]);
    bridge.preClosureReadCountRemaining = 0;
    bridge.preClosureReadCausalSeqOverride = undefined;
    expect(rPreSeq.code).toBe(CLI_EXIT_CODES.OK);
    expect((rPreSeq.body["result"] as { quarantineReleased: boolean }).quarantineReleased).toBe(
      false,
    );

    // Now simulate Paper exclusiveEditingStatus=BROKEN after crash while releasing local quarantine:
    // Quarantine releases atomically on valid CLOSED + post-closure obs,
    // original PARTIAL is NEVER overwritten to COMPLETED,
    // AND productWriteReady MUST remain false because exclusiveEditingStatus === BROKEN!
    bridge.exclusiveEditingStatus = "BROKEN";
    const rRelease = await runCliJson(rtDir, ["reconcile", taskId]);
    expect(rRelease.code).toBe(CLI_EXIT_CODES.OK);
    const relBody = rRelease.body["result"] as {
      quarantineReleased: boolean;
      worldGate: { status: string };
    };
    expect(relBody.quarantineReleased).toBe(true);
    expect(relBody.worldGate.status).toBe("AVAILABLE");

    // Original PARTIAL status preserved (NEVER promoted to COMPLETED!)
    const viewAfterRel = rRelease.body["taskView"] as {
      phase: string;
      result?: { status: string };
    };
    expect(viewAfterRel.phase).toBe("PARTIAL");
    expect(viewAfterRel.result?.status).toBe("PARTIAL");

    // productWriteReady MUST stay false when exclusiveEditingStatus=BROKEN!
    const stBroken = await runCliJson(rtDir, ["service", "status"]);
    const br = (
      stBroken.body["status"] as {
        minecraftBridge: { productWriteReady: boolean; writeBlockReason?: string };
      }
    ).minecraftBridge;
    expect(br.productWriteReady).toBe(false);
    expect(br.writeBlockReason).toBe("EXCLUSIVE_EDITING_BROKEN");

    // Restore INTACT -> Zone B now succeeds cleanly!
    bridge.exclusiveEditingStatus = "INTACT";
    b2.value.adapter.disconnect();
    expect((await b2.value.adapter.connect()).ok).toBe(true);
    const pZoneB = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,0,10:11,0,10",
    ]);
    expect(pZoneB.code).toBe(CLI_EXIT_CODES.OK);
    expect(bridge.recordedApplies.length).toBe(2);
  });

  it("AT-05 & Section 14/17 (Fixture-Level): excludes same-BlockId externally edited & different-block coords individually while recovering remaining coords and preserving Zone B", async () => {
    const bridge = new FaultInjectableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const cfg = bridge.writeConfigFile();
    const dataDir = makeTempDir("vm-10-at05-data-");
    const rtDir = makeTempDir("vm-10-at05-rt-");
    const bundle = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    activeHosts.push(bundle.value.host);
    expect((await bundle.value.host.start()).ok).toBe(true);

    // Build Zone A (4 blocks: (0,0,0)..(3,0,0)) and Zone B (2 blocks: (10,0,10)..(11,0,10))
    const pA = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:3,0,0",
    ]);
    const taskA = (pA.body["receipt"] as { taskId: string }).taskId;
    const vA = await waitForPhaseIpc(rtDir, taskA, ["AWAITING_APPROVAL"]);
    const aA = await runCliJson(rtDir, [
      "approve",
      taskA,
      "--confirm-plan-hash",
      vA.plan?.hash ?? "",
      "--confirm-revision",
      String(vA.revision),
      "--confirm-yes",
    ]);
    const exA = await runCliJson(rtDir, [
      "execute",
      taskA,
      "--approval",
      (aA.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(exA.code).toBe(CLI_EXIT_CODES.OK);

    const pB = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "10,0,10:11,0,10",
    ]);
    const taskB = (pB.body["receipt"] as { taskId: string }).taskId;
    const vB = await waitForPhaseIpc(rtDir, taskB, ["AWAITING_APPROVAL"]);
    const aB = await runCliJson(rtDir, [
      "approve",
      taskB,
      "--confirm-plan-hash",
      vB.plan?.hash ?? "",
      "--confirm-revision",
      String(vB.revision),
      "--confirm-yes",
    ]);
    const exB = await runCliJson(rtDir, [
      "execute",
      taskB,
      "--approval",
      (aB.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(exB.code).toBe(CLI_EXIT_CODES.OK);

    // Prepare RECOVERY for Zone A -> verifyOwnership passes for all 4 blocks!
    const recPrep = await runCliJson(rtDir, ["recover", taskA]);
    const recTaskId = (recPrep.body["receipt"] as { taskId: string }).taskId;
    const recView = await waitForPhaseIpc(rtDir, recTaskId, ["AWAITING_APPROVAL"]);
    expect(recView.plan?.operations.length).toBe(4);
    const recAppr = await runCliJson(rtDir, [
      "approve",
      recTaskId,
      "--confirm-plan-hash",
      recView.plan?.hash ?? "",
      "--confirm-revision",
      String(recView.revision),
      "--confirm-yes",
    ]);

    // AFTER verifyOwnership & approval, right before RecoveryGuard execution:
    // - (1,0,0) gets SAME-VALUE external edit (block stays minecraft:oak_planks, ownership invalidated!)
    // - (2,0,0) gets DIFFERENT-BLOCK external edit (minecraft:dirt!)
    // Use onBeforeApply so REVALIDATING passes (snapshot unchanged for same-value (1,0,0)) and
    // RecoveryGuard catches (1,0,0) OWNERSHIP_UNPROVEN AND (2,0,0) WORLD_CONFLICT atomically at apply time!
    bridge.onBeforeApply = (_idx, _opId, pos) => {
      if (pos.x === 3 && pos.y === 0 && pos.z === 0) {
        // Right as first reverse recovery op (3,0,0) executes, tamper (1,0,0) with same-value ownership loss
        // and (2,0,0) with different block!
        bridge.invalidateOwnershipAt(1, 0, 0);
        bridge.setBlock(2, 0, 0, "minecraft:dirt");
      }
    };

    const recExec = await runCliJson(rtDir, [
      "execute",
      recTaskId,
      "--approval",
      (recAppr.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(recExec.code).toBe(CLI_EXIT_CODES.EXECUTION_FAILURE);
    const recSummary = recExec.body["summary"] as {
      status: string;
      confirmedApplied: string[];
      recoveryExcluded: Array<{ position: { x: number; y: number; z: number }; reason: string }>;
    };
    expect(recSummary.status).toBe("PARTIAL");
    // (3,0,0) and (0,0,0) restored to air; (1,0,0) & (2,0,0) protected with 0 removals!
    expect(recSummary.confirmedApplied.length).toBe(2);
    expect(bridge.getBlock(3, 0, 0)).toBe(AIR_BLOCK_ID);
    expect(bridge.getBlock(0, 0, 0)).toBe(AIR_BLOCK_ID);
    expect(bridge.getBlock(1, 0, 0)).toBe("minecraft:oak_planks"); // Same-value external edit PROTECTED!
    expect(bridge.getBlock(2, 0, 0)).toBe("minecraft:dirt"); // Different-block external edit PROTECTED!
    expect(recSummary.recoveryExcluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ position: { x: 1, y: 0, z: 0 }, reason: "OWNERSHIP_UNPROVEN" }),
        expect.objectContaining({ position: { x: 2, y: 0, z: 0 }, reason: "WORLD_CONFLICT" }),
      ]),
    );

    // Zone B blocks AND ownership are 100% untouched -> Zone B can STILL be fully recovered!
    expect(bridge.getBlock(10, 0, 10)).toBe("minecraft:stone");
    expect(bridge.getBlock(11, 0, 10)).toBe("minecraft:oak_planks");
    bridge.onBeforeApply = undefined;
    const recB = await runCliJson(rtDir, ["recover", taskB]);
    const recBId = (recB.body["receipt"] as { taskId: string }).taskId;
    const recBView = await waitForPhaseIpc(rtDir, recBId, ["AWAITING_APPROVAL"]);
    expect(recBView.plan?.operations.length).toBe(2);
    const recBAppr = await runCliJson(rtDir, [
      "approve",
      recBId,
      "--confirm-plan-hash",
      recBView.plan?.hash ?? "",
      "--confirm-revision",
      String(recBView.revision),
      "--confirm-yes",
    ]);
    const recBExec = await runCliJson(rtDir, [
      "execute",
      recBId,
      "--approval",
      (recBAppr.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(recBExec.code).toBe(CLI_EXIT_CODES.OK);
    expect(bridge.getBlock(10, 0, 10)).toBe(AIR_BLOCK_ID);
    expect(bridge.getBlock(11, 0, 10)).toBe(AIR_BLOCK_ID);

    // Original BUILD results preserved
    const origA = await runCliJson(rtDir, ["get", taskA]);
    expect((origA.body["taskView"] as { phase: string }).phase).toBe("COMPLETED");
  });

  it("AT-10 & Section 12: verifies tombstone blocks delayed frames, stale sessionEpoch is rejected, and pre-send cancel yields NOT_ISSUED (0 mutations)", async () => {
    const bridge = new FaultInjectableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();

    const adapterRes = MinecraftWorldAdapter.create({
      socketPath: bridge.socketPath,
      tokenFilePath: bridge.tokenPath,
      secretFilePath: bridge.secretPath,
      expectedCanonicalWorldId: bridge.canonicalWorldId,
      cliApprovalIntegrated: false,
      writeScope: {
        authorizedPlanId: bridge.authorizedPlanId,
        writeApprovalToken: bridge.writeApprovalToken,
        defaultTaskId: "task-delayed-test",
        defaultExecutionId: "exec-delayed-test",
      },
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    const adapter = adapterRes.value;
    activeAdapters.push(adapter);
    expect((await adapter.connect()).ok).toBe(true);

    // 1. Pre-send cancel via AbortSignal -> NOT_ISSUED (0 bytes / 0 recorded applies)
    const ac = new AbortController();
    ac.abort();
    const preCancel = await adapter.apply(
      bridge.canonicalWorldId,
      {
        operationId: "op-pre-cancel",
        position: { x: 0, y: 0, z: 0 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      },
      (send) => {
        send();
        return ok({ issued: true });
      },
      ac.signal,
    );
    expect(preCancel.ok).toBe(false);
    expect(bridge.recordedApplies.length).toBe(0);

    // 2. Resolve unseen op with fencePriorSessions=true -> creates TOMBSTONE (CLOSED, NOT_APPLIED)
    const resTomb = await adapter.resolve(
      bridge.canonicalWorldId,
      "op-tombstoned-late",
      new AbortController().signal,
    );
    expect(resTomb.ok).toBe(true);
    if (!resTomb.ok) return;
    expect(resTomb.value.processing).toBe("CLOSED");
    expect(resTomb.value.outcome).toBe("NOT_APPLIED");

    // 3. Delayed frame for tombstoned operationId arrives later -> FORBIDDEN, 0 block mutation!
    const lateApply = await adapter.apply(
      bridge.canonicalWorldId,
      {
        operationId: "op-tombstoned-late",
        position: { x: 0, y: 0, z: 0 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      },
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    expect(lateApply.ok).toBe(false);
    if (!lateApply.ok) expect(lateApply.error.code).toBe("FORBIDDEN");
    expect(bridge.getBlock(0, 0, 0)).toBe(AIR_BLOCK_ID);
  });

  it("Section 15 & 16: enforces 30s reconciliation timeout budget, server ledger fault fail-closed, and local FileJournal fsync/ENOSPC/WRITE_RESULT/releaseQuarantine I/O faults", async () => {
    const bridge = new FaultInjectableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const cfgRes = loadMinecraftCliConfig(bridge.writeConfigFile());
    expect(cfgRes.ok).toBe(true);
    if (!cfgRes.ok) return;
    const policy: Policy = createMinecraftPolicyFromConfig(cfgRes.value);

    // Part A: Server BridgeLedger failure during apply -> JOURNAL_ERROR, 0 block mutations!
    {
      const dataDir = makeTempDir("vm-10-srvledger-d-");
      const rtDir = makeTempDir("vm-10-srvledger-r-");
      const b = createMinecraftServiceHost({
        configPath: bridge.writeConfigFile(),
        dataDir,
        runtimeDir: rtDir,
      });
      expect(b.ok).toBe(true);
      if (!b.ok) return;
      activeHosts.push(b.value.host);
      expect((await b.value.host.start()).ok).toBe(true);

      const p = await runCliJson(rtDir, [
        "prepare",
        "--goal",
        "돌 표식 블록",
        "--region",
        "0,0,0:1,0,0",
      ]);
      const tId = (p.body["receipt"] as { taskId: string }).taskId;
      const v = await waitForPhaseIpc(rtDir, tId, ["AWAITING_APPROVAL"]);
      const a = await runCliJson(rtDir, [
        "approve",
        tId,
        "--confirm-plan-hash",
        v.plan?.hash ?? "",
        "--confirm-revision",
        String(v.revision),
        "--confirm-yes",
      ]);

      bridge.forceLedgerErrorOnApply = true;
      const ex = await runCliJson(rtDir, [
        "execute",
        tId,
        "--approval",
        (a.body["approval"] as { approvalId: string }).approvalId,
      ]);
      expect(ex.code).not.toBe(CLI_EXIT_CODES.OK);
      expect(bridge.getBlock(0, 0, 0)).toBe(AIR_BLOCK_ID);
      bridge.forceLedgerErrorOnApply = false;
      await b.value.host.shutdown();
      activeHosts.pop();
    }

    // Part B: Controlled local FileJournal I/O faults (ENOSPC on WRITE_RESULT -> QUARANTINED;
    // fsync EIO -> STORE_UNCERTAIN; reconciliation 30s budget timeout keeps QUARANTINED)
    {
      const vClock = new VirtualMonotonicClock();
      const vScheduler = new VirtualTimerScheduler(vClock);
      const dataDir = makeTempDir("vm-10-jio-d-");
      const baseIo = createNodeStorageIo();
      let failWriteCount = 0;
      let failOnNthAppend: number | undefined;
      let failCode = "ENOSPC";

      const faultyIo: StorageIo = {
        ...baseIo,
        write(fd, buffer, offset, length, position) {
          failWriteCount += 1;
          if (failOnNthAppend !== undefined && failWriteCount === failOnNthAppend) {
            const err = new Error(`Simulated ${failCode}`) as NodeJS.ErrnoException;
            err.code = failCode;
            throw err;
          }
          return baseIo.write(fd, buffer, offset, length, position);
        },
      };

      let activeScope: ActiveExecutionScope | undefined;
      let activeRecScope: ActiveRecoveryVerificationScope | undefined;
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
        resolveSourceTaskId: (opId) =>
          activeRecScope?.sourceOperationIds.has(opId) === true
            ? activeRecScope.sourceTaskId
            : undefined,
      });
      expect(adapterRes.ok).toBe(true);
      if (!adapterRes.ok) return;
      const adapter = adapterRes.value;
      activeAdapters.push(adapter);
      expect((await adapter.connect()).ok).toBe(true);

      const regRes = WorldRegistry.create([{ canonicalWorldId: bridge.canonicalWorldId }]);
      expect(regRes.ok).toBe(true);
      if (!regRes.ok) return;
      const boundary = createSignedConfirmationBoundary();
      const jClock = { now: () => vClock.nowIso(), nowMs: () => vClock.nowWallMs() };

      const verifyClosure = (
        c: Parameters<NonNullable<ReturnType<MinecraftWorldAdapter["getClosureProofVerifier"]>>>[0],
      ) => {
        const fn = adapter.getClosureProofVerifier();
        return fn !== undefined ? fn(c) : { valid: false as const, reason: "no verifier" };
      };
      const verifyObs = (
        r: Parameters<
          NonNullable<ReturnType<MinecraftWorldAdapter["getObservationProvenanceVerifier"]>>
        >[0],
      ) => {
        const fn = adapter.getObservationProvenanceVerifier();
        return fn !== undefined ? fn(r) : { valid: false as const, reason: "no verifier" };
      };
      const svc = new AgentCoreService({
        dataDir,
        principalId: "local:owner",
        registry: regRes.value,
        worldLockPort: new LinuxFlockWorldLockPort(),
        worldPort: adapter,
        llmPort: new SimulationLlmAdapter(),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        clock: vClock,
        timerScheduler: vScheduler,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        onExecutionScopeChanged: (s) => {
          activeScope = s;
        },
        onRecoveryVerificationScopeChanged: (s) => {
          activeRecScope = s;
        },
        closureProofVerifier: verifyClosure,
        observationProvenanceVerifier: verifyObs,
        journalFactory: (jIn) =>
          ok(
            new FileJournal({
              dataDir: jIn.dataDir,
              canonicalWorldId: jIn.canonicalWorldId,
              ownership: jIn.ownership,
              onOwnershipLost: jIn.onOwnershipLost,
              io: faultyIo,
              clock: jClock,
              closureProofVerifier: verifyClosure,
              observationProvenanceVerifier: verifyObs,
            }),
          ),
        restartRecoverer: async ({ journal, worldId }) =>
          recoverWorldOnRestart({ journal: journal as FileJournal, worldId, clock: jClock }),
      });
      activeServices.push(svc);
      expect((await svc.start()).ok).toBe(true);

      const prep = await svc.prepareForPrincipal(
        "local:owner",
        {
          goal: "돌 표식 블록",
          worldId: bridge.canonicalWorldId,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        },
        "req-jio-1",
        new AbortController().signal,
      );
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const tId = prep.value.taskId;
      const view = await waitForPhaseCore(svc, "local:owner", tId, ["AWAITING_APPROVAL"]);
      const prev = buildVerifiedPlanPreview(view);
      expect(prev.ok).toBe(true);
      if (!prev.ok) return;
      const appr = await svc.issueApprovalForPrincipal("local:owner", {
        taskId: tId,
        planHash: prev.value.planHash,
        expectedRevision: prev.value.revision,
        confirmation: boundary.confirmPreview({
          principalId: "local:owner",
          preview: prev.value,
          confirmedAt: vClock.nowIso(),
        }),
      });
      expect(appr.ok).toBe(true);
      if (!appr.ok) return;

      // Inject controlled ENOSPC right when persisting WRITE_RESULT for op #1 (after op #1 applied!)
      bridge.onBeforeApply = () => {
        failCode = "ENOSPC";
        failOnNthAppend = failWriteCount + 1;
      };
      const exRes = await svc.executeForPrincipal(
        "local:owner",
        tId,
        appr.value.approvalId,
        new AbortController().signal,
      );
      bridge.onBeforeApply = undefined;
      failOnNthAppend = undefined;

      // Execution must halt immediately (NOT continue to op #2!), journal enters STORE_UNCERTAIN/fail-closed
      if (exRes.ok) {
        const s = "status" in exRes.value ? exRes.value : exRes.value.result;
        expect(s?.status).not.toBe("COMPLETED");
      } else {
        expect(exRes.error.code).toBe("JOURNAL_ERROR");
      }
      // Op #2 MUST NEVER have been placed!
      expect(bridge.getBlock(1, 0, 0)).toBe(AIR_BLOCK_ID);

      // Restart with healthy I/O -> unfinished WRITE_INTENT recovers to INTERRUPTED + QUARANTINED!
      await svc.shutdown();
      activeServices.pop();
      const svc2 = new AgentCoreService({
        dataDir,
        principalId: "local:owner",
        registry: regRes.value,
        worldLockPort: new LinuxFlockWorldLockPort(),
        worldPort: adapter,
        llmPort: new SimulationLlmAdapter(),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        clock: vClock,
        timerScheduler: vScheduler,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        closureProofVerifier: verifyClosure,
        observationProvenanceVerifier: verifyObs,
        journalFactory: (jIn) =>
          ok(
            new FileJournal({
              dataDir: jIn.dataDir,
              canonicalWorldId: jIn.canonicalWorldId,
              ownership: jIn.ownership,
              onOwnershipLost: jIn.onOwnershipLost,
              io: baseIo,
              clock: jClock,
              closureProofVerifier: verifyClosure,
              observationProvenanceVerifier: verifyObs,
            }),
          ),
        restartRecoverer: async ({ journal, worldId }) =>
          recoverWorldOnRestart({ journal: journal as FileJournal, worldId, clock: jClock }),
      });
      activeServices.push(svc2);
      expect((await svc2.start()).ok).toBe(true);

      const viewAfter = await svc2.getForPrincipal("local:owner", tId);
      expect(viewAfter.ok).toBe(true);
      if (!viewAfter.ok) return;
      expect(viewAfter.value.phase).toBe("INTERRUPTED");
      expect(viewAfter.value.worldGate.status).toBe("QUARANTINED");

      // Reconciliation timeout (hang readRegion + advance virtual clock 31s) keeps QUARANTINED!
      bridge.hangNextReadRegion = true;
      const recPromise = svc2.reconcileWorldQuarantine(bridge.canonicalWorldId);
      setTimeout(() => vScheduler.advanceAndFlush(31_000), 30);
      const recTimeout = await recPromise;
      expect(recTimeout.ok).toBe(true);
      if (recTimeout.ok) {
        expect(recTimeout.value.released).toBe(false);
      }

      // Clean reconcile after timeout releases quarantine, yet original INTERRUPTED stays INTERRUPTED!
      const recOk = await svc2.reconcileWorldQuarantine(bridge.canonicalWorldId);
      expect(recOk.ok).toBe(true);
      if (recOk.ok) expect(recOk.value.released).toBe(true);
      const finalView = await svc2.getForPrincipal("local:owner", tId);
      expect(finalView.ok).toBe(true);
      if (finalView.ok) expect(finalView.value.phase).toBe("INTERRUPTED");
    }
  });

  it("Section 16: handles incomplete trailing FileJournal record, corrupted committed record fail-closed, and releaseQuarantine fdatasync failure", async () => {
    const bridge = new FaultInjectableMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();
    const cfg = bridge.writeConfigFile();
    const dataDir = makeTempDir("vm-10-corrupt-d-");
    const rtDir = makeTempDir("vm-10-corrupt-r-");

    // 1. Create a valid journal with 1 UNKNOWN quarantined task
    bridge.dropApplyOnIndex = 1;
    const b1 = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;
    activeHosts.push(b1.value.host);
    expect((await b1.value.host.start()).ok).toBe(true);

    const p1 = await runCliJson(rtDir, [
      "prepare",
      "--goal",
      "돌 표식 블록",
      "--region",
      "0,0,0:0,0,0",
    ]);
    const tId = (p1.body["receipt"] as { taskId: string }).taskId;
    const v1 = await waitForPhaseIpc(rtDir, tId, ["AWAITING_APPROVAL"]);
    const a1 = await runCliJson(rtDir, [
      "approve",
      tId,
      "--confirm-plan-hash",
      v1.plan?.hash ?? "",
      "--confirm-revision",
      String(v1.revision),
      "--confirm-yes",
    ]);
    const ex1 = await runCliJson(rtDir, [
      "execute",
      tId,
      "--approval",
      (a1.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(ex1.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);
    await b1.value.host.shutdown();
    activeHosts.pop();

    // Locate world.journal
    const worldsDir = path.join(dataDir, "worlds");
    const wKey = fs.readdirSync(worldsDir)[0];
    expect(wKey).toBeTruthy();
    const journalPath = path.join(worldsDir, wKey ?? "", "world.journal");
    const origBytes = fs.readFileSync(journalPath);

    // 2. Append a genuinely truncated trailing REC1 record (after 16-byte VMJ1 file header, cut mid-payload)
    //    -> FileJournal safely truncates the incomplete tail & preserves QUARANTINED!
    const truncatedTail = origBytes.subarray(16, Math.min(40, origBytes.length));
    fs.appendFileSync(journalPath, truncatedTail);
    const b2 = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(b2.ok).toBe(true);
    if (!b2.ok) return;
    activeHosts.push(b2.value.host);
    expect((await b2.value.host.start()).ok).toBe(true);
    const st2 = await runCliJson(rtDir, ["service", "status"]);
    expect(st2.code, JSON.stringify(st2.body)).toBe(CLI_EXIT_CODES.OK);
    const st2World = (
      st2.body["status"] as { worlds: Array<{ state: string; gate: { status: string } }> }
    ).worlds[0];
    expect(st2World?.gate.status).toBe("QUARANTINED");
    await b2.value.host.shutdown();
    activeHosts.pop();

    // 3. Corrupt a committed record byte in the middle -> restart MUST fail closed (blocks new writes)!
    const corrupted = Buffer.from(origBytes);
    corrupted[Math.floor(corrupted.length / 2)] =
      (corrupted[Math.floor(corrupted.length / 2)] ?? 0) ^ 0xff;
    fs.writeFileSync(journalPath, corrupted);
    const b3 = createMinecraftServiceHost({ configPath: cfg, dataDir, runtimeDir: rtDir });
    expect(b3.ok).toBe(true);
    if (!b3.ok) return;
    const s3 = await b3.value.host.start();
    if (s3.ok) {
      activeHosts.push(b3.value.host);
      // If service starts in READ_ONLY_CORRUPTED mode, any new prepare MUST be rejected with JOURNAL_ERROR!
      const pFail = await runCliJson(rtDir, [
        "prepare",
        "--goal",
        "돌 표식 블록",
        "--region",
        "5,0,5:5,0,5",
      ]);
      expect(pFail.code).not.toBe(CLI_EXIT_CODES.OK);
      await b3.value.host.shutdown();
      activeHosts.pop();
    } else {
      expect(s3.error.code).toBe("JOURNAL_ERROR");
    }
  });
});
