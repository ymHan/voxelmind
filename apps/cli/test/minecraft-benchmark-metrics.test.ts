import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
import { FileJournal, recoverWorldOnRestart } from "@voxelmind/journal-store";
import {
  MC_BRIDGE_MAX_MESSAGE_BYTES,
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
  sortCellsCanonical,
  type BlockId,
  type Cell,
  type Design,
  type LlmPort,
  type Policy,
  type Region,
} from "@voxelmind/shared";
import { MockWorldAdapter } from "@voxelmind/test-support";
import { LinuxFlockWorldLockPort } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";
import { SimulationLlmAdapter } from "../src/index.js";

class ControlledClock implements MonotonicWallClock {
  private monoMs: number;
  private wallMs: number;

  constructor(initialWallMs: number, initialMonoMs = 10_000) {
    this.wallMs = initialWallMs;
    this.monoMs = initialMonoMs;
  }

  public nowMonoMs(): number {
    return this.monoMs;
  }

  public nowWallMs(): number {
    return this.wallMs;
  }

  public nowIso(): string {
    return new Date(this.wallMs).toISOString();
  }

  public advance(ms: number): void {
    this.monoMs += ms;
    this.wallMs += ms;
  }
}

class ControlledScheduler implements TimerScheduler {
  private readonly clock: ControlledClock;
  private readonly timers: Array<{ dueMs: number; cb: () => void; cancelled: boolean }> = [];

  constructor(clock: ControlledClock) {
    this.clock = clock;
  }

  public schedule(delayMs: number, callback: () => void): TimerHandle {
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
      dueMs: this.clock.nowMonoMs() + Math.max(0, delayMs),
      cb: callback,
      cancelled: false,
    };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }

  public flushDue(): void {
    const now = this.clock.nowMonoMs();
    for (const t of [...this.timers]) {
      if (!t.cancelled && t.dueMs <= now) {
        t.cancelled = true;
        t.cb();
      }
    }
  }
}

function makeFixedSolidDesign(region: Region): Design {
  const cells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        cells.push({
          position: { x, y, z },
          block: y === region.min.y ? "minecraft:stone" : "minecraft:oak_planks",
        });
      }
    }
  }
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    region,
    target: sortCellsCanonical(cells),
  };
}

class MockTimeoutAndOverflowBridge {
  public readonly dir: string;
  public readonly socketPath: string;
  public readonly tokenPath: string;
  public readonly secretPath: string;
  public readonly serverInstanceId = randomUUID();
  public readonly worldUid = randomUUID();
  public readonly dimensionKey = "minecraft:overworld";
  public readonly canonicalWorldId: string;
  public readonly bridgeToken = randomBytes(32).toString("hex");
  public readonly bridgeSecret = randomBytes(32).toString("hex");
  public readonly writeApprovalToken = randomBytes(32).toString("hex");
  public readonly authorizedPlanId = "bench11-at08-plan";

  public sessionEpoch = 1;
  public causalSeq = 0;
  public applyCallCount = 0;
  public hangApplyOnCallIndex: number | undefined;
  public emitOversizedReadResponse = false;

  private server: net.Server | undefined;
  private readonly blocks = new Map<string, BlockId>();
  private readonly sockets = new Set<net.Socket>();

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-bench11-mock-"));
    fs.chmodSync(this.dir, 0o700);
    this.socketPath = path.join(this.dir, "bridge.sock");
    this.tokenPath = path.join(this.dir, "bridge.token");
    this.secretPath = path.join(this.dir, "bridge.secret");
    fs.writeFileSync(this.tokenPath, `${this.bridgeToken}\n`, { mode: 0o600 });
    fs.writeFileSync(this.secretPath, `${this.bridgeSecret}\n`, { mode: 0o600 });
    this.canonicalWorldId = `mc-paper:${this.serverInstanceId}:${this.worldUid}:${this.dimensionKey}`;
  }

  private sign(prefix: string, canonical: string): string {
    const mac = createHmac("sha256", Buffer.from(this.bridgeSecret, "hex"))
      .update(canonical, "utf8")
      .digest("base64url");
    return `${prefix}-${mac}`;
  }

  private signObs(
    obsId: string,
    region: Region,
    snapHash: string,
    startedAt: string,
    observedAt: string,
    causalSeq: number,
  ): string {
    return computeMinecraftObservationProvenance(this.bridgeSecret, {
      serverInstanceId: this.serverInstanceId,
      canonicalWorldId: this.canonicalWorldId,
      observationId: obsId,
      region,
      snapshotHash: snapHash,
      startedAt,
      observedAt,
      causalSeq,
    });
  }

  private signClosure(
    opId: string,
    outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN",
    closedAt: string,
    causalSeq: number,
    ownershipEvidence?: string,
  ): string {
    return computeMinecraftClosureEvidence(this.bridgeSecret, {
      serverInstanceId: this.serverInstanceId,
      canonicalWorldId: this.canonicalWorldId,
      operationId: opId,
      outcome,
      closedAt,
      causalSeq,
      ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
    });
  }

  async start(): Promise<void> {
    this.server = net.createServer((sock) => {
      this.sockets.add(sock);
      sock.on("close", () => this.sockets.delete(sock));
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as {
            requestId: string;
            method: string;
            payload: Record<string, unknown>;
          };
          this.handle(sock, req);
        }
      });
    });
    await new Promise<void>((res, rej) => {
      this.server?.once("error", rej);
      this.server?.listen(this.socketPath, () => {
        fs.chmodSync(this.socketPath, 0o600);
        res();
      });
    });
  }

  private sendOk(sock: net.Socket, requestId: string, value: Record<string, unknown>): void {
    if (!sock.destroyed) {
      sock.write(
        `${JSON.stringify({ protocolVersion: MC_BRIDGE_PROTOCOL_VERSION, requestId, ok: true, value })}\n`,
      );
    }
  }

  private handle(
    sock: net.Socket,
    req: { requestId: string; method: string; payload: Record<string, unknown> },
  ): void {
    if (req.method === "bridge.handshake") {
      this.sessionEpoch += 1;
      this.sendOk(sock, req.requestId, {
        protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
        mode: "bridge-v1",
        pocMode: false,
        serverInstanceId: this.serverInstanceId,
        worldUid: this.worldUid,
        worldName: "bench11_mock_world",
        dimensionKey: this.dimensionKey,
        canonicalWorldId: this.canonicalWorldId,
        sessionEpoch: this.sessionEpoch,
        minAcceptedSessionEpoch: 1,
        exclusiveEditingStatus: "INTACT",
        ledgersHealthy: true,
        minY: -64,
        maxY: 320,
        causalSeq: this.causalSeq,
        capabilities: {
          conditionalWrite: true,
          exclusiveEditing: true,
          placementWithoutSupport: true,
          readableBlocks: ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
          writableBlocks: ["minecraft:stone", "minecraft:oak_planks"],
          stage06DurableLedgerReady: true,
          stage06ClosureEvidenceReady: true,
          stage06OwnershipLedgerReady: true,
          stage07WorldPortAdapterReady: false,
          stage08CliIntegrationReady: false,
          productWriteReady: false,
        },
      });
      return;
    }

    if (req.method === "bridge.health") {
      this.sendOk(sock, req.requestId, {
        ready: true,
        mode: "bridge-v1",
        sessionEpoch: this.sessionEpoch,
        canonicalWorldId: this.canonicalWorldId,
        worldUid: this.worldUid,
        dimensionKey: this.dimensionKey,
        exclusiveEditing: true,
        exclusiveEditingStatus: "INTACT",
        ledgersHealthy: true,
        causalSeq: this.causalSeq,
        pluginCount: 1,
        unexpectedPluginCount: 0,
        worldLoaded: true,
        productWriteReady: false,
      });
      return;
    }

    if (req.method === "world.readRegion") {
      if (this.emitOversizedReadResponse) {
        const hugePad = "x".repeat(MC_BRIDGE_MAX_MESSAGE_BYTES + 4096);
        sock.write(
          `${JSON.stringify({ protocolVersion: MC_BRIDGE_PROTOCOL_VERSION, requestId: req.requestId, ok: true, value: { pad: hugePad } })}\n`,
        );
        return;
      }
      const region = req.payload["region"] as Region;
      const obsId = req.payload["observationId"] as string;
      const startedAt = req.payload["startedAt"] as string;
      const snapCells: Cell[] = [];
      for (let y = region.min.y; y <= region.max.y; y += 1) {
        for (let x = region.min.x; x <= region.max.x; x += 1) {
          for (let z = region.min.z; z <= region.max.z; z += 1) {
            const b = this.blocks.get(`${x},${y},${z}`) ?? AIR_BLOCK_ID;
            snapCells.push({ position: { x, y, z }, block: b });
          }
        }
      }
      const sorted = sortCellsCanonical(snapCells);
      this.causalSeq += 1;
      const observedAt = new Date().toISOString();
      const snapHash = computeSnapshotHash({
        worldId: this.canonicalWorldId,
        region,
        cells: sorted,
      });
      this.sendOk(sock, req.requestId, {
        evidenceVersion: "2",
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        worldUid: this.worldUid,
        dimensionKey: this.dimensionKey,
        observationId: obsId,
        region,
        cells: sorted,
        snapshotHash: snapHash,
        startedAt,
        observedAt,
        causalSeq: this.causalSeq,
        adapterProvenance: this.signObs(
          obsId,
          region,
          snapHash,
          startedAt,
          observedAt,
          this.causalSeq,
        ),
        worldTick: 100 + this.causalSeq,
        scanDurationNanos: 120_000,
        chunkCount: 1,
        executedOnPrimaryThread: true,
      });
      return;
    }

    if (req.method === "world.applyBlock") {
      this.applyCallCount += 1;
      if (this.hangApplyOnCallIndex === this.applyCallCount) {
        // Deliberately withhold reply so per-call 10s timeout triggers deterministically!
        return;
      }
      const pos = req.payload["position"] as { x: number; y: number; z: number };
      const after = req.payload["after"] as BlockId;
      const opId = req.payload["operationId"] as string;
      const before = this.blocks.get(`${pos.x},${pos.y},${pos.z}`) ?? AIR_BLOCK_ID;
      this.blocks.set(`${pos.x},${pos.y},${pos.z}`, after);
      this.causalSeq += 1;
      const closedAt = new Date().toISOString();
      const ownershipEvidence = `mcown-v2-${randomBytes(32).toString("hex")}`;
      this.sendOk(sock, req.requestId, {
        outcome: "APPLIED",
        planKind: "BUILD",
        serverInstanceId: this.serverInstanceId,
        canonicalWorldId: this.canonicalWorldId,
        worldUid: this.worldUid,
        dimensionKey: this.dimensionKey,
        taskId: req.payload["taskId"],
        executionId: req.payload["executionId"],
        operationId: opId,
        position: pos,
        expectedBefore: before,
        requestedAfter: after,
        observedBefore: before,
        observedAfter: after,
        causalSeq: this.causalSeq,
        closedAt,
        closureEvidence: this.signClosure(
          opId,
          "APPLIED",
          closedAt,
          this.causalSeq,
          ownershipEvidence,
        ),
        ownershipEvidence,
        worldTick: 100 + this.causalSeq,
        executedOnPrimaryThread: true,
        threadName: "Server thread",
        deduplicatedReplay: false,
      });
    }
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => {
      if (!this.server) return r();
      this.server.close(() => r());
    });
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

const cleanupFns: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) await fn();
  }
});

describe("M3 11/12 Benchmark Metrics, Design Ceilings, AT-08 Timeouts & 256 KiB Limit", () => {
  it("computes exact latency statistics and redacts all sensitive bridge/evidence tokens", async () => {
    const metricsModuleUrl = pathToFileURL(
      path.resolve(process.cwd(), "../../tests/helpers/minecraft-benchmark-metrics.mjs"),
    ).href;
    const { redactBenchmarkSecrets, computeStats } = (await import(metricsModuleUrl)) as {
      computeStats: (vals: readonly number[]) => {
        count: number;
        min: number;
        max: number;
        median: number;
        p95: number;
        stdDevSample: number;
        outlierCount: number;
      };
      redactBenchmarkSecrets: (text: string, extra?: readonly string[]) => string;
    };
    const modStats = computeStats([48, 50, 51, 52, 120]);
    expect(modStats.count).toBe(5);
    expect(modStats.min).toBe(48);
    expect(modStats.max).toBe(120);
    expect(modStats.median).toBe(51);
    expect(modStats.p95).toBeGreaterThan(100);
    expect(modStats.stdDevSample).toBeGreaterThan(25);
    expect(modStats.outlierCount).toBe(1);

    const fakeWat = "secret-wat-value-1234567890abcdef";
    const sampleJson = JSON.stringify({
      token: "tok-raw-secret-99999999",
      writeApprovalToken: fakeWat,
      own: "mcown-v2-AbCdEf1234567890",
      cls: "mccls-v2-ZyXwVu0987654321",
      obs: "mcobs-v2-QwErTy1122334455",
      appr: "appr-12345678-abcd",
    });
    const redacted = redactBenchmarkSecrets(sampleJson, [fakeWat]);
    expect(redacted).not.toContain(fakeWat);
    expect(redacted).not.toContain("tok-raw-secret-99999999");
    expect(redacted).not.toContain("mcown-v2-AbCdEf");
    expect(redacted).not.toContain("mccls-v2-ZyXwVu");
    expect(redacted).not.toContain("mcobs-v2-QwErTy");
    expect(redacted).not.toContain("appr-12345678");
  });

  it("verifies SimulationLlmAdapter 80-block ceiling and Policy compliance of 256 & 512 benchmark designs", async () => {
    const worldId = "mc-paper:srv:wld:minecraft:overworld";
    const policy: Policy = {
      version: "minecraft-policy-v1",
      worldId,
      region: { min: { x: -64, y: -64, z: -64 }, max: { x: 96, y: 319, z: 96 } },
      allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
      maxAxis: 16,
      maxVolume: 4096,
      maxChanges: 512,
      maxExecutionMs: 120_000,
      maxCallMs: 10_000,
      maxModelCalls: 2,
      maxTokens: 8_000,
    };

    const prodLlm = new SimulationLlmAdapter();
    const r256: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 3, z: 7 } };
    const prodMarkerRes = await prodLlm.generateDesign({
      goal: "돌 표식 블록",
      worldState: {
        worldId,
        region: r256,
        encoding: "default-exceptions-v1",
        defaultBlock: AIR_BLOCK_ID,
        exceptions: [],
      },
      allowedBlocks: policy.allowedBlocks,
      remainingCalls: 2,
      remainingTokens: 8000,
      signal: new AbortController().signal,
    });
    expect(prodMarkerRes.ok).toBe(false);
    if (!prodMarkerRes.ok) {
      expect(prodMarkerRes.error.code).toBe("NEEDS_INPUT");
    }

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-bench11-pol-"));
    cleanupFns.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockWorld = new MockWorldAdapter();
    const reg = WorldRegistry.create([{ canonicalWorldId: worldId }]);
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    const boundary = createSignedConfirmationBoundary();
    const fixedLlm: LlmPort = {
      generateDesign: async (inp) =>
        ok({
          design: makeFixedSolidDesign(inp.worldState.region),
          usage: { inputTokens: 200, outputTokens: 500 },
        }),
    };
    const svc = new AgentCoreService({
      dataDir,
      principalId: "local:bench-policy",
      registry: reg.value,
      worldLockPort: new LinuxFlockWorldLockPort(),
      worldPort: mockWorld,
      llmPort: fixedLlm,
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      journalFactory: (jIn) =>
        ok(
          new FileJournal({
            dataDir: jIn.dataDir,
            canonicalWorldId: jIn.canonicalWorldId,
            ownership: jIn.ownership,
            onOwnershipLost: jIn.onOwnershipLost,
          }),
        ),
      restartRecoverer: async ({ journal, worldId: wId }) =>
        recoverWorldOnRestart({ journal: journal as FileJournal, worldId: wId }),
    });
    expect((await svc.start()).ok).toBe(true);
    cleanupFns.push(async () => {
      await svc.shutdown();
    });

    for (const [region, expectedOps] of [
      [r256, 256],
      [{ min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } } as Region, 512],
    ] as const) {
      const pRes = await svc.prepareForPrincipal(
        "local:bench-policy",
        { goal: `${expectedOps}블록 고정 구조물`, worldId, region },
        `req-pol-${expectedOps}`,
        new AbortController().signal,
      );
      expect(pRes.ok).toBe(true);
      if (!pRes.ok) return;
      let view = await svc.getForPrincipal("local:bench-policy", pRes.value.taskId);
      for (let i = 0; i < 40 && view.ok && view.value.phase !== "AWAITING_APPROVAL"; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        view = await svc.getForPrincipal("local:bench-policy", pRes.value.taskId);
      }
      expect(view.ok ? { phase: view.value.phase, err: view.value.latestError } : view).toEqual({
        phase: "AWAITING_APPROVAL",
        err: undefined,
      });
      if (!view.ok || !view.value.plan) return;
      expect(view.value.plan.operations.length).toBe(expectedOps);
      expect(view.value.plan.target.length).toBe(expectedOps);
      await svc.cancelForPrincipal("local:bench-policy", pRes.value.taskId);
    }
  });

  it("AT-08: enforces 10s per-call timeout on MinecraftWorldAdapter -> TIMEOUT/PARTIAL with 0 post-deadline world calls", async () => {
    const bridge = new MockTimeoutAndOverflowBridge();
    await bridge.start();
    cleanupFns.push(() => bridge.close());

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-bench11-at08-"));
    cleanupFns.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const vClock = new ControlledClock(Date.parse("2026-12-22T06:00:00.000Z"), 10_000);
    const vScheduler = new ControlledScheduler(vClock);
    const jClock = { now: () => vClock.nowIso(), nowMs: () => vClock.nowWallMs() };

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
          activeScope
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
    cleanupFns.push(() => adapter.close());
    expect((await adapter.connect()).ok).toBe(true);

    const policy: Policy = {
      version: "minecraft-policy-v1",
      worldId: bridge.canonicalWorldId,
      region: { min: { x: -16, y: -64, z: -16 }, max: { x: 16, y: 319, z: 16 } },
      allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
      maxAxis: 16,
      maxVolume: 4096,
      maxChanges: 512,
      maxExecutionMs: 120_000,
      maxCallMs: 10_000,
      maxModelCalls: 2,
      maxTokens: 8_000,
    };
    const reg = WorldRegistry.create([{ canonicalWorldId: bridge.canonicalWorldId }]);
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const boundary = createSignedConfirmationBoundary();
    const region4: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } };
    const fixedLlm: LlmPort = {
      generateDesign: async () =>
        ok({
          design: makeFixedSolidDesign(region4),
          usage: { inputTokens: 100, outputTokens: 100 },
        }),
    };

    const verifyClosure = (
      c: Parameters<NonNullable<ReturnType<MinecraftWorldAdapter["getClosureProofVerifier"]>>>[0],
    ) => {
      const fn = adapter.getClosureProofVerifier();
      return fn !== undefined ? fn(c) : { valid: false as const, reason: "missing" };
    };
    const verifyObs = (
      r: Parameters<
        NonNullable<ReturnType<MinecraftWorldAdapter["getObservationProvenanceVerifier"]>>
      >[0],
    ) => {
      const fn = adapter.getObservationProvenanceVerifier();
      return fn !== undefined ? fn(r) : { valid: false as const, reason: "missing" };
    };

    const svc = new AgentCoreService({
      dataDir,
      principalId: "local:at08-owner",
      registry: reg.value,
      worldLockPort: new LinuxFlockWorldLockPort(),
      worldPort: adapter,
      llmPort: fixedLlm,
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      clock: vClock,
      timerScheduler: vScheduler,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
      onExecutionScopeChanged: (s) => {
        activeScope = s;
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
            clock: jClock,
            closureProofVerifier: verifyClosure,
            observationProvenanceVerifier: verifyObs,
          }),
        ),
      restartRecoverer: async ({ journal, worldId }) =>
        recoverWorldOnRestart({ journal: journal as FileJournal, worldId, clock: jClock }),
    });
    expect((await svc.start()).ok).toBe(true);
    cleanupFns.push(async () => {
      await svc.shutdown();
    });

    const prep = await svc.prepareForPrincipal(
      "local:at08-owner",
      { goal: "4블록 타임아웃 테스트", worldId: bridge.canonicalWorldId, region: region4 },
      "req-at08-1",
      new AbortController().signal,
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const taskId = prep.value.taskId;

    let view = await svc.getForPrincipal("local:at08-owner", taskId);
    for (let i = 0; i < 40 && view.ok && view.value.phase !== "AWAITING_APPROVAL"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      view = await svc.getForPrincipal("local:at08-owner", taskId);
    }
    expect(view.ok ? { phase: view.value.phase, err: view.value.latestError } : view).toEqual({
      phase: "AWAITING_APPROVAL",
      err: undefined,
    });
    if (!view.ok) return;
    const prev = buildVerifiedPlanPreview(view.value);
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;

    const appr = await svc.issueApprovalForPrincipal("local:at08-owner", {
      taskId,
      planHash: prev.value.planHash,
      expectedRevision: prev.value.revision,
      confirmation: boundary.confirmPreview({
        principalId: "local:at08-owner",
        preview: prev.value,
        confirmedAt: vClock.nowIso(),
      }),
    });
    expect(appr.ok).toBe(true);
    if (!appr.ok) return;

    bridge.hangApplyOnCallIndex = 2;
    const execPromise = svc.executeForPrincipal(
      "local:at08-owner",
      taskId,
      appr.value.approvalId,
      new AbortController().signal,
    );

    for (let i = 0; i < 80 && bridge.applyCallCount < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(bridge.applyCallCount).toBe(2);

    vClock.advance(10_001);
    vScheduler.flushDue();

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;

    const summary = "confirmedApplied" in execRes.value ? execRes.value : execRes.value.result;
    expect(summary).toBeDefined();
    if (!summary) return;

    expect(summary.status).toBe("PARTIAL");
    expect(summary.confirmedApplied.length).toBe(1);
    expect(summary.unknown.length).toBe(1);
    expect(summary.errors.some((e) => e.code === "TIMEOUT" || e.code === "WRITE_UNKNOWN")).toBe(
      true,
    );
    expect(bridge.applyCallCount).toBe(2); // 0 post-deadline world calls!
  });

  it("explicitly rejects >256 KiB world.readRegion response frame without returning partial Snapshot", async () => {
    const bridge = new MockTimeoutAndOverflowBridge();
    bridge.emitOversizedReadResponse = true;
    await bridge.start();
    cleanupFns.push(() => bridge.close());

    const adapterRes = MinecraftWorldAdapter.create({
      socketPath: bridge.socketPath,
      tokenFilePath: bridge.tokenPath,
      secretFilePath: bridge.secretPath,
      expectedCanonicalWorldId: bridge.canonicalWorldId,
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    const adapter = adapterRes.value;
    cleanupFns.push(() => adapter.close());
    expect((await adapter.connect()).ok).toBe(true);

    const obsRes = await adapter.readWithEvidence(
      bridge.canonicalWorldId,
      { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      new AbortController().signal,
    );
    expect(obsRes.ok).toBe(false);
    if (!obsRes.ok) {
      expect(["WORLD_UNAVAILABLE", "LIMIT_EXCEEDED", "INVALID_INPUT"]).toContain(obsRes.error.code);
    }
  });
});
