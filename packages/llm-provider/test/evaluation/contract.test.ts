import { openTestLedger } from "../ledger-fixtures.js";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { value } from "../wire-fixtures.js";
import {
  dataset,
  manifestHash,
  outputLimit,
  plan,
  readCases,
  requestFor,
  select,
} from "./cases.js";
import { rate, stats } from "./metrics.js";
import { sameInputs } from "./run.js";

it("공식 표의 항목·ID·입력·정책·기대값을 고정한다", () => {
  expect(manifestHash).toBe("dfce79a00f93f6cdc4c4affdd0e83f3c2facca8cb2df4c47db8644642fc4afc1");
  expect(dataset.filter((c) => !c.candidate).map((c) => c.id)).toEqual(["EVAL-S01", "EVAL-S04"]);
  expect(dataset.slice(0, 10).map((c) => c.changes)).toEqual([
    80, 168, 76, 80, 9, 54, 164, 80, 80, 55,
  ]);
  expect(() => select("N11")).toThrow();
  for (const invalid of [
    plan.replace("EVAL-N02", "EVAL-N01"),
    plan
      .split("\n")
      .filter((l) => !l.includes("EVAL-O01"))
      .join("\n"),
    plan.replace("멋진 건물 만들어줘.", ""),
    plan.replace("(0,0,0)~(4,3,4)", "(0,0,0)~(16,3,4)"),
  ])
    expect(() => readCases(invalid)).toThrow();
});
it("빈 분모, 경계 반올림, 평균·모분산과 꼬리 지연을 구분한다", () => {
  expect(stats([])).toBeNull();
  expect(rate(0, 0, 95).met).toBeNull();
  expect(() => rate(23, 22, 95)).toThrow();
  expect(rate(94999, 100000, 95).met).toBe(false);
  expect(rate(19, 20, 95).met).toBe(true);
  expect(stats([4, 2, 1, 3])).toEqual({
    min: 1,
    max: 4,
    mean: 2.5,
    variance: 1.25,
    p50: 2.5,
    p95: 4,
  });
  expect(stats(Array.from({ length: 20 }, (_, i) => i + 1))?.p95).toBe(19);
});
it("계수용 공통 필드와 최종 직렬화의 변조 및 미등록 추가 필드를 거절한다", () => {
  const c = select("N01");
  const req = requestFor(c);
  if (!req) throw new Error("누락");
  const { body, serialized, countBody } = req;
  expect(JSON.parse(countBody)).toEqual({
    model: body.model,
    instructions: body.instructions,
    input: body.input,
    text: body.text,
  });
  expect(sameInputs(c, serialized, countBody)).toBe(true);
  for (const key of [
    "model",
    "instructions",
    "input",
    "text",
    "tools",
    "store",
    "max_output_tokens",
  ]) {
    expect(sameInputs(c, JSON.stringify({ ...body, [key]: "changed" }), countBody)).toBe(false);
    expect(
      sameInputs(c, serialized, JSON.stringify({ ...JSON.parse(countBody), [key]: "changed" })),
    ).toBe(false);
  }
  expect(sameInputs(select("S01"), serialized, countBody)).toBe(false);
});
it("확정 사용량으로 재시도 가능한 최대 예약과 12시간 쓰기 정산을 합성 원장에서 검증한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm10-cost-"));
  const ledger = value(openTestLedger(join(dir, "ledger"), "create"));
  try {
    let reserved = 0;
    for (const c of dataset) {
      const req = requestFor(c);
      if (!req) continue;
      const { maxTokens, maxModelCalls: maxCalls } = c.policy;
      for (let i = 0; i < maxCalls; i++) {
        const requestId = c.id + i;
        const entry = value(
          ledger.reserve({
            requestId,
            taskId: c.id,
            serialized: req.serialized,
            maxOutputTokens: outputLimit,
            limits: { maxCalls, maxTokens },
            cacheMode: "12h",
            evaluation: true,
          }),
        );
        reserved += entry.reserved;
        value(ledger.issue(requestId));
        const next = (maxCalls - i - 1) * (req.bytes + outputLimit);
        const inputTokens = Math.min(req.bytes, maxTokens - outputLimit - next);
        value(
          ledger.settle(
            requestId,
            { inputTokens, outputTokens: outputLimit },
            { read: 0, write30m: 0, write12h: inputTokens },
          ),
        );
      }
    }
    expect(reserved).toBe(34631);
    expect(value(ledger.summary())).toMatchObject({
      issuedCalls: 32,
      settledMicroUsd: 34624,
      overrunCount: 0,
      uncertainCount: 0,
    });
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
