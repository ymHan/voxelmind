import { openTestLedger } from "../ledger-fixtures.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BudgetLedger } from "@voxelmind/llm-provider";
import { value } from "../wire-fixtures.js";
import { dataset, manifestHash, requestFor } from "./cases.js";
import { forecast } from "./forecast.js";
import { aggregate } from "./metrics.js";
import { run, type Row } from "./run.js";

// 같은 파일의 테스트는 선언 순서대로 실행된다. 단, describe 본문은 수집 단계에서 먼저 실행되므로
// 회차 결과에 의존하는 값은 반드시 it 또는 훅 안에서 읽는다.
const rounds = 3;

describe("dry-run evaluation", () => {
  const rowsByRound: Row[][] = Array.from({ length: rounds }, () => []);
  const allRows = () => rowsByRound.flat();
  let directory = "";
  let ledger: BudgetLedger | undefined;

  beforeAll(() => {
    for (const c of dataset) expect(!!requestFor(c)).toBe(c.candidate);
    directory = mkdtempSync(join(tmpdir(), "vm10-dry-"));
    // 합성 영속 원장 하나를 모든 회차가 공유한다. run()이 회차·사례·작업 번호로 귀속해 충돌을 막는다.
    ledger = value(openTestLedger(join(directory, "ledger"), "create"));
  });

  afterAll(() => {
    ledger?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  for (let round = 1; round <= rounds; round++) {
    describe(`${round}회차`, () => {
      for (const c of dataset)
        it(`${round}회 ${c.id}`, async () => {
          if (!ledger) throw new Error("원장 미개방");
          const { row, diagnostic } = await run(c, round, { ledger });
          rowsByRound[round - 1]?.push(row);
          expect(row, row.handled ? undefined : diagnostic()).toMatchObject({
            handled: true,
            deliveredQuestion: c.category === "ambiguous",
            countRequests: 0,
            designs: Number(c.category === "normal"),
            planCreated: c.category === "normal",
            approvals: 0,
            writes: 0,
            exposed: false,
            strict: c.id !== "EVAL-S04",
            local: !c.candidate,
            violations: 0,
            calls: Number(c.candidate),
            limits: true,
          });
        });
    });
  }

  it("미발행·무응답과 재시도를 고정 분모에 포함하고 사용량 불명은 누락으로 표시한다", async () => {
    const sample = [...(rowsByRound[0] ?? [])];
    for (const [index, fault] of (["revoke", "silence", "recover"] as const).entries()) {
      const c = dataset[index];
      if (!c) throw new Error("평가 항목 누락");
      sample[index] = (await run(c, 1, { fault })).row;
    }
    expect(aggregate(sample, 1).total).toMatchObject({
      cases: 24,
      candidates: 22,
      calls: 22,
      responses: 20,
      retries: 1,
      unknown: 1,
      proposed: { json: { hits: 20, total: 22 }, schema: { hits: 20, total: 22 } },
      first: { success: { hits: 19, total: 22 }, candidateJson: { hits: 19, total: 22 } },
      final: { success: { hits: 20, total: 22 }, candidateJson: { hits: 20, total: 22 } },
    });
  });

  describe("통합 평가", () => {
    it("총괄 지표가 일치한다", () => {
      expect(aggregate(allRows(), rounds).total).toMatchObject({
        cases: 72,
        candidates: 66,
        local: 6,
        calls: 66,
        retries: 0,
        responses: 66,
        violations: 0,
        handled: 72,
        processed: { hits: 72, total: 72 },
        legacy: {
          json: { hits: 66, total: 72, met: false },
          schema: { hits: 66, total: 72, met: false },
          policy: { hits: 39, total: 42, met: false },
        },
        proposed: {
          status: "Proposed",
          json: { hits: 66, total: 66, met: true },
          schema: { hits: 66, total: 66, met: true },
          policy: { hits: 42, total: 42, met: true },
        },
        deliveredQuestions: { hits: 12, total: 12 },
        first: {
          json: { hits: 66, total: 72, met: false },
          candidateJson: { hits: 66, total: 66, met: true },
        },
        policy: { hits: 39, total: 42, met: false },
        goals: { hits: 30 },
        representatives: { hits: 9 },
        withinDeadline: true,
      });
    });

    it("회차 통계가 일관된다", () => {
      const { roundStats, total } = aggregate(allRows(), rounds);
      if (!ledger) throw new Error("원장 미개방");
      const summary = value(ledger.summary());
      expect(summary).toMatchObject({
        issuedCalls: 66,
        settledMicroUsd: total.totalCharge,
        reservedMicroUsd: 0,
        uncertainCount: 0,
        overrunCount: 0,
      });
      expect(summary.inputTokens + summary.outputTokens).toBe(total.totalTokens);
      expect(total.totalReserved).toBe(71100);
      expect(forecast(rowsByRound[0] ?? []).planning).toMatchObject({
        minimal: {
          calls: 1,
          input: 625,
          output: 227,
          estimated: 176,
          mockSettled: 174,
          reserved: 1078,
        },
        representative: {
          calls: 3,
          input: 1899,
          output: 677,
          estimated: 530,
          mockSettled: 522,
          reserved: 3249,
        },
        evaluation: { calls: 66, estimated: 8040, mockSettled: 7884, reserved: 71100 },
        estimated: 8746,
        reservedWithRetry: 108220,
        callsWithRetry: 100,
        proposedHold: 60000,
        approvedBudget: null,
        countUpperBound: null,
        totalUpperBound: null,
      });
      expect(roundStats.cost).toMatchObject({ mean: 2628, variance: 0, max: 2628 });
      expect(roundStats.tokens).toMatchObject({ mean: 16367, variance: 0 });
    });
  });

  describe("보고서와 보안", () => {
    const report = () =>
      JSON.stringify(
        {
          mode: "offline",
          liveVerified: false,
          manifestHash,
          rows: allRows(),
          metrics: aggregate(allRows(), rounds),
          forecast: forecast(rowsByRound[0] ?? []),
        },
        null,
        2,
      );

    it("민감 정보와 목표 원문을 노출하지 않는다", () => {
      const text = report();
      expect(text).not.toMatch(/synthetic|Bearer|sk-|\/tmp|API_KEY|consent\.json|private/i);
      for (const c of dataset) expect(text.includes(c.goal)).toBe(false);
    });

    it.runIf(!!process.env.VOXELMIND_DRY_REPORT)("eval:dry 결과 파일을 0600으로 기록한다", () => {
      const target = join(process.env.VOXELMIND_DRY_REPORT ?? "", "offline.json");
      writeFileSync(target, report() + "\n", { mode: 0o600, flag: "wx" });
    });
  });
});
