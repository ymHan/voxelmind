import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_UDS_PATH_UTF8_BYTES,
  MC_BRIDGE_MAX_MESSAGE_BYTES,
  MinecraftWorldAdapter,
  checkBridgePathFilesystem,
  encodeBridgeRequestFrame,
  isUnsupportedBridgeFilesystemType,
  parseBridgeHandshakeValue,
  parseBridgeResponseFrame,
  readSecureHexSecretFile0600,
  validateSecureDirectory0700,
  validateUdsSocketPathUtf8Length,
} from "../src/index.js";

describe("config, filesystem security, and NDJSON protocol framing", () => {
  it("enforces exact 107-byte UTF-8 UDS sun_path ceiling", () => {
    const base = "/tmp/";
    const exact107 = `${base}${"a".repeat(MAX_UDS_PATH_UTF8_BYTES - base.length)}`;
    expect(Buffer.byteLength(exact107, "utf8")).toBe(107);
    expect(validateUdsSocketPathUtf8Length(exact107).ok).toBe(true);

    const over108 = `${exact107}b`;
    expect(Buffer.byteLength(over108, "utf8")).toBe(108);
    const overRes = validateUdsSocketPathUtf8Length(over108);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.error.code).toBe("INVALID_INPUT");
    }

    // Multi-byte UTF-8 characters counted by byte length, not JS UTF-16 length
    const utf8Over = `${base}${"한".repeat(36)}`; // 5 + 108 = 113 bytes > 107
    expect(validateUdsSocketPathUtf8Length(utf8Over).ok).toBe(false);
  });

  it("rejects drvfs/9p filesystems via mountinfo inspection", () => {
    expect(isUnsupportedBridgeFilesystemType("drvfs")).toBe(true);
    expect(isUnsupportedBridgeFilesystemType("9p")).toBe(true);
    expect(isUnsupportedBridgeFilesystemType("v9fs")).toBe(true);
    expect(isUnsupportedBridgeFilesystemType("ext4")).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vm-mnt-"));
    try {
      const fakeMountInfo = path.join(tmp, "mountinfo");
      fs.writeFileSync(
        fakeMountInfo,
        `10 1 0:10 / / rw - ext4 /dev/sda rw\n20 10 0:20 / ${tmp} rw - 9p drvfs rw\n`,
      );
      const res = checkBridgePathFilesystem(path.join(tmp, "bridge.sock"), fakeMountInfo);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("FORBIDDEN");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 0700 directory, 0600 secret files, non-symlink, and never leaks secret contents", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vm-perm-"));
    try {
      const dir = path.join(tmp, "rt");
      fs.mkdirSync(dir, { mode: 0o755 });
      fs.chmodSync(dir, 0o755);
      expect(validateSecureDirectory0700(dir).ok).toBe(false);

      fs.chmodSync(dir, 0o700);
      expect(validateSecureDirectory0700(dir).ok).toBe(true);

      const secretVal = "a".repeat(64);
      const tokenPath = path.join(dir, "bridge.token");
      fs.writeFileSync(tokenPath, `${secretVal}\n`, { mode: 0o644 });
      fs.chmodSync(tokenPath, 0o644);
      const permFail = readSecureHexSecretFile0600(tokenPath, "token");
      expect(permFail.ok).toBe(false);
      if (!permFail.ok) {
        expect(permFail.error.message.includes(secretVal)).toBe(false);
      }

      fs.chmodSync(tokenPath, 0o600);
      const okRead = readSecureHexSecretFile0600(tokenPath, "token");
      expect(okRead.ok).toBe(true);

      const symPath = path.join(dir, "sym.token");
      fs.symlinkSync(tokenPath, symPath);
      expect(readSecureHexSecretFile0600(symPath, "token").ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 256 KiB UTF-8 frame limit, strict UTF-8, and closed response schema", () => {
    // Request size limit
    const hugeReq = encodeBridgeRequestFrame("r-1", "bridge.health", {
      pad: "x".repeat(MC_BRIDGE_MAX_MESSAGE_BYTES),
    });
    expect(hugeReq.ok).toBe(false);
    if (!hugeReq.ok) {
      expect(hugeReq.error.code).toBe("LIMIT_EXCEEDED");
    }

    // Response exact 256 KiB vs 256 KiB + 1
    const basePrefix = `{"protocolVersion":"mc-bridge-v1","requestId":"r1","ok":true,"value":{"p":"`;
    const baseSuffix = `"}}`;
    const padLen = MC_BRIDGE_MAX_MESSAGE_BYTES - basePrefix.length - baseSuffix.length;
    const exactBuf = Buffer.from(`${basePrefix}${"a".repeat(padLen)}${baseSuffix}`, "utf8");
    expect(exactBuf.byteLength).toBe(MC_BRIDGE_MAX_MESSAGE_BYTES);
    expect(parseBridgeResponseFrame(exactBuf).ok).toBe(true);

    const overBuf = Buffer.from(`${basePrefix}${"a".repeat(padLen + 1)}${baseSuffix}`, "utf8");
    const overRes = parseBridgeResponseFrame(overBuf);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.error.code).toBe("LIMIT_EXCEEDED");
    }

    // Invalid UTF-8, invalid JSON, unknown envelope key, wrong protocolVersion
    expect(parseBridgeResponseFrame(Buffer.from([0xff, 0xfe])).ok).toBe(false);
    expect(parseBridgeResponseFrame(Buffer.from("{bad", "utf8")).ok).toBe(false);
    expect(
      parseBridgeResponseFrame(
        Buffer.from(
          JSON.stringify({
            protocolVersion: "mc-bridge-v1",
            requestId: "r1",
            ok: true,
            value: {},
            extraKey: 1,
          }),
          "utf8",
        ),
      ).ok,
    ).toBe(false);
    expect(
      parseBridgeResponseFrame(
        Buffer.from(
          JSON.stringify({
            protocolVersion: "mc-bridge-v99",
            requestId: "r1",
            ok: true,
            value: {},
          }),
          "utf8",
        ),
      ).ok,
    ).toBe(false);
  });

  it("refuses Stage 03 poc-03 mode and clamps callTimeoutMs to <= 10,000ms", () => {
    const pocHs = parseBridgeHandshakeValue({
      protocolVersion: "mc-bridge-v1",
      mode: "poc-03",
      pocMode: true,
      serverInstanceId: "11111111-2222-3333-4444-555555555555",
      worldUid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      dimensionKey: "minecraft:overworld",
      canonicalWorldId:
        "mc-paper:11111111-2222-3333-4444-555555555555:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:minecraft:overworld",
      sessionEpoch: 1,
      exclusiveEditingStatus: "INTACT",
      minY: -64,
      maxY: 320,
      causalSeq: 0,
      capabilities: {
        conditionalWrite: false,
        exclusiveEditing: false,
        placementWithoutSupport: false,
        readableBlocks: ["minecraft:air"],
        writableBlocks: [],
      },
    });
    expect(pocHs.ok).toBe(false);
    if (!pocHs.ok) {
      expect(pocHs.error.code).toBe("FORBIDDEN");
    }

    const overTimeout = MinecraftWorldAdapter.create({
      socketPath: "/tmp/bridge.sock",
      tokenFilePath: "/tmp/bridge.token",
      expectedCanonicalWorldId:
        "mc-paper:11111111-2222-3333-4444-555555555555:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:minecraft:overworld",
      callTimeoutMs: 15_000,
    });
    expect(overTimeout.ok).toBe(false);
    if (!overTimeout.ok) {
      expect(overTimeout.error.code).toBe("INVALID_INPUT");
    }
  });
});
