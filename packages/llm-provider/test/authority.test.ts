import fs from "node:fs";
import { afterEach, it, expect, vi } from "vitest";
import { ok } from "@voxelmind/shared";
import { inspectLiveReadiness, registeredModel } from "@voxelmind/llm-provider";
import { observation, reviewEvidence } from "../src/providers/openai/evidence.js";
import { authorityFixture } from "./authority-fixtures.js";
import { envelope } from "./openai-fixtures.js";
import { counted } from "./counted-fixtures.js";
import { value } from "./wire-fixtures.js";
import { ledgerEpoch } from "./ledger-fixtures.js";

afterEach(() => vi.restoreAllMocks());
it("공개 근거는 등록 정보·계정·승인과 독립이며 임의 플래그와 인증 환경을 읽지 않는다", () => {
  const original = process.env,
    send = vi.spyOn(globalThis, "fetch");
  let reads = 0;
  process.env = new Proxy(original, {
    get(target, k) {
      if (typeof k === "string" && /OPENAI|VOXELMIND/.test(k)) {
        reads++;
        return "ignored";
      }
      return Reflect.get(target, k);
    },
  });
  try {
    const result = Reflect.apply(inspectLiveReadiness, null, [
      { ready: true, externalRequests: true },
    ]);
    expect(result).toMatchObject({
      decision: "NO-GO",
      externalRequests: false,
      approvalStore: "unconfigured",
      account: "unverified",
      publicEvidence: { countFee: null, guaranteedBilledInput: null },
      userDecisions: "pending",
    });
    expect(reads).toBe(0);
    expect(send).not.toHaveBeenCalled();
  } finally {
    process.env = original;
  }
});
it("근거 누락, 노후화, 모델 ID나 단가 불일치, 종료를 각기 차단한다", () => {
  const today = observation.checkedOn;
  expect(reviewEvidence(registeredModel, undefined, today).blockers).toContain("evidence-missing");
  expect(reviewEvidence(registeredModel, observation, "2026-12-25").blockers).toContain(
    "evidence-stale",
  );
  expect(
    reviewEvidence({ ...registeredModel, model: "other" }, observation, today).blockers,
  ).toContain("model-conflict");
  expect(
    reviewEvidence({ ...registeredModel, lifecycleStatus: "sunset" }, observation, today).blockers,
  ).toContain("lifecycle-or-scheduled-price");
  expect(
    reviewEvidence(
      registeredModel,
      { ...observation, rates: { ...observation.rates, input: 1 } },
      today,
    ).blockers,
  ).toContain("pricing-conflict");
});
it("닫힌 승인 계약과 확인 문구가 없으면 일반 객체와 같은 내용의 복사본을 거부한다", async () => {
  const f = authorityFixture();
  for (const raw of [
    true,
    "hash",
    null,
    { kind: "unknown", expiresAt: ledgerEpoch + 1 },
    { ...f.request("budget"), kind: "execute" },
    { ...f.request("transfer"), approved: true },
    { ...f.request("count"), principal: "other" },
    { ...f.request("budget"), amount: 999999 },
    { ...f.request("count"), expiresAt: ledgerEpoch },
  ]) {
    expect((await f.auth.issue(raw)).ok).toBe(false);
  }
  expect(f.confirm).not.toHaveBeenCalled();
  f.confirm.mockResolvedValueOnce("동의");
  expect((await f.auth.issue(f.request("transfer"))).ok).toBe(false);
  value(await f.auth.issue(f.request("transfer")));
  expect((await f.auth.issue({ ...value(f.auth.audit())[0] })).ok).toBe(false);
  expect((await f.auth.run()).ok).toBe(false);
  expect(f.count).not.toHaveBeenCalled();
});
it("확인 대기 중 내용 변경과 주체 교체를 차단하고 감사 원문을 저장하지 않는다", async () => {
  const f = authorityFixture();
  f.confirm.mockImplementationOnce(async (notice) => {
    f.context.scope.caseId = "N03";
    return notice.split("\n").at(-1);
  });
  expect((await f.auth.issue(f.request("execute"))).ok).toBe(false);
  const ids = await f.approve();
  expect(f.confirm.mock.calls.at(-1)?.[0]).toMatch(/지시문.*목표.*압축 블록/);
  expect(f.confirm.mock.calls.at(-1)?.[0]).toContain("철회");
  expect(fs.readFileSync(f.file, "utf8")).not.toMatch(
    /private-owner|private-project|돌집|합성 시험 전용|request-one/,
  );
  f.changeOwner("other");
  expect(f.auth.audit().ok).toBe(false);
  expect(f.auth.revoke(ids.execute).ok).toBe(false);
  expect((await f.auth.run()).ok).toBe(false);
  expect(f.resume().ok).toBe(false);
});
it("전송·계수·예산 승인만 동일 범위에 유지하며 복원한 실행 승인은 한 번만 소비한다", async () => {
  const f = authorityFixture();
  const ids = await f.approve();
  for (const kind of ["execute", "budget"] as const)
    expect((await f.auth.issue(f.request(kind))).ok).toBe(false);
  const auth = value(f.resume());
  const runs = await Promise.all([auth.run(), auth.run()]);
  expect(runs.filter((r) => r.ok)).toHaveLength(1);
  expect(f.count).toHaveBeenCalledTimes(1);
  expect(f.respond).toHaveBeenCalledTimes(1);
  expect(value(auth.summary()).settledMicroUsd).toBe(95);
  expect(value(auth.audit()).find((r) => r.id === ids.execute)?.use).toBe("completed");
  const bodies = [f.count.mock.calls[0]?.[0], f.respond.mock.calls[0]?.[0]].join("");
  for (const id of Object.values(ids)) expect(bodies).not.toContain(id);
  expect(bodies).not.toMatch(/private-owner|private-project|manifest|scopeHash|approval|ledger/);
  auth.close();
  const restored = value(f.resume());
  expect((await restored.run()).ok).toBe(false);
  expect(value(restored.summary()).settledMicroUsd).toBe(95);
});
it.each([
  "project",
  "run",
  "manifest",
  "caseId",
  "round",
  "principal",
  "policy",
  "price",
  "retention",
  "attempt",
  "retries",
] as const)("승인 범위 %s 변경 후 신규 발행 거부", async (key) => {
  const f = authorityFixture();
  await f.approve();
  if (key === "policy") Object.assign(f.context.policy, { maxChanges: 100 });
  else if (key === "price") f.context.terms.priceVersion = "changed";
  else if (key === "retention") f.context.terms.retention = "changed";
  else
    Object.assign(f.context.scope, {
      [key]:
        key === "round"
          ? 2
          : key === "manifest"
            ? "b".repeat(64)
            : key === "retries"
              ? 1
              : "changed",
    });
  expect((await f.auth.run()).ok).toBe(false);
  expect(f.count).not.toHaveBeenCalled();
});
it("만료 시각과 원장 시계 역행을 재시작 후에도 검사한다", async () => {
  const f = authorityFixture();
  await f.approve();
  f.time.set(ledgerEpoch + 60000);
  expect(value(f.auth.audit()).every((r) => r.status === "expired")).toBe(true);
  expect((await f.auth.run()).ok).toBe(false);
  f.time.set(ledgerEpoch + 1);
  expect(f.auth.audit().ok).toBe(false);
  expect(f.resume().ok).toBe(false);
});
it.each(["reserved", "counted", "generating"] as const)(
  "실행 중 철회 %s 이후 발행한 비용만 정산하고 복원한다",
  async (phase) => {
    const f = authorityFixture(),
      ids = await f.approve();
    const revoke = () => value(f.auth.revoke(ids.execute));
    if (phase === "reserved")
      f.verifyDispatch.mockImplementationOnce(async () => {
        revoke();
        return ok(undefined);
      });
    if (phase === "counted")
      f.count.mockImplementationOnce(async () => {
        revoke();
        return counted();
      });
    if (phase === "generating")
      f.verifyDispatch.mockImplementation(async (kind) => {
        if (kind === "generate") revoke();
        return ok(undefined);
      });
    expect((await f.auth.run()).ok).toBe(false);
    const restored = value(f.resume());
    expect(value(restored.summary()).settledMicroUsd).toBe(phase === "reserved" ? 0 : 7);
    expect(value(restored.audit()).at(-1)).toMatchObject({ status: "revoked", use: "consumed" });
    expect((await restored.run()).ok).toBe(false);
    expect(f.respond).not.toHaveBeenCalled();
  },
);
it("실험 예산을 여러 작업에 한 번만 적용하고 초과 생성 예약을 거절한다", async () => {
  const f = authorityFixture();
  f.context.terms.budget = 632;
  await f.approve();
  expect((await f.auth.run()).ok).toBe(true);
  Object.assign(f.context.scope, { task: "task2", attempt: "attempt2", caseId: "N02" });
  expect((await f.auth.run()).ok).toBe(false);
  value(await f.auth.issue(f.request("execute")));
  expect((await f.auth.run()).ok).toBe(false);
  expect(f.count).toHaveBeenCalledTimes(2);
  expect(f.respond).toHaveBeenCalledTimes(1);
  expect(value(f.auth.summary()).settledMicroUsd).toBe(102);
});

it("허용한 재시도도 별도 실행 승인을 받아야 동일 예산에서 두 번째 시도를 시작한다", async () => {
  const f = authorityFixture();
  f.context.scope.retries = 1;
  await f.approve();
  f.respond.mockResolvedValueOnce({ status: 429, json: { usage: envelope().usage } });
  expect(await f.auth.run()).toMatchObject({ ok: false, error: { retryable: true } });
  Object.assign(f.context.scope, { ordinal: 2, attempt: "another-attempt" });
  Object.assign(f.context.input, { remainingTokens: 7420, remainingCalls: 1 });
  expect((await f.auth.run()).ok).toBe(false);
  value(await f.auth.issue(f.request("execute")));
  expect((await f.auth.run()).ok).toBe(true);
  expect(value(f.auth.summary())).toMatchObject({ issuedCalls: 2, settledMicroUsd: 190 });
  expect(value(f.auth.audit()).filter((r) => r.kind === "budget")).toHaveLength(1);
});
it("생성 발행 후 전송 동의를 철회해도 관측한 사용량을 영속 정산한다", async () => {
  const f = authorityFixture(),
    ids = await f.approve();
  f.respond.mockImplementationOnce(async () => {
    value(f.auth.revoke(ids.transfer));
    return { json: envelope() };
  });
  expect((await f.auth.run()).ok).toBe(true);
  const auth = value(f.resume());
  expect(value(auth.summary()).settledMicroUsd).toBe(95);
  Object.assign(f.context.scope, { task: "other", attempt: "second" });
  value(await auth.issue(f.request("execute")));
  expect((await auth.run()).ok).toBe(false);
  expect(f.count).toHaveBeenCalledTimes(1);
});
it("확인 표시의 제어 문자와 인증 주체 사칭을 거부한다", async () => {
  const f = authorityFixture();
  f.context.scope.caseId = "A\n승인";
  expect((await f.auth.issue(f.request("execute"))).ok).toBe(false);
  expect(f.confirm).not.toHaveBeenCalled();
});
