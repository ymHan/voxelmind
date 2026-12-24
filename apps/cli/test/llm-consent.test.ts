import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import {
  revokeConsent,
  transmissionScope,
  transmissionScopeHash,
  registeredModel,
} from "@voxelmind/llm-provider";
import { fixture } from "./llm-fixtures.js";

const status = ["llm", "consent", "status"];
const grant = ["llm", "consent", "grant"];
const start = ["service", "start", "--llm-profile", "openai"];

it("동의 명령은 실제 범위와 예상 비용을 알리고 새 0600 기록만 생성한다", async () => {
  const h = fixture();
  expect((await h.run(status)).body.consent).toMatchObject({
    exists: false,
    valid: false,
    requiresConsent: true,
    externalRequests: false,
  });
  const result = await h.grant();
  expect(result.body.consent).toMatchObject({
    exists: true,
    valid: true,
    requiresConsent: false,
    transmissionScope,
    model: registeredModel.model,
    externalRequests: false,
  });
  for (const word of [
    ...transmissionScope,
    "OpenAI",
    registeredModel.model,
    "원격",
    "건축",
    "별도 승인",
    "llm consent revoke",
    "$0.000600",
    "$0.010000",
    "$5.000000",
  ])
    expect(result.all).toContain(word);
  expect(fs.statSync(h.consent).mode & 0o777).toBe(0o600);
  const raw = fs.readFileSync(h.consent, "utf8");
  expect(JSON.parse(raw)).toEqual({
    provider: registeredModel.provider,
    model: registeredModel.model,
    transmissionScopeHash,
    acceptedAt: result.body.consent.acceptedAt,
  });
  expect((await h.grant()).body.ok).toBe(false);
  expect(fs.readFileSync(h.consent, "utf8")).toBe(raw);
  expect((await h.run(status, {}, false)).all).toContain("유효");
  expect((await h.revoke()).body.revoked).toBe(true);
  expect(fs.existsSync(h.consent)).toBe(false);
});

it("터미널 입력 중 디스크립터 번호만 바뀌면 동일 디렉터리로 확인한다", async () => {
  const h = fixture();
  const held: number[] = [];
  try {
    const grantResult = await h.run(grant, {
      isInteractiveStdin: true,
      promptLine: async () => {
        for (let i = 0; i < 4; i++) held.push(fs.openSync(h.directory, "r"));
        return "동의";
      },
    });
    expect(grantResult.body.consent.valid).toBe(true);
  } finally {
    for (const fd of held) fs.closeSync(fd);
  }
});

it("빈 입력, EOF, 취소, 거절, 비대화형, --yes 및 리다이렉션은 저장하지 않는다", async () => {
  const h = fixture();
  for (const answer of ["", "  ", null, "yes", "거부", "동의합니다", undefined]) {
    const result = await h.run(grant, {
      isInteractiveStdin: true,
      promptLine: async () => {
        if (answer === undefined) throw new Error(h.key, { cause: new Error(h.key) });
        return answer;
      },
    });
    expect(result.body.error.code).toBe("FORBIDDEN");
  }
  const promptLine = vi.fn(async () => "동의");
  for (const args of [grant, [...grant, "--yes"], [...grant, "--confirm-yes"]])
    expect((await h.run(args, { promptLine })).code).not.toBe(0);
  expect(
    (await h.run(grant, { isInteractiveStdin: true, isInteractiveOutput: () => false, promptLine }))
      .code,
  ).not.toBe(0);
  expect(promptLine).not.toHaveBeenCalled();
  const child = spawnSync(process.execPath, ["dist/cli.js", ...grant, "--json"], {
    env: h.env,
    input: "동의\n",
    encoding: "utf8",
  });
  expect(JSON.parse(child.stdout).error.code).toBe("FORBIDDEN");
  expect(fs.existsSync(h.consent)).toBe(false);
});

it("키 전달과 중복·모호한 프로필, 플래그 대체를 출력 및 IPC 연결 전에 거절한다", async () => {
  const h = fixture();
  for (const flag of [
    "--api-key",
    "--openai-api-key",
    "--llm-api-key",
    "--token",
    "--provider-secret",
  ]) {
    for (const args of [
      [flag, h.key],
      [flag + "=" + h.key],
      ["--", flag, "hidden"],
      ["--goal", flag, "hidden"],
    ]) {
      expect((await h.run(["prepare", ...args])).body.error.code).toBe("FORBIDDEN");
      expect((await h.run(["prepare", ...args], {}, false)).all).toContain("FORBIDDEN");
    }
  }
  expect((await h.run(["prepare", "--goal", h.key])).body.error.code).toBe("FORBIDDEN");
  for (const args of [
    ["--llm-profile", "ollama"],
    ["--profile", "openai"],
    ["--llm-profile", "minecraft"],
    ["--llm-profile=simulation", "--llm-profile=simulation"],
    ["--profile=simulation", "--profile=minecraft"],
    ["--llm-profile", "--json"],
    ["--world=a", "--world-id=b"],
    ["--config=bad"],
    ["--mock"],
    ["--endpoint=x"],
  ])
    expect((await h.run(["service", "start", ...args])).code).not.toBe(0);
});

it("잘못된 공급자·모델·JSON·중복 및 미지 필드·엔드포인트·한도·누락은 거절한다", async () => {
  const h = fixture();
  const good = fs.readFileSync(h.config, "utf8");
  for (const raw of [
    "{",
    good.replace("openai", "other"),
    good.replace("gpt-6-luna", "other"),
    ...[
      '"provider":"openai"',
      '"endpoint":"invalid"',
      '"maxCalls":100',
      '"apiKey":"' + h.key + '"',
    ].map((extra) => good.slice(0, -1) + "," + extra + "}"),
  ]) {
    fs.writeFileSync(h.config, raw);
    expect((await h.run(start)).body.ok).toBe(false);
    expect((await h.grant()).body.ok).toBe(false);
  }
  fs.unlinkSync(h.config);
  expect((await h.run(start)).body.error.code).toBe("FORBIDDEN");
  expect(fs.existsSync(h.consent)).toBe(false);
});

it.each(["provider", "model", "transmissionScopeHash", "acceptedAt", "unknown"])(
  "동의 %s 변조를 무효화하고 재동의를 요구한다",
  async (field) => {
    const h = fixture();
    await h.grant();
    const raw = JSON.parse(fs.readFileSync(h.consent, "utf8"));
    fs.writeFileSync(
      h.consent,
      JSON.stringify({
        ...raw,
        [field]: field === "acceptedAt" ? "2999-01-01T00:00:00Z" : "changed",
      }),
    );
    expect((await h.run(status)).body.consent).toMatchObject({
      exists: true,
      valid: false,
      requiresConsent: true,
    });
    expect((await h.run(start)).body.error.code).toBe("FORBIDDEN");
    expect((await h.revoke()).code).toBe(0);
    expect((await h.grant()).code).toBe(0);
  },
);

it.each(["dir", "provider", "key", "consent", "hardlink", "symlink", "owner"])(
  "보안 조건 위반 %s 시 시작 및 덮어쓰기 거부",
  async (kind) => {
    const h = fixture();
    await h.grant();
    const key = join(h.directory, "openai.key");
    if (kind === "dir") fs.chmodSync(h.directory, 0o755);
    if (kind === "provider") fs.chmodSync(h.config, 0o644);
    if (kind === "key") fs.chmodSync(key, 0o644);
    if (kind === "consent") fs.chmodSync(h.consent, 0o644);
    if (kind === "hardlink") fs.linkSync(h.consent, join(h.directory, "other"));
    if (kind === "symlink") {
      fs.renameSync(h.consent, h.consent + ".old");
      fs.symlinkSync(h.consent + ".old", h.consent);
    }
    const owner =
      kind === "owner"
        ? vi.spyOn(process, "geteuid").mockReturnValue(fs.statSync(h.directory).uid + 1)
        : undefined;
    try {
      expect((await h.run(start)).body.error.code).toBe("FORBIDDEN");
      if (["hardlink", "symlink", "consent"].includes(kind))
        expect((await h.revoke()).body.ok).toBe(false);
      expect(fs.existsSync(h.consent)).toBe(true);
    } finally {
      owner?.mockRestore();
    }
  },
);

it.each(["file", "parent", "concurrent"])(
  "대화 중 %s 교체 시 승인과 덮어쓰기를 거부한다",
  async (kind) => {
    const h = fixture();
    const result = await h.run(grant, {
      isInteractiveStdin: true,
      promptLine: async () => {
        if (kind === "parent") {
          fs.renameSync(h.directory, h.directory + ".old");
          fs.mkdirSync(h.directory, { mode: 0o700 });
          fs.copyFileSync(h.directory + ".old/provider.json", h.config);
        } else if (kind === "file") {
          fs.renameSync(h.config, h.config + ".old");
          fs.copyFileSync(h.config + ".old", h.config);
        } else fs.writeFileSync(h.consent, "untouched", { mode: 0o600 });
        return "동의";
      },
    });
    expect(result.body.error.code).toBe("FORBIDDEN");
    if (kind === "concurrent") expect(fs.readFileSync(h.consent, "utf8")).toBe("untouched");
    else expect(fs.existsSync(h.consent)).toBe(false);
  },
);

it.each(["reserved", "issued"])(
  "%s 영속화 직후 철회하면 추가 전송 없이 예약 반환 또는 불명 정산한다",
  async (state) => {
    const h = fixture();
    await h.grant();
    const { send } = await h.start();
    const rename = fs.renameSync;
    let revoked = false;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (
        String(to).endsWith("/budget-ledger.json") &&
        !revoked &&
        JSON.parse(fs.readFileSync(h.ledger, "utf8")).data.entries[0]?.state === state
      ) {
        revoked = revokeConsent(h.directory).ok;
      }
    });
    try {
      const task = (await h.prepare()).body.receipt.taskId;
      await h.wait(task, ["FAILED", "REJECTED"]);
      expect(revoked).toBe(true);
      expect(send).not.toHaveBeenCalled();
      const b = (await h.status()).budget;
      expect(b.reservedMicroUsd).toBe(0);
      expect(b.uncertainCount).toBe(state === "issued" ? 1 : 0);
      expect(b.settledMicroUsd).toBe(0);
    } finally {
      spy.mockRestore();
    }
  },
);
