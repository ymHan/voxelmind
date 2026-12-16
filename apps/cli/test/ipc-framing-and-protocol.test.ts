import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { IPC_PROTOCOL_VERSION } from "@voxelmind/shared";
import {
  LocalServiceIpcClient,
  LocalTaskServiceHost,
  MAX_LINUX_UDS_PATH_BYTES,
  NdjsonLineDecoder,
  RUNTIME_DIR_MODE,
  SOCKET_FILE_MODE,
  TOKEN_FILE_MODE,
  readSessionTokenFile,
  resolveRuntimeDir,
  resolveRuntimePaths,
  sanitizeIpcError,
} from "@voxelmind/cli";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-ipc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) {
      await h.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

function sendRawAndReadLine(socketPath: string, chunks: readonly Buffer[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let out = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Timed out reading raw UDS response"));
    }, 3000);

    sock.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("\n")) {
        clearTimeout(timer);
        sock.destroy();
        resolve(out.slice(0, out.indexOf("\n")));
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.once("connect", () => {
      for (const c of chunks) {
        sock.write(c);
      }
    });
  });
}

describe("apps/cli NDJSON framing, runtime paths, and UDS protocol validation", () => {
  it("resolves runtimeDir following ADR-0007 priority and rejects socket paths over 107 bytes", () => {
    expect(
      resolveRuntimeDir(
        { VOXELMIND_RUNTIME_DIR: "/run/custom-vm", XDG_RUNTIME_DIR: "/run/user/1000" },
        1000,
      ),
    ).toEqual({ ok: true, value: "/run/custom-vm" });

    expect(resolveRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000)).toEqual({
      ok: true,
      value: "/run/user/1000/voxelmind",
    });

    expect(resolveRuntimeDir({}, 1000)).toEqual({
      ok: true,
      value: "/tmp/voxelmind-1000",
    });

    const tooLongDir = `/tmp/${"a".repeat(MAX_LINUX_UDS_PATH_BYTES)}`;
    const tooLongRes = resolveRuntimePaths(tooLongDir);
    expect(tooLongRes.ok).toBe(false);
    if (!tooLongRes.ok) {
      expect(tooLongRes.error.code).toBe("INVALID_INPUT");
    }
  });

  it("decodes chunk-split and multi-message NDJSON, rejects invalid UTF-8/JSON/empty lines, and bounds oversized buffers", () => {
    const decoder = new NdjsonLineDecoder(128);

    // 1. Multi-chunk split of a single JSON message
    const full = Buffer.from('{"a":1,"b":"ok"}\n', "utf8");
    const collected = [];
    for (let i = 0; i < full.byteLength; i += 2) {
      collected.push(...decoder.push(full.subarray(i, i + 2)));
    }
    expect(collected).toEqual([{ kind: "message", value: { a: 1, b: "ok" } }]);

    // 2. Multiple messages in a single chunk
    const multi = decoder.push(Buffer.from('{"x":1}\n{"x":2}\n', "utf8"));
    expect(multi).toEqual([
      { kind: "message", value: { x: 1 } },
      { kind: "message", value: { x: 2 } },
    ]);

    // 3. Invalid JSON, empty line, and invalid UTF-8
    const badJson = decoder.push(Buffer.from("{bad-json\n", "utf8"));
    expect(badJson[0]?.kind).toBe("error");
    const emptyLine = decoder.push(Buffer.from("   \n", "utf8"));
    expect(emptyLine[0]?.kind).toBe("error");
    const badUtf8 = decoder.push(Buffer.from([0xff, 0xfe, 0x0a]));
    expect(badUtf8[0]?.kind).toBe("error");

    // 4. Oversized buffer without newline -> fatal LIMIT_EXCEEDED
    const overflowEvents = decoder.push(Buffer.alloc(200, 0x61));
    expect(overflowEvents).toHaveLength(1);
    expect(overflowEvents[0]?.kind).toBe("error");
    if (overflowEvents[0]?.kind === "error") {
      expect(overflowEvents[0].error.code).toBe("LIMIT_EXCEEDED");
      expect(overflowEvents[0].fatal).toBe(true);
    }
  });

  it("enforces UDS permissions, auth, protocol validation, principalId anti-injection, secret redaction, and slow/abrupt client safety", async () => {
    const dataDir = makeTempDir("vm-data-");
    const runtimeDir = makeTempDir("vm-rt-");
    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: "mc:proto-world", aliases: ["localhost:25565"] }],
      maxMessageBytes: 1024,
    });
    activeHosts.push(host);

    const started = await host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const { runtimePaths } = started.value;

    // Verify 0700 runtime dir, 0600 socket, 0600 token file
    expect(fs.lstatSync(runtimePaths.runtimeDir).mode & 0o777).toBe(RUNTIME_DIR_MODE);
    expect(fs.lstatSync(runtimePaths.socketPath).mode & 0o777).toBe(SOCKET_FILE_MODE);
    expect(fs.lstatSync(runtimePaths.tokenPath).mode & 0o777).toBe(TOKEN_FILE_MODE);

    const tokenRes = readSessionTokenFile(runtimePaths.tokenPath);
    expect(tokenRes.ok).toBe(true);
    if (!tokenRes.ok) return;
    const rawToken = tokenRes.value;
    expect(rawToken).toMatch(/^[0-9a-f]{64}$/);

    // 1. Unauthenticated request -> FORBIDDEN
    const unauthClientRes = await LocalServiceIpcClient.connectUnauthenticated({ runtimeDir });
    expect(unauthClientRes.ok).toBe(true);
    if (!unauthClientRes.ok) return;
    const unauthPing = await unauthClientRes.value.ping();
    expect(unauthPing.ok).toBe(false);
    if (!unauthPing.ok) {
      expect(unauthPing.error.code).toBe("FORBIDDEN");
      expect(unauthPing.error.message.includes(rawToken)).toBe(false);
    }
    unauthClientRes.value.destroy();

    // 2. Wrong auth token -> FORBIDDEN and token never leaked in error
    const wrongAuth = await LocalServiceIpcClient.connect({
      runtimeDir,
      tokenOverride: "0".repeat(64),
    });
    expect(wrongAuth.ok).toBe(false);
    if (!wrongAuth.ok) {
      expect(wrongAuth.error.code).toBe("FORBIDDEN");
      expect(wrongAuth.error.message.includes(rawToken)).toBe(false);
      expect(wrongAuth.error.message.includes("0".repeat(64))).toBe(false);
    }

    // 3. Raw protocol edge cases (bad JSON, bad UTF-8, bad version, unknown method, principalId injection, oversized)
    const rBadJson = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [Buffer.from("{not-json\n", "utf8")]),
    );
    expect(rBadJson.result.ok).toBe(false);
    expect(rBadJson.result.error.code).toBe("INVALID_INPUT");

    const rBadUtf8 = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [Buffer.from([0xff, 0xfe, 0x0a])]),
    );
    expect(rBadUtf8.result.ok).toBe(false);
    expect(rBadUtf8.result.error.code).toBe("INVALID_INPUT");

    const rBadVer = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [
        Buffer.from(
          JSON.stringify({
            protocolVersion: "99",
            requestId: "r-ver",
            method: "service.ping",
            payload: {},
          }) + "\n",
          "utf8",
        ),
      ]),
    );
    expect(rBadVer.result.ok).toBe(false);
    expect(rBadVer.result.error.code).toBe("UNSUPPORTED");

    const rBadMethod = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [
        Buffer.from(
          JSON.stringify({
            protocolVersion: IPC_PROTOCOL_VERSION,
            requestId: "r-meth",
            method: "journal.append",
            payload: {},
          }) + "\n",
          "utf8",
        ),
      ]),
    );
    expect(rBadMethod.result.ok).toBe(false);
    expect(rBadMethod.result.error.code).toBe("UNSUPPORTED");

    const rInject = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [
        Buffer.from(
          JSON.stringify({
            protocolVersion: IPC_PROTOCOL_VERSION,
            requestId: "r-inj",
            method: "service.ping",
            principalId: "spoofed-root",
            payload: {},
          }) + "\n",
          "utf8",
        ),
      ]),
    );
    expect(rInject.result.ok).toBe(false);
    expect(rInject.result.error.code).toBe("FORBIDDEN");

    const rTooLarge = JSON.parse(
      await sendRawAndReadLine(runtimePaths.socketPath, [Buffer.alloc(2048, 0x78)]),
    );
    expect(rTooLarge.result.ok).toBe(false);
    expect(rTooLarge.result.error.code).toBe("LIMIT_EXCEEDED");

    // 4. Slow / partial-chunk client + abrupt disconnect does not affect healthy authenticated client
    const slowSock = net.createConnection(runtimePaths.socketPath);
    await new Promise<void>((resolve) => slowSock.once("connect", resolve));
    slowSock.write('{"protocolVersion":"1"'); // incomplete line, then abrupt destroy
    slowSock.destroy();

    const clientRes = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(clientRes.ok).toBe(true);
    if (!clientRes.ok) return;
    const client = clientRes.value;

    // Concurrent requests correlate properly by requestId
    const [p1, p2, s1, w1] = await Promise.all([
      client.ping(),
      client.ping(),
      client.getServiceStatus(),
      client.getWorldStatus("  LOCALHOST:25565 "),
    ]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    expect(s1.ok).toBe(true);
    expect(w1.ok).toBe(true);
    if (w1.ok) {
      expect(w1.value.canonicalWorldId).toBe("mc:proto-world");
      expect(w1.value.gate.status).toBe("AVAILABLE");
    }

    // Secret redactor strips session secrets defensively
    const sanitized = sanitizeIpcError(
      { code: "FORBIDDEN", message: `Leaked ${rawToken}`, retryable: false },
      rawToken,
    );
    expect(sanitized.message).toBe("Leaked [REDACTED]");

    await client.close();

    // Symlink runtimeDir rejected by client connector
    const symDir = path.join(makeTempDir("vm-sym-"), "rt-link");
    fs.symlinkSync(runtimeDir, symDir);
    const symConnect = await LocalServiceIpcClient.connect({ runtimeDir: symDir });
    expect(symConnect.ok).toBe(false);
    if (!symConnect.ok) {
      expect(symConnect.error.code).toBe("FORBIDDEN");
    }
  });
});
