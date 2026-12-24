import { openTestLedger, ledgerEpoch, ledgerClock } from "./ledger-fixtures.js";
import fs from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { checkCostLimits, costLimits, type OfflineRequest } from "@voxelmind/llm-provider";
import { digest } from "../src/ledger-storage.js";
import { envelope } from "./openai-fixtures.js";
import { harness } from "./service-fixtures.js";
import { value } from "./wire-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const next: OfflineRequest = {
  requestId: "next",
  taskId: "next",
  serialized: "x",
  maxOutputTokens: 7999,
  evaluation: true,
  limits: { maxCalls: 2, maxTokens: 8000 },
  cacheMode: "12h",
};

function resume(path: string) {
  const restored = value(openTestLedger(path, "resume"));
  onTestFinished(restored.close);
  return restored;
}

// 실제 4,000 μUSD 예약을 바탕으로 이전 UTC 기간의 미완료 예약을 합성한다.
// resume이 각 행의 단가·토큰·날짜·체크섬을 검사하고 최대액으로 복원한다.
function historicalLedger(path: string, bucket: "day" | "month" | "evaluation") {
  const seed = value(openTestLedger(path, "create"));
  const entry = value(seed.reserve(next));
  seed.close();
  expect(entry.reserved).toBe(4000);
  const entries = Array.from({ length: costLimits[bucket] / entry.reserved }, (_, index) => {
    const date = new Date(ledgerEpoch);
    if (bucket === "month") date.setUTCDate(1 + Math.floor(index / 125));
    if (bucket === "evaluation")
      date.setUTCMonth(date.getUTCMonth() - 1, 1 + Math.floor(index / 125));
    return {
      ...entry,
      id: digest("request-" + index),
      task: digest("task-" + index),
      day: date.toISOString().slice(0, 10),
      evaluation: bucket === "evaluation",
    };
  });
  const data = { schemaVersion: 1, highWater: ledgerEpoch, entries };
  fs.writeFileSync(
    join(path, "budget-ledger.json"),
    JSON.stringify({ data, checksum: digest(JSON.stringify(data)) }),
  );
  return value(openTestLedger(path, "resume"));
}

it.each(["day", "month", "evaluation"] as const)(
  "%s 한도는 재시작 후에도 prepare에서 발행 전 차단한다",
  async (bucket) => {
    const h = await harness({}, { openLedger: (path) => historicalLedger(path, bucket) });
    const spent = value(h.ledger.spending("current"));
    expect(spent[bucket]).toBe(costLimits[bucket]);
    const summary = value(h.ledger.summary());
    expect(summary[`${bucket}RemainingMicroUsd`]).toBe(0);
    expect(summary.uncertainMicroUsd).toBe(costLimits[bucket]);
    expect(summary.reservedMicroUsd).toBe(0);
    if (bucket !== "day") expect(spent.day).toBe(0);
    if (bucket === "evaluation") expect(spent.month).toBe(0);
    const view = await h.prepare();
    expect(view).toMatchObject({ phase: "FAILED", latestError: { code: "LIMIT_EXCEEDED" } });
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.audit(view.taskId)).toMatchObject([
      { callDispatched: false, modelCallsUsed: 0, remainingTokens: 8000 },
    ]);
    expect(value(h.ledger.spending(view.taskId))).toEqual(spent);
    expect(h.world.control.getIssuedCount()).toBe(0);
  },
);

// 현재 단가에서 8천 토큰은 요청·작업 상한보다 싸다. 예약 경계에 실제 비용 판정의 거절을 주입한다.
it.each(["request", "task"] as const)(
  "%s 상한 +1 μUSD 거절은 전송과 사용량 집계를 막는다",
  async (bucket) => {
    const h = await harness();
    const reserve = h.ledger.reserve;
    vi.spyOn(h.ledger, "reserve").mockImplementation((request) => {
      const spent = {
        task: bucket === "task" ? costLimits.task : 0,
        day: 0,
        month: 0,
        evaluation: 0,
      };
      const check = checkCostLimits(spent, bucket === "request" ? costLimits.request + 1 : 1, true);
      return check.ok ? reserve(request) : check;
    });
    const view = await h.prepare();
    expect(view.latestError?.code).toBe("LIMIT_EXCEEDED");
    expect(h.ledger.reserve).toHaveBeenCalledTimes(1);
    expect(h.entries()).toHaveLength(0);
    expect(h.audit(view.taskId)).toMatchObject([{ tokensUsed: 0, modelCallsUsed: 0 }]);
    expect(h.respond).not.toHaveBeenCalled();
  },
);

it.each(["429", "500", "cache", "model", "disconnect"])(
  "%s 불명 상태와 확인된 토큰을 독립적으로 보존한다",
  async (kind) => {
    const h = await harness({
      respond: async () => {
        if (kind === "disconnect") throw new Error("private");
        if (kind === "model") return { json: { ...envelope(), model: "other" } };
        if (kind === "cache")
          return {
            status: 429,
            json: { error: {}, usage: { ...envelope().usage, input_tokens_details: {} } },
          };
        return { status: Number(kind), json: { error: {} } };
      },
    });
    const view = await h.prepare();
    const known = kind === "cache" || kind === "model";
    expect(view).toMatchObject({ phase: "FAILED", latestError: { code: "PROVIDER_ERROR" } });
    expect(h.respond).toHaveBeenCalledTimes(1);
    const [entry] = h.entries();
    expect(entry).toMatchObject({
      state: "uncertain",
      charged: entry?.reserved,
      usageUncertain: true,
      outcome: known ? { usage: { inputTokens: 500, outputTokens: 80 }, cache: null } : null,
    });
    expect(h.audit(view.taskId)).toMatchObject([
      {
        modelCallsUsed: 1,
        tokensUsed: known ? 580 : 0,
        usageUncertain: true,
        model: { settlement: "uncertain", chargedMicroUsd: entry?.reserved },
      },
    ]);
    if (!known) expect(h.audit(view.taskId)[0]).not.toHaveProperty("inputTokens");
    expect(h.world.control.getIssuedCount()).toBe(0);
    h.ledger.close();
    const restored = resume(h.path);
    expect(value(restored.snapshot()).entries).toEqual([entry]);
    expect(restored.reserve({ ...next, taskId: view.taskId, maxOutputTokens: 1 })).toMatchObject({
      error: { code: "LIMIT_EXCEEDED" },
    });
  },
);

it("예약 초과 사용량은 실제 값으로 저장하고 다음 작업도 발행하지 않는다", async () => {
  const h = await harness({ respond: async () => ({ json: envelope(undefined, 1001) }) });
  const first = await h.prepare("first");
  expect(first.latestError?.code).toBe("LIMIT_EXCEEDED");
  expect(h.entries()).toMatchObject([
    { state: "overrun", outcome: { usage: { outputTokens: 1001 } } },
  ]);
  expect(h.audit(first.taskId)).toMatchObject([
    { tokensUsed: 1501, model: { settlement: "overrun" } },
  ]);
  expect((await h.prepare("next")).latestError?.code).toBe("LIMIT_EXCEEDED");
  expect(h.respond).toHaveBeenCalledTimes(1);
  expect(h.world.control.getIssuedCount()).toBe(0);
});

it("정산 저장 실패는 작업 저널에 실패를 남기고 재시작 시 발행분을 보수 정산한다", async () => {
  const h = await harness({
    respond: async () => {
      vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        throw new Error("private");
      });
      return { json: envelope() };
    },
  });
  const view = await h.prepare();
  expect(view).toMatchObject({ phase: "FAILED", latestError: { code: "JOURNAL_ERROR" } });
  expect(view.plan).toBeUndefined();
  expect(h.audit(view.taskId)).toMatchObject([
    { modelCallsUsed: 1, tokensUsed: 580, usageUncertain: true, model: { settlement: "failed" } },
  ]);
  expect((await h.prepare("next")).latestError?.code).toBe("JOURNAL_ERROR");
  expect(h.respond).toHaveBeenCalledTimes(1);
  const restored = resume(h.path);
  const [entry] = value(restored.snapshot()).entries;
  expect(entry).toMatchObject({ state: "uncertain", charged: entry?.reserved });
  expect(restored.reserve({ ...next, taskId: view.taskId, maxOutputTokens: 1 }).ok).toBe(false);
  expect(h.world.control.getIssuedCount()).toBe(0);
});

it("예약과 발행 사이에 시각이 역행하면 미발행 예약만 해제한다", async () => {
  const time = ledgerClock();
  const h = await harness(
    {},
    {
      openLedger: (path) => value(openTestLedger(path, "create", time)),
      beforeVerify: async () => {
        time.set(ledgerEpoch - 1);
      },
    },
  );
  const view = await h.prepare();
  expect(view).toMatchObject({ phase: "FAILED", latestError: { code: "LIMIT_EXCEEDED" } });
  expect(h.respond).not.toHaveBeenCalled();
  expect(h.entries()).toMatchObject([{ state: "released", charged: 0, issueRecordedAt: null }]);
  expect(h.audit(view.taskId)).toMatchObject([
    { callDispatched: false, tokensUsed: 0, model: { settlement: "released" } },
  ]);
  expect(value(h.ledger.snapshot()).highWater).toBe(ledgerEpoch);
});
