import fs from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { expect, it, vi, afterEach } from "vitest";
import { LocalServiceIpcClient, runCli } from "../src/index.js";
import { validateIpcRequestEnvelope, validateIpcServiceStatusResult } from "@voxelmind/shared";
import { fixture, envelope, value } from "./llm-fixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("실제 CLI 서비스 진입점은 무동의를 거부하고 유효 동의에도 외부 요청과 모의 성공을 차단한다", async () => {
  const h = fixture();
  const fetch = vi.fn(() => {
    throw new Error();
  });
  vi.stubGlobal("fetch", fetch);
  const args = ["service", "start", "--profile", "simulation", "--llm-profile", "openai"];
  expect((await h.run(args)).body.error.code).toBe("FORBIDDEN");
  expect(fs.existsSync(h.ledger)).toBe(false);
  expect((await h.grant()).code).toBe(0);
  const cap = h.capture();
  const running = runCli([...args, "--json"], cap.io);
  await vi.waitFor(() => expect(cap.out).toHaveLength(1));
  try {
    expect(JSON.parse(cap.out[0] ?? "")).toMatchObject({
      event: "SERVICE_STARTED",
      llmProfile: "openai",
      externalRequests: false,
    });
    expect(await h.status()).toMatchObject({
      llmProfile: "openai",
      modelId: "gpt-6-luna",
      consent: "valid",
      configured: true,
      transport: "disabled",
      providerVerified: false,
      externalRequests: false,
      blockedReason: "UNVERIFIED",
      lifecycle: "active",
      maxTokens: 8000,
      maxModelCalls: 2,
      maxRetries: 1,
      budget: {
        dayRemainingMicroUsd: 500000,
        monthRemainingMicroUsd: 5000000,
        evaluationRemainingMicroUsd: 1000000,
      },
    });
    expect((await h.prepare()).body.error.code).toBe("FORBIDDEN");
    expect((await h.run(["service", "status"], {}, false)).all).toContain("외부 전송 차단");
    expect((await h.run(["llm", "budget"], {}, false)).all).toContain("$0.500000");
    expect((await h.run(["service", "stop", "--llm-profile", "simulation"])).body.error.code).toBe(
      "FORBIDDEN",
    );
    expect(
      (await h.run(["prepare", "--profile", "minecraft", "--goal", "돌"])).body.error.code,
    ).toBe("FORBIDDEN");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await h.run(["service", "stop"]);
  }
  expect(await running).toBe(0);
});

it("기본 및 명시적 simulation은 모델 설정이 필요 없고 OpenAI로 변경할 수 없다", async () => {
  const h = fixture();
  fs.unlinkSync(h.config);
  for (const args of [[], ["--llm-profile=simulation"]]) {
    const cap = h.capture();
    const running = runCli(["service", "start", ...args, "--json"], cap.io);
    await vi.waitFor(() => expect(cap.out).toHaveLength(1));
    try {
      expect(await h.status()).toMatchObject({
        llmProfile: "simulation",
        blockedReason: "LOCAL_ONLY",
      });
      expect((await h.prepare()).body.error.code).toBe("FORBIDDEN");
    } finally {
      await h.run(["service", "stop"]);
    }
    expect(await running).toBe(0);
  }
  expect(fs.existsSync(h.ledger)).toBe(false);
});

it("동의 → 모의 설계 → 저장 계획과 별도 승인 → 전체 목표 완료 → 비용 대조 → 철회와 재시작", async () => {
  const h = fixture();
  const fetch = vi.fn(() => {
    throw new Error();
  });
  vi.stubGlobal("fetch", fetch);
  expect((await h.grant()).code).toBe(0);
  const { host, send, worldStatePath } = await h.start();
  const before = await h.status();
  expect(before.transport).toBe("mock");
  const task = (await h.prepare()).body.receipt.taskId;
  const view = await h.wait(task, ["AWAITING_APPROVAL"]);
  expect(view.plan?.target).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].includes(h.key)).toBe(false);
  expect((await h.run(["execute", task, "--approval", "unapproved"])).body.error.code).toBe(
    "APPROVAL_REQUIRED",
  );
  expect(fs.existsSync(worldStatePath)).toBe(false);
  const approved = await h.run(["approve", task], {
    isInteractiveStdin: true,
    promptLine: async () => "yes",
  });
  if (!view.plan) throw new Error("저장 계획 누락");
  expect(approved.body.approval.approval.planHash).toBe(view.plan.hash);
  expect(
    (await h.run(["execute", task, "--approval", approved.body.approval.approvalId])).code,
  ).toBe(0);
  await h.wait(task, ["COMPLETED"]);
  expect(fs.existsSync(worldStatePath)).toBe(true);
  const core = host.getAgentCore();
  if (!core) throw new Error("서비스 누락");
  const audit = core.getTaskAuditLog(task);
  expect(JSON.stringify(audit).includes(h.key)).toBe(false);
  expect(audit.filter((e) => e.event === "MODEL_CALL_RECORDED")).toMatchObject([
    { inputTokens: 500, outputTokens: 80, model: { chargedMicroUsd: 90, settlement: "settled" } },
  ]);
  const usage = (await h.run(["llm", "usage"])).body.llmProvider.budget;
  expect(usage).toMatchObject({
    issuedCalls: 1,
    inputTokens: 500,
    outputTokens: 80,
    reservedMicroUsd: 0,
    settledMicroUsd: 90,
    dayRemainingMicroUsd: 499910,
    monthRemainingMicroUsd: 4999910,
    evaluationRemainingMicroUsd: 999910,
  });
  expect(JSON.parse(fs.readFileSync(h.ledger, "utf8")).data.entries).toMatchObject([
    { charged: 90, state: "settled" },
  ]);
  expect((await h.revoke()).code).toBe(0);
  expect(await h.status()).toMatchObject({
    consent: "missing",
    blockedReason: "CONSENT",
    budget: usage,
  });
  expect((await h.prepare()).body.error.code).toBe("FORBIDDEN");
  expect(core.getTaskAuditLog(task)).toEqual(audit);
  expect(send).toHaveBeenCalledTimes(1);
  value(await host.shutdown());
  expect((await h.run(["service", "start", "--llm-profile=openai"])).body.error.code).toBe(
    "FORBIDDEN",
  );
  await h.grant();
  await h.start();
  expect((await h.status()).budget).toEqual(usage);
  expect(fetch).not.toHaveBeenCalled();
});

it("인증 전 조회와 IPC 정책 주입을 거절하고 상태 스키마의 선택 필드만 허용한다", async () => {
  const h = fixture();
  await h.grant();
  await h.start();
  const opts = { runtimeDir: h.runtimeDir };
  const untrusted = value(await LocalServiceIpcClient.connectUnauthenticated(opts));
  expect(await untrusted.getServiceStatus()).toMatchObject({ error: { code: "FORBIDDEN" } });
  await untrusted.close();
  const client = value(await LocalServiceIpcClient.connect(opts));
  const current = value(await client.getServiceStatus());
  await client.close();
  const old = { ...current };
  delete old.llmProvider;
  expect(value(validateIpcServiceStatusResult(old))).toEqual(old);
  for (const payload of [
    { provider: "openai" },
    { maxTokens: 99999 },
    { principalId: "admin" },
    { llmProfile: "openai" },
    { approval: true },
    { includeLlm: "true" },
  ]) {
    expect(
      validateIpcRequestEnvelope({
        protocolVersion: "1",
        requestId: "one",
        method: "service.status",
        payload,
      }).ok,
    ).toBe(false);
  }
  for (const extra of [
    { apiKey: "forged" },
    { providerVerified: true },
    { externalRequests: true },
    { budget: { ...(await h.status()).budget, entries: [] } },
  ])
    expect(
      validateIpcServiceStatusResult({
        ...current,
        llmProvider: { ...current.llmProvider, ...extra },
      }).ok,
    ).toBe(false);
  expect(JSON.stringify(current)).not.toMatch(
    /inputHash|rates|requestId|openai\.key|consent\.json|tokenDigest/,
  );
});

it("기존 빈 요청에는 구형 응답만 보내고 인증된 UDS에서도 임의 설정과 키를 거절한다", async () => {
  const h = fixture();
  await h.grant();
  const { send } = await h.start();
  const socket = createConnection(join(h.runtimeDir, "service.sock"));
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  async function query(method: string, payload: unknown, requestId = "check") {
    socket.write(JSON.stringify({ method, payload, requestId, protocolVersion: "1" }) + "\n");
    const response = (await lines.next()).value;
    if (response === undefined) throw new Error("UDS 응답 누락");
    expect(response.includes(h.key)).toBe(false);
    return JSON.parse(response).result;
  }
  try {
    expect(
      (
        await query("session.authenticate", {
          token: fs.readFileSync(join(h.runtimeDir, "session.token"), "utf8").trim(),
        })
      ).ok,
    ).toBe(true);
    const old = await query("service.status", {});
    expect(old.ok).toBe(true);
    expect(old.value).not.toHaveProperty("llmProvider");
    expect((await query("service.status", { includeLlm: true })).value.llmProvider.llmProfile).toBe(
      "openai",
    );
    for (const payload of [
      { provider: "openai" },
      { maxCalls: 3 },
      { principalId: "other" },
      { includeLlm: true, apiKey: "invalid" },
    ])
      expect((await query("service.status", payload)).ok).toBe(false);
    expect((await query("service.status", {}, h.key)).error.code).toBe("FORBIDDEN");
    expect((await h.run(["prepare", "--goal", "돌 " + h.key])).body.error.code).toBe("FORBIDDEN");
    expect(send).not.toHaveBeenCalled();
  } finally {
    socket.destroy();
  }
});

it("발행 중 반복 조회는 예약을 한 번 반영하고 철회 후 기존 전송만 정산한다", async () => {
  const h = fixture();
  await h.grant();
  const reply = Promise.withResolvers<{ json: unknown }>();
  const started = Promise.withResolvers<undefined>();
  const { send, host } = await h.start(async () => {
    started.resolve(undefined);
    return reply.promise;
  });
  const core = host.getAgentCore();
  if (!core) throw new Error("서비스 미시작");
  const task = (await h.prepare()).body.receipt.taskId;
  // 발행 중인 응답을 보류한 채 실제 전송 진입과 준비 종료 중 먼저 일어난 사건을 확인한다.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const state = await Promise.race([
      started.promise.then(() => "issued"),
      core.waitForPreparationIdle(task).then(() => "idle"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("deadline"), 3500);
      }),
    ]);
    if (state !== "issued") {
      const result = await core.get(task);
      const audit = core
        .getTaskAuditLog(task)
        .filter((e) => e.event === "MODEL_CALL_RECORDED")
        .at(-1);
      throw new Error(
        JSON.stringify({
          state,
          phase: result.ok ? result.value.phase : undefined,
          code: result.ok ? result.value.latestError?.code : result.error.code,
          dispatched: audit?.callDispatched,
          settlement: audit?.model?.settlement,
        }),
      );
    }
  } finally {
    clearTimeout(timer);
  }
  expect(send).toHaveBeenCalledTimes(1);
  const raw = fs.readFileSync(h.ledger, "utf8");
  const [entry] = JSON.parse(raw).data.entries;
  expect(entry.state).toBe("issued");
  for (const cmd of ["budget", "usage"]) {
    const b = (await h.run(["llm", cmd])).body.llmProvider.budget;
    expect(b).toMatchObject({
      reservedMicroUsd: entry.reserved,
      dayRemainingMicroUsd: 500000 - entry.reserved,
      settledMicroUsd: 0,
      uncertainMicroUsd: 0,
    });
  }
  expect(fs.readFileSync(h.ledger, "utf8")).toBe(raw);
  await h.revoke();
  reply.resolve({ json: envelope() });
  await h.wait(task, ["AWAITING_APPROVAL", "REJECTED"]);
  expect((await h.status()).budget).toMatchObject({ settledMicroUsd: 90, reservedMicroUsd: 0 });
  expect((await h.prepare()).body.error.code).toBe("FORBIDDEN");
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["retry", "revoke", "unknown", "overrun", "cancel"])(
  "모의 %s 후 추가 발행과 비용 및 세계 쓰기 검사",
  async (kind) => {
    const h = fixture();
    await h.grant();
    let count = 0;
    const { send, worldStatePath } = await h.start(async (_body, signal) => {
      count++;
      const json = envelope();
      if (kind === "cancel")
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      if (kind === "unknown") return { json: {}, status: 500 };
      if (kind === "overrun")
        return {
          json: { ...json, usage: { ...json.usage, output_tokens: 1001, total_tokens: 1501 } },
        };
      if (kind === "revoke") await h.revoke();
      if (count === 1)
        return { json: { usage: json.usage, error: { message: h.key } }, status: 500 };
      return { json };
    });
    const task = (await h.prepare()).body.receipt.taskId;
    if (kind === "cancel") {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect((await h.run(["cancel", task])).code).toBe(0);
    }
    await h.wait(
      task,
      kind === "retry" ? ["AWAITING_APPROVAL"] : ["CANCELLED", "REJECTED", "FAILED"],
    );
    const b = (await h.status()).budget;
    expect(send).toHaveBeenCalledTimes(kind === "retry" ? 2 : 1);
    if (kind === "unknown" || kind === "cancel") expect(b.uncertainMicroUsd).toBeGreaterThan(0);
    if (kind === "overrun") expect(b.overrunCount).toBe(1);
    if (kind === "retry" || kind === "revoke") expect(b.settledMicroUsd).toBe(90 * count);
    expect(fs.existsSync(worldStatePath)).toBe(false);
  },
);

it("실행 중 설정과 동의가 바뀌면 새 준비를 차단하고 예산은 유지한다", async () => {
  const h = fixture();
  await h.grant();
  const { send } = await h.start();
  const before = (await h.status()).budget;
  const config = fs.readFileSync(h.config, "utf8");
  fs.writeFileSync(h.config, config.replace("gpt-6-luna", "other"));
  expect(await h.status()).toMatchObject({
    configured: false,
    blockedReason: "CONFIG",
    budget: before,
  });
  expect((await h.prepare()).body.error.code).toBe("UNSUPPORTED");
  fs.writeFileSync(h.config, config);
  fs.chmodSync(h.consent, 0o644);
  expect((await h.prepare()).body.error.code).toBe("FORBIDDEN");
  expect(await h.status()).toMatchObject({
    consent: "invalid",
    blockedReason: "CONSENT",
    budget: before,
  });
  expect(send).not.toHaveBeenCalled();
});

it("손상 원장을 0이나 전체 잔액으로 가장하지 않고 재시작에도 복원하지 않는다", async () => {
  const h = fixture();
  await h.grant();
  const first = await h.start();
  fs.writeFileSync(h.ledger, "broken");
  expect(await h.status()).toMatchObject({ budget: null, blockedReason: "LEDGER" });
  expect((await h.prepare()).body.error.code).toBe("JOURNAL_ERROR");
  value(await first.host.shutdown());
  await h.start();
  expect((await h.run(["llm", "usage"], {}, false)).all).toContain("unavailable");
  expect(fs.readFileSync(h.ledger, "utf8")).toBe("broken");
});

it.each([
  [
    "원하는 크기와 형태, 재료와 출입구 위치를 알려 주시겠어요?",
    ["크기", "건축물의 종류와 형태", "재료", "출입구 위치"],
  ],
  ["가로, 세로, 높이와 재료를 알려 주시겠어요?", ["가로, 세로, 높이", "재료"]],
  ["어떤 종류의 건축물을 어디에 배치할까요?", ["건축물의 종류", "배치 위치"]],
  ["돌과 참나무 판자 중 어떤 재료를 쓰고 크기는 어떻게 할까요?", ["돌 또는 참나무 판자", "크기"]],
  ["크기와 승인 정보\u001b[2J sk-synthetic-private", ["추가 설계 정보가 필요합니다."]],
] as const)(
  "추가 질문 %#: 모의 SDK부터 서비스·IPC·CLI까지 로컬 문구만 전달한다",
  async (reason, topics) => {
    const h = fixture();
    await h.grant();
    const { send, worldStatePath } = await h.start(async () => {
      const json = envelope();
      const content = json.output[0]?.content[0];
      if (!content) throw new Error("합성 응답 누락");
      content.text = JSON.stringify({ status: "NEEDS_INPUT", summary: "", reason, primitives: [] });
      return { json };
    });
    const task = (
      await h.run([
        "prepare",
        "--goal",
        "집을 지어 줘",
        "--region",
        "0,0,0:0,0,0",
        "--llm-profile",
        "openai",
      ])
    ).body.receipt.taskId;
    const view = await h.wait(task, ["NEEDS_INPUT"]);
    expect(view.latestError?.code).toBe("NEEDS_INPUT");
    expect(view.plan).toBeUndefined();
    const output = await h.run(["get", task], {}, false);
    expect(output.code).toBe(0);
    for (const topic of topics) expect(view.latestError?.message).toContain(topic);
    expect(output.all).toContain(view.latestError?.message);
    expect(output.all).not.toContain(reason);
    expect(JSON.stringify(view)).not.toContain("synthetic-private");
    expect((await h.run(["execute", task, "--approval", "unapproved"])).code).not.toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(worldStatePath)).toBe(false);
  },
);
