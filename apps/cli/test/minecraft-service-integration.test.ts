import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  MC_BRIDGE_PROTOCOL_VERSION,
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
  type Region,
  type TaskView,
} from "@voxelmind/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  LocalServiceIpcClient,
  MINECRAFT_CLI_CONFIG_VERSION,
  createMinecraftServiceHost,
  runCli,
  type CliIo,
  type LocalTaskServiceHost,
} from "../src/index.js";

class LocalMockMcBridge {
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
  public readonly authorizedPlanId = "m3-stage08-mock-plan";
  public bridgeToken = randomBytes(32).toString("hex");

  public sessionEpoch = 1;
  public causalSeq = 0;
  public handshakeCount = 0;
  public exclusiveEditingStatus = "INTACT";
  public dropNextApply = false;

  public readonly recordedApplies: Array<{
    taskId: string;
    executionId: string;
    operationId: string;
    planKind: string;
  }> = [];

  private readonly blocks = new Map<string, BlockId>();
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
    this.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-mc08-"));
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

    this.writeTokenFiles();
  }

  private writeTokenFiles(): void {
    fs.writeFileSync(this.tokenPath, `${this.bridgeToken}\n`, { mode: 0o600 });
    fs.chmodSync(this.tokenPath, 0o600);
    fs.writeFileSync(this.secretPath, `${this.bridgeSecret}\n`, { mode: 0o600 });
    fs.chmodSync(this.secretPath, 0o600);
    fs.writeFileSync(this.writeTokenPath, `${this.writeApprovalToken}\n`, { mode: 0o600 });
    fs.chmodSync(this.writeTokenPath, 0o600);
  }

  public writeConfigFile(opts: { readOnly?: boolean; worldOverride?: string } = {}): string {
    const name = opts.readOnly === true ? "ro-config.json" : "rw-config.json";
    const cfgPath = path.join(this.cfgDir, name);
    const payload: Record<string, unknown> = {
      version: MINECRAFT_CLI_CONFIG_VERSION,
      bridgeSocketPath: this.socketPath,
      tokenFilePath: this.tokenPath,
      secretFilePath: this.secretPath,
      expectedCanonicalWorldId: opts.worldOverride ?? this.canonicalWorldId,
      worldAliases: ["mc-test"],
      allowedRegion: {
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

  public async stop(cleanupDir = false): Promise<void> {
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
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
      this.handshakeCount += 1;
      if (p["token"] !== this.bridgeToken) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: { code: "FORBIDDEN", message: "Invalid bridge token", retryable: false },
        });
        return false;
      }
      if (
        p["expectedCanonicalWorldId"] !== undefined &&
        p["expectedCanonicalWorldId"] !== this.canonicalWorldId
      ) {
        this.reply(socket, req.requestId, {
          ok: false,
          error: { code: "FORBIDDEN", message: "World identity mismatch", retryable: false },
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
          canonicalWorldId: this.canonicalWorldId,
          worldName: "mock_mc08_world",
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
      const region = p["region"] as Region;
      const observationId = String(p["observationId"]);
      const startedAt = String(p["startedAt"]);
      const cells: Cell[] = [];
      for (let y = region.min.y; y <= region.max.y; y += 1) {
        for (let x = region.min.x; x <= region.max.x; x += 1) {
          for (let z = region.min.z; z <= region.max.z; z += 1) {
            const key = positionKey({ x, y, z });
            cells.push({
              position: { x, y, z },
              block: this.blocks.get(key) ?? AIR_BLOCK_ID,
            });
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
        planKind: recGuard !== undefined ? "RECOVERY" : "BUILD",
      });

      const current = this.blocks.get(key) ?? AIR_BLOCK_ID;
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

      if (after === AIR_BLOCK_ID) {
        this.blocks.delete(key);
      } else {
        this.blocks.set(key, after);
      }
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

      if (this.dropNextApply) {
        this.dropNextApply = false;
        socket.destroy();
        return false;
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
      return true;
    }

    if (req.method === "world.resolveWrite") {
      const operationId = String(p["operationId"]);
      const rec = this.ops.get(operationId);
      if (rec !== undefined) {
        const closureEvidence = computeMinecraftClosureEvidence(this.bridgeSecret, {
          serverInstanceId: this.serverInstanceId,
          canonicalWorldId: this.canonicalWorldId,
          operationId,
          outcome: rec.outcome,
          closedAt: rec.closedAt,
          causalSeq: rec.causalSeq,
          ...(rec.ownershipEvidence !== undefined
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
            outcome: rec.outcome,
            causalSeq: rec.causalSeq,
            closedAt: rec.closedAt,
            closureEvidence,
            ...(rec.ownershipEvidence !== undefined
              ? { ownershipEvidence: rec.ownershipEvidence }
              : {}),
          },
        });
        return true;
      }
      this.causalSeq += 1;
      const closedAt = new Date().toISOString();
      const closureEvidence = computeMinecraftClosureEvidence(this.bridgeSecret, {
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        operationId,
        outcome: "NOT_APPLIED",
        closedAt,
        causalSeq: this.causalSeq,
      });
      this.reply(socket, req.requestId, {
        ok: true,
        value: {
          evidenceVersion: "2",
          worldId: this.canonicalWorldId,
          operationId,
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          causalSeq: this.causalSeq,
          closedAt,
          closureEvidence,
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
        (this.blocks.get(own.posKey) ?? AIR_BLOCK_ID) === block;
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

const activeBridges: LocalMockMcBridge[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "vm-mc08-svc-"): string {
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

async function waitForPhase(
  runtimeDir: string,
  taskId: string,
  phases: readonly string[],
  timeoutMs = 8_000,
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
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(
      `Timed out waiting for ${taskId} -> ${phases.join("|")} (last=${lastView?.phase}, err=${JSON.stringify(lastView?.latestError)})`,
    );
  } finally {
    await conn.value.close();
  }
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) await h.shutdown();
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

describe("M3 08 Minecraft Profile Service & CLI Integration (Mock Bridge)", () => {
  it("enforces fail-closed startup without simulation fallback, lock-before-handshake on duplicate world services, and read-only config protection", async () => {
    const bridge = new LocalMockMcBridge();
    activeBridges.push(bridge);
    const rwCfg = bridge.writeConfigFile({ readOnly: false });
    const dataDir = makeTempDir("vm-mc08-data-");
    const rt1 = makeTempDir("vm-mc08-rt1-");
    const rt2 = makeTempDir("vm-mc08-rt2-");

    // 1. Bridge NOT started -> host.start() fails closed (WORLD_UNAVAILABLE) without falling back to simulation
    const downBundle = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir: rt1 });
    expect(downBundle.ok).toBe(true);
    if (!downBundle.ok) return;
    const downStart = await downBundle.value.host.start();
    expect(downStart.ok).toBe(false);
    if (!downStart.ok) expect(downStart.error.code).toBe("WORLD_UNAVAILABLE");

    // 2. Start bridge -> primary service starts cleanly
    await bridge.start();
    const primaryRes = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir: rt1 });
    expect(primaryRes.ok).toBe(true);
    if (!primaryRes.ok) return;
    activeHosts.push(primaryRes.value.host);
    const started1 = await primaryRes.value.host.start();
    expect(started1.ok).toBe(true);
    const handshakesAfterPrimary = bridge.handshakeCount;
    expect(handshakesAfterPrimary).toBe(1);

    // 3. Duplicate service targeting SAME world (same dataDir, different runtimeDir) MUST fail at world.lock
    //    BEFORE touching Paper's UDS socket (0 additional handshakes!)
    const dupRes = createMinecraftServiceHost({ configPath: rwCfg, dataDir, runtimeDir: rt2 });
    expect(dupRes.ok).toBe(true);
    if (!dupRes.ok) return;
    const dupStart = await dupRes.value.host.start();
    expect(dupStart.ok).toBe(false);
    if (!dupStart.ok) expect(dupStart.error.code).toBe("BUSY");
    expect(bridge.handshakeCount).toBe(handshakesAfterPrimary);

    // 4. Even when productWriteReady=true, direct adapter.apply() outside an approved EXECUTING scope
    //    MUST fail closed with APPROVAL_REQUIRED and 0 mutations!
    expect(primaryRes.value.adapter.getBridgeReadiness().productWriteReady).toBe(true);
    const rogueApply = await primaryRes.value.adapter.apply(
      bridge.canonicalWorldId,
      {
        operationId: "op-rogue-no-scope",
        position: { x: 1, y: 3, z: 1 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      },
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    expect(rogueApply.ok).toBe(false);
    if (!rogueApply.ok) expect(rogueApply.error.code).toBe("APPROVAL_REQUIRED");
    expect(bridge.recordedApplies.length).toBe(0);

    await primaryRes.value.host.shutdown();

    // 5. Read-only config reports productWriteReady=false & writeBlockReason=READ_ONLY_CONFIG
    const roCfg = bridge.writeConfigFile({ readOnly: true });
    const roRes = createMinecraftServiceHost({ configPath: roCfg, dataDir, runtimeDir: rt2 });
    expect(roRes.ok).toBe(true);
    if (!roRes.ok) return;
    activeHosts.push(roRes.value.host);
    expect((await roRes.value.host.start()).ok).toBe(true);

    const statusCap = createCaptureIo();
    const stCode = await runCli(
      ["service", "status", "--runtime-dir", rt2, "--json"],
      statusCap.io,
    );
    expect(stCode).toBe(CLI_EXIT_CODES.OK);
    const stJson = JSON.parse(statusCap.stdout[0] ?? "{}") as {
      ok: boolean;
      status: {
        profile: string;
        llmMode: string;
        minecraftBridge: {
          connected: boolean;
          readable: boolean;
          productWriteReady: boolean;
          writeBlockReason?: string;
        };
      };
    };
    expect(stJson.ok).toBe(true);
    expect(stJson.status.profile).toBe("minecraft");
    expect(stJson.status.llmMode).toBe("simulation");
    expect(stJson.status.minecraftBridge.connected).toBe(true);
    expect(stJson.status.minecraftBridge.readable).toBe(true);
    expect(stJson.status.minecraftBridge.productWriteReady).toBe(false);
    expect(stJson.status.minecraftBridge.writeBlockReason).toBe("READ_ONLY_CONFIG");
  });

  it("binds dynamic taskId/executionId across consecutive BUILD, RECOVERY, UNKNOWN quarantine reconcile, and redacts all secrets", async () => {
    const bridge = new LocalMockMcBridge();
    activeBridges.push(bridge);
    await bridge.start();

    const rwCfg = bridge.writeConfigFile({ readOnly: false });
    const dataDir = makeTempDir("vm-mc08-e2e-data-");
    const runtimeDir = makeTempDir("vm-mc08-e2e-rt-");
    const auditLogs: string[] = [];

    const bundleRes = createMinecraftServiceHost({
      configPath: rwCfg,
      dataDir,
      runtimeDir,
      onAuditLog: (ev) => auditLogs.push(JSON.stringify(ev)),
    });
    expect(bundleRes.ok).toBe(true);
    if (!bundleRes.ok) return;
    activeHosts.push(bundleRes.value.host);
    expect((await bundleRes.value.host.start()).ok).toBe(true);

    const allCliText: string[] = [];
    const runJson = async (
      args: string[],
    ): Promise<{ code: number; body: Record<string, unknown> }> => {
      const cap = createCaptureIo();
      const code = await runCli([...args, "--runtime-dir", runtimeDir, "--json"], cap.io);
      allCliText.push(...cap.stdout, ...cap.stderr);
      return { code, body: JSON.parse(cap.stdout[0] ?? "{}") as Record<string, unknown> };
    };

    // 1. Task 1: 2-block marker BUILD in (10,3,10):(11,3,10) (auto-selects minecraft world when --world omitted!)
    const p1 = await runJson(["prepare", "--goal", "돌 표식 블록", "--region", "10,3,10:11,3,10"]);
    expect(p1.code).toBe(CLI_EXIT_CODES.OK);
    const task1Id = (p1.body["receipt"] as { taskId: string }).taskId;
    const view1 = await waitForPhase(runtimeDir, task1Id, ["AWAITING_APPROVAL"]);
    expect(view1.plan?.operations.length).toBe(2);
    expect(bridge.recordedApplies.length).toBe(0); // 0 writes before approval!

    const appr1 = await runJson([
      "approve",
      task1Id,
      "--confirm-plan-hash",
      view1.plan?.hash ?? "",
      "--confirm-revision",
      String(view1.revision),
      "--confirm-yes",
    ]);
    expect(appr1.code).toBe(CLI_EXIT_CODES.OK);
    const appr1Id = (appr1.body["approval"] as { approvalId: string }).approvalId;

    const ex1 = await runJson(["execute", task1Id, "--approval", appr1Id]);
    expect(ex1.code).toBe(CLI_EXIT_CODES.OK);
    expect(bridge.recordedApplies.length).toBe(2);
    expect(bridge.recordedApplies[0]?.taskId).toBe(task1Id);
    expect(bridge.recordedApplies[0]?.executionId).toBeTruthy();

    // 2. Task 2: consecutive BUILD in (20,3,20):(20,3,20) gets distinct dynamic taskId & executionId
    const p2 = await runJson(["prepare", "--goal", "stone marker", "--region", "20,3,20:20,3,20"]);
    expect(p2.code).toBe(CLI_EXIT_CODES.OK);
    const task2Id = (p2.body["receipt"] as { taskId: string }).taskId;
    expect(task2Id).not.toBe(task1Id);
    const view2 = await waitForPhase(runtimeDir, task2Id, ["AWAITING_APPROVAL"]);
    const appr2 = await runJson([
      "approve",
      task2Id,
      "--confirm-plan-hash",
      view2.plan?.hash ?? "",
      "--confirm-revision",
      String(view2.revision),
      "--confirm-yes",
    ]);
    expect(appr2.code).toBe(CLI_EXIT_CODES.OK);
    const ex2 = await runJson([
      "execute",
      task2Id,
      "--approval",
      (appr2.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(ex2.code).toBe(CLI_EXIT_CODES.OK);
    expect(bridge.recordedApplies[2]?.taskId).toBe(task2Id);
    expect(bridge.recordedApplies[2]?.executionId).not.toBe(bridge.recordedApplies[0]?.executionId);

    // 3. Task 1 RECOVERY via CLI -> uses ActiveRecoveryVerificationScope + RecoveryGuard!
    const recPrep = await runJson(["recover", task1Id]);
    expect(recPrep.code).toBe(CLI_EXIT_CODES.OK);
    const recTaskId = (recPrep.body["receipt"] as { taskId: string }).taskId;
    const recView = await waitForPhase(runtimeDir, recTaskId, ["AWAITING_APPROVAL"]);
    expect(recView.plan?.kind).toBe("RECOVERY");
    expect(recView.plan?.operations.length).toBe(2);

    const recAppr = await runJson([
      "approve",
      recTaskId,
      "--confirm-plan-hash",
      recView.plan?.hash ?? "",
      "--confirm-revision",
      String(recView.revision),
      "--confirm-yes",
    ]);
    expect(recAppr.code).toBe(CLI_EXIT_CODES.OK);
    const recEx = await runJson([
      "execute",
      recTaskId,
      "--approval",
      (recAppr.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(recEx.code).toBe(CLI_EXIT_CODES.OK);

    // 4. UNKNOWN write -> QUARANTINED -> service status flips productWriteReady=false -> reconcile releases quarantine!
    const p3 = await runJson(["prepare", "--goal", "stone marker", "--region", "25,3,25:25,3,25"]);
    const task3Id = (p3.body["receipt"] as { taskId: string }).taskId;
    const view3 = await waitForPhase(runtimeDir, task3Id, ["AWAITING_APPROVAL"]);
    const appr3 = await runJson([
      "approve",
      task3Id,
      "--confirm-plan-hash",
      view3.plan?.hash ?? "",
      "--confirm-revision",
      String(view3.revision),
      "--confirm-yes",
    ]);
    bridge.dropNextApply = true;
    const ex3 = await runJson([
      "execute",
      task3Id,
      "--approval",
      (appr3.body["approval"] as { approvalId: string }).approvalId,
    ]);
    expect(ex3.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);

    const stQ = await runJson(["service", "status"]);
    const stQBridge = (
      stQ.body["status"] as {
        minecraftBridge: { productWriteReady: boolean; writeBlockReason?: string };
      }
    ).minecraftBridge;
    expect(stQBridge.productWriteReady).toBe(false);
    expect(stQBridge.writeBlockReason).toBe("WORLD_QUARANTINED");

    const recQ = await runJson(["reconcile", task3Id]);
    expect(recQ.code).toBe(CLI_EXIT_CODES.OK);
    expect((recQ.body["result"] as { quarantineReleased: boolean }).quarantineReleased).toBe(true);

    const stAfter = await runJson(["service", "status"]);
    expect(
      (stAfter.body["status"] as { minecraftBridge: { productWriteReady: boolean } })
        .minecraftBridge.productWriteReady,
    ).toBe(true);

    // 5. Secret redaction audit across ALL CLI outputs & audit logs
    const combined = [...allCliText, ...auditLogs].join("\n");
    for (const secret of [bridge.bridgeToken, bridge.bridgeSecret, bridge.writeApprovalToken]) {
      expect(combined).not.toContain(secret);
    }
    expect(combined).not.toMatch(/mcown-v2-[0-9a-f]{64}/);
  });
});
