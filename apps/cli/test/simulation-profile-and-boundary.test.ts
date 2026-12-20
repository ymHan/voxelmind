import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AIR_BLOCK_ID,
  INITIAL_SUPPORTED_BUILD_BLOCKS,
  ok,
  type Operation,
} from "@voxelmind/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  DEFAULT_SIMULATION_REGION,
  DEFAULT_SIMULATION_WORLD_ID,
  SimulationLlmAdapter,
  SimulationWorldAdapter,
  exitCodeFromErrorCode,
  parseRegionSpec,
  sanitizeTerminalText,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

const tempDirs: string[] = [];

function makeTempDir(prefix = "vm-m211-sim-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("M2 11 Production Dependency Boundary & Simulation Profile", () => {
  it("Section 7.3: enforces 0 runtime dependencies and 0 src/dist imports of @voxelmind/test-support across all production packages and apps/cli", () => {
    const prodRoots = [
      "packages/shared",
      "packages/world-lock",
      "packages/world-engine",
      "packages/design-engine",
      "packages/voxel-engine",
      "packages/build-engine",
      "packages/journal-store",
      "packages/agent-core",
      "apps/cli",
    ];

    for (const rel of prodRoots) {
      const pkgDir = path.join(repoRoot, rel);
      const pkgJson = JSON.parse(
        fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"),
      ) as Record<string, Record<string, string> | undefined>;

      for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
        const deps = pkgJson[field];
        expect(
          deps?.["@voxelmind/test-support"],
          `${rel}/package.json ${field} must not depend on @voxelmind/test-support`,
        ).toBeUndefined();
      }

      for (const sub of ["src", "dist"]) {
        for (const file of walkFiles(path.join(pkgDir, sub))) {
          if (file.endsWith(".ts") || file.endsWith(".js") || file.endsWith(".mjs")) {
            const content = fs.readFileSync(file, "utf8");
            expect(
              content.includes("@voxelmind/test-support"),
              `Production file ${path.relative(repoRoot, file)} must not import @voxelmind/test-support`,
            ).toBe(false);
          }
        }
      }
    }

    // SimulationWorldAdapter exposes ZERO test-only fault-injection control APIs
    const simWorld = new SimulationWorldAdapter();
    expect("control" in simWorld).toBe(false);
    expect("injectWriteFault" in simWorld).toBe(false);
    expect("externalEdit" in simWorld).toBe(false);
  });

  it("Section 7.1 & 7.2: SimulationWorldAdapter persists world state separately from journal without fabricating ownership, supports negative coordinates, and SimulationLlmAdapter enforces budgets and house rules", async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, "simulation-world.json");
    const world1 = new SimulationWorldAdapter({ stateFilePath: stateFile });

    const negOp: Operation = {
      operationId: "op-v1-11111111111111111111111111111111",
      position: { x: -5, y: -2, z: -3 },
      before: AIR_BLOCK_ID,
      after: "minecraft:stone",
    };

    const applyRes = await world1.apply(
      DEFAULT_SIMULATION_WORLD_ID,
      negOp,
      (send) => {
        send();
        return ok({ issued: true });
      },
      new AbortController().signal,
    );
    expect(applyRes.ok).toBe(true);
    if (!applyRes.ok || applyRes.value.outcome !== "APPLIED") return;
    const evidence = applyRes.value.ownershipEvidence;
    expect(typeof evidence).toBe("string");
    if (evidence === undefined) return;

    // Reload from separate simulation-world.json -> block & ownership persist cleanly
    const world2 = new SimulationWorldAdapter({ stateFilePath: stateFile });
    const own2 = await world2.verifyOwnership(
      DEFAULT_SIMULATION_WORLD_ID,
      negOp,
      evidence,
      new AbortController().signal,
    );
    expect(own2.ok && own2.value.owned).toBe(true);

    // Deleting simulation-world.json -> fresh adapter does NOT fabricate ownership or blocks!
    fs.unlinkSync(stateFile);
    const worldFresh = new SimulationWorldAdapter({ stateFilePath: stateFile });
    const ownFresh = await worldFresh.verifyOwnership(
      DEFAULT_SIMULATION_WORLD_ID,
      negOp,
      evidence,
      new AbortController().signal,
    );
    expect(ownFresh.ok && ownFresh.value.owned).toBe(false);

    // SimulationLlmAdapter: deterministic 5x4x5 house (80 solid + 20 air = 100 cells), negative coords, budget & scope checks
    const llm = new SimulationLlmAdapter();
    const negRegion = { min: { x: -8, y: -3, z: -6 }, max: { x: -4, y: 0, z: -2 } };
    const designRes = await llm.generateDesign({
      goal: "작은 집을 지어줘",
      worldState: {
        encoding: "default-exceptions-v1",
        worldId: DEFAULT_SIMULATION_WORLD_ID,
        region: negRegion,
        defaultBlock: AIR_BLOCK_ID,
        exceptions: [],
      },
      allowedBlocks: INITIAL_SUPPORTED_BUILD_BLOCKS,
      remainingTokens: 8_000,
      remainingCalls: 2,
      signal: new AbortController().signal,
    });
    expect(designRes.ok).toBe(true);
    if (designRes.ok) {
      expect(designRes.value.design.target).toHaveLength(100);
      const airCount = designRes.value.design.target.filter((c) => c.block === AIR_BLOCK_ID).length;
      expect(airCount).toBe(20);
      expect(designRes.value.design.target.length - airCount).toBe(80);
    }

    // Destructive goal rejected (UNSUPPORTED); tiny region rejected (NEEDS_INPUT); 0 budget rejected (LIMIT_EXCEEDED)
    const destructive = await llm.generateDesign({
      goal: "destroy everything with lava",
      worldState: {
        encoding: "default-exceptions-v1",
        worldId: DEFAULT_SIMULATION_WORLD_ID,
        region: DEFAULT_SIMULATION_REGION,
        defaultBlock: AIR_BLOCK_ID,
        exceptions: [],
      },
      allowedBlocks: INITIAL_SUPPORTED_BUILD_BLOCKS,
      remainingTokens: 8_000,
      remainingCalls: 2,
      signal: new AbortController().signal,
    });
    expect(destructive.ok).toBe(false);
    if (!destructive.ok) expect(destructive.error.code).toBe("UNSUPPORTED");

    const tiny = await llm.generateDesign({
      goal: "작은 집을 지어줘",
      worldState: {
        encoding: "default-exceptions-v1",
        worldId: DEFAULT_SIMULATION_WORLD_ID,
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } },
        defaultBlock: AIR_BLOCK_ID,
        exceptions: [],
      },
      allowedBlocks: INITIAL_SUPPORTED_BUILD_BLOCKS,
      remainingTokens: 8_000,
      remainingCalls: 2,
      signal: new AbortController().signal,
    });
    expect(tiny.ok).toBe(false);
    if (!tiny.ok) expect(tiny.error.code).toBe("NEEDS_INPUT");

    const overBudget = await llm.generateDesign({
      goal: "작은 집을 지어줘",
      worldState: {
        encoding: "default-exceptions-v1",
        worldId: DEFAULT_SIMULATION_WORLD_ID,
        region: DEFAULT_SIMULATION_REGION,
        defaultBlock: AIR_BLOCK_ID,
        exceptions: [],
      },
      allowedBlocks: INITIAL_SUPPORTED_BUILD_BLOCKS,
      remainingTokens: 50,
      remainingCalls: 1,
      signal: new AbortController().signal,
    });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.error.code).toBe("LIMIT_EXCEEDED");
  });

  it("Section 9 & 11: parses negative regions, maps deterministic exit codes, strips ANSI controls, and redacts secrets & ownership tokens", () => {
    const negReg = parseRegionSpec("-8,-3,-6:-4,0,-2");
    expect(negReg.ok).toBe(true);
    expect(parseRegionSpec("5,5,5:0,0,0").ok).toBe(false);
    expect(parseRegionSpec("not-a-region").ok).toBe(false);

    expect(exitCodeFromErrorCode("INVALID_INPUT")).toBe(CLI_EXIT_CODES.USAGE_ERROR);
    expect(exitCodeFromErrorCode("WORLD_UNAVAILABLE")).toBe(CLI_EXIT_CODES.SERVICE_UNAVAILABLE);
    expect(exitCodeFromErrorCode("FORBIDDEN")).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
    expect(exitCodeFromErrorCode("BUSY")).toBe(CLI_EXIT_CODES.CONFLICT_OR_BUSY);
    expect(exitCodeFromErrorCode("APPROVAL_EXPIRED")).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect(exitCodeFromErrorCode("WORLD_QUARANTINED")).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);
    expect(exitCodeFromErrorCode("VERIFICATION_FAILED")).toBe(CLI_EXIT_CODES.EXECUTION_FAILURE);

    const dirty =
      "\u001b[31mError\u001b[0m apiKey=sk-proj-secret1234567890 token=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig12345 own=simown-v1-1-abcdef1234567890 https://user:superpass@host.local";
    const clean = sanitizeTerminalText(dirty);
    expect(clean).not.toContain("\u001b");
    expect(clean).not.toContain("sk-proj-secret1234567890");
    expect(clean).not.toContain("superpass");
    expect(clean).not.toContain("simown-v1-1-abcdef1234567890");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });
});
