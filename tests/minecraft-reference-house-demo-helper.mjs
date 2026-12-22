import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MinecraftWorldAdapter } from "../packages/minecraft-adapter/dist/index.js";

const REPO_ROOT = process.cwd();
const STAGE02_SERVER_DIR = path.join(REPO_ROOT, ".local-mc-test", "server");
const BUILD09_ROOT = path.join(REPO_ROOT, ".local-mc-test", "build-09");
const SERVER_DIR = path.join(BUILD09_ROOT, "server");
const PLUGINS_DIR = path.join(SERVER_DIR, "plugins");
const BRIDGE_RT_DIR = path.join(BUILD09_ROOT, "brt");
const BRIDGE_DATA_DIR = path.join(BUILD09_ROOT, "bdata");
const CFG_DIR = path.join(BUILD09_ROOT, "cfg");
const SVC_DATA_DIR = path.join(BUILD09_ROOT, "sdata");
const SVC_RT_DIR = path.join(BUILD09_ROOT, "srt");
const PLUGIN_JAR_SRC = path.join(
  REPO_ROOT,
  "integrations",
  "minecraft-paper-plugin",
  "build",
  "libs",
  "voxelmind-bridge-0.1.0.jar",
);
const CLI_DIST = path.join(REPO_ROOT, "apps", "cli", "dist", "cli.js");
const PORT = 25573;
const WORLD_NAME = "build09_world";
const AUTHORIZED_PLAN_ID = "m3-stage09-reference-house-plan";
const ALLOWED_WRITE_BOUNDS = "-32,-64,-32:32,319,32";
const CHECKPOINT_REGION = "-2,-2,-2:6,5,6";
const BUILD_REGION = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } };
const COMPARE_REGION = { min: { x: -2, y: -2, z: -2 }, max: { x: 6, y: 5, z: 6 } };

function readWorldUidHex(worldDir) {
  const buf = fs.readFileSync(path.join(worldDir, "uid.dat"));
  assert.equal(buf.length, 16);
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function readCanonicalWorldId(dataDir, worldDir) {
  const idJson = JSON.parse(fs.readFileSync(path.join(dataDir, "server-identity.json"), "utf8"));
  const worldUid = readWorldUidHex(worldDir);
  return {
    serverInstanceId: idJson.serverInstanceId,
    worldUid,
    dimensionKey: "minecraft:overworld",
    canonicalWorldId: `mc-paper:${idJson.serverInstanceId}:${worldUid}:minecraft:overworld`,
  };
}

function writeServerProperties() {
  fs.writeFileSync(
    path.join(SERVER_DIR, "server.properties"),
    [
      "server-ip=127.0.0.1",
      `server-port=${PORT}`,
      "online-mode=true",
      "white-list=true",
      "enforce-whitelist=true",
      "max-players=0",
      "enable-rcon=false",
      "enable-query=false",
      "enable-command-block=false",
      "gamemode=creative",
      "force-gamemode=true",
      "difficulty=peaceful",
      `level-name=${WORLD_NAME}`,
      "level-type=minecraft\\:flat",
      "generate-structures=false",
      "spawn-protection=0",
      "pvp=false",
      "allow-flight=true",
      "allow-nether=false",
      "spawn-monsters=false",
      "spawn-animals=false",
      "spawn-npcs=false",
      "view-distance=4",
      "simulation-distance=4",
      "motd=VoxelMind M3-09 Reference House Demo Server",
    ].join("\n") + "\n",
  );
}

function writePluginConfig(mode, writeApprovalToken) {
  const cfgDir = path.join(PLUGINS_DIR, "VoxelMindBridge");
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [`mode=${mode}`, "expectedMinecraftVersion=1.21.11"];
  if (mode === "bridge-v1") {
    lines.push(`runtimeDir=${BRIDGE_RT_DIR}`);
    lines.push(`dataDir=${BRIDGE_DATA_DIR}`);
    lines.push(`worldName=${WORLD_NAME}`);
    lines.push(`authorizedPlanId=${AUTHORIZED_PLAN_ID}`);
    lines.push(`writeApprovalToken=${writeApprovalToken}`);
    lines.push(`allowedWriteBounds=${ALLOWED_WRITE_BOUNDS}`);
    lines.push(`checkpointRegion=${CHECKPOINT_REGION}`);
  }
  const cfgPath = path.join(cfgDir, "bridge-bootstrap.properties");
  fs.writeFileSync(cfgPath, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);
}

function startPaper() {
  const child = spawn("java", ["-Xms512M", "-Xmx1G", "-jar", "paper-1.21.11-133.jar", "--nogui"], {
    cwd: SERVER_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let logs = "";
  let settled = false;
  let readyRes;
  let readyRej;
  const readyPromise = new Promise((res, rej) => {
    readyRes = res;
    readyRej = rej;
  });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        readyRej(new Error(`Paper exited before ready (code=${code}, signal=${signal})`));
      }
      resolve({ code, signal, logs });
    });
  });
  const onChunk = (c) => {
    logs += c.toString("utf8");
    if (!settled && /Done \([^)]+\)! For help, type "help"/.test(logs)) {
      settled = true;
      readyRes();
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyRej(new Error("Timed out waiting for Paper ready"));
    }
  }, 60_000);

  return {
    child,
    getLogs: () => logs,
    sendConsole: (cmd) => child.stdin.write(`${cmd}\n`),
    async waitForLog(pattern, timeoutMs = 15_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pattern.test(logs)) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for Paper log: ${pattern}`);
    },
    async waitReady() {
      try {
        await readyPromise;
      } finally {
        clearTimeout(timer);
      }
    },
    async stopClean() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write("stop\n");
      }
      const res = await exitPromise;
      assert.equal(res.code, 0, `Expected Paper clean exit 0, got ${res.code}`);
      return res;
    },
  };
}

function runCliProc(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end();
  });
}

function countBlocks(cells) {
  const map = {};
  for (const c of cells) {
    map[c.block] = (map[c.block] ?? 0) + 1;
  }
  return map;
}

function expectedHouseBlock(x, y, z) {
  if (y === 0) return "minecraft:stone";
  if (y === 3) return "minecraft:oak_planks";
  const isPerim = x === 0 || x === 4 || z === 0 || z === 4;
  if (!isPerim) return "minecraft:air";
  if (x === 2 && z === 0) return "minecraft:air";
  return "minecraft:oak_planks";
}

function renderLayerAscii(cells, region) {
  const byKey = new Map();
  for (const c of cells) {
    byKey.set(`${c.position.x},${c.position.y},${c.position.z}`, c.block);
  }
  const sym = (b) => {
    if (b === "minecraft:stone") return "S";
    if (b === "minecraft:oak_planks") return "W";
    if (b === "minecraft:air") return ".";
    return "?";
  };
  const layers = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    const rows = [];
    for (let z = region.min.z; z <= region.max.z; z += 1) {
      let row = "";
      for (let x = region.min.x; x <= region.max.x; x += 1) {
        row += sym(byKey.get(`${x},${y},${z}`) ?? "minecraft:air");
        if (x < region.max.x) row += " ";
      }
      rows.push(`z=${z}: ${row}`);
    }
    layers.push({ y, rows });
  }
  return layers;
}

function renderIsometricSvg(cells) {
  const solids = cells
    .filter((c) => c.block !== "minecraft:air")
    .sort((a, b) => {
      // Painter's algorithm back-to-front: (x + z) ascending, then y ascending
      const da = a.position.x + a.position.z;
      const db = b.position.x + b.position.z;
      if (da !== db) return da - db;
      if (a.position.y !== b.position.y) return a.position.y - b.position.y;
      return a.position.x - b.position.x;
    });

  const tileW = 44;
  const tileH = 22;
  const blockH = 26;
  const originX = 320;
  const originY = 230;

  const project = (x, y, z) => ({
    px: originX + (x - z) * (tileW / 2),
    py: originY + (x + z) * (tileH / 2) - y * blockH,
  });

  const colors = {
    "minecraft:stone": { top: "#9ca3af", left: "#6b7280", right: "#4b5563", stroke: "#374151" },
    "minecraft:oak_planks": {
      top: "#d6a564",
      left: "#b88446",
      right: "#91622d",
      stroke: "#5c3b18",
    },
  };

  const polys = [];
  for (const c of solids) {
    const { x, y, z } = c.position;
    const pal = colors[c.block] ?? {
      top: "#94a3b8",
      left: "#64748b",
      right: "#475569",
      stroke: "#1e293b",
    };
    // Top face corners (y+1 plane)
    const pTopN = project(x, y + 1, z);
    const pTopE = project(x + 1, y + 1, z);
    const pTopS = project(x + 1, y + 1, z + 1);
    const pTopW = project(x, y + 1, z + 1);
    // Bottom visible corners (y plane)
    const pBotE = project(x + 1, y, z);
    const pBotS = project(x + 1, y, z + 1);
    const pBotW = project(x, y, z + 1);

    const pts = (arr) => arr.map((p) => `${p.px.toFixed(1)},${p.py.toFixed(1)}`).join(" ");
    polys.push(
      `<g data-pos="${x},${y},${z}" data-block="${c.block}">` +
        `<polygon points="${pts([pTopN, pTopE, pTopS, pTopW])}" fill="${pal.top}" stroke="${pal.stroke}" stroke-width="1"/>` +
        `<polygon points="${pts([pTopW, pTopS, pBotS, pBotW])}" fill="${pal.left}" stroke="${pal.stroke}" stroke-width="1"/>` +
        `<polygon points="${pts([pTopS, pTopE, pBotE, pBotS])}" fill="${pal.right}" stroke="${pal.stroke}" stroke-width="1"/>` +
        `</g>`,
    );
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="440" viewBox="0 0 640 440">
  <rect width="640" height="440" fill="#f8fafc"/>
  <text x="20" y="28" font-family="monospace" font-size="15" font-weight="bold" fill="#0f172a">VoxelMind M3-09 Reference House (5x4x5) — Observed Paper 1.21.11 State</text>
  <text x="20" y="48" font-family="monospace" font-size="11" fill="#475569">Rendered from actual world.readRegion observation (not a Minecraft client screenshot)</text>
  <text x="20" y="64" font-family="monospace" font-size="11" fill="#475569">Region: (0,0,0)..(4,3,4) | 80 solid (25 stone, 55 oak_planks) + 20 air (doorway at x=2,z=0)</text>
  <g transform="translate(0, 20)">
    ${polys.join("\n    ")}
  </g>
  <g transform="translate(20, 390)" font-family="monospace" font-size="11" fill="#0f172a">
    <rect x="0" y="0" width="14" height="14" fill="#9ca3af" stroke="#374151"/>
    <text x="20" y="12">minecraft:stone (25)</text>
    <rect x="190" y="0" width="14" height="14" fill="#d6a564" stroke="#5c3b18"/>
    <text x="210" y="12">minecraft:oak_planks (55)</text>
    <text x="415" y="12" fill="#475569">Doorway: (2,1,0), (2,2,0)</text>
  </g>
</svg>
`;
}

function listMcaFiles(worldDir) {
  const regionDir = path.join(worldDir, "region");
  if (!fs.existsSync(regionDir)) return [];
  return fs
    .readdirSync(regionDir)
    .filter((f) => f.endsWith(".mca"))
    .sort();
}

async function cmdSetup() {
  assert.ok(fs.existsSync(PLUGIN_JAR_SRC), `Missing plugin JAR: ${PLUGIN_JAR_SRC}`);
  assert.ok(fs.existsSync(CLI_DIST), `Missing built CLI: ${CLI_DIST}`);
  const paperJar = path.join(STAGE02_SERVER_DIR, "paper-1.21.11-133.jar");
  const eulaSrc = path.join(STAGE02_SERVER_DIR, "eula.txt");
  assert.ok(fs.existsSync(paperJar) && fs.existsSync(eulaSrc));
  assert.ok(/^eula=true\b/m.test(fs.readFileSync(eulaSrc, "utf8")));

  const writeApprovalToken = crypto.randomBytes(32).toString("hex");
  fs.rmSync(BUILD09_ROOT, { recursive: true, force: true });
  for (const d of [
    PLUGINS_DIR,
    BRIDGE_RT_DIR,
    BRIDGE_DATA_DIR,
    CFG_DIR,
    SVC_DATA_DIR,
    SVC_RT_DIR,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  fs.copyFileSync(paperJar, path.join(SERVER_DIR, "paper-1.21.11-133.jar"));
  fs.copyFileSync(eulaSrc, path.join(SERVER_DIR, "eula.txt"));
  for (const d of ["cache", "libraries", "versions"]) {
    fs.symlinkSync(path.join(STAGE02_SERVER_DIR, d), path.join(SERVER_DIR, d));
  }
  fs.copyFileSync(PLUGIN_JAR_SRC, path.join(PLUGINS_DIR, "voxelmind-bridge-0.1.0.jar"));
  fs.writeFileSync(path.join(SERVER_DIR, "whitelist.json"), "[]\n");
  writeServerProperties();
  writePluginConfig("bootstrap-only", writeApprovalToken);

  let paper = startPaper();
  await paper.waitReady();
  paper.sendConsole("forceload add -32 -32 32 32");
  await new Promise((r) => setTimeout(r, 1500));
  paper.sendConsole("save-all flush");
  await paper.waitForLog(/Saved the game/, 15_000);
  paper.sendConsole("forceload remove all");
  paper.sendConsole("save-all flush");
  await new Promise((r) => setTimeout(r, 600));
  await paper.stopClean();

  writePluginConfig("bridge-v1", writeApprovalToken);
  paper = startPaper();
  await paper.waitReady();

  const idInfo = readCanonicalWorldId(BRIDGE_DATA_DIR, path.join(SERVER_DIR, WORLD_NAME));
  const writeTokenPath = path.join(CFG_DIR, "write-approval.token");
  fs.writeFileSync(writeTokenPath, `${writeApprovalToken}\n`, { mode: 0o600 });
  fs.chmodSync(writeTokenPath, 0o600);

  const mcConfigPath = path.join(CFG_DIR, "minecraft-config.local.json");
  fs.writeFileSync(
    mcConfigPath,
    JSON.stringify(
      {
        version: 1,
        bridgeSocketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
        tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
        secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
        expectedCanonicalWorldId: idInfo.canonicalWorldId,
        worldAliases: ["mc-build09"],
        allowedRegion: { min: { x: -32, y: -64, z: -32 }, max: { x: 32, y: 319, z: 32 } },
        allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
        callTimeoutMs: 10000,
        connectTimeoutMs: 5000,
        authorizedPlanId: AUTHORIZED_PLAN_ID,
        writeApprovalTokenFilePath: writeTokenPath,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  fs.chmodSync(mcConfigPath, 0o600);

  // Capture exact pre-build baseline Snapshot via read-only MinecraftWorldAdapter (0 writes!)
  const roAdapterRes = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: idInfo.canonicalWorldId,
  });
  assert.equal(roAdapterRes.ok, true);
  const roAdapter = roAdapterRes.value;
  assert.equal((await roAdapter.connect()).ok, true);

  const buildObsRes = await roAdapter.readWithEvidence(
    idInfo.canonicalWorldId,
    BUILD_REGION,
    new AbortController().signal,
  );
  assert.equal(buildObsRes.ok, true);
  const compareObsRes = await roAdapter.readWithEvidence(
    idInfo.canonicalWorldId,
    COMPARE_REGION,
    new AbortController().signal,
  );
  assert.equal(compareObsRes.ok, true);
  roAdapter.close();

  const buildCells = buildObsRes.value.snapshot.cells;
  const compareCells = compareObsRes.value.snapshot.cells;
  let preMatched = 0;
  let preMismatched = 0;
  for (const c of buildCells) {
    if (c.block === expectedHouseBlock(c.position.x, c.position.y, c.position.z)) {
      preMatched += 1;
    } else {
      preMismatched += 1;
    }
  }

  await paper.stopClean();

  const baseline = {
    capturedAt: new Date().toISOString(),
    serverDir: SERVER_DIR,
    port: PORT,
    worldName: WORLD_NAME,
    configPath: mcConfigPath,
    dataDir: SVC_DATA_DIR,
    runtimeDir: SVC_RT_DIR,
    identity: idInfo,
    mcaFilesBefore: listMcaFiles(path.join(SERVER_DIR, WORLD_NAME)),
    buildRegion: {
      region: BUILD_REGION,
      totalCells: buildCells.length,
      blockCounts: countBlocks(buildCells),
      airCount: buildCells.filter((c) => c.block === "minecraft:air").length,
      matchedTargetCount: preMatched,
      mismatchedTargetCount: preMismatched,
      snapshotHash: buildObsRes.value.snapshot.hash,
      observationId: buildObsRes.value.observationId,
      causalSeq: buildObsRes.value.causalSeq,
      observedAt: buildObsRes.value.snapshot.observedAt,
    },
    compareRegion: {
      region: COMPARE_REGION,
      totalCells: compareCells.length,
      blockCounts: countBlocks(compareCells),
      snapshotHash: compareObsRes.value.snapshot.hash,
      observationId: compareObsRes.value.observationId,
      causalSeq: compareObsRes.value.causalSeq,
      observedAt: compareObsRes.value.snapshot.observedAt,
      cells: compareCells,
    },
  };

  fs.writeFileSync(
    path.join(BUILD09_ROOT, "baseline-snapshot.json"),
    JSON.stringify(baseline, null, 2) + "\n",
    { mode: 0o600 },
  );

  // Print concise report without the 648-cell raw array
  const summaryOut = {
    ...baseline,
    compareRegion: { ...baseline.compareRegion, cells: `[${compareCells.length} cells saved]` },
  };
  console.log(JSON.stringify(summaryOut, null, 2));
}

async function cmdInspectPlan(taskId) {
  const getRes = await runCliProc(["get", taskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
  assert.equal(getRes.code, 0, getRes.stderr || getRes.stdout);
  const view = JSON.parse(getRes.stdout).taskView;
  const ledgerPath = path.join(BRIDGE_DATA_DIR, "bridge-ledger.log");
  const ledgerBytes = fs.existsSync(ledgerPath) ? fs.statSync(ledgerPath).size : 0;

  const layers = renderLayerAscii(view.plan.target, view.plan.region);
  const matCounts = countBlocks(view.plan.target);
  console.log(
    JSON.stringify(
      {
        taskId: view.taskId,
        phase: view.phase,
        revision: view.revision,
        worldId: view.plan.worldId,
        region: view.plan.region,
        planHash: view.plan.hash,
        policyVersion: view.plan.policyVersion,
        targetCells: view.plan.target.length,
        plannedOperations: view.plan.operations.length,
        targetBlockCounts: matCounts,
        bridgeLedgerBytesBeforeApproval: ledgerBytes,
        layers,
      },
      null,
      2,
    ),
  );
}

async function cmdPostBuildVerify(taskId) {
  const baseline = JSON.parse(
    fs.readFileSync(path.join(BUILD09_ROOT, "baseline-snapshot.json"), "utf8"),
  );
  const idInfo = baseline.identity;

  // 1. Observe post-build live state directly from Paper (independent of evaluator)
  const roAdapter1 = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: idInfo.canonicalWorldId,
  }).value;
  assert.equal((await roAdapter1.connect()).ok, true);
  const postBuildObs = await roAdapter1.readWithEvidence(
    idInfo.canonicalWorldId,
    BUILD_REGION,
    new AbortController().signal,
  );
  assert.equal(postBuildObs.ok, true);
  const postCompareObs = await roAdapter1.readWithEvidence(
    idInfo.canonicalWorldId,
    COMPARE_REGION,
    new AbortController().signal,
  );
  assert.equal(postCompareObs.ok, true);
  roAdapter1.close();

  // Compare build region vs exact reference house specification
  let match100 = 0;
  const mismatches = [];
  for (const c of postBuildObs.value.snapshot.cells) {
    const exp = expectedHouseBlock(c.position.x, c.position.y, c.position.z);
    if (c.block === exp) match100 += 1;
    else mismatches.push({ pos: c.position, expected: exp, actual: c.block });
  }
  assert.equal(match100, 100, `Expected 100/100 match, mismatches=${JSON.stringify(mismatches)}`);

  // Compare outer 548 cells of COMPARE_REGION vs pre-build baseline
  const preCompareMap = new Map(
    baseline.compareRegion.cells.map((c) => [
      `${c.position.x},${c.position.y},${c.position.z}`,
      c.block,
    ]),
  );
  let outerChecked = 0;
  let outerChanged = 0;
  for (const c of postCompareObs.value.snapshot.cells) {
    const inBuild =
      c.position.x >= 0 &&
      c.position.x <= 4 &&
      c.position.y >= 0 &&
      c.position.y <= 3 &&
      c.position.z >= 0 &&
      c.position.z <= 4;
    if (!inBuild) {
      outerChecked += 1;
      if (preCompareMap.get(`${c.position.x},${c.position.y},${c.position.z}`) !== c.block) {
        outerChanged += 1;
      }
    }
  }
  assert.equal(outerChecked, 548);
  assert.equal(outerChanged, 0, `Unexpected out-of-region mutations: ${outerChanged}`);

  // 2. Inspect server bridge-ledger.log & ownership-ledger.log & local world.journal
  const bridgeLedgerPath = path.join(BRIDGE_DATA_DIR, "bridge-ledger.log");
  const ownershipLedgerPath = path.join(BRIDGE_DATA_DIR, "ownership-ledger.log");
  const bridgeLedgerSize = fs.statSync(bridgeLedgerPath).size;
  const ownershipLedgerSize = fs.existsSync(ownershipLedgerPath)
    ? fs.statSync(ownershipLedgerPath).size
    : 0;
  const worldsDir = path.join(SVC_DATA_DIR, "worlds");
  const worldKeyDir = fs.readdirSync(worldsDir)[0];
  const journalPath = path.join(worldsDir, worldKeyDir, "world.journal");
  const journalSize = fs.statSync(journalPath).size;

  // Parse local journal frames (length-prefixed or JSON lines) — extract timestamps safely via CLI get + raw JSON matches
  const getBeforeRestart = await runCliProc(["get", taskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
  assert.equal(getBeforeRestart.code, 0);
  const viewBeforeRestart = JSON.parse(getBeforeRestart.stdout).taskView;
  assert.equal(viewBeforeRestart.phase, "COMPLETED");

  // 3. Render SVG & ASCII from actual observed post-build cells
  const svgOutPath = path.join(REPO_ROOT, "docs", "assets", "m3-reference-house-isometric.svg");
  fs.mkdirSync(path.dirname(svgOutPath), { recursive: true });
  fs.writeFileSync(svgOutPath, renderIsometricSvg(postBuildObs.value.snapshot.cells), "utf8");

  const result = {
    verifiedAt: new Date().toISOString(),
    taskId,
    executionId: viewBeforeRestart.executionId,
    phase: viewBeforeRestart.phase,
    confirmedApplied: viewBeforeRestart.result.confirmedApplied.length,
    targetMismatches: viewBeforeRestart.result.targetMismatches.length,
    targetUnverified: viewBeforeRestart.result.targetUnverified.length,
    unknown: viewBeforeRestart.result.unknown.length,
    independentObservation: {
      totalCells: postBuildObs.value.snapshot.cells.length,
      matchedCells: match100,
      blockCounts: countBlocks(postBuildObs.value.snapshot.cells),
      snapshotHash: postBuildObs.value.snapshot.hash,
      observationId: postBuildObs.value.observationId,
      causalSeq: postBuildObs.value.causalSeq,
      observedAt: postBuildObs.value.snapshot.observedAt,
    },
    outOfRegionCheck: {
      compareRegionTotalCells: postCompareObs.value.snapshot.cells.length,
      outerCellsChecked: outerChecked,
      outerCellsChanged: outerChanged,
      mcaFilesBefore: baseline.mcaFilesBefore,
      mcaFilesAfter: listMcaFiles(path.join(SERVER_DIR, WORLD_NAME)),
    },
    storageBytes: {
      worldJournalBytes: journalSize,
      bridgeLedgerBytes: bridgeLedgerSize,
      ownershipLedgerBytes: ownershipLedgerSize,
    },
    layersObserved: renderLayerAscii(postBuildObs.value.snapshot.cells, BUILD_REGION),
    isometricSvgPath: svgOutPath,
  };

  fs.writeFileSync(
    path.join(BUILD09_ROOT, "post-build-snapshot.json"),
    JSON.stringify(
      {
        ...result,
        cells: postBuildObs.value.snapshot.cells,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  console.log(JSON.stringify(result, null, 2));
}

async function cmdPostRestartVerify(taskId) {
  const baseline = JSON.parse(
    fs.readFileSync(path.join(BUILD09_ROOT, "baseline-snapshot.json"), "utf8"),
  );
  const postBuild = JSON.parse(
    fs.readFileSync(path.join(BUILD09_ROOT, "post-build-snapshot.json"), "utf8"),
  );
  const idInfo = baseline.identity;

  const statusRes = await runCliProc(["service", "status", "--runtime-dir", SVC_RT_DIR, "--json"]);
  assert.equal(statusRes.code, 0);
  const status = JSON.parse(statusRes.stdout).status;
  assert.equal(status.minecraftBridge.canonicalWorldId, idInfo.canonicalWorldId);
  assert.equal(status.minecraftBridge.exclusiveEditingStatus, "INTACT");
  assert.equal(status.minecraftBridge.ledgersHealthy, true);

  const getAfter = await runCliProc(["get", taskId, "--runtime-dir", SVC_RT_DIR, "--json"]);
  assert.equal(getAfter.code, 0);
  const viewAfter = JSON.parse(getAfter.stdout).taskView;
  assert.equal(viewAfter.phase, "COMPLETED");
  assert.equal(viewAfter.executionId, postBuild.executionId);

  const roAdapter = MinecraftWorldAdapter.create({
    socketPath: path.join(BRIDGE_RT_DIR, "bridge.sock"),
    tokenFilePath: path.join(BRIDGE_RT_DIR, "bridge.token"),
    secretFilePath: path.join(BRIDGE_DATA_DIR, "bridge.secret"),
    expectedCanonicalWorldId: idInfo.canonicalWorldId,
  }).value;
  assert.equal((await roAdapter.connect()).ok, true);
  const restartObs = await roAdapter.readWithEvidence(
    idInfo.canonicalWorldId,
    BUILD_REGION,
    new AbortController().signal,
  );
  assert.equal(restartObs.ok, true);
  roAdapter.close();

  assert.equal(
    restartObs.value.snapshot.hash,
    postBuild.independentObservation.snapshotHash,
    "Post-restart snapshot hash MUST match pre-restart post-build snapshot hash!",
  );
  assert.ok(
    restartObs.value.causalSeq > postBuild.independentObservation.causalSeq,
    `causalSeq must strictly advance across restart (${restartObs.value.causalSeq} > ${postBuild.independentObservation.causalSeq})`,
  );

  const bridgeLedgerBytesAfter = fs.statSync(path.join(BRIDGE_DATA_DIR, "bridge-ledger.log")).size;
  assert.equal(
    bridgeLedgerBytesAfter,
    postBuild.storageBytes.bridgeLedgerBytes,
    "0 new writes expected after restart",
  );

  const checkpointJson = JSON.parse(
    fs.readFileSync(path.join(BRIDGE_DATA_DIR, "shutdown-checkpoint.json"), "utf8"),
  );

  console.log(
    JSON.stringify(
      {
        restartedAt: new Date().toISOString(),
        canonicalWorldIdPreserved:
          status.minecraftBridge.canonicalWorldId === idInfo.canonicalWorldId,
        exclusiveEditingStatus: status.minecraftBridge.exclusiveEditingStatus,
        ledgersHealthy: status.minecraftBridge.ledgersHealthy,
        taskId: viewAfter.taskId,
        executionId: viewAfter.executionId,
        phasePreserved: viewAfter.phase,
        snapshotHashBeforeRestart: postBuild.independentObservation.snapshotHash,
        snapshotHashAfterRestart: restartObs.value.snapshot.hash,
        semanticStateIdentical:
          restartObs.value.snapshot.hash === postBuild.independentObservation.snapshotHash,
        causalSeqBeforeRestart: postBuild.independentObservation.causalSeq,
        causalSeqAfterRestart: restartObs.value.causalSeq,
        bridgeLedgerBytesUnchanged:
          bridgeLedgerBytesAfter === postBuild.storageBytes.bridgeLedgerBytes,
        shutdownCheckpointPresent: Boolean(checkpointJson.regionStateHash),
        blockCountsAfterRestart: countBlocks(restartObs.value.snapshot.cells),
        mcaFilesAfterRestart: listMcaFiles(path.join(SERVER_DIR, WORLD_NAME)),
      },
      null,
      2,
    ),
  );
}

const [, , cmd, ...rest] = process.argv;
const taskFlagIdx = rest.indexOf("--task");
const taskIdArg = taskFlagIdx >= 0 ? rest[taskFlagIdx + 1] : undefined;

if (cmd === "setup") {
  await cmdSetup();
} else if (cmd === "inspect-plan") {
  assert.ok(taskIdArg, "--task <taskId> required");
  await cmdInspectPlan(taskIdArg);
} else if (cmd === "post-build-verify") {
  assert.ok(taskIdArg, "--task <taskId> required");
  await cmdPostBuildVerify(taskIdArg);
} else if (cmd === "post-restart-verify") {
  assert.ok(taskIdArg, "--task <taskId> required");
  await cmdPostRestartVerify(taskIdArg);
} else {
  console.error(
    "Usage: setup | inspect-plan --task <id> | post-build-verify --task <id> | post-restart-verify --task <id>",
  );
  process.exitCode = 2;
}
