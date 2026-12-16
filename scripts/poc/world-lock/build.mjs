#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pocDir = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = path.join(pocDir, "native", "world_lock.c");
const buildDir = path.join(pocDir, "build");
const outputPath = path.join(buildDir, "world_lock.node");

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

export function buildNativeAddon(options = {}) {
  const { clean = false, quiet = false } = options;

  if (process.platform !== "linux") {
    throw new Error(`Unsupported platform "${process.platform}": PoC targets Linux/WSL`);
  }

  if (clean && fs.existsSync(buildDir)) {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }

  const includeDir = resolveNodeIncludeDir();
  if (includeDir === undefined) {
    throw new Error(
      "Could not locate Node-API headers (node_api.h). Set VOXELMIND_NODE_INCLUDE_DIR or install Node.js headers.",
    );
  }

  const compiler = resolveCompiler();
  if (compiler === undefined) {
    throw new Error("Could not find a C compiler (tried CC, gcc, cc, clang).");
  }

  fs.mkdirSync(buildDir, { recursive: true });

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

  const startMs = performance.now();
  const res = spawnSync(compiler.cmd, args, { encoding: "utf8" });
  const durationMs = Number((performance.now() - startMs).toFixed(2));

  if (res.status !== 0) {
    throw new Error(
      `Native build failed (${compiler.cmd} exit=${res.status}):\n${res.stderr || res.stdout}`,
    );
  }

  const stat = fs.statSync(outputPath);
  const summary = {
    compiler: compiler.cmd,
    compilerVersion: compiler.versionLine,
    includeDir,
    sourcePath,
    outputPath,
    binaryBytes: stat.size,
    durationMs,
    nodeVersion: process.version,
    napiVersion: process.versions.napi,
    arch: process.arch,
    platform: process.platform,
  };

  if (!quiet) {
    console.log(JSON.stringify(summary, null, 2));
  }
  return summary;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const clean = process.argv.includes("--clean");
  buildNativeAddon({ clean });
}
