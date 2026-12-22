import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { performance } from "node:perf_hooks";

/**
 * Pure statistical summary for benchmark latency / timing arrays.
 * Uses linear interpolation (R-7 / Excel PERCENTILE.INC) for percentiles and
 * reports both sample (n-1) and population (n) standard deviations explicitly.
 */
export function computeStats(rawValues) {
  const values = rawValues.filter((v) => typeof v === "number" && Number.isFinite(v));
  const count = values.length;
  if (count === 0) {
    return {
      count: 0,
      min: 0,
      max: 0,
      sum: 0,
      mean: 0,
      median: 0,
      p95: 0,
      p99: 0,
      stdDevSample: 0,
      stdDevPopulation: 0,
      outlierCount: 0,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / count;

  const percentile = (p) => {
    if (count === 1) return sorted[0];
    const idx = (p / 100) * (count - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };

  const sqDiffSum = sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0);
  const stdDevPopulation = Math.sqrt(sqDiffSum / count);
  const stdDevSample = count > 1 ? Math.sqrt(sqDiffSum / (count - 1)) : 0;
  const median = percentile(50);
  const q1 = percentile(25);
  const q3 = percentile(75);
  const iqr = q3 - q1;
  const upperFence = iqr > 0 ? q3 + 1.5 * iqr : median * 2;
  const outlierCount = sorted.filter((v) => v > upperFence && v > median * 1.5).length;

  const r = (n) => Number(n.toFixed(3));
  return {
    count,
    min: r(sorted[0]),
    max: r(sorted[count - 1]),
    sum: r(sum),
    mean: r(mean),
    median: r(median),
    p95: r(percentile(95)),
    p99: r(percentile(99)),
    stdDevSample: r(stdDevSample),
    stdDevPopulation: r(stdDevPopulation),
    outlierCount,
  };
}

/**
 * Redacts all sensitive bridge tokens, secrets, approvalIds, and raw evidence signatures
 * before persisting benchmark JSON/CSV/SVG artifacts.
 */
export function redactBenchmarkSecrets(text, extraSecrets = []) {
  let out = String(text);
  for (const s of extraSecrets) {
    if (typeof s === "string" && s.length >= 8) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out
    .replace(/\bmcown-v2-[A-Za-z0-9_-]+\b/g, "[REDACTED_MCOWN]")
    .replace(/\bmccls-v2-[A-Za-z0-9_-]+\b/g, "[REDACTED_MCCLS]")
    .replace(/\bmcobs-v2-[A-Za-z0-9_-]+\b/g, "[REDACTED_MCOBS]")
    .replace(/\bappr-[A-Za-z0-9_-]+\b/g, "[REDACTED_APPROVAL]")
    .replace(
      /("(?:token|writeApprovalToken|secret|bridgeToken|bridgeSecret)"\s*:\s*)"[^"]+"/gi,
      '$1"[REDACTED]"',
    );
  return out;
}

/**
 * Samples OS-level process memory (RSS, VmSwap, Threads) and open FD count from Linux /proc.
 */
export function sampleLinuxProcessStats(pid) {
  if (!pid || !Number.isInteger(pid)) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const parseKb = (key) => {
      const m = status.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"));
      return m ? Number(m[1]) * 1024 : 0;
    };
    const threadsMatch = status.match(/^Threads:\s+(\d+)/m);
    let fdCount = 0;
    try {
      fdCount = fs.readdirSync(`/proc/${pid}/fd`).length;
    } catch {
      fdCount = -1;
    }
    return {
      pid,
      rssBytes: parseKb("VmRSS"),
      rssHwmBytes: parseKb("VmHWM"),
      swapBytes: parseKb("VmSwap"),
      threads: threadsMatch ? Number(threadsMatch[1]) : 0,
      openFds: fdCount,
    };
  } catch {
    return null;
  }
}

/**
 * Samples JVM heap and GC telemetry via OpenJDK's `jstat -gc <pid>`.
 * Returns null safely if jstat is unavailable or process exited.
 */
export function sampleJvmGcStats(pid) {
  if (!pid || !Number.isInteger(pid)) return null;
  try {
    const out = execFileSync("jstat", ["-gc", String(pid)], {
      encoding: "utf8",
      timeout: 3_000,
    }).trim();
    const lines = out.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return null;
    const headers = lines[0].trim().split(/\s+/);
    const values = lines[1].trim().split(/\s+/);
    const row = {};
    for (let i = 0; i < headers.length && i < values.length; i += 1) {
      const n = Number(values[i]);
      row[headers[i]] = Number.isFinite(n) ? n : values[i];
    }
    const usedHeapKb = (row.S0U ?? 0) + (row.S1U ?? 0) + (row.EU ?? 0) + (row.OU ?? 0);
    const committedHeapKb = (row.S0C ?? 0) + (row.S1C ?? 0) + (row.EC ?? 0) + (row.OC ?? 0);
    return {
      usedHeapMiB: Number((usedHeapKb / 1024).toFixed(2)),
      committedHeapMiB: Number((committedHeapKb / 1024).toFixed(2)),
      metaspaceUsedMiB: Number(((row.MU ?? 0) / 1024).toFixed(2)),
      youngGcCount: row.YGC ?? 0,
      youngGcTimeSec: Number((row.YGCT ?? 0).toFixed(4)),
      fullGcCount: row.FGC ?? 0,
      fullGcTimeSec: Number((row.FGCT ?? 0).toFixed(4)),
      totalGcTimeSec: Number((row.GCT ?? 0).toFixed(4)),
    };
  } catch {
    return null;
  }
}

/**
 * Samples host memory availability from /proc/meminfo.
 */
export function sampleHostMemory() {
  try {
    const raw = fs.readFileSync("/proc/meminfo", "utf8");
    const kb = (k) => {
      const m = raw.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m"));
      return m ? Number(m[1]) * 1024 : 0;
    };
    return {
      memTotalMiB: Number((kb("MemTotal") / (1024 * 1024)).toFixed(1)),
      memAvailableMiB: Number((kb("MemAvailable") / (1024 * 1024)).toFixed(1)),
      swapTotalMiB: Number((kb("SwapTotal") / (1024 * 1024)).toFixed(1)),
      swapFreeMiB: Number((kb("SwapFree") / (1024 * 1024)).toFixed(1)),
    };
  } catch {
    return null;
  }
}

/**
 * Parses Paper `tps` and `mspt` console output lines.
 */
export function parsePaperTpsMspt(logChunk) {
  // eslint-disable-next-line no-control-regex
  const clean = logChunk.replace(/\u001b\[[0-9;]*m/g, "");
  let tps1m = null;
  let msptMedian5s = null;
  let msptP95_5s = null;
  let msptMax5s = null;

  const tpsMatch = clean.match(/TPS from last 1m, 5m, 15m:\s*\*?([\d.]+)/);
  if (tpsMatch) {
    tps1m = Number(tpsMatch[1]);
  }
  const msptMatch = clean.match(
    /Server tick times \(avg\/min\/max\) from last 5s, 10s, 1m:[\s\S]*?([0-9.]+)\/([0-9.]+)\/([0-9.]+)/,
  );
  if (msptMatch) {
    msptMedian5s = Number(msptMatch[1]);
    msptP95_5s = Number(msptMatch[2]);
    msptMax5s = Number(msptMatch[3]);
  }
  const paperMsptAlt = clean.match(/5s, 10s, 1m:\s*\n?[^\n]*?([\d.]+)\/([\d.]+)\/([\d.]+)/);
  if (msptMedian5s === null && paperMsptAlt) {
    msptMedian5s = Number(paperMsptAlt[1]);
    msptP95_5s = Number(paperMsptAlt[2]);
    msptMax5s = Number(paperMsptAlt[3]);
  }
  return { tps1m, msptAvg5s: msptMedian5s, msptMin5s: msptP95_5s, msptMax5s };
}

/**
 * Transparent, zero-mutation, zero-delay local UDS timing tap placed between
 * MinecraftWorldAdapter and Paper's real bridge.sock during benchmarks.
 *
 * Records per-RPC monotonic RTT, UTF-8 frame sizes, and Java-side System.nanoTime()
 * timing metrics returned by VoxelMindBridge without touching a single line of
 * production Java or TypeScript code. Never stores tokens or raw evidence strings.
 */
export async function createPassiveUdsTimingTap(realSockPath, tapSockPath) {
  try {
    fs.unlinkSync(tapSockPath);
  } catch {
    // ignore
  }

  let applyEvents = [];
  let readEvents = [];
  let verifyEvents = [];
  let resolveEvents = [];
  let healthEvents = [];

  const pendingReq = new Map();

  const server = net.createServer((clientSock) => {
    const upstream = net.createConnection(realSockPath);
    let cBuf = "";
    let uBuf = "";

    clientSock.on("data", (chunk) => {
      // Forward immediately first so zero latency is added!
      if (!upstream.destroyed) upstream.write(chunk);
      cBuf += chunk.toString("utf8");
      let idx;
      while ((idx = cBuf.indexOf("\n")) !== -1) {
        const line = cBuf.slice(0, idx);
        cBuf = cBuf.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const req = JSON.parse(line);
          if (req.requestId && req.method) {
            pendingReq.set(req.requestId, {
              method: req.method,
              sentAtMs: performance.now(),
              reqBytes: Buffer.byteLength(line, "utf8") + 1,
            });
          }
        } catch {
          // ignore parse error in passive observer
        }
      }
    });

    upstream.on("data", (chunk) => {
      // Forward immediately first!
      if (!clientSock.destroyed) clientSock.write(chunk);
      uBuf += chunk.toString("utf8");
      let idx;
      while ((idx = uBuf.indexOf("\n")) !== -1) {
        const line = uBuf.slice(0, idx);
        uBuf = uBuf.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const recvAtMs = performance.now();
          const resp = JSON.parse(line);
          const reqInfo = resp.requestId ? pendingReq.get(resp.requestId) : undefined;
          if (reqInfo) {
            pendingReq.delete(resp.requestId);
            const rttMs = recvAtMs - reqInfo.sentAtMs;
            const respBytes = Buffer.byteLength(line, "utf8") + 1;
            const val = resp.ok ? resp.value : null;

            if (reqInfo.method === "world.applyBlock" && val) {
              const t = val.timings ?? {};
              applyEvents.push({
                planKind: val.planKind ?? "BUILD",
                outcome: val.outcome,
                rttMs,
                reqBytes: reqInfo.reqBytes,
                respBytes,
                worldTick: val.worldTick ?? null,
                queueWaitMs: (t.queueWaitNanos ?? 0) / 1e6,
                readMs: (t.readNanos ?? 0) / 1e6,
                validateMs: (t.validateNanos ?? 0) / 1e6,
                setTypeMs: (t.setTypeNanos ?? 0) / 1e6,
                verifyMs: (t.verifyNanos ?? 0) / 1e6,
                mainThreadMs: (t.totalMainThreadNanos ?? 0) / 1e6,
                serverLedgerAndIpcOverheadMs: Math.max(
                  0,
                  rttMs - ((t.queueWaitNanos ?? 0) + (t.totalMainThreadNanos ?? 0)) / 1e6,
                ),
              });
            } else if (reqInfo.method === "world.readRegion" && val) {
              const cellsJsonBytes = Array.isArray(val.cells)
                ? Buffer.byteLength(JSON.stringify(val.cells), "utf8")
                : 0;
              readEvents.push({
                cellCount: Array.isArray(val.cells) ? val.cells.length : 0,
                chunkCount: val.chunkCount ?? 0,
                rttMs,
                reqBytes: reqInfo.reqBytes,
                respBytes,
                cellsJsonBytes,
                scanMs: (val.scanDurationNanos ?? 0) / 1e6,
                worldTick: val.worldTick ?? null,
              });
            } else if (reqInfo.method === "world.verifyOwnership") {
              verifyEvents.push({ ok: resp.ok, owned: val?.owned ?? false, rttMs, respBytes });
            } else if (reqInfo.method === "world.resolveWrite") {
              resolveEvents.push({ ok: resp.ok, rttMs, respBytes });
            } else if (reqInfo.method === "bridge.health" && val) {
              healthEvents.push({
                rttMs,
                bridgeLedgerEntries: val.bridgeLedgerEntries ?? null,
                ownershipLedgerEntries: val.ownershipLedgerEntries ?? null,
                bridgeLedgerReplayMs:
                  val.bridgeLedgerReplayNanos !== undefined && val.bridgeLedgerReplayNanos !== null
                    ? val.bridgeLedgerReplayNanos / 1e6
                    : null,
                ownershipLedgerReplayMs:
                  val.ownershipLedgerReplayNanos !== undefined &&
                  val.ownershipLedgerReplayNanos !== null
                    ? val.ownershipLedgerReplayNanos / 1e6
                    : null,
              });
            }
          }
        } catch {
          // ignore
        }
      }
    });

    clientSock.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSock.destroy());
    clientSock.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSock.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(tapSockPath, () => {
      fs.chmodSync(tapSockPath, 0o600);
      resolve();
    });
  });

  return {
    tapSockPath,
    reset() {
      applyEvents = [];
      readEvents = [];
      verifyEvents = [];
      resolveEvents = [];
      healthEvents = [];
    },
    snapshot() {
      return {
        applyEvents: [...applyEvents],
        readEvents: [...readEvents],
        verifyEvents: [...verifyEvents],
        resolveEvents: [...resolveEvents],
        healthEvents: [...healthEvents],
      };
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
      try {
        fs.unlinkSync(tapSockPath);
      } catch {
        // ignore
      }
    },
  };
}
