import { fixture as modelFixture } from "./llm-fixtures.js";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  MINECRAFT_CLI_CONFIG_VERSION,
  loadMinecraftCliConfig,
  runCli,
  sanitizeTerminalText,
  type CliIo,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

const tempDirs: string[] = [];

function makeSecureTempDir(prefix = "vm-mc-cfg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makeFakeMountInfo(dir: string, fsType: string): string {
  const mountPath = path.join(dir, "mountinfo");
  fs.writeFileSync(mountPath, `1 1 0:1 / ${dir} rw - ${fsType} none rw\n`, { mode: 0o600 });
  return mountPath;
}

function createValidConfigFixture(
  baseDir: string,
  overrides: Record<string, unknown> = {},
): {
  configPath: string;
  tokenPath: string;
  secretPath: string;
  writeTokenPath: string;
  socketPath: string;
} {
  const rtDir = path.join(baseDir, "rt");
  const dataDir = path.join(baseDir, "data");
  const cfgDir = path.join(baseDir, "cfg");
  for (const d of [rtDir, dataDir, cfgDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  const socketPath = path.join(rtDir, "bridge.sock");
  const tokenPath = path.join(rtDir, "bridge.token");
  const secretPath = path.join(dataDir, "bridge.secret");
  const writeTokenPath = path.join(cfgDir, "write-approval.token");

  fs.writeFileSync(tokenPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
  fs.writeFileSync(secretPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  fs.chmodSync(secretPath, 0o600);
  fs.writeFileSync(writeTokenPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  fs.chmodSync(writeTokenPath, 0o600);

  const payload: Record<string, unknown> = {
    version: MINECRAFT_CLI_CONFIG_VERSION,
    bridgeSocketPath: socketPath,
    tokenFilePath: tokenPath,
    secretFilePath: secretPath,
    expectedCanonicalWorldId:
      "mc-paper:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222:minecraft:overworld",
    worldAliases: ["mc-test"],
    allowedRegion: {
      min: { x: -32, y: -64, z: -32 },
      max: { x: 32, y: 319, z: 32 },
    },
    allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
    authorizedPlanId: "m3-stage08-plan",
    writeApprovalTokenFilePath: writeTokenPath,
    ...overrides,
  };
  const configPath = path.join(cfgDir, "minecraft-config.local.json");
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  return { configPath, tokenPath, secretPath, writeTokenPath, socketPath };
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("M3 08 Minecraft CLI Config Security, Profile Flags & Secret Redaction", () => {
  it("loads a valid 0600 Minecraft config and supports read-only config without writeScope", () => {
    const base = makeSecureTempDir();
    const { configPath } = createValidConfigFixture(base);
    const loaded = loadMinecraftCliConfig(configPath);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.version).toBe(1);
      expect(loaded.value.worldAliases).toEqual(["mc-test"]);
      expect(loaded.value.allowedBlocks).toEqual(["minecraft:stone", "minecraft:oak_planks"]);
      expect(loaded.value.authorizedPlanId).toBe("m3-stage08-plan");
    }

    const baseRo = makeSecureTempDir();
    const { configPath: roCfgPath } = createValidConfigFixture(baseRo, {
      authorizedPlanId: undefined,
      writeApprovalTokenFilePath: undefined,
    });
    const loadedRo = loadMinecraftCliConfig(roCfgPath);
    expect(loadedRo.ok).toBe(true);
    if (loadedRo.ok) {
      expect(loadedRo.value.authorizedPlanId).toBeUndefined();
      expect(loadedRo.value.writeApprovalTokenFilePath).toBeUndefined();
    }
  });

  it("enforces 0600 mode, 0700 parent dir, owner UID, no symlinks, 107B UDS limit, and drvfs/9p rejection", () => {
    const base = makeSecureTempDir();
    const { configPath } = createValidConfigFixture(base);

    // 0644 rejected
    fs.chmodSync(configPath, 0o644);
    const badMode = loadMinecraftCliConfig(configPath);
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) expect(badMode.error.code).toBe("FORBIDDEN");
    fs.chmodSync(configPath, 0o600);

    // Owner UID mismatch rejected
    const badUid = loadMinecraftCliConfig(configPath, { expectedUid: 999_999 });
    expect(badUid.ok).toBe(false);
    if (!badUid.ok) expect(badUid.error.code).toBe("FORBIDDEN");

    // Parent dir 0755 rejected
    const parentDir = path.dirname(configPath);
    fs.chmodSync(parentDir, 0o755);
    const badParent = loadMinecraftCliConfig(configPath);
    expect(badParent.ok).toBe(false);
    if (!badParent.ok) expect(badParent.error.code).toBe("FORBIDDEN");
    fs.chmodSync(parentDir, 0o700);

    // Symlink config rejected
    const linkPath = path.join(parentDir, "symlink.json");
    fs.symlinkSync(configPath, linkPath);
    const symRes = loadMinecraftCliConfig(linkPath);
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.error.code).toBe("FORBIDDEN");

    // drvfs / 9p mount rejected
    const drvfsMount = makeFakeMountInfo(base, "drvfs");
    const drvfsRes = loadMinecraftCliConfig(configPath, { mountInfoPath: drvfsMount });
    expect(drvfsRes.ok).toBe(false);
    if (!drvfsRes.ok) expect(drvfsRes.error.code).toBe("FORBIDDEN");

    const p9Mount = makeFakeMountInfo(base, "9p");
    const p9Res = loadMinecraftCliConfig(configPath, { mountInfoPath: p9Mount });
    expect(p9Res.ok).toBe(false);
    if (!p9Res.ok) expect(p9Res.error.code).toBe("FORBIDDEN");

    // UDS socket path > 107 UTF-8 bytes rejected
    const baseLong = makeSecureTempDir();
    const longSock = path.join(baseLong, `${"a".repeat(100)}.sock`);
    const { configPath: longCfg } = createValidConfigFixture(baseLong, {
      bridgeSocketPath: longSock,
    });
    const longRes = loadMinecraftCliConfig(longCfg);
    expect(longRes.ok).toBe(false);
    if (!longRes.ok) expect(longRes.error.code).toBe("INVALID_INPUT");
  });

  it("rejects unknown fields, forbidden bypass/inline-secret fields, unsupported blocks, and sim: aliases", () => {
    for (const forbidden of [
      { approved: true },
      { autoApprove: true },
      { skipApproval: true },
      { principalId: "root" },
      { maxChanges: 9999 },
      { bridgeToken: "a".repeat(64) },
      { bridgeSecret: "b".repeat(64) },
      { writeApprovalToken: "c".repeat(64) },
      { ownershipEvidence: "mcown-v2-123" },
    ]) {
      const base = makeSecureTempDir();
      const { configPath } = createValidConfigFixture(base, forbidden);
      const res = loadMinecraftCliConfig(configPath);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("FORBIDDEN");
    }

    const baseUnknown = makeSecureTempDir();
    const { configPath: unkCfg } = createValidConfigFixture(baseUnknown, { extraField: 123 });
    const unkRes = loadMinecraftCliConfig(unkCfg);
    expect(unkRes.ok).toBe(false);
    if (!unkRes.ok) expect(unkRes.error.code).toBe("INVALID_INPUT");

    const baseBlock = makeSecureTempDir();
    const { configPath: blkCfg } = createValidConfigFixture(baseBlock, {
      allowedBlocks: ["minecraft:tnt"],
    });
    const blkRes = loadMinecraftCliConfig(blkCfg);
    expect(blkRes.ok).toBe(false);
    if (!blkRes.ok) expect(blkRes.error.code).toBe("UNSUPPORTED");

    const baseSimAlias = makeSecureTempDir();
    const { configPath: aliasCfg } = createValidConfigFixture(baseSimAlias, {
      worldAliases: ["sim:local-house"],
    });
    const aliasRes = loadMinecraftCliConfig(aliasCfg);
    expect(aliasRes.ok).toBe(false);
    if (!aliasRes.ok) expect(aliasRes.error.code).toBe("FORBIDDEN");

    const baseHalf = makeSecureTempDir();
    const { configPath: halfCfg } = createValidConfigFixture(baseHalf, {
      authorizedPlanId: "only-plan-no-token",
      writeApprovalTokenFilePath: undefined,
    });
    const halfRes = loadMinecraftCliConfig(halfCfg);
    expect(halfRes.ok).toBe(false);
    if (!halfRes.ok) expect(halfRes.error.code).toBe("INVALID_INPUT");
  });

  it("Minecraft와 OpenAI는 두 설정과 동의를 검사한 다음 브리지 접속 전에 차단한다", async () => {
    const h = modelFixture();
    const { configPath, socketPath } = createValidConfigFixture(h.root);
    const args = [
      "service",
      "start",
      "--profile",
      "minecraft",
      "--config",
      configPath,
      "--llm-profile",
      "openai",
    ];
    expect((await h.run(args)).body.error.code).toBe("FORBIDDEN");
    expect((await h.grant()).code).toBe(0);
    const result = await h.run(args);
    expect(result.body.error.code).toBe("FORBIDDEN");
    expect(result.body.error.message).toContain("실증 전");
    fs.chmodSync(configPath, 0o644);
    expect((await h.run(args)).body.error.message).not.toContain("실증 전");
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(h.ledger)).toBe(false);
  });

  it("enforces CLI profile/config flags, rejects bridge secret CLI flags, redacts mc*-v2 tokens, and verifies 0 test-support runtime deps across all 11 production packages", async () => {
    // Reject forbidden bridge secret CLI flags
    for (const flag of [
      "--api-key",
      "--openai-api-key=synthetic",
      "--llm-api-key",
      "--bridge-token",
      "--bridge-secret",
      "--write-approval-token",
    ]) {
      const cap = createCaptureIo();
      const code = await runCli(
        ["service", "start", "--profile", "minecraft", flag, "deadbeef", "--json"],
        cap.io,
      );
      expect(code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);
      const parsed = JSON.parse(cap.stdout[0] ?? "{}") as { ok: boolean; error?: { code: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error?.code).toBe("FORBIDDEN");
    }

    // Reject unknown profile
    const capBadProf = createCaptureIo();
    const codeBadProf = await runCli(
      ["service", "start", "--profile", "bedrock", "--json"],
      capBadProf.io,
    );
    expect(codeBadProf).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);

    // Reject minecraft profile without --config
    const capNoCfg = createCaptureIo();
    const codeNoCfg = await runCli(
      ["service", "start", "--profile", "minecraft", "--json"],
      capNoCfg.io,
    );
    expect(codeNoCfg).toBe(CLI_EXIT_CODES.USAGE_ERROR);

    // Reject simulation profile with --config
    const capSimCfg = createCaptureIo();
    const codeSimCfg = await runCli(
      ["service", "start", "--profile", "simulation", "--config", "/tmp/x.json", "--json"],
      capSimCfg.io,
    );
    expect(codeSimCfg).toBe(CLI_EXIT_CODES.USAGE_ERROR);

    // Redacts mcown-v2, mccls-v2, mcobs-v2 and explicit secret tokens
    const fakeSecret = "f".repeat(64);
    const cleaned = sanitizeTerminalText(
      `own=mcown-v2-${"a".repeat(64)} cls=mccls-v2-${"b".repeat(64)} obs=mcobs-v2-${"c".repeat(64)} sec=${fakeSecret}`,
      [fakeSecret],
    );
    expect(cleaned).not.toContain("mcown-v2-");
    expect(cleaned).not.toContain("mccls-v2-");
    expect(cleaned).not.toContain("mcobs-v2-");
    expect(cleaned).not.toContain(fakeSecret);

    // Production dependency audit across all 11 production packages including minecraft-adapter & cli
    const prodRoots = [
      "packages/shared",
      "packages/world-lock",
      "packages/world-engine",
      "packages/design-engine",
      "packages/voxel-engine",
      "packages/build-engine",
      "packages/journal-store",
      "packages/agent-core",
      "packages/minecraft-adapter",
      "packages/llm-provider",
      "apps/cli",
    ];
    for (const rel of prodRoots) {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, rel, "package.json"), "utf8"),
      ) as Record<string, Record<string, string> | undefined>;
      expect(pkg["dependencies"]?.["@voxelmind/test-support"]).toBeUndefined();
    }
  });
});
