import { afterEach, expect, it, vi } from "vitest";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import { mapOpenAIError } from "../src/providers/openai/errors.js";
import { envelope, fixture } from "./openai-fixtures.js";
import { wire, set } from "./wire-fixtures.js";

const privateText = "Authorization: Bearer synthetic-private-body";
const usage = { inputTokens: 500, outputTokens: 80 };

afterEach(() => vi.unstubAllGlobals());

it("SDK 외 입력과 속성 접근 실패는 본문을 읽지 않고 고정 오류로 변환한다", () => {
  const accessor = vi.fn(() => {
    throw new Error(privateText);
  });
  const broken = new APIError(429, {}, privateText, undefined);
  Object.defineProperty(broken, "status", { get: accessor });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const input of [
    null,
    undefined,
    429,
    privateText,
    false,
    Symbol(),
    1n,
    {},
    { status: 429 },
    Object.defineProperty({}, "status", { get: accessor }),
    Object.assign(new Error(privateText), { status: 500 }),
    Object.assign(Object.create(APIError.prototype), { status: 429 }),
    revoked.proxy,
    broken,
  ]) {
    expect(mapOpenAIError(input)).toEqual({
      ok: false,
      error: {
        code: "PROVIDER_ERROR",
        message: "공급자 응답을 확인할 수 없습니다.",
        retryable: false,
      },
    });
  }
  expect(accessor).toHaveBeenCalledTimes(1);
});

it("공식 SDK 하위 예외를 구분하고 인증 헤더·본문·중첩 원인을 버린다", () => {
  const headers = new Headers({ authorization: privateText });
  const cause = new Error(privateText, { cause: new Error(privateText) });
  for (const [error, code, retryable] of [
    [new APIUserAbortError({ message: privateText }), "CANCELLED", false],
    [new APIConnectionTimeoutError({ message: privateText }), "TIMEOUT", true],
    [new APIConnectionError({ cause }), "PROVIDER_ERROR", false],
    [new APIError(429, { message: privateText }, privateText, headers), "PROVIDER_ERROR", true],
    [new APIError(501, {}, privateText, headers), "PROVIDER_ERROR", false],
  ] as const) {
    const mapped = mapOpenAIError(error);
    expect(mapped).toMatchObject({ ok: false, error: { code, retryable } });
    expect(JSON.stringify(mapped)).not.toContain(privateText);
  }
});

it.each([
  [400, "PROVIDER_ERROR", false],
  [401, "FORBIDDEN", false],
  [403, "FORBIDDEN", false],
  [404, "PROVIDER_ERROR", false],
  [408, "TIMEOUT", true],
  [409, "PROVIDER_ERROR", false],
  [422, "PROVIDER_ERROR", false],
  [429, "PROVIDER_ERROR", true],
  [500, "PROVIDER_ERROR", true],
  [502, "PROVIDER_ERROR", true],
  [503, "PROVIDER_ERROR", true],
  [504, "TIMEOUT", true],
] as const)(
  "HTTP %i에서 단일 발행과 사용량, 오류 계약을 지킨다",
  async (status, code, retryable) => {
    const network = vi.fn(() => {
      throw new Error("외부 전송");
    });
    vi.stubGlobal("fetch", network);
    const respond = vi.fn(async () => ({
      status,
      json: {
        error: { message: privateText, body: { request: privateText } },
        usage: envelope().usage,
      },
    }));
    const { input, adapter } = fixture({ respond });
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({
      ok: false,
      error: { code, retryable },
      usage,
      usageUncertain: false,
      cache: { read: 50, write30m: 20, write12h: 10 },
    });
    expect(result).not.toHaveProperty("value");
    expect(JSON.stringify(result)).not.toContain(privateText);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
  },
);

it("연결 단절과 SDK 전송 시간 초과는 발행 후 사용량을 확정하지 않는다", async () => {
  const respond = vi
    .fn()
    .mockRejectedValueOnce(new Error(privateText, { cause: new Error(privateText) }))
    .mockRejectedValueOnce(new DOMException(privateText, "AbortError"));
  const { adapter, input } = fixture({ respond });
  for (const [code, retryable] of [
    ["PROVIDER_ERROR", false],
    ["TIMEOUT", true],
  ]) {
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({ ok: false, error: { code, retryable }, usageUncertain: true });
    expect(result).not.toHaveProperty("usage");
    expect(JSON.stringify(result)).not.toContain(privateText);
  }
  expect(respond).toHaveBeenCalledTimes(2);
});

it("빈 응답, 객체·필수 필드 누락과 모순된 종료 상태에서 설계를 채택하지 않는다", async () => {
  const normal = envelope();
  const message = normal.output[0];
  const content = message?.content[0];
  let json: unknown;
  const respond = vi.fn(async () => ({ json }));
  const { input, adapter } = fixture({ respond });
  const invalid = [
    null,
    "",
    [],
    {},
    { ...normal, object: "other" },
    { ...normal, status: undefined },
    { ...normal, error: undefined },
    { ...normal, incomplete_details: undefined },
    { ...normal, output: undefined },
    { ...normal, finish_reason: "length" },
    { ...normal, output: [{ ...message, finish_reason: "length" }] },
    { ...normal, output: [{ ...message, content: [{ ...content, annotations: null }] }] },
    { ...normal, output: [{ type: "reasoning" }, message] },
    { ...normal, output: [{ ...message, content: [{ type: "audio" }] }] },
  ];
  for (json of invalid) {
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "PROVIDER_ERROR", retryable: false },
    });
    expect(result).not.toHaveProperty("value");
    if (json && typeof json === "object" && "usage" in json)
      expect(result).toMatchObject({ usage, usageUncertain: false });
    else expect(result).toMatchObject({ usageUncertain: true });
  }
  expect(respond).toHaveBeenCalledTimes(invalid.length);
});

it("유효한 설계를 포함해도 이스케이프 중복 키와 UTF-8 256 KiB 초과를 거절한다", async () => {
  const valid = wire(set());
  const duplicate = valid.replace("{", '{"\\u0073tatus":"OK",');
  const oversized = valid.replace("합성 집", "가".repeat(90000));
  const respond = vi
    .fn()
    .mockResolvedValueOnce({ json: envelope(duplicate) })
    .mockResolvedValueOnce({ json: envelope(oversized) });
  const { input, adapter } = fixture({ respond });
  for (const code of ["INVALID_INPUT", "LIMIT_EXCEEDED"]) {
    expect(await adapter.generateDesignDetailed(input)).toMatchObject({
      ok: false,
      error: { code, retryable: false },
      usage,
      usageUncertain: false,
    });
  }
  expect(respond).toHaveBeenCalledTimes(2);
});
