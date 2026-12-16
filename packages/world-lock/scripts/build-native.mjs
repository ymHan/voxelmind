#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(pkgRoot, "native", "world_lock.c");
const targetKey = `${process.platform}-${process.arch}`;
const targetBuildDir = path.join(pkgRoot, "build", targetKey);
const outputPath = path.join(targetBuildDir, "world_lock.node");
const metaPath = path.join(targetBuildDir, "build-meta.json");

function resolveNodeIncludeDir() {
  const candidates = [];
  if (process.env.VOXELMIND_NODE_INCLUDE_DIR) {
    candidates.push(process.env.VOXELMIND_NODE_INCLUDE_DIR);
  }
  candidates.push(path.resolve(process.execPath, "..", "..", "include", "node"));
  candidates.push("/usr/include/node");
  candidates.push("/usr/local/include/node");

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "node_api.h"))) {
      return dir;
    }
  }
  return undefined;
}

function resolveCompiler() {
  const candidates = process.env.CC
    ? [process.env.CC, "gcc", "cc", "clang"]
    : ["gcc", "cc", "clang"];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return {
        cmd,
        versionLine: (probe.stdout || probe.stderr || "").split("\n")[0]?.trim() ?? "",
      };
    }
  }
  return undefined;
}

function computeSourceSha256() {
  return createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function isUpToDate(sourceSha256) {
  if (!fs.existsSync(outputPath) || !fs.existsSync(metaPath)) {
    return false;
  }
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return (
      meta.platform === process.platform &&
      meta.arch === process.arch &&
      meta.napiVersion === 8 &&
      meta.sourceSha256 === sourceSha256
    );
  } catch {
    return false;
  }
}

function main() {
  const force = process.argv.includes("--force") || process.argv.includes("--clean");

  if (process.platform !== "linux") {
    console.error(
      `[@voxelmind/world-lock] Unsupported platform "${process.platform}". ` +
        `This native flock(2) addon requires Linux/WSL. Refusing silent lockless fallback.`,
    );
    process.exit(1);
  }

  if (!fs.existsSync(sourcePath)) {
    console.error(`[@voxelmind/world-lock] Native source not found at ${sourcePath}`);
    process.exit(1);
  }

  const sourceSha256 = computeSourceSha256();
  if (!force && isUpToDate(sourceSha256)) {
    return;
  }

  const includeDir = resolveNodeIncludeDir();
  if (includeDir === undefined) {
    console.error(
      `[@voxelmind/world-lock] Node-API headers (node_api.h) not found.\n` +
        `Checked relative to process.execPath (${path.resolve(process.execPath, "..", "..", "include", "node")}), ` +
        `/usr/include/node, and /usr/local/include/node.\n` +
        `Install Node.js development headers or set VOXELMIND_NODE_INCLUDE_DIR.`,
    );
    process.exit(1);
  }

  const compiler = resolveCompiler();
  if (compiler === undefined) {
    console.error(
      `[@voxelmind/world-lock] No C compiler found (tried CC, gcc, cc, clang).\n` +
        `Install a C11 compiler (e.g., build-essential / gcc) or set CC.`,
    );
    process.exit(1);
  }

  fs.mkdirSync(targetBuildDir, { recursive: true });

  const args = [
    "-shared",
    "-fPIC",
    "-O2",
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    `-I${includeDir}`,
    sourcePath,
    "-o",
    outputPath,
  ];

  const res = spawnSync(compiler.cmd, args, { encoding: "utf8" });
  if (res.status !== 0) {
    console.error(
      `[@voxelmind/world-lock] Native build failed (${compiler.cmd} exit=${res.status}):\n` +
        `${res.stderr || res.stdout}`,
    );
    process.exit(1);
  }

  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        napiVersion: 8,
        compiler: compiler.cmd,
        sourceSha256,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

main();
