import fs from "node:fs";
import path from "node:path";
import { redactBenchmarkSecrets } from "./minecraft-benchmark-metrics.mjs";

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Generates zero-dependency SVG charts strictly from measured raw benchmark data.
 * Never mixes theoretical projections into measured chart bars.
 */
export function generateScaleExecutionSvg(summary) {
  const rows = [
    { label: "80 blk (Ref House)", data: summary.scales.scale80.buildSummary },
    { label: "80 blk (Recovery)", data: summary.scales.scale80.recoverySummary },
    { label: "256 blk (Fixed)", data: summary.scales.scale256.buildSummary },
    { label: "512 blk (Policy Max)", data: summary.scales.scale512.buildSummary },
  ];
  const W = 820;
  const H = 360;
  const padL = 175;
  const padR = 120;
  const padT = 56;
  const plotW = W - padL - padR;
  const maxMs = Math.max(35_000, ...rows.map((r) => r.data.execMs.max * 1.15));

  const bars = rows
    .map((r, i) => {
      const y = padT + i * 64;
      const meanW = (r.data.execMs.mean / maxMs) * plotW;
      const minX = padL + (r.data.execMs.min / maxMs) * plotW;
      const maxX = padL + (r.data.execMs.max / maxMs) * plotW;
      const color = i === 1 ? "#0284c7" : i === 3 ? "#d97706" : "#2563eb";
      return `
  <text x="${padL - 12}" y="${y + 22}" text-anchor="end" font-size="13" fill="#1e293b" font-weight="600">${escXml(r.label)}</text>
  <rect x="${padL}" y="${y + 4}" width="${meanW.toFixed(1)}" height="28" rx="4" fill="${color}" opacity="0.88"/>
  <line x1="${minX.toFixed(1)}" y1="${y + 18}" x2="${maxX.toFixed(1)}" y2="${y + 18}" stroke="#0f172a" stroke-width="2"/>
  <line x1="${minX.toFixed(1)}" y1="${y + 11}" x2="${minX.toFixed(1)}" y2="${y + 25}" stroke="#0f172a" stroke-width="2"/>
  <line x1="${maxX.toFixed(1)}" y1="${y + 11}" x2="${maxX.toFixed(1)}" y2="${y + 25}" stroke="#0f172a" stroke-width="2"/>
  <text x="${(padL + meanW + 8).toFixed(1)}" y="${y + 22}" font-size="12" fill="#0f172a">${(r.data.execMs.mean / 1000).toFixed(2)}s (${r.data.throughputBlocksPerSec.toFixed(2)} blk/s)</text>`;
    })
    .join("");

  const ticks = [0, 5, 10, 15, 20, 25, 30, 35].filter((s) => s * 1000 <= maxMs);
  const grid = ticks
    .map((s) => {
      const x = padL + ((s * 1000) / maxMs) * plotW;
      return `
  <line x1="${x.toFixed(1)}" y1="${padT - 8}" x2="${x.toFixed(1)}" y2="${H - 42}" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="${x.toFixed(1)}" y="${H - 22}" text-anchor="middle" font-size="11" fill="#64748b">${s}s</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="font-family:system-ui,sans-serif;background:#ffffff">
  <text x="20" y="28" font-size="16" font-weight="700" fill="#0f172a">VoxelMind M3 11/12 — Measured Execution Time &amp; Throughput (5 Runs Each, Real Paper 1.21.11)</text>
  <text x="20" y="45" font-size="11" fill="#475569">Bars = mean execution duration; whiskers = min..max across 5 measured runs (policy execution budget = 120.0s)</text>
  ${grid}
  ${bars}
</svg>
`;
}

export function generatePerBlockBreakdownSvg(summary) {
  const b80 = summary.scales.scale80.perBlockBreakdownMs;
  const b256 = summary.scales.scale256.perBlockBreakdownMs;
  const b512 = summary.scales.scale512.perBlockBreakdownMs;
  const rows = [
    { label: "80 blk (n=400)", d: b80 },
    { label: "256 blk (n=1,280)", d: b256 },
    { label: "512 blk (n=2,560)", d: b512 },
  ];
  const segments = [
    { key: "writeIntentMs", label: "Local FileJournal WRITE_INTENT", color: "#0284c7" },
    { key: "queueWaitMs", label: "Paper Tick Queue Wait (20 TPS)", color: "#dc2626" },
    { key: "mainThreadMs", label: "Paper Main Thread (Read+Val+Set)", color: "#16a34a" },
    { key: "serverLedgerIpcMs", label: "Server BridgeLedger fsync + UDS", color: "#d97706" },
    { key: "writeResultMs", label: "Local FileJournal WRITE_RESULT", color: "#7c3aed" },
  ];

  const W = 820;
  const H = 310;
  const padL = 160;
  const padR = 95;
  const plotW = W - padL - padR;
  const maxMs = Math.max(
    65,
    ...rows.map(
      (r) =>
        (r.d.writeIntentMs +
          r.d.queueWaitMs +
          r.d.mainThreadMs +
          r.d.serverLedgerIpcMs +
          r.d.writeResultMs) *
        1.15,
    ),
  );

  const bars = rows
    .map((r, i) => {
      const y = 70 + i * 56;
      let cx = padL;
      const parts = segments
        .map((s) => {
          const val = Math.max(0, r.d[s.key] ?? 0);
          const w = (val / maxMs) * plotW;
          const rect = `<rect x="${cx.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="28" fill="${s.color}"/>`;
          cx += w;
          return rect;
        })
        .join("");
      const total =
        (r.d.writeIntentMs ?? 0) +
        (r.d.queueWaitMs ?? 0) +
        (r.d.mainThreadMs ?? 0) +
        (r.d.serverLedgerIpcMs ?? 0) +
        (r.d.writeResultMs ?? 0);
      return `
  <text x="${padL - 10}" y="${y + 19}" text-anchor="end" font-size="13" fill="#1e293b" font-weight="600">${escXml(r.label)}</text>
  ${parts}
  <text x="${(cx + 8).toFixed(1)}" y="${y + 19}" font-size="12" fill="#0f172a" font-weight="600">${total.toFixed(1)} ms/blk</text>`;
    })
    .join("");

  const legend = segments
    .map((s, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = 24 + col * 390;
      const ly = 245 + row * 20;
      return `<rect x="${lx}" y="${ly - 10}" width="12" height="12" rx="2" fill="${s.color}"/><text x="${lx + 18}" y="${ly}" font-size="11" fill="#334155">${escXml(s.label)}</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="font-family:system-ui,sans-serif;background:#ffffff">
  <text x="20" y="28" font-size="16" font-weight="700" fill="#0f172a">Per-Block Mean Latency Breakdown (Measured Real Paper + FileJournal)</text>
  <text x="20" y="46" font-size="11" fill="#475569">Demonstrates Paper 20 TPS (50ms/tick) queue wait dominance vs sub-millisecond main-thread setBlockData</text>
  ${bars}
  ${legend}
</svg>
`;
}

export function generateObservation256KiBSvg(summary) {
  const cases = summary.observation.cases;
  const W = 820;
  const H = 60 + cases.length * 32 + 44;
  const padL = 260;
  const padR = 110;
  const plotW = W - padL - padR;
  const limitBytes = 262_144;
  const maxBytes = Math.max(limitBytes * 1.05, ...cases.map((c) => c.respBytes));
  const limitX = padL + (limitBytes / maxBytes) * plotW;

  const bars = cases
    .map((c, i) => {
      const y = 56 + i * 32;
      const w = (c.respBytes / maxBytes) * plotW;
      const pct = ((c.respBytes / limitBytes) * 100).toFixed(1);
      const color =
        c.respBytes > limitBytes ? "#dc2626" : c.respBytes > 180_000 ? "#d97706" : "#0284c7";
      return `
  <text x="${padL - 10}" y="${y + 15}" text-anchor="end" font-size="11" fill="#1e293b">${escXml(c.label)}</text>
  <rect x="${padL}" y="${y + 2}" width="${w.toFixed(1)}" height="18" rx="3" fill="${color}"/>
  <text x="${(padL + w + 6).toFixed(1)}" y="${y + 15}" font-size="11" fill="#0f172a">${(c.respBytes / 1024).toFixed(1)} KiB (${pct}%)</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="font-family:system-ui,sans-serif;background:#ffffff">
  <text x="20" y="28" font-size="16" font-weight="700" fill="#0f172a">Observation UTF-8 Response Frame Size vs 256 KiB Bridge Protocol Limit</text>
  <line x1="${limitX.toFixed(1)}" y1="44" x2="${limitX.toFixed(1)}" y2="${H - 22}" stroke="#dc2626" stroke-width="2" stroke-dasharray="5,4"/>
  <text x="${(limitX - 6).toFixed(1)}" y="${H - 8}" text-anchor="end" font-size="11" fill="#dc2626" font-weight="700">256 KiB Limit (262,144 B)</text>
  ${bars}
</svg>
`;
}

export function generateMemoryStorageSvg(summary) {
  const rows = [
    { label: "80 blk (per run)", d: summary.scales.scale80.storagePerRunBytes },
    { label: "256 blk (per run)", d: summary.scales.scale256.storagePerRunBytes },
    { label: "512 blk (per run)", d: summary.scales.scale512.storagePerRunBytes },
  ];
  const W = 820;
  const H = 260;
  const padL = 160;
  const padR = 130;
  const plotW = W - padL - padR;
  const maxKb = Math.max(
    100,
    ...rows.map(
      (r) =>
        ((r.d.fileJournalBytes + r.d.bridgeLedgerBytes + r.d.ownershipLedgerBytes) / 1024) * 1.15,
    ),
  );

  const bars = rows
    .map((r, i) => {
      const y = 66 + i * 50;
      const fjKb = r.d.fileJournalBytes / 1024;
      const blKb = r.d.bridgeLedgerBytes / 1024;
      const olKb = r.d.ownershipLedgerBytes / 1024;
      const w1 = (fjKb / maxKb) * plotW;
      const w2 = (blKb / maxKb) * plotW;
      const w3 = (olKb / maxKb) * plotW;
      const totKb = fjKb + blKb + olKb;
      return `
  <text x="${padL - 10}" y="${y + 18}" text-anchor="end" font-size="13" fill="#1e293b" font-weight="600">${escXml(r.label)}</text>
  <rect x="${padL}" y="${y}" width="${w1.toFixed(1)}" height="26" fill="#2563eb"/>
  <rect x="${(padL + w1).toFixed(1)}" y="${y}" width="${w2.toFixed(1)}" height="26" fill="#d97706"/>
  <rect x="${(padL + w1 + w2).toFixed(1)}" y="${y}" width="${w3.toFixed(1)}" height="26" fill="#16a34a"/>
  <text x="${(padL + w1 + w2 + w3 + 8).toFixed(1)}" y="${y + 18}" font-size="12" fill="#0f172a">${totKb.toFixed(1)} KiB total</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="font-family:system-ui,sans-serif;background:#ffffff">
  <text x="20" y="28" font-size="16" font-weight="700" fill="#0f172a">Durable Storage Growth per Single Run (FileJournal + BridgeLedger + OwnershipLedger)</text>
  ${bars}
  <rect x="24" y="224" width="12" height="12" fill="#2563eb"/><text x="42" y="234" font-size="11" fill="#334155">Local FileJournal (world.journal)</text>
  <rect x="260" y="224" width="12" height="12" fill="#d97706"/><text x="278" y="234" font-size="11" fill="#334155">Server BridgeLedger</text>
  <rect x="440" y="224" width="12" height="12" fill="#16a34a"/><text x="458" y="234" font-size="11" fill="#334155">Server OwnershipLedger</text>
</svg>
`;
}

export function generateBenchmarkCsv(summary) {
  const header = [
    "scale",
    "kind",
    "runs",
    "passed",
    "failed",
    "plannedBlocks",
    "confirmedAppliedTotal",
    "execMinMs",
    "execMeanMs",
    "execMedianMs",
    "execMaxMs",
    "execStdDevSampleMs",
    "blockMedianMs",
    "blockP95Ms",
    "blockP99Ms",
    "throughputBlocksPerSec",
    "budgetPctMax",
    "minBudgetRemainingMs",
    "maxSingleCallMs",
  ].join(",");

  const row = (scale, kind, s) =>
    [
      scale,
      kind,
      s.runs,
      s.passed,
      s.failed,
      s.plannedBlocksPerRun,
      s.confirmedAppliedTotal,
      s.execMs.min,
      s.execMs.mean,
      s.execMs.median,
      s.execMs.max,
      s.execMs.stdDevSample,
      s.perBlockMs.median,
      s.perBlockMs.p95,
      s.perBlockMs.p99,
      s.throughputBlocksPerSec,
      s.maxBudgetOccupancyPct,
      s.minBudgetRemainingMs,
      s.maxSingleCallMs,
    ].join(",");

  return (
    [
      header,
      row("80", "BUILD", summary.scales.scale80.buildSummary),
      row("80", "RECOVERY", summary.scales.scale80.recoverySummary),
      row("256", "BUILD", summary.scales.scale256.buildSummary),
      row("512", "BUILD", summary.scales.scale512.buildSummary),
    ].join("\n") + "\n"
  );
}

export function writeBenchmarkArtifacts(outDir, summary, extraSecrets = []) {
  fs.mkdirSync(outDir, { recursive: true });
  const writeSafe = (file, content) => {
    const clean = redactBenchmarkSecrets(content, extraSecrets);
    fs.writeFileSync(path.join(outDir, file), clean, "utf8");
  };
  writeSafe("benchmark-results.json", JSON.stringify(summary, null, 2) + "\n");
  writeSafe("benchmark-summary.csv", generateBenchmarkCsv(summary));
  writeSafe("scale-execution-time.svg", generateScaleExecutionSvg(summary));
  writeSafe("per-block-breakdown.svg", generatePerBlockBreakdownSvg(summary));
  writeSafe("observation-256kib.svg", generateObservation256KiBSvg(summary));
  writeSafe("memory-and-storage.svg", generateMemoryStorageSvg(summary));
}
