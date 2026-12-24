import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi, afterEach } from "vitest";
import { offlineClient } from "../src/providers/openai/client.js";
import { InputTokens } from "openai/resources/responses/input-tokens";
import { Responses } from "openai/resources/responses/responses";
import { ok } from "@voxelmind/shared";
import { inspectLiveReadiness } from "@voxelmind/llm-provider";
import { envelope } from "./openai-fixtures.js";
import { ledgerEpoch } from "./ledger-fixtures.js";
import { simulation, counted } from "./counted-fixtures.js";
import { value } from "./wire-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("제품은 임의 설정을 받아도 공급자 근거와 권한을 미확인으로 남긴다", () => {
  const status = Reflect.apply(inspectLiveReadiness, null, [
    { providerVerified: true, externalRequests: true, approved: true },
  ]);
  expect(status).toMatchObject({
    decision: "NO-GO",
    externalRequests: false,
    providerVerified: false,
    checks: {
      provider: "ready",
      model: "ready",
      inputBound: "unknown",
      outputBound: "unknown",
      countCost: "unknown",
      contract: "unknown",
      transport: "blocked",
    },
  });
});
it("SDK가 확정한 두 요청은 생성 전용 필드만 다르고 두 발행 모두 원장 기록 이후다", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error());
  const sdkCount = vi.spyOn(InputTokens.prototype, "count");
  const sdkGenerate = vi.spyOn(Responses.prototype, "create");
  const f = simulation();
  f.count.mockImplementationOnce(async () => {
    expect(f.rows().at(-1)).toMatchObject({
      state: "issued",
      reserved: 10,
      experiment: { kind: "count" },
    });
    return counted();
  });
  f.respond.mockImplementationOnce(async () => {
    expect(f.rows().at(-1)).toMatchObject({
      state: "issued",
      reserved: 625,
      experiment: { kind: "generate" },
    });
    return { json: envelope() };
  });
  expect(await f.run()).toMatchObject({ ok: true });
  expect(network).not.toHaveBeenCalled();
  for (const spy of [sdkCount, sdkGenerate]) {
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ maxRetries: 0, timeout: 10000 });
  }
  expect(f.count).toHaveBeenCalledTimes(1);
  expect(f.respond).toHaveBeenCalledTimes(1);
  const count = JSON.parse(f.count.mock.calls[0]?.[0] ?? "");
  const generate = JSON.parse(f.respond.mock.calls[0]?.[0] ?? "");
  expect(Object.keys(count)).toEqual(["model", "instructions", "input", "text"]);
  expect(generate).toEqual({ ...count, store: false, max_output_tokens: 1000 });
  expect(JSON.stringify(generate)).not.toMatch(
    /private-owner|private-project|local-world-99|experiment-one|task-one|budget-ledger/,
  );
  expect(f.rows().map((r) => r.state)).toEqual(["settled", "settled"]);
  expect(value(f.ledger.summary())).toMatchObject({
    issuedCalls: 1,
    inputTokens: 500,
    outputTokens: 80,
    reservedMicroUsd: 0,
    settledMicroUsd: 95,
  });
  expect(JSON.stringify(f.rows())).not.toMatch(
    /private-owner|private-project|돌집|instructions|synthetic/,
  );
});
it.each([
  "provider",
  "model",
  "registryVersion",
  "priceVersion",
  "retention",
  "maxInput",
  "output",
  "countCap",
  "accounting",
  "correspondence",
  "contract",
  "hold",
] as const)("근거 누락 또는 미등록 %s는 합성 승인도 거절한다", async (key) => {
  const f = simulation();
  Object.assign(f.context.terms, { [key]: null });
  f.issueFixtures();
  expect((await f.run()).ok).toBe(false);
  expect(f.rows()).toHaveLength(0);
  expect(f.count).not.toHaveBeenCalled();
});
it.each(["transfer", "count", "budget", "execute"] as const)(
  "독립 승인 %s 누락과 값 복사는 권한이 아니다",
  async (kind) => {
    const f = simulation();
    f.handles.delete(kind);
    expect((await f.run()).ok).toBe(false);
    f.handles.set(kind, { ...f.grants[kind] });
    expect((await f.run()).ok).toBe(false);
    expect(f.count).not.toHaveBeenCalled();
  },
);
it("주체, 범위, 발급·만료·철회 및 금액을 모두 검증한다", async () => {
  const f = simulation();
  const { execute, budget } = f.grants;
  for (const change of [
    { principal: "other" },
    { scopeHash: "other" },
    { issuedAt: ledgerEpoch + 1 },
    { expiresAt: ledgerEpoch },
    { revokedAt: ledgerEpoch },
    { id: budget.id },
  ]) {
    const original = { ...execute };
    Object.assign(execute, change);
    expect((await f.run()).ok).toBe(false);
    Object.assign(execute, original);
  }
  budget.amount = 1;
  expect((await f.run()).ok).toBe(false);
  expect(f.rows()).toHaveLength(0);
});
it.each([
  "run",
  "round",
  "manifest",
  "attempt",
  "request",
  "retries",
  "principal",
  "policyVersion",
] as const)("미승인 %s 변경을 계수 전에 탐지한다", async (key) => {
  const f = simulation();
  Object.assign(f.context.scope, {
    [key]:
      key === "round" ? 2 : key === "retries" ? 1 : key === "manifest" ? "b".repeat(64) : "other",
  });
  expect((await f.run()).ok).toBe(false);
  expect(f.count).not.toHaveBeenCalled();
});
it.each(["count", "generate"] as const)(
  "%s 예약 후 실행 승인 철회 시 미발행분만 반환한다",
  async (kind) => {
    const f = simulation();
    f.verifyDispatch.mockImplementation(async (op) => {
      if (op === kind) f.grants.execute.revokedAt = ledgerEpoch;
      return ok(undefined);
    });
    expect((await f.run()).ok).toBe(false);
    expect(f.count).toHaveBeenCalledTimes(kind === "count" ? 0 : 1);
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.rows().at(-1)).toMatchObject({ state: "released", charged: 0 });
    expect(value(f.ledger.summary()).settledMicroUsd).toBe(kind === "count" ? 0 : 7);
  },
);
it.each([
  "goal",
  "region",
  "blocks",
  "exceptions",
  "model",
  "price",
  "ttl",
  "consent",
  "policy",
  "principal",
  "sensitive",
  "grant",
] as const)("계수 후 %s 변경은 생성과 영수증 재사용을 막는다", async (change) => {
  const f = simulation();
  const { input, terms, policy, scope } = f.context;
  f.count.mockImplementationOnce(async () => {
    switch (change) {
      case "goal":
        Object.assign(input, { goal: "다른 집" });
        break;
      case "sensitive":
        Object.assign(input, { goal: "test@example.com" });
        break;
      case "region":
        Object.assign(input.worldState.region.max, { x: 12 });
        break;
      case "blocks":
        Object.assign(input, { allowedBlocks: ["minecraft:stone"] });
        break;
      case "exceptions":
        Object.assign(input.worldState, {
          exceptions: [{ position: { x: 1, y: 2, z: 3 }, block: "minecraft:stone" }],
        });
        break;
      case "model":
        terms.model = "other";
        break;
      case "price":
        terms.priceVersion = "next";
        break;
      case "policy":
        Object.assign(policy, { maxChanges: 32 });
        break;
      case "principal":
        scope.principal = "other";
        break;
      case "grant":
        f.grants.count.id = "replacement";
        break;
      case "ttl":
        f.time.set(ledgerEpoch + 30000);
        break;
      case "consent":
        writeFileSync(f.consent, readFileSync(f.consent, "utf8").replace("2025", "2024"));
        break;
    }
    return counted();
  });
  expect((await f.run()).ok).toBe(false);
  expect(f.respond).not.toHaveBeenCalled();
  expect(f.rows().map((r) => r.charged)).toEqual([7]);
});
it.each(["instructions", "schema", "extra", "serialization"] as const)(
  "SDK 계수 직렬화 변경 %s를 발행 전 검출한다",
  async (change) => {
    const original = InputTokens.prototype.count;
    vi.spyOn(InputTokens.prototype, "count").mockImplementation(function (
      this: InputTokens,
      body,
      options,
    ) {
      const next =
        change === "serialization"
          ? Object.fromEntries(Object.entries(body ?? {}).reverse())
          : change === "schema"
            ? { ...body, text: {} }
            : { ...body, [change]: "changed" };
      return original.call(this, next, options);
    });
    const f = simulation();
    expect((await f.run()).ok).toBe(false);
    expect(f.count).not.toHaveBeenCalled();
    expect(f.rows()[0]?.state).toBe("released");
  },
);
it("SDK 생성의 추가 필드는 계수 영수증과 일치하지 않는다", async () => {
  const original = Responses.prototype.create;
  vi.spyOn(Responses.prototype, "create").mockImplementation(function (
    this: Responses,
    body,
    options,
  ) {
    return original.call(this, { ...body, metadata: { extra: "changed" } }, options);
  });
  const f = simulation();
  expect((await f.run()).ok).toBe(false);
  expect(f.respond).not.toHaveBeenCalled();
  expect(f.rows().map((r) => r.state)).toEqual(["settled", "released"]);
});

it("계수 SDK도 키와 사용자 엔드포인트 환경을 조회하지 않는다", async () => {
  const original = process.env;
  let reads = 0;
  process.env = new Proxy(original, {
    get(target, key) {
      if (
        typeof key === "string" &&
        /^(VOXELMIND_)?OPENAI_(API_KEY|ADMIN_KEY|BASE_URL|PROJECT_ID|ORG_ID|WEBHOOK_SECRET)$/.test(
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
    const f = simulation();
    expect((await f.run()).ok).toBe(true);
    expect(reads).toBe(0);
  } finally {
    process.env = original;
  }
});
it("임의 헤더, 프록시·리디렉션 옵션 및 엔드포인트를 메모리 경계에서 거절한다", async () => {
  const send = vi.fn(async () => Response.json(counted().json));
  const client = offlineClient(10000, send, "count");
  for (const options of [
    { headers: { "x-unknown": "value" } },
    { headers: { "user-agent": "private" } },
    { fetchOptions: { redirect: "follow" as const } },
    { fetchOptions: JSON.parse('{"dispatcher":{}}') },
  ]) {
    await expect(client.responses.inputTokens.count({}, options)).rejects.toThrow();
  }
  await expect(
    client.post("https://elsewhere.invalid/responses/input_tokens", { body: {} }),
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it("요청 본문에 합성 승인 필드를 넣어도 계수 전 차단한다", async () => {
  const f = simulation();
  Object.assign(f.context.input, { approved: true });
  expect((await f.run()).ok).toBe(false);
  expect(f.count).not.toHaveBeenCalled();
});
it("승인된 서비스 재시도만 새 계수를 사용하고 SDK는 자동 재시도하지 않는다", async () => {
  const f = simulation();
  f.context.scope.retries = 1;
  f.issueFixtures();
  f.respond.mockResolvedValueOnce({ status: 429, json: { usage: envelope().usage } });
  expect(await f.run()).toMatchObject({ ok: false, error: { retryable: true } });
  expect(f.respond).toHaveBeenCalledTimes(1);
  Object.assign(f.context.scope, { ordinal: 2, attempt: "retry" });
  Object.assign(f.context.input, { remainingTokens: 7420, remainingCalls: 1 });
  expect((await f.run()).ok).toBe(false);
  f.issueFixtures();
  expect((await f.run()).ok).toBe(true);
  Object.assign(f.context.scope, { ordinal: 3, attempt: "third", retries: 2 });
  f.issueFixtures();
  expect((await f.run()).ok).toBe(false);
  expect(f.count).toHaveBeenCalledTimes(2);
  expect(f.respond).toHaveBeenCalledTimes(2);
  expect(value(f.ledger.summary()).issuedCalls).toBe(2);
});

it.each(["count", "generate"] as const)(
  "%s 발행 저장 직후 승인 만료는 전송을 막고 보수 정산한다",
  async (kind) => {
    const f = simulation();
    const issue = f.ledger.issue;
    vi.spyOn(f.ledger, "issue").mockImplementation((id) => {
      const result = issue(id);
      if (f.rows().at(-1)?.experiment?.kind === kind) f.time.set(ledgerEpoch + 60000);
      return result;
    });
    expect((await f.run()).ok).toBe(false);
    expect(f.count).toHaveBeenCalledTimes(kind === "count" ? 0 : 1);
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.rows().at(-1)).toMatchObject({
      state: "uncertain",
      charged: kind === "count" ? 10 : 625,
    });
  },
);
