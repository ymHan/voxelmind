import { expect, it, vi, afterEach, onTestFinished } from "vitest";
import fs from "node:fs";
import { join } from "node:path";
import { ok } from "@voxelmind/shared";
import { digest } from "../src/ledger-storage.js";
import { openBudgetLedger, experimentKey } from "../src/ledger.js";
import { ledgerEpoch } from "./ledger-fixtures.js";
import { simulation, counted } from "./counted-fixtures.js";
import { value } from "./wire-fixtures.js";
import { envelope } from "./openai-fixtures.js";
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
type Fixture = ReturnType<typeof simulation>;
function reopen(f: Fixture) {
  f.assembly.ledger.close();
  f.assembly.ledger = value(openBudgetLedger(f.path, "resume", f.time));
  onTestFinished(f.assembly.ledger.close);
  return f.assembly.ledger;
}
function peer(a: Fixture, sameOwner = false) {
  const b = simulation();
  b.assembly.ledger = a.ledger;
  b.context.scope.task = "task-two";
  if (!sameOwner) b.context.scope.principal = "private-other";
  b.issueFixtures();
  return b;
}

it.each(["fee", "tokens", "429", "generation"] as const)(
  "불명 %s 보수 정산 후 동일 작업을 재발행하지 않는다",
  async (kind) => {
    const f = simulation();
    switch (kind) {
      case "fee":
        f.count.mockResolvedValueOnce({ json: counted().json });
        break;
      case "tokens":
        f.count.mockResolvedValueOnce(counted(-2));
        break;
      case "429":
        f.count.mockResolvedValueOnce({
          status: 429,
          json: { error: { message: "private-error" } },
        });
        break;
      case "generation":
        f.respond.mockRejectedValueOnce(new Error("private-error"));
        break;
    }
    const result = await f.run();
    expect(result).toMatchObject({ ok: false, usageUncertain: true });
    expect(JSON.stringify(result)).not.toContain("private-error");
    const ledger = reopen(f);
    expect(value(ledger.summary())).toMatchObject({
      uncertainCount: 1,
      uncertainMicroUsd: kind === "generation" ? 625 : 10,
    });
    f.context.scope.attempt = "next";
    f.issueFixtures();
    expect((await f.run()).ok).toBe(false);
    expect(f.count).toHaveBeenCalledTimes(1);
    expect(f.respond).toHaveBeenCalledTimes(kind === "generation" ? 1 : 0);
  },
);
it.each(["count", "generate"] as const)(
  "%s 실제 초과 사용량을 보존하고 재시작 뒤 차단한다",
  async (kind) => {
    const f = simulation();
    f.count.mockResolvedValueOnce(kind === "count" ? { ...counted(), fee: 12 } : counted(499));
    expect((await f.run()).ok).toBe(false);
    const ledger = reopen(f);
    expect(f.rows().at(-1)).toMatchObject({
      state: "overrun",
      charged: kind === "count" ? 12 : 88,
    });
    const b = peer(f);
    b.assembly.ledger = ledger;
    expect((await b.run()).ok).toBe(false);
    expect(b.count).not.toHaveBeenCalled();
  },
);
it("응답 확정 후 생성 전 취소하면 계수 비용만 남는다", async () => {
  const f = simulation();
  const settle = f.ledger.settle;
  vi.spyOn(f.ledger, "settle").mockImplementationOnce((...args) => {
    const result = settle(...args);
    f.controller.abort();
    return result;
  });
  expect((await f.run()).ok).toBe(false);
  expect(f.rows().map((r) => r.charged)).toEqual([7]);
  expect(f.respond).not.toHaveBeenCalled();
});
it("계수 제한 시간 뒤 응답과 이중 정산을 무시한다", async () => {
  const f = simulation();
  const entered = Promise.withResolvers<undefined>();
  const late = Promise.withResolvers<ReturnType<typeof counted>>();
  const reserve = vi.spyOn(f.ledger, "reserve");
  f.count.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return late.promise;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = f.run();
  await entered.promise;
  await vi.advanceTimersByTimeAsync(10001);
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "TIMEOUT" },
    usageUncertain: true,
  });
  late.resolve(counted());
  await vi.advanceTimersByTimeAsync(1);
  const id = reserve.mock.calls[0]?.[0].requestId ?? "";
  expect(f.ledger.issue(id).ok).toBe(false);
  expect(f.ledger.settle(id, undefined).ok).toBe(false);
  expect(f.rows()[0]).toMatchObject({ charged: 10, state: "uncertain" });
  expect(f.respond).not.toHaveBeenCalled();
});
it("같은 평가의 마지막 예약액은 하나의 계수만 사용하고 생성은 거부한다", async () => {
  const a = simulation();
  a.context.terms.budget = 10;
  a.issueFixtures();
  const b = peer(a, true);
  b.context.terms.budget = 10;
  b.issueFixtures();
  const results = await Promise.all([a.run(), b.run()]);
  expect(results.every((r) => !r.ok)).toBe(true);
  expect(a.count.mock.calls.length + b.count.mock.calls.length).toBe(1);
  expect(a.rows().map((r) => r.charged)).toEqual([7]);
});
it.each([999990, 999991])("승인된 보류액 %i와 이미 정산한 계수를 함께 보호한다", async (hold) => {
  const f = simulation();
  f.context.terms.hold = hold;
  f.issueFixtures();
  expect((await f.run()).ok).toBe(false);
  expect(f.count).toHaveBeenCalledTimes(hold === 999990 ? 1 : 0);
  expect(f.respond).not.toHaveBeenCalled();
  if (hold === 999990) {
    const b = peer(f);
    expect((await b.run()).ok).toBe(false);
    expect(b.count).not.toHaveBeenCalled();
  }
});
it("같은 원장에서 B 계수와 생성이 먼저 끝나도 A의 영수증·사용량을 보존한다", async () => {
  const a = simulation(),
    b = peer(a);
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<ReturnType<typeof counted>>();
  a.count.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return release.promise;
  });
  b.count.mockResolvedValueOnce({ ...counted(600), fee: 9 });
  b.respond.mockResolvedValueOnce({ json: envelope(undefined, 120) });
  const pending = a.run();
  await entered.promise;
  expect(value(await b.run()).usage.outputTokens).toBe(120);
  release.resolve(counted());
  expect(value(await pending).usage.outputTokens).toBe(80);
  const rows = a.rows();
  expect(rows.map((r) => r.charged)).toEqual([7, 9, 108, 88]);
  expect(rows.map((r) => r.reservation.inputTokens)).toEqual([0, 0, 600, 500]);
  expect(rows[0]?.experiment?.binding).toBe(rows[3]?.experiment?.binding);
  expect(rows[1]?.experiment?.binding).toBe(rows[2]?.experiment?.binding);
  expect(rows[1]?.task).not.toBe(rows[0]?.task);
});
it("계수 중 A만 취소해도 B는 자기 예산 안에서 완료한다", async () => {
  const a = simulation(),
    b = peer(a);
  const entered = Promise.withResolvers<undefined>();
  a.count.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return new Promise(() => {});
  });
  const pending = a.run();
  await entered.promise;
  const other = b.run();
  a.controller.abort();
  expect(await pending).toMatchObject({ ok: false, error: { code: "CANCELLED" } });
  expect((await other).ok).toBe(true);
  expect(a.respond).not.toHaveBeenCalled();
  expect(value(a.ledger.summary())).toMatchObject({ uncertainMicroUsd: 10, settledMicroUsd: 95 });
});
it("체크섬을 다시 만들어도 타인의 계수 영수증이나 미지원 버전을 받아들이지 않는다", async () => {
  const f = simulation();
  expect((await f.run()).ok).toBe(true);
  const data = value(f.ledger.snapshot());
  f.ledger.close();
  const path = join(f.path, "budget-ledger.json");
  function reject(raw: unknown) {
    const text = JSON.stringify({ data: raw, checksum: digest(JSON.stringify(raw)) });
    fs.writeFileSync(path, text);
    expect(openBudgetLedger(f.path, "resume", f.time).ok).toBe(false);
    expect(fs.readFileSync(path, "utf8")).toBe(text);
  }
  reject({ ...data, schemaVersion: 3 });
  reject({ ...data, schemaVersion: 1 });
  Object.assign(data.entries[1]?.experiment ?? {}, { binding: "f".repeat(64) });
  reject(data);
});
it("v1 지출과 불명액을 보존한 채 v2로 전환하고 동일 영수증을 다시 소비하지 않는다", async () => {
  const f = simulation();
  for (const id of ["settled", "uncertain"]) {
    value(
      f.ledger.reserve({
        taskId: id,
        requestId: id,
        serialized: "test",
        limits: { maxTokens: 8000, maxCalls: 2 },
        maxOutputTokens: 1000,
        evaluation: true,
        cacheMode: "off",
      }),
    );
    value(f.ledger.issue(id));
    value(f.ledger.settle(id, id === "settled" ? { inputTokens: 4, outputTokens: 10 } : undefined));
  }
  const before = value(f.ledger.snapshot());
  expect(before.schemaVersion).toBe(1);
  const ledger = reopen(f);
  const reserve = vi.spyOn(ledger, "reserve");
  expect((await f.run()).ok).toBe(true);
  expect(value(ledger.snapshot()).schemaVersion).toBe(2);
  const resumed = reopen(f);
  expect(f.rows().slice(0, 2)).toEqual(before.entries);
  for (const [request] of reserve.mock.calls) {
    expect(resumed.reserve({ ...request, requestId: "replay" }).ok).toBe(false);
    expect(resumed.issue(request.requestId).ok).toBe(false);
    expect(resumed.settle(request.requestId, { inputTokens: 500, fee: 7 }).ok).toBe(false);
    if (request[experimentKey]?.kind === "generate") {
      expect(resumed.reserve({ ...request, taskId: "other", requestId: "other" }).ok).toBe(false);
    }
  }
  expect((await f.run()).ok).toBe(false);
  expect(f.count).toHaveBeenCalledTimes(1);
});
it.each(["count", "generate"] as const)(
  "%s 예약, 발행, 정산 스냅샷에서 재시작한다",
  async (kind) => {
    const f = simulation();
    const path = join(f.path, "budget-ledger.json");
    const snapshots: string[] = [];
    const save = () => snapshots.push(fs.readFileSync(path, "utf8"));
    f.verifyDispatch.mockImplementation(async (op) => {
      if (op === kind) save();
      return ok(undefined);
    });
    if (kind === "count")
      f.count.mockImplementationOnce(async () => {
        save();
        return counted();
      });
    else
      f.respond.mockImplementationOnce(async () => {
        save();
        return { json: envelope() };
      });
    expect((await f.run()).ok).toBe(true);
    save();
    f.ledger.close();
    expect(snapshots).toHaveLength(3);
    for (const [index, snapshot] of snapshots.entries()) {
      fs.writeFileSync(path, snapshot);
      const ledger = reopen(f);
      expect(f.rows()[kind === "count" ? 0 : 1]).toMatchObject(
        index === 2
          ? { state: "settled", charged: kind === "count" ? 7 : 88 }
          : { state: "uncertain", charged: kind === "count" ? 10 : 625 },
      );
      expect((await f.run()).ok).toBe(false);
      ledger.close();
    }
  },
);
it("발행 저장 실패면 계수를 보내지 않고 재시작 때 예약 상한으로 복원한다", async () => {
  const f = simulation();
  f.verifyDispatch.mockImplementationOnce(async () => {
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("synthetic");
    });
    return ok(undefined);
  });
  expect((await f.run()).ok).toBe(false);
  expect(f.count).not.toHaveBeenCalled();
  expect(value(reopen(f).summary()).uncertainMicroUsd).toBe(10);
});
it.each(["rollback", "month"] as const)(
  "계수 예약 중 시계 변경 %s이면 발행을 막는다",
  async (mode) => {
    const f = simulation();
    const now = mode === "month" ? Date.parse("2026-12-31T23:59:59Z") : ledgerEpoch;
    f.time.set(now);
    f.issueFixtures();
    f.verifyDispatch.mockImplementationOnce(async () => {
      f.time.set(now + (mode === "month" ? 1000 : -1));
      return ok(undefined);
    });
    expect((await f.run()).ok).toBe(false);
    expect(f.count).not.toHaveBeenCalled();
    expect(f.rows()[0]?.state).toBe("released");
  },
);
