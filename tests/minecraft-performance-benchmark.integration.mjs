import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { FileJournal, createNodeStorageIo } from "../packages/journal-store/dist/index.js";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";
import { LinuxFlockWorldLockPort } from "../packages/world-lock/dist/index.js";
import {
  BENCH_ROOT,
  aggregateScaleRuns,
  bootstrapBenchServer,
  createBenchEnv,
  getStorageSizes,
  runSingleMeasuredTask,
  startInstrumentedService,
  startPaperServer,
  waitTaskPhase,
} from "./helpers/minecraft-benchmark-runner.mjs";
import { writeBenchmarkArtifacts } from "./helpers/minecraft-benchmark-report.mjs";

const REPO_ROOT = process.cwd();
const ASSETS_OUT_DIR = path.join(REPO_ROOT, "docs", "assets", "m3-performance");
const RESULTS_DIR = path.join(BENCH_ROOT, "results");

const HOUSE_GOAL = "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.";
const HOUSE_REGION = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } };

const REGIONS_256 = [
  { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 3, z: 7 } }, // warm-up
  { min: { x: 10, y: 0, z: 0 }, max: { x: 17, y: 3, z: 7 } }, // run 1
  { min: { x: 20, y: 0, z: 0 }, max: { x: 27, y: 3, z: 7 } }, // run 2
  { min: { x: 30, y: 0, z: 0 }, max: { x: 37, y: 3, z: 7 } }, // run 3
  { min: { x: 40, y: 0, z: 0 }, max: { x: 47, y: 3, z: 7 } }, // run 4
  { min: { x: 50, y: 0, z: 0 }, max: { x: 57, y: 3, z: 7 } }, // run 5
];

const REGIONS_512 = [
  { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } }, // warm-up
  { min: { x: 10, y: 0, z: 0 }, max: { x: 17, y: 7, z: 7 } }, // run 1
  { min: { x: 20, y: 0, z: 0 }, max: { x: 27, y: 7, z: 7 } }, // run 2
  { min: { x: 30, y: 0, z: 0 }, max: { x: 37, y: 7, z: 7 } }, // run 3
  { min: { x: 40, y: 0, z: 0 }, max: { x: 47, y: 7, z: 7 } }, // run 4
  { min: { x: 50, y: 0, z: 0 }, max: { x: 57, y: 7, z: 7 } }, // run 5
];

/**
 * Mode 1: Zero-write preview setup (Section 8 explicit approval boundary).
 * Bootstraps reference-80, scale-256, and scale-512 preview plans (0 block mutations!)
 * and prints canonicalWorldId, region, plannedOperations, and planHash for user review.
 */
async function cmdPreparePreview() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true, mode: 0o700 });
  const previews = [];

  const specs = [
    {
      name: "reference-80",
      port: 25590,
      worldName: "bench11_ref80_world",
      useFixedLlm: false,
      goal: HOUSE_GOAL,
      region: HOUSE_REGION,
      expectedOps: 80,
      plannedRuns: "1 warm-up + 5 measured BUILDs + 5 measured RECOVERIEs",
    },
    {
      name: "scale-256",
      port: 25591,
      worldName: "bench11_s256_world",
      useFixedLlm: true,
      goal: "256블록 벤치마크 고정 구조물",
      region: REGIONS_256[0],
      expectedOps: 256,
      plannedRuns: "1 warm-up + 5 measured BUILDs (6 disjoint 8x4x8 regions)",
    },
    {
      name: "scale-512",
      port: 25592,
      worldName: "bench11_s512_world",
      useFixedLlm: true,
      goal: "512블록 벤치마크 고정 구조물",
      region: REGIONS_512[0],
      expectedOps: 512,
      plannedRuns: "1 warm-up + 5 measured BUILDs (6 disjoint 8x8x8 regions)",
    },
  ];

  for (const sp of specs) {
    const env = createBenchEnv(sp.name, sp.port, sp.worldName);
    let boot = null;
    let svc = null;
    try {
      boot = await bootstrapBenchServer(env, { cleanReset: true });
      svc = await startInstrumentedService(env, boot.cfgPath, sp.useFixedLlm);
      const pRes = await svc.client.prepare(
        { goal: sp.goal, worldId: boot.canonicalWorldId, region: sp.region },
        `req-preview-${sp.name}`,
      );
      assert.equal(pRes.ok, true, `Preview prepare failed for ${sp.name}`);
      const view = await waitTaskPhase(svc.client, pRes.value.taskId, ["AWAITING_APPROVAL"]);
      assert.equal(view.plan.operations.length, sp.expectedOps);
      const ledgerBytes = getStorageSizes(env).bridgeLedgerBytes;
      assert.equal(ledgerBytes, 0, "Zero writes MUST occur before approval");

      previews.push({
        scaleName: sp.name,
        port: sp.port,
        worldName: sp.worldName,
        canonicalWorldId: boot.canonicalWorldId,
        llmProvider: sp.useFixedLlm
          ? "BenchmarkFixedDesignLlmPort (test-only)"
          : "SimulationLlmAdapter (production)",
        sampleRegion: sp.region,
        targetCells: view.plan.target.length,
        plannedOperations: view.plan.operations.length,
        sampleTaskId: view.taskId,
        samplePlanHash: view.plan.hash,
        revision: view.revision,
        plannedRuns: sp.plannedRuns,
        bridgeLedgerBytesBeforeApproval: ledgerBytes,
      });

      await svc.close();
      svc = null;
      await boot.tap.close();
      await boot.paper.stopClean();
      boot = null;
    } finally {
      if (svc) await svc.close().catch(() => undefined);
      if (boot) {
        await boot.tap.close().catch(() => undefined);
        await boot.paper.killHard().catch(() => undefined);
      }
    }
  }

  const out = {
    preparedAt: new Date().toISOString(),
    totalWorldsPrepared: previews.length,
    totalBlockMutationsBeforeApproval: 0,
    previews,
  };
  fs.writeFileSync(path.join(RESULTS_DIR, "preview.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

async function runScale80Suite() {
  const env = createBenchEnv("reference-80", 25590, "bench11_ref80_world");
  let boot = null;
  let svc = null;
  try {
    boot = await bootstrapBenchServer(env, { cleanReset: true });
    svc = await startInstrumentedService(env, boot.cfgPath, false); // 100% production SimulationLlmAdapter!
    const tpsBefore = await boot.paper.queryTpsMspt();

    // 1 warm-up BUILD + RECOVERY (excluded from 5 measured runs)
    const warmBuild = await runSingleMeasuredTask({
      env,
      svc,
      tap: boot.tap,
      paper: boot.paper,
      kind: "BUILD",
      goal: HOUSE_GOAL,
      region: HOUSE_REGION,
      requestId: "bench80-warmup-build",
      expectedOps: 80,
    });
    const warmRec = await runSingleMeasuredTask({
      env,
      svc,
      tap: boot.tap,
      paper: boot.paper,
      kind: "RECOVERY",
      sourceTaskId: warmBuild.taskId,
      requestId: "bench80-warmup-rec",
      expectedOps: 80,
    });

    // 5 measured BUILDs + 5 measured RECOVERIEs on identical clean air (0,0,0)~(4,3,4)!
    const buildRuns = [];
    const recoveryRuns = [];
    for (let i = 1; i <= 5; i += 1) {
      const b = await runSingleMeasuredTask({
        env,
        svc,
        tap: boot.tap,
        paper: boot.paper,
        kind: "BUILD",
        goal: HOUSE_GOAL,
        region: HOUSE_REGION,
        requestId: `bench80-run-${i}-build`,
        expectedOps: 80,
      });
      buildRuns.push(b);

      const rec = await runSingleMeasuredTask({
        env,
        svc,
        tap: boot.tap,
        paper: boot.paper,
        kind: "RECOVERY",
        sourceTaskId: b.taskId,
        requestId: `bench80-run-${i}-rec`,
        expectedOps: 80,
      });
      recoveryRuns.push(rec);
    }

    const tpsAfter = await boot.paper.queryTpsMspt();
    const finalStorage = getStorageSizes(env);

    // Measure clean restart + ledger replay duration
    await svc.close();
    svc = null;
    await boot.tap.close();
    await boot.paper.stopClean();

    const pRestart = startPaperServer(env);
    const paperRestartMs = await pRestart.waitReady(true);
    const ro = MinecraftWorldAdapter.create({
      socketPath: path.join(env.brt, "bridge.sock"),
      tokenFilePath: path.join(env.brt, "bridge.token"),
      secretFilePath: path.join(env.bdata, "bridge.secret"),
      expectedCanonicalWorldId: boot.canonicalWorldId,
    }).value;
    assert.equal((await ro.connect()).ok, true);
    const healthRes = await ro.health(new AbortController().signal);
    ro.close();
    await pRestart.stopClean();
    boot = null;

    const buildAgg = aggregateScaleRuns(buildRuns, 80);
    const recAgg = aggregateScaleRuns(recoveryRuns, 80);
    return {
      worldName: env.worldName,
      canonicalWorldId: healthRes.ok ? healthRes.value.canonicalWorldId : null,
      llmProvider: "SimulationLlmAdapter (production)",
      warmup: {
        buildExecMs: warmBuild.timingsMs.execTotalMs,
        recoveryExecMs: warmRec.timingsMs.execTotalMs,
      },
      buildSummary: buildAgg.summary,
      perBlockBreakdownMs: buildAgg.perBlockBreakdownMs,
      buildDetailedStats: buildAgg.detailedStats,
      storagePerRunBytes: buildAgg.storagePerRunBytes,
      buildRuns: buildAgg.runsCompact,
      recoverySummary: recAgg.summary,
      recoveryDetailedStats: recAgg.detailedStats,
      recoveryRuns: recAgg.runsCompact,
      paperTpsBefore: tpsBefore,
      paperTpsAfter: tpsAfter,
      finalStorageBytes: finalStorage,
      paperRestartMs,
      extraSecrets: [env.writeApprovalToken],
    };
  } finally {
    if (svc) await svc.close().catch(() => undefined);
    if (boot) {
      await boot.tap.close().catch(() => undefined);
      await boot.paper.killHard().catch(() => undefined);
    }
  }
}

async function runFixedScaleSuite(name, port, worldName, regions, expectedOps) {
  const env = createBenchEnv(name, port, worldName);
  let boot = null;
  let svc = null;
  try {
    boot = await bootstrapBenchServer(env, { cleanReset: true });
    svc = await startInstrumentedService(env, boot.cfgPath, true); // test-only deterministic LlmPort
    const tpsBefore = await boot.paper.queryTpsMspt();

    // 1 warm-up run on regions[0]
    const warmup = await runSingleMeasuredTask({
      env,
      svc,
      tap: boot.tap,
      paper: boot.paper,
      kind: "BUILD",
      goal: `${expectedOps}블록 벤치마크 고정 구조물`,
      region: regions[0],
      requestId: `bench${expectedOps}-warmup`,
      expectedOps,
    });

    // 5 measured runs on disjoint air regions[1..5]
    const buildRuns = [];
    for (let i = 1; i <= 5; i += 1) {
      const b = await runSingleMeasuredTask({
        env,
        svc,
        tap: boot.tap,
        paper: boot.paper,
        kind: "BUILD",
        goal: `${expectedOps}블록 벤치마크 고정 구조물`,
        region: regions[i],
        requestId: `bench${expectedOps}-run-${i}`,
        expectedOps,
      });
      buildRuns.push(b);
    }

    const tpsAfter = await boot.paper.queryTpsMspt();
    const finalStorage = getStorageSizes(env);

    await svc.close();
    svc = null;
    await boot.tap.close();
    await boot.paper.stopClean();

    const pRestart = startPaperServer(env);
    const paperRestartMs = await pRestart.waitReady(true);
    await pRestart.stopClean();
    boot = null;

    const buildAgg = aggregateScaleRuns(buildRuns, expectedOps);
    return {
      worldName: env.worldName,
      llmProvider: "BenchmarkFixedDesignLlmPort (test-only)",
      warmup: { buildExecMs: warmup.timingsMs.execTotalMs },
      buildSummary: buildAgg.summary,
      perBlockBreakdownMs: buildAgg.perBlockBreakdownMs,
      buildDetailedStats: buildAgg.detailedStats,
      storagePerRunBytes: buildAgg.storagePerRunBytes,
      buildRuns: buildAgg.runsCompact,
      paperTpsBefore: tpsBefore,
      paperTpsAfter: tpsAfter,
      finalStorageBytes: finalStorage,
      paperRestartMs,
      extraSecrets: [env.writeApprovalToken],
    };
  } finally {
    if (svc) await svc.close().catch(() => undefined);
    if (boot) {
      await boot.tap.close().catch(() => undefined);
      await boot.paper.killHard().catch(() => undefined);
    }
  }
}

/**
 * Section 15: Real Paper Observation Performance & 256 KiB Limit Benchmark
 */
async function runObservation256KiBSuite() {
  const env = createBenchEnv("observation", 25593, "bench11_obs_world");
  let boot = null;
  let svc = null;
  try {
    boot = await bootstrapBenchServer(env, { cleanReset: true });
    // Build one 80-block reference house inside (0,0,0)..(4,3,4) so mixed-block observations include real stone + oak_planks + air!
    svc = await startInstrumentedService(env, boot.cfgPath, false);
    await runSingleMeasuredTask({
      env,
      svc,
      tap: boot.tap,
      paper: boot.paper,
      kind: "BUILD",
      goal: HOUSE_GOAL,
      region: HOUSE_REGION,
      requestId: "obs-prep-house",
      expectedOps: 80,
    });

    const adapter = svc.adapter;
    const casesSpec = [
      {
        label: "1 cell (air, 1 chunk)",
        region: { min: { x: 10, y: 10, z: 10 }, max: { x: 10, y: 10, z: 10 } },
      },
      {
        label: "100 cells (house mixed, 1 chunk)",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
      },
      {
        label: "256 cells (8x4x8, 1 chunk)",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 3, z: 7 } },
      },
      {
        label: "512 cells (8x8x8, 1 chunk)",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } },
      },
      {
        label: "1024 cells (16x4x16, 1 chunk)",
        region: { min: { x: 0, y: -2, z: 0 }, max: { x: 15, y: 1, z: 15 } },
      },
      {
        label: "2048 cells (16x8x16, 1 chunk)",
        region: { min: { x: 0, y: -4, z: 0 }, max: { x: 15, y: 3, z: 15 } },
      },
      {
        label: "4096 cells (same chunk, air-heavy)",
        region: { min: { x: 0, y: 10, z: 0 }, max: { x: 15, y: 25, z: 15 } },
      },
      {
        label: "4096 cells (same chunk, superflat+house)",
        region: { min: { x: 0, y: -4, z: 0 }, max: { x: 15, y: 11, z: 15 } },
      },
      {
        label: "4096 cells (2 chunks crossing)",
        region: { min: { x: -1, y: -4, z: 0 }, max: { x: 14, y: 11, z: 15 } },
      },
      {
        label: "4096 cells (4 chunks crossing)",
        region: { min: { x: -8, y: -4, z: -8 }, max: { x: 7, y: 11, z: 7 } },
      },
      {
        label: "4096 cells (negative coords, 4 chunks)",
        region: { min: { x: -24, y: -4, z: -24 }, max: { x: -9, y: 11, z: -9 } },
      },
    ];

    const cases = [];
    for (const c of casesSpec) {
      boot.tap.reset();
      const t0 = performance.now();
      const res = await adapter.readWithEvidence(
        boot.canonicalWorldId,
        c.region,
        new AbortController().signal,
      );
      const totalClientMs = Number((performance.now() - t0).toFixed(3));
      assert.equal(res.ok, true, `Observation failed for ${c.label}: ${JSON.stringify(res)}`);
      const tapSnap = boot.tap.snapshot();
      const ev = tapSnap.readEvents[0];
      assert.ok(ev, `Missing tap readEvent for ${c.label}`);

      const distinctBlocks = new Set(res.value.snapshot.cells.map((cell) => cell.block)).size;
      const solidCount = res.value.snapshot.cells.filter(
        (cell) => cell.block !== "minecraft:air",
      ).length;
      cases.push({
        label: c.label,
        cells: ev.cellCount,
        chunks: ev.chunkCount,
        distinctBlocks,
        solidCount,
        respBytes: ev.respBytes,
        cellsJsonBytes: ev.cellsJsonBytes,
        pctOf256KiB: Number(((ev.respBytes / 262_144) * 100).toFixed(2)),
        scanMs: Number(ev.scanMs.toFixed(3)),
        rpcRttMs: Number(ev.rttMs.toFixed(3)),
        totalClientWithVerifyMs: totalClientMs,
        clientParseHashVerifyMs: Number(Math.max(0, totalClientMs - ev.rttMs).toFixed(3)),
      });
    }

    // Analytical 256 KiB ceiling crossover check for large-digit coordinates (e.g., x=100000, z=100000)
    // and longer vanilla block IDs (exact JSON wire format measurement!)
    const sampleLongCell = JSON.stringify({
      x: -100000,
      y: 120,
      z: -100000,
      block: "minecraft:deepslate_brick_stairs",
    });
    const est4096LargeCoordBytes = 4096 * (Buffer.byteLength(sampleLongCell, "utf8") + 1) + 700;

    await svc.close();
    svc = null;
    await boot.tap.close();
    await boot.paper.stopClean();
    boot = null;

    return {
      limitBytes: 262_144,
      cases,
      largeCoordLongBlockAnalyticalBytes4096: est4096LargeCoordBytes,
      exceeds256KiBAtLargeCoordsOrLongBlocks: est4096LargeCoordBytes > 262_144,
      extraSecrets: [env.writeApprovalToken],
    };
  } finally {
    if (svc) await svc.close().catch(() => undefined);
    if (boot) {
      await boot.tap.close().catch(() => undefined);
      await boot.paper.killHard().catch(() => undefined);
    }
  }
}

/**
 * Section 17: Synthetic Off-World FileJournal Replay Scaling Benchmark (10,000 & 50,000 records
 * + linear projections to 100,000 & 1,000,000). Strictly synthetic — ZERO Minecraft blocks mutated!
 */
async function runSyntheticStorageScalingSuite() {
  const synthDir = path.join(BENCH_ROOT, "storage-synth");
  fs.rmSync(synthDir, { recursive: true, force: true });
  fs.mkdirSync(synthDir, { recursive: true, mode: 0o700 });

  const lockPort = new LinuxFlockWorldLockPort();
  const baseIo = createNodeStorageIo();
  const fastGenIo = {
    ...baseIo,
    fdatasync: () => undefined,
    fsync: () => undefined,
  };

  const results = [];
  for (const recordCount of [10_000, 50_000]) {
    const dir = path.join(synthDir, `n-${recordCount}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const worldId = `mc-paper:synth-server:synth-world-${recordCount}:minecraft:overworld`;

    const leaseRes = await lockPort.acquire({ dataDir: dir, canonicalWorldId: worldId });
    assert.equal(leaseRes.ok, true);
    const lease = leaseRes.value;

    const tGen0 = performance.now();
    const genJournal = new FileJournal({
      dataDir: dir,
      canonicalWorldId: worldId,
      ownership: lease.toOwnershipLease(),
      io: fastGenIo,
    });
    const openGenRes = await genJournal.open();
    assert.equal(openGenRes.ok, true, `openGenRes failed: ${JSON.stringify(openGenRes)}`);
    const taskCount = Math.floor(recordCount / 3);
    for (let t = 1; t <= taskCount; t += 1) {
      const regRes = await genJournal.register(
        {
          kind: "BUILD",
          request: {
            worldId,
            goal: `synth-task-${t}`,
            region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
          },
        },
        "local:synth",
        `req-synth-${t}`,
      );
      assert.equal(regRes.ok, true, `register failed at ${t}: ${JSON.stringify(regRes)}`);
      const c1 = await genJournal.append(regRes.value.taskId, regRes.value.revision, {
        schemaVersion: "2",
        eventId: `ev-synth-cancelling-${t}`,
        at: "2026-12-22T06:00:00.000Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CREATED",
          toPhase: "CANCELLING",
          reason: "CANCELLED",
        },
      });
      assert.equal(c1.ok, true, `cancelling failed at ${t}: ${JSON.stringify(c1)}`);
      const c2 = await genJournal.append(regRes.value.taskId, c1.value.revision, {
        schemaVersion: "2",
        eventId: `ev-synth-cancelled-${t}`,
        at: "2026-12-22T06:00:00.000Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CANCELLING",
          toPhase: "CANCELLED",
          reason: "CANCELLED",
        },
      });
      assert.equal(c2.ok, true, `cancelled failed at ${t}: ${JSON.stringify(c2)}`);
    }
    await genJournal.close();
    const genMs = Number((performance.now() - tGen0).toFixed(2));

    const worldsSub = fs.readdirSync(path.join(dir, "worlds"));
    const journalPath = path.join(dir, "worlds", worldsSub[0], "world.journal");
    const fileSizeBytes = fs.statSync(journalPath).size;

    const heapBefore = process.memoryUsage().heapUsed;
    const tOpen0 = performance.now();
    const coldJournal = new FileJournal({
      dataDir: dir,
      canonicalWorldId: worldId,
      ownership: lease.toOwnershipLease(),
      io: baseIo,
    });
    const openRes = await coldJournal.open();
    const replayMs = Number((performance.now() - tOpen0).toFixed(2));
    const heapAfter = process.memoryUsage().heapUsed;
    assert.equal(
      openRes.ok,
      true,
      `Cold FileJournal.open(${recordCount}) failed: ${JSON.stringify(openRes)}`,
    );
    await coldJournal.close();
    await lease.release();

    results.push({
      recordCount,
      fileSizeMiB: Number((fileSizeBytes / (1024 * 1024)).toFixed(2)),
      bytesPerRecord: Number((fileSizeBytes / recordCount).toFixed(1)),
      generationMs: genMs,
      coldReplayMs: replayMs,
      heapDeltaMiB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)),
      mode: "SYNTHETIC_MEASURED",
    });
  }

  const r50k = results[1];
  for (const target of [100_000, 1_000_000]) {
    const mult = target / r50k.recordCount;
    results.push({
      recordCount: target,
      fileSizeMiB: Number((r50k.fileSizeMiB * mult).toFixed(1)),
      bytesPerRecord: r50k.bytesPerRecord,
      coldReplayMs: Number((r50k.coldReplayMs * mult).toFixed(0)),
      heapDeltaMiB: Number((r50k.heapDeltaMiB * mult).toFixed(1)),
      mode: "ANALYTICAL_PROJECTION_FROM_50K",
    });
  }

  fs.rmSync(synthDir, { recursive: true, force: true });
  return results;
}

async function cmdRunAll() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true, mode: 0o700 });
  const startedAt = new Date().toISOString();

  const savePart = (name, data) => {
    const clean = { ...data };
    delete clean.extraSecrets;
    fs.writeFileSync(path.join(RESULTS_DIR, `${name}.json`), JSON.stringify(clean, null, 2) + "\n");
  };

  const scale80 = await runScale80Suite();
  savePart("scale80", scale80);
  const scale256 = await runFixedScaleSuite(
    "scale-256",
    25591,
    "bench11_s256_world",
    REGIONS_256,
    256,
  );
  savePart("scale256", scale256);
  const scale512 = await runFixedScaleSuite(
    "scale-512",
    25592,
    "bench11_s512_world",
    REGIONS_512,
    512,
  );
  savePart("scale512", scale512);
  const observation = await runObservation256KiBSuite();
  savePart("observation", observation);
  const syntheticStorage = await runSyntheticStorageScalingSuite();
  savePart("syntheticStorage", { syntheticStorage });

  const extraSecrets = [
    ...scale80.extraSecrets,
    ...scale256.extraSecrets,
    ...scale512.extraSecrets,
    ...observation.extraSecrets,
  ];
  delete scale80.extraSecrets;
  delete scale256.extraSecrets;
  delete scale512.extraSecrets;
  delete observation.extraSecrets;

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    environment: {
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      logicalCpus: os.cpus().length,
      totalMemGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.release()}`,
      paperVersion: "1.21.11-133",
      bridgeVersion: "VoxelMindBridge v0.1.0 (mode=bridge-v1)",
      jvmHeap: "-Xms512M -Xmx1G",
      viewDistance: 6,
      simulationDistance: 6,
    },
    scales: {
      scale80,
      scale256,
      scale512,
    },
    observation,
    syntheticStorage,
    verdict: "PASS",
  };

  writeBenchmarkArtifacts(RESULTS_DIR, summary, extraSecrets);
  writeBenchmarkArtifacts(ASSETS_OUT_DIR, summary, extraSecrets);

  console.log(
    JSON.stringify(
      {
        verdict: "PASS",
        scale80Build: scale80.buildSummary,
        scale80Recovery: scale80.recoverySummary,
        scale256Build: scale256.buildSummary,
        scale512Build: scale512.buildSummary,
        observationCases: observation.cases.length,
        syntheticStorage,
        artifactsDir: ASSETS_OUT_DIR,
      },
      null,
      2,
    ),
  );
}

const modeIdx = process.argv.indexOf("--mode");
const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : "prepare-preview";
if (mode === "prepare-preview") {
  await cmdPreparePreview();
} else if (mode === "run") {
  await cmdRunAll();
} else if (mode === "run-synth-only") {
  console.log(JSON.stringify(await runSyntheticStorageScalingSuite(), null, 2));
} else {
  console.error("Usage: --mode prepare-preview | run | run-synth-only");
  process.exit(2);
}
