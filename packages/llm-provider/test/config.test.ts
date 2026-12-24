import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProviderConfig, transmissionScopeHash } from "@voxelmind/llm-provider";

const selection = { provider: "openai", model: "gpt-6-luna" };
const consent = { ...selection, transmissionScopeHash, acceptedAt: "2025-01-01T00:00:00Z" };
const key = "sk-" + "synthetic".repeat(4);
const env = { VOXELMIND_OPENAI_API_KEY: "sk-" + "alternate".repeat(3) };
let dir: string;
const file = (name: string) => join(dir, name);
const write = (name: string, value: unknown) =>
  fs.writeFileSync(file(name), typeof value === "string" ? value : JSON.stringify(value), {
    mode: 0o600,
  });
const load = () => loadProviderConfig(dir, env);
function config() {
  const result = load();
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "vm-provider-"));
  write("provider.json", selection);
  write("openai.key", key + "\n");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("파일 키를 우선 등록하며 키와 파일 경로를 진단에 포함하지 않는다", () => {
  const loadedResult = loadProviderConfig(dir, { VOXELMIND_OPENAI_API_KEY: "invalid" });
  if (!loadedResult.ok) throw new Error(loadedResult.error.code);
  const loaded = loadedResult.value;
  expect(loaded).toMatchObject(selection);
  expect(loaded.redactor.redactText(key) === "[REDACTED]").toBe(true);
  expect(JSON.stringify(loaded) === JSON.stringify({ ...selection, redactor: {} })).toBe(true);
});

it("키 파일이 없을 때만 서비스 전용 환경 변수를 사용한다", () => {
  fs.unlinkSync(file("openai.key"));
  expect(config().redactor.redactText(env.VOXELMIND_OPENAI_API_KEY) === "[REDACTED]").toBe(true);
  expect(loadProviderConfig(dir, {}).ok).toBe(false);
  for (const invalid of [
    "",
    "   ",
    key + "\n\n",
    key + "\0",
    key + " other",
    "sk-ant-" + "a".repeat(32),
    "x".repeat(17000),
  ]) {
    write("openai.key", invalid);
    expect(load().ok).toBe(false);
  }
});

it("필수 필드, 자료형, 중복 키와 미지 설정을 검사하고 환경 변수 우회를 막는다", () => {
  for (const bad of [
    "{",
    null,
    [],
    { model: selection.model },
    { ...selection, provider: 1 },
    { ...selection, model: [selection.model] },
    '{"model":"x","model":"gpt-6-luna","provider":"openai"}',
    { ...selection, clock: 0 },
    { ...selection, endpoint: "https://invalid.test" },
    { ...selection, apiKey: key },
    { ...selection, maxRetries: 2 },
  ]) {
    write("provider.json", bad);
    expect(load()).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
  }
});

it("공급자 폴백, 고비용 승격, 종료 모델과 미확인 버전을 거절한다", () => {
  for (const change of [
    { provider: "google" },
    { model: "gpt-6.1-terra" },
    { model: "gpt-5" },
    { model: "latest" },
  ]) {
    write("provider.json", { ...selection, ...change });
    expect(load()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED" } });
  }
});

it("설정과 키의 0644, 디렉터리의 0755, 일반 파일 이외의 대상을 거절한다", () => {
  for (const name of ["openai.key", "provider.json"]) {
    fs.chmodSync(file(name), 0o644);
    expect(load().ok).toBe(false);
    fs.chmodSync(file(name), 0o600);
  }
  fs.chmodSync(dir, 0o755);
  expect(load().ok).toBe(false);
  fs.chmodSync(dir, 0o700);
  fs.unlinkSync(file("openai.key"));
  fs.mkdirSync(file("openai.key"));
  expect(load().ok).toBe(false);
});

it("경로 구성 요소의 심볼릭 링크와 하드 링크를 거절한다", () => {
  fs.symlinkSync(dir, file("alias"));
  expect(loadProviderConfig(file("alias"), env).ok).toBe(false);
  fs.renameSync(file("openai.key"), file("other"));
  fs.symlinkSync(file("other"), file("openai.key"));
  expect(load().ok).toBe(false);
  fs.unlinkSync(file("openai.key"));
  fs.linkSync(file("other"), file("openai.key"));
  expect(load().ok).toBe(false);
});

it("열린 파일의 마운트 ID로 drvfs와 9p를 거절하고 판독 실패도 차단한다", () => {
  const original = fs.readFileSync;
  for (const type of ["drvfs", "9p", ""]) {
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => {
      if (path === "/proc/self/mountinfo")
        return type ? String(original(path, "utf8")).replace(/ - \S+ /g, " - " + type + " ") : "";
      return original(path, options);
    });
    expect(load().ok).toBe(false);
    spy.mockRestore();
  }
});

it("키를 연 뒤 경로가 교체되면 읽은 값과 환경 변수를 모두 폐기한다", () => {
  const original = fs.openSync;
  let swapped = false;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    const fd = original(path, flags, mode);
    if (String(path).endsWith("/openai.key") && !swapped) {
      swapped = true;
      fs.renameSync(file("openai.key"), file("old"));
      write("openai.key", env.VOXELMIND_OPENAI_API_KEY);
    }
    return fd;
  });
  expect(load().ok).toBe(false);
  expect(swapped).toBe(true);
});

it("두 요청 모두 매번 동의를 확인하며 누락, 손상, 변경, 철회 시 모의 호출이 없다", () => {
  const loaded = config();
  const send = vi.fn();
  function attempt() {
    for (const operation of ["generate", "count"]) {
      const res = loaded.authorize({ operation, goal: "작은 집" });
      if (res.ok) send(res.value.endpoint);
      else expect(res.error.code).toBe("FORBIDDEN");
    }
  }
  attempt();
  for (const bad of [
    "{",
    {},
    { ...consent, provider: "other" },
    { ...consent, model: "other" },
    { ...consent, transmissionScopeHash: "0".repeat(64) },
    { ...consent, acceptedAt: "2025-02-31T00:00:00Z" },
    { ...consent, acceptedAt: "2999-01-01T00:00:00Z" },
    { ...consent, revoked: true },
    { ...consent, approval: "BUILD" },
  ]) {
    write("consent.json", bad);
    attempt();
  }
  write("consent.json", consent);
  fs.chmodSync(file("consent.json"), 0o644);
  attempt();
  expect(send).not.toHaveBeenCalled();
  fs.chmodSync(file("consent.json"), 0o600);
  attempt();
  expect(send.mock.calls).toEqual([
    ["https://api.openai.com/v1/responses"],
    ["https://api.openai.com/v1/responses/input_tokens"],
  ]);
  fs.unlinkSync(file("consent.json"));
  attempt();
  expect(send).toHaveBeenCalledTimes(2);
});

it("유효한 동의도 요청의 정책, 모델, 엔드포인트 변경이나 민감정보를 허용하지 않는다", () => {
  write("consent.json", consent);
  const loaded = config();
  for (const operation of ["count", "generate"]) {
    for (const change of [
      { model: "latest" },
      { provider: "other" },
      { clock: 0 },
      { endpoint: "https://invalid.test" },
      { policy: {} },
      { goal: key },
      { goal: "/etc/passwd" },
    ]) {
      expect(loaded.authorize({ operation, goal: "집", ...change }).ok).toBe(false);
    }
  }
});

it("실효 사용자와 소유자가 다르면 읽기를 거절한다", () => {
  vi.spyOn(process, "geteuid").mockReturnValue(0xffffffff);
  expect(load().ok).toBe(false);
});

it("동의 검사는 파일 링크를 따라가지 않으며 승인 정보로 대체할 수 없다", () => {
  const loaded = config();
  write("other", consent);
  fs.symlinkSync(file("other"), file("consent.json"));
  expect(loaded.authorize({ operation: "generate", goal: "집" }).ok).toBe(false);
  fs.unlinkSync(file("consent.json"));
  write("consent.json", { approval: "BUILD" });
  expect(loaded.authorize({ operation: "count", goal: "집" }).ok).toBe(false);
});
