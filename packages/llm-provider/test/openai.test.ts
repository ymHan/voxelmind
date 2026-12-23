import { LLM_PORT_CONFORMANCE_CASES } from "@voxelmind/test-support";
import { expect, it, vi, afterEach } from "vitest";
import { writeFileSync } from "node:fs";
import { Responses } from "openai/resources/responses/responses";
import { errFrom, ok, type LlmPort } from "@voxelmind/shared";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { validateProviderDesignOutput } from "@voxelmind/design-engine";
import {
  designWireSchema,
  openAISchema,
  openAIRequest,
  offlineProfile,
  registeredModel,
} from "@voxelmind/llm-provider";
import { offlineClient } from "../src/providers/openai/client.js";
import { cases, sample } from "./eval-fixtures.js";
import { v, value, wire, set, scope } from "./wire-fixtures.js";
import { fixture, envelope } from "./openai-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("조건식만 분리하고 모든 하위 키워드와 폐쇄성 및 원본을 보존한다", () => {
  const original = designWireSchema(),
    snapshot = structuredClone(original);
  const converted = value(openAISchema(original));
  const expected = Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => !["if", "then", "else"].includes(key)),
  );
  expect(converted).toEqual(expected);
  expect(converted).not.toHaveProperty("anyOf");
  expect(original).toEqual(snapshot);
  expect(value(openAISchema())).toEqual(converted);
  function visit(node: Record<string, unknown>) {
    expect(
      Object.keys(node).every((k) =>
        [
          "type",
          "properties",
          "additionalProperties",
          "required",
          "items",
          "description",
          "enum",
          "anyOf",
          "maximum",
          "minimum",
          "maxItems",
          "$ref",
          "$defs",
        ].includes(k),
      ),
    ).toBe(true);
    if (node.type === "object") {
      expect(node.additionalProperties).toBe(false);
      expect(node.required).toEqual(Object.keys(node.properties as object));
    }
    for (const group of [node.properties, node.$defs, node.anyOf])
      if (group) Object.values(group).forEach(visit);
    if (node.items) visit(node.items as Record<string, unknown>);
  }
  visit(converted);
  for (const edit of [
    { if: {} },
    { else: {} },
    { then: {} },
    { unsupported: true },
    { anyOf: [] },
  ]) {
    expect(openAISchema({ ...original, ...edit }).ok).toBe(false);
  }
  const bad = designWireSchema();
  Object.assign(bad.properties.primitives.items.anyOf.at(0)?.properties ?? {}, {
    from: { $ref: "#/$defs/unknown" },
  });
  expect(openAISchema(bad).ok).toBe(false);
});

it("공식 SDK의 요청과 예약을 바이트 단위로 대조하고 허용 필드만 한 번 전송한다", async () => {
  const network = vi.fn(() => {
    throw new Error();
  });
  vi.stubGlobal("fetch", network);
  const create = vi.spyOn(Responses.prototype, "create");
  const respond = vi.fn(async (_body: string) => ({ json: envelope() }));
  const issue = vi.fn(() => ok(undefined));
  const { input, options, adapter } = fixture({ respond, issue });
  const port: LlmPort = adapter;
  const expected = value(openAIRequest(input, options.policy, 1000));
  expect(value(adapter.estimateReservation(input))).toEqual({
    inputTokens: Buffer.byteLength(expected.serialized),
    outputTokens: 1000,
  });
  expect(value(await port.generateDesign(input)).usage).toEqual({
    inputTokens: 500,
    outputTokens: 80,
  });
  expect(create).toHaveBeenCalledWith(
    expected.body,
    expect.objectContaining({ maxRetries: 0, timeout: 10000, signal: expect.any(AbortSignal) }),
  );
  expect(offlineClient(10000, network).maxRetries).toBe(0);
  expect(network).not.toHaveBeenCalled();
  expect(issue).toHaveBeenCalledWith(expected.serialized, 1000);
  expect(respond.mock.calls[0]?.[0]).toBe(expected.serialized);
  expect(Object.keys(expected.body)).toEqual([
    "model",
    "store",
    "instructions",
    "input",
    "max_output_tokens",
    "text",
  ]);
  expect(Object.keys(JSON.parse(expected.body.input))).toEqual([
    "goal",
    "regionSize",
    "relativeCompressedBlocks",
    "allowedBlocks",
  ]);
  expect(expected.body.text.format).toMatchObject({
    strict: true,
    type: "json_schema",
    schema: value(openAISchema()),
  });
  expect(expected.body.model).toBe(registeredModel.model);
  expect(expected.body.store).toBe(false);
  expect(offlineProfile.providerVerified).toBe(false);
  expect(expected.serialized).not.toMatch(
    /outputJsonSchema|local-world|test-policy|synthetic|previous_response_id|metadata|tools|taskId|principalId|plotId|projectId|approvalId|worldId|budgetAccount|ledger/i,
  );
});

it("동의 범위 변경, 예산 거절, 식별자 및 상대 영역 밖 좌표에서 모의 전송도 차단한다", async () => {
  const respond = vi.fn(async () => ({ json: envelope() }));
  const create = vi.spyOn(Responses.prototype, "create");
  const issue = vi.fn(() => errFrom("LIMIT_EXCEEDED", "예약 거절"));
  const { adapter, input, consent } = fixture({ respond, issue });
  for (const goal of [
    "plotId:parent",
    "projectId=A",
    "principalId:A",
    "budgetAccountId=a",
    "permissions=admin",
    "ledger=internal",
    "12345 65 -12345",
    "acde1234-1234-1234-1234-123456abcdef",
    "/home/test/ledger",
  ]) {
    expect((await adapter.generateDesign({ ...input, goal })).ok).toBe(false);
  }
  for (const budget of [{ remainingCalls: 0 }, { remainingTokens: 10 }, { remainingCalls: 3 }]) {
    expect((await adapter.generateDesign({ ...input, ...budget })).ok).toBe(false);
  }
  expect(issue).not.toHaveBeenCalled();
  expect(await adapter.generateDesign(input)).toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
  writeFileSync(
    consent,
    JSON.stringify({
      provider: registeredModel.provider,
      model: registeredModel.model,
      acceptedAt: "2025-01-01T00:00:00Z",
      transmissionScopeHash: "a".repeat(64),
    }),
  );
  expect((await adapter.generateDesign(input)).ok).toBe(false);
  expect(issue).toHaveBeenCalledTimes(1);
  expect(respond).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

for (const example of cases)
  it(example.id + " SDK 설계에서 실제 변경 수를 대조한다", async () => {
    const { raw, snapshot, state, policy } = sample(example, v(-34567, 70, 12345));
    const respond = vi.fn(async (_body: string) => ({ json: envelope(raw, 600) }));
    const { adapter, input } = fixture({ policy, respond });
    const result = value(await adapter.generateDesign({ ...input, worldState: state }));
    value(validateProviderDesignOutput(result, { region: state.region, remainingTokens: 8000 }));
    const plan = value(
      compileBuildPlan({ taskId: example.id, design: result.design, snapshot, policy }),
    );
    expect(plan.operations).toHaveLength(example.changes);
    expect(respond.mock.calls[0]?.[0]).not.toMatch(/34567|12345|local-world/);
  });
it("모델 불일치와 잘못된 종료·메시지·원문에서 설계 없이 확인된 합계만 반환한다", async () => {
  const normal = envelope();
  const message = normal.output[0];
  const fail = [
    { model: "other" },
    { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    { status: "failed" },
    { status: "cancelled" },
    { status: "queued" },
    { status: "in_progress" },
    { output: [] },
    { output: [message, message] },
    { output: [{ ...message, role: "user" }] },
    { output: [{ ...message, status: "incomplete" }] },
    { output: [{ ...message, content: null }] },
    { output: [{ ...message, content: [{ type: "refusal", refusal: "거절" }] }] },
    {
      output: [
        { ...message, content: [...normal.output.flatMap((m) => m.content), { type: "refusal" }] },
      ],
    },
    { output: [{ type: "function_call" }, message] },
    ...[
      "",
      "{",
      wire(set()).replace("{", '{"status":"OK",'),
      wire(set()).replace('"reason":""', '"reason":"거절"'),
      "가".repeat(90000),
    ].map((text) => envelope(text)),
  ];
  let current: unknown;
  const respond = vi.fn(async () => ({ json: current }));
  const { adapter, input } = fixture({ respond });
  for (const bad of fail) {
    current = { ...normal, ...bad };
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({
      ok: false,
      error: { retryable: false },
      usage: { inputTokens: 500, outputTokens: 80 },
    });
    expect(result).not.toHaveProperty("value");
    if ("model" in bad && bad.model === "other")
      expect(result).toMatchObject({
        error: { message: "unexpectedModelRouting" },
        usageUncertain: true,
      });
  }
  expect(respond).toHaveBeenCalledTimes(fail.length);
});

it("질문과 미지원 사유는 로컬 고정 오류로 변환한다", async () => {
  for (const status of ["NEEDS_INPUT", "UNSUPPORTED"]) {
    const { adapter, input } = fixture({
      respond: async () => ({
        json: envelope(
          JSON.stringify({ status, reason: "private reason", summary: "", primitives: [] }),
        ),
      }),
    });
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({ ok: false, error: { code: status }, usageUncertain: false });
    expect(JSON.stringify(result)).not.toContain("private reason");
  }
});

it("HTTP 오류와 중첩 예외를 숨기고 429·500도 한 번씩만 발행한다", async () => {
  const secret = "sk-" + "synthetic".repeat(4);
  let status = 429;
  const respond = vi.fn(async () => {
    if (!status) throw new Error(secret, { cause: new Error(secret) });
    return { status, json: { error: { message: secret }, usage: envelope().usage } };
  });
  const { adapter, input } = fixture({ respond });
  for (status of [429, 500, 0]) {
    const result = await adapter.generateDesignDetailed(input);
    expect(JSON.stringify(result).includes(secret)).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "PROVIDER_ERROR" },
      usageUncertain: !status,
    });
    if (status) expect(result).toMatchObject({ usage: { inputTokens: 500, outputTokens: 80 } });
  }
  expect(respond).toHaveBeenCalledTimes(3);
});

it("사용량 누락, 추론 초과, 캐시 상세 불일치와 출력 초과를 구분한다", async () => {
  const base = envelope().usage;
  let usage: unknown;
  const { adapter, input } = fixture({ respond: async () => ({ json: { ...envelope(), usage } }) });
  for (usage of [
    null,
    undefined,
    { ...base, total_tokens: 0 },
    { ...base, output_tokens_details: { reasoning_tokens: 81 } },
    { ...base, input_tokens: -1 },
  ]) {
    const result = await adapter.generateDesignDetailed(input);
    expect(result).toMatchObject({ ok: false, usageUncertain: true });
    expect(result).not.toHaveProperty("usage");
  }
  usage = { ...base, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } };
  expect(await adapter.generateDesignDetailed(input)).toMatchObject({
    ok: false,
    usageUncertain: true,
    usage: { inputTokens: 500, outputTokens: 80 },
  });
  usage = envelope(undefined, 1001).usage;
  expect(await adapter.generateDesignDetailed(input)).toMatchObject({
    ok: false,
    error: { code: "LIMIT_EXCEEDED" },
    usage: { outputTokens: 1001 },
  });
});
for (const scenario of LLM_PORT_CONFORMANCE_CASES) {
  it("공통 LlmPort 계약 · " + scenario.name, async () => {
    const { adapter } = fixture({ policy: { ...scope().policy, worldId: "conformance-world" } });
    await scenario.run(adapter);
  });
}

it("서비스와 SDK 인증 환경을 자동 조회하지 않는다", async () => {
  const original = process.env;
  let reads = 0;
  process.env = new Proxy(original, {
    get(target, key) {
      if (
        typeof key === "string" &&
        /^(?:VOXELMIND_)?OPENAI_(?:API_KEY|ADMIN_KEY|WEBHOOK_SECRET|ORG_ID|PROJECT_ID|BASE_URL)$/.test(
          key,
        )
      ) {
        reads++;
        return "synthetic-ignored";
      }
      return Reflect.get(target, key);
    },
  });
  try {
    const { adapter, input } = fixture();
    expect((await adapter.generateDesign(input)).ok).toBe(true);
    expect(reads).toBe(0);
  } finally {
    process.env = original;
  }
});

it("같은 목표와 같은 영역도 호출별로 새 응답과 사용량을 받는다", async () => {
  const outputs = [envelope(undefined, 101), envelope(wire(set(v(1, 0, 0))), 202)];
  const respond = vi.fn(async (_body: string) => ({ json: outputs.shift() }));
  const { adapter, input } = fixture({ respond });
  const results = await Promise.all([adapter.generateDesign(input), adapter.generateDesign(input)]);
  expect(respond.mock.calls[0]?.[0]).toBe(respond.mock.calls[1]?.[0]);
  expect(results.map((r) => value(r).usage.outputTokens)).toEqual([101, 202]);
  expect(results.map((r) => value(r).design.target[0]?.position.x)).toEqual([0, 1]);
});
it("예약 직후 동의가 철회되면 기존 허가를 재사용하지 않는다", async () => {
  const respond = vi.fn(async () => ({ json: envelope() }));
  let path = "";
  const { adapter, input, consent } = fixture({
    respond,
    issue: () => {
      writeFileSync(path, "{}");
      return ok(undefined);
    },
  });
  path = consent;
  expect(await adapter.generateDesignDetailed(input)).toMatchObject({
    ok: false,
    usage: { inputTokens: 0, outputTokens: 0 },
    usageUncertain: false,
  });
  expect(respond).not.toHaveBeenCalled();
});

it("추론 항목은 설계 텍스트와 분리하고 출력 토큰에 중복 가산하지 않는다", async () => {
  const json = envelope();
  const { adapter, input } = fixture({
    respond: async () => ({
      json: { ...json, output: [{ type: "reasoning", summary: [] }, ...json.output] },
    }),
  });
  expect(await adapter.generateDesignDetailed(input)).toMatchObject({
    ok: true,
    value: { usage: { inputTokens: 500, outputTokens: 80 } },
    cache: { read: 50, write30m: 20, write12h: 10 },
    usageUncertain: false,
  });
});
