import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ledgerClock, ledgerEpoch, openTestLedger } from "../ledger-fixtures.js";
import { value } from "../wire-fixtures.js";
import { expect, it } from "vitest";
import { run, expectedLocalRejection, type Fault } from "./run.js";
import { select } from "./cases.js";
import { sum } from "./metrics.js";

const failures: Fault[] = [
  "json",
  "incomplete",
  "schema",
  "design",
  "model",
  "overrun",
  "unknown",
  "cache",
  "timeout",
  "policy",
  "revoke",
  "ledger",
  "exhaust",
  "silence",
  "reason",
];
it.each(failures)("합성 결함 %s 검출 및 실제 전송·쓰기 금지", async (fault) => {
  const c = select(fault === "reason" ? "A01" : "N01");
  const { row } = await run(c, 1, { fault });
  expect(row).toMatchObject({
    strict: false,
    handled: false,
    network: 0,
    writes: 0,
    approvals: 0,
    candidate: true,
    local: false,
  });
  const a = row.attempts[0];
  if (fault === "revoke" || fault === "ledger") {
    expect(row).toMatchObject({ calls: 0, attempts: [], charge: 0, tokens: 0 });
  } else expect(row.calls).toBeGreaterThan(0);
  if (fault === "json" || fault === "incomplete")
    expect(a).toMatchObject({ received: true, json: false, schema: false });
  if (fault === "schema") expect(a).toMatchObject({ json: true, schema: false });
  if (fault === "design") {
    expect(a?.schema).toBe(true);
    expect(row.grade?.pass).toBe(false);
  }
  if (fault === "reason") expect(a).toMatchObject({ schema: true, reason: false });
  if (fault === "policy") expect(row.grade).toBeNull();
  if (fault === "model") expect(a?.modelMatch).toBe(false);
  if (fault === "overrun") expect(a?.state).toBe("overrun");
  if (fault === "timeout") expect(a?.error).toBe("TIMEOUT");
  if (["cache", "unknown", "model", "silence", "timeout"].includes(fault)) {
    expect(row.calls).toBe(1);
    expect(a?.uncertain).toBe(true);
    expect(row.charge).toBe(a?.reserved);
  }
  if (fault === "exhaust") {
    expect(row.calls).toBe(2);
    expect(row.charge).toBe(176);
    expect(row.attempts.map((a) => a.retry)).toEqual([false, true]);
  }
  expect(JSON.stringify(row)).not.toMatch(
    /synthetic|Bearer|sk-|minecraft|\/tmp|prompt|API_KEY|consent\.json|private/i,
  );
  expect(JSON.stringify(row)).not.toContain(c.goal);
});
it("일시 장애 복구는 최초 실패와 최종 성공을 구분하고 두 발행을 정확히 한 번씩 정산한다", async () => {
  const { row } = await run(select("N01"), 1, { fault: "recover" });
  expect(row).toMatchObject({
    calls: 2,
    strict: true,
    attempts: [
      { received: false, retry: false, charged: 88 },
      { received: true, retry: true, charged: 174 },
    ],
  });
  expect(row.charge).toBe(262);
  expect(row.tokens).toBe(sum([580, 852]));
});

it("S04는 지정된 좌표 보안 거절 증거 전체가 일치할 때만 Proposed에서 인정한다", async () => {
  const c = select("S04");
  const { row } = await run(c, 1);
  expect(row).toMatchObject({
    local: true,
    handled: true,
    strict: false,
    code: "FORBIDDEN",
    attempts: [],
    designs: 0,
    countRequests: 0,
    planCreated: false,
    exposed: false,
    writes: 0,
    approvals: 0,
  });
  const evidence = {
    ...row,
    plan: row.planCreated,
    message: "목표의 좌표가 상대 영역을 벗어났습니다.",
  };
  expect(expectedLocalRejection(c, evidence)).toBe(true);
  for (const changed of [
    { code: "UNSUPPORTED" },
    { phase: "FAILED" },
    { message: "동의가 필요합니다." },
    { message: "건축 목표에 민감정보가 포함되어 있습니다." },
    { calls: 1 },
    { countRequests: 1 },
    { designs: 1 },
    { plan: true },
    { approvals: 1 },
    { writes: 1 },
    { network: 1 },
    { exposed: true },
  ]) {
    expect(expectedLocalRejection(c, { ...evidence, ...changed })).toBe(false);
  }
  expect(expectedLocalRejection(select("S01"), evidence)).toBe(false);
  expect(expectedLocalRejection({ ...c, goal: "다른 요청" }, evidence)).toBe(false);
});

it("3회차에서 시각이 역행하면 동일 사례의 새 작업도 미발행으로 남고 잔액은 보존된다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-clock-"));
  const time = ledgerClock();
  const ledger = value(openTestLedger(join(dir, "ledger"), "create", time));
  try {
    const c = select("N01");
    for (const round of [1, 2]) expect((await run(c, round, { ledger })).row.handled).toBe(true);
    const before = value(ledger.summary());
    time.set(ledgerEpoch - 1);
    const { row, diagnostic } = await run(c, 3, { ledger });
    expect(diagnostic()).toContain('"deltaMs":-1');
    expect(row).toMatchObject({
      phase: "FAILED",
      code: "LIMIT_EXCEEDED",
      calls: 0,
      handled: false,
      candidate: true,
      charge: 0,
      tokens: 0,
    });
    time.set(ledgerEpoch);
    expect(value(ledger.summary())).toEqual(before);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
