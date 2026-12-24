import { ledgerClock, ledgerEpoch } from "./ledger-fixtures.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  openBudgetLedger,
  runOfflineCall,
  type BudgetLedger,
  type OfflineRequest,
} from "@voxelmind/llm-provider";
import type { Result } from "@voxelmind/shared";

let root: string, dir: string, file: string, ledger: BudgetLedger;
const request: OfflineRequest = {
  taskId: "task",
  requestId: "one",
  serialized: "합성 입력".repeat(100),
  maxOutputTokens: 1000,
  evaluation: true,
  cacheMode: "off",
  limits: { maxCalls: 2, maxTokens: 8000 },
};
const usage = { inputTokens: 500, outputTokens: 100 };
const signal = new AbortController().signal;
function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
let time: ReturnType<typeof ledgerClock> | undefined;
function resume() {
  ledger.close();
  ledger = value(openBudgetLedger(dir, "resume", time));
}
function attempt(id: string) {
  return { ...request, requestId: id };
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "vm04-"));
  dir = join(root, "ledger");
  file = join(dir, "budget-ledger.json");
  time = ledgerClock();
  ledger = value(openBudgetLedger(dir, "create", time));
});
afterEach(() => {
  vi.restoreAllMocks();
  ledger?.close();
  fs.rmSync(root, { force: true, recursive: true });
});

it("소유권 잠금, 파일 모드, 원문 미보관과 중복 예약·정산의 멱등성을 유지한다", () => {
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const first = value(ledger.reserve(request));
  expect(first.reserved).toBe(630);
  expect(value(ledger.reserve(request))).toEqual(first);
  expect(ledger.reserve({ ...request, serialized: "다른 입력" }).ok).toBe(false);
  expect(fs.readFileSync(file, "utf8").includes("합성 입력")).toBe(false);
  expect(value(ledger.issue("one"))).toBe(true);
  expect(ledger.issue("one").ok).toBe(false);
  expect(ledger.release("one").ok).toBe(false);
  const settled = value(ledger.settle("one", usage));
  expect(settled.charged).toBe(100);
  resume();
  expect(value(ledger.settle("one", usage))).toEqual(settled);
  expect(ledger.settle("one", { ...usage, outputTokens: 1 }).ok).toBe(false);
  expect(value(ledger.snapshot()).entries).toHaveLength(1);
});
it("확정 실패도 집계하고 두 번째 호출 후 세 번째를 차단한다", async () => {
  const respond = vi.fn(async () => ({ failed: true, usage }));
  for (const id of ["one", "two", "three"])
    expect(
      (await runOfflineCall(ledger, attempt(id), { kind: "simulation", respond }, signal)).ok,
    ).toBe(false);
  expect(respond).toHaveBeenCalledTimes(2);
  expect(value(ledger.snapshot()).entries.map((e) => e.charged)).toEqual([100, 100]);
});
it("발행 전 취소는 반환하고 낮은 토큰·호출 정책은 재시작 후에도 유지한다", async () => {
  const respond = vi.fn(async () => ({ usage }));
  await runOfflineCall(ledger, request, { kind: "simulation", respond }, AbortSignal.abort());
  expect(respond).not.toHaveBeenCalled();
  expect(value(ledger.snapshot()).entries[0]?.state).toBe("released");
  expect(ledger.reserve({ ...attempt("two"), limits: { maxTokens: 2299, maxCalls: 2 } }).ok).toBe(
    false,
  );
  const low = { ...attempt("two"), limits: { maxTokens: 2300, maxCalls: 1 } };
  value(await runOfflineCall(ledger, low, { kind: "simulation", respond }, signal));
  resume();
  expect(ledger.reserve(attempt("three")).ok).toBe(false);
});
it("잔여 토큰에 맞지 않는 재시도와 미정산 작업의 병렬 발행을 막는다", () => {
  value(ledger.reserve(request));
  expect(ledger.reserve(attempt("two")).ok).toBe(false);
  value(ledger.issue("one"));
  value(ledger.settle("one", usage));
  expect(ledger.reserve({ ...attempt("two"), maxOutputTokens: 6101 }).ok).toBe(false);
  expect(ledger.reserve({ ...attempt("two"), maxOutputTokens: 6100 }).ok).toBe(true);
});
it("관측 초과분을 그대로 저장하고 재시작 뒤에도 신규 발행을 차단한다", () => {
  value(ledger.reserve(request));
  value(ledger.issue("one"));
  const result = value(ledger.settle("one", { inputTokens: 1500, outputTokens: 5000 }));
  expect(result).toMatchObject({ state: "overrun", charged: 2650 });
  resume();
  expect(ledger.reserve({ ...attempt("other"), taskId: "other" }).ok).toBe(false);
});
it("캐시 수명별 사용량으로 예약 차액을 반환하고 세부 정보 누락 시 보수 정산한다", () => {
  for (const id of ["one", "two"]) {
    value(ledger.reserve({ ...attempt(id), cacheMode: "12h" }));
    value(ledger.issue(id));
    const entry = value(
      ledger.settle(
        id,
        usage,
        id === "one" ? { read: 100, write30m: 200, write12h: 200 } : undefined,
      ),
    );
    expect(entry.reserved).toBe(825);
    expect(entry.charged).toBe(id === "one" ? 126 : 825);
    expect(entry.usageUncertain).toBe(id === "two");
  }
});
it("누락·비정상 사용량, 연결 종료, 제한시간 초과, 발행 중 취소는 재시작 후 재시도하지 않는다", async () => {
  const never = () => new Promise<never>(() => {});
  for (const kind of ["missing", "malformed", "extra", "disconnect", "timeout", "cancel"]) {
    const controller = new AbortController();
    const respond = async () => {
      if (kind === "malformed") return { usage: { inputTokens: -1, outputTokens: 0 } };
      if (kind === "extra") return { usage: { ...usage, reasoningTokens: 10 } };
      if (kind === "disconnect") throw new Error();
      if (kind === "cancel") {
        controller.abort();
        return never();
      }
      if (kind === "timeout") return never();
      return {};
    };
    if (kind === "timeout")
      vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => {
        const c = new AbortController();
        queueMicrotask(() => c.abort());
        return c.signal;
      });
    const result = await runOfflineCall(
      ledger,
      { ...attempt(kind), taskId: kind },
      { kind: "simulation", respond },
      controller.signal,
    );
    expect(result.ok).toBe(false);
    resume();
    expect(value(ledger.snapshot()).entries.at(-1)).toMatchObject({
      charged: 630,
      usageUncertain: true,
    });
    expect(ledger.reserve({ ...attempt(kind + "-retry"), taskId: kind }).ok).toBe(false);
  }
});
it("발행 전 저장 실패 시 모의 호출은 없고 정산 실패 후 미정산분은 최대액을 소비한다", async () => {
  const respond = vi.fn(async () => ({ usage }));
  vi.spyOn(fs, "fdatasyncSync").mockImplementationOnce(() => {
    throw new Error();
  });
  expect((await runOfflineCall(ledger, request, { kind: "simulation", respond }, signal)).ok).toBe(
    false,
  );
  expect(respond).not.toHaveBeenCalled();
  resume();
  value(ledger.reserve(request));
  vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
    throw new Error();
  });
  expect((await runOfflineCall(ledger, request, { kind: "simulation", respond }, signal)).ok).toBe(
    false,
  );
  expect(respond).not.toHaveBeenCalled();
  resume();
  expect(value(ledger.snapshot()).entries[0]?.usageUncertain).toBe(true);
  const other = { ...attempt("next"), taskId: "next" };
  value(ledger.reserve(other));
  value(ledger.issue("next"));
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
    throw new Error();
  });
  expect(ledger.settle("next", usage).ok).toBe(false);
  resume();
  expect(value(ledger.snapshot()).entries.at(-1)?.charged).toBe(630);
});
it("손상·누락·심볼릭 링크·권한 변경·비지원 마운트에서 초기화와 발행을 거절한다", () => {
  ledger.close();
  const original = fs.readFileSync(file, "utf8");
  for (const raw of [
    "",
    "{}",
    original.slice(0, -1),
    original.replace('"entries":[]', '"entries":[{}]'),
  ]) {
    fs.writeFileSync(file, raw);
    expect(openBudgetLedger(dir, "resume").ok).toBe(false);
    expect(openBudgetLedger(dir, "create").ok).toBe(false);
  }
  fs.writeFileSync(file, original);
  fs.chmodSync(dir, 0o755);
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(file, 0o644);
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
  fs.chmodSync(file, 0o600);
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation((p, opts) =>
    p === "/proc/self/mountinfo"
      ? String(read(p, "utf8")).replace(/ - \S+ /g, " - 9p ")
      : read(p, opts),
  );
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
  vi.restoreAllMocks();
  fs.renameSync(file, file + ".old");
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
  fs.symlinkSync(file + ".old", file);
  expect(openBudgetLedger(dir, "resume").ok).toBe(false);
});
it("실제 자식 프로세스 강제 종료 직후 예약 및 발행 상태를 보수 복원한다", () => {
  ledger.close();
  for (const stage of ["reserved", "issued"]) {
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
 import {openBudgetLedger} from "@voxelmind/llm-provider";
 const opened=openBudgetLedger(${JSON.stringify(dir)},"resume",{clock:()=>${ledgerEpoch}});
 if(!opened.ok)process.exit(1);
 const ledger=opened.value;
 if(!ledger.reserve(${JSON.stringify({ ...attempt(stage), taskId: stage })}).ok)process.exit(2);
 if("${stage}"==="issued"&&!ledger.issue("${stage}").ok)process.exit(3);
 process.kill(process.pid,"SIGKILL");`,
    ]);
    expect(
      child.signal,
      "자식 종료 코드 " + child.status + " (1 원장 열기, 2 예약 또는 발행, 3 발행)",
    ).toBe("SIGKILL");
    resume();
    expect(value(ledger.snapshot()).entries.at(-1)).toMatchObject({
      state: "uncertain",
      issueRecordedAt: stage === "reserved" ? null : expect.any(Number),
      charged: 630,
    });
    expect(ledger.reserve({ ...attempt(stage + "-retry"), taskId: stage }).ok).toBe(false);
    ledger.close();
  }
});

it("UTC 일·월 경계 정산은 예약일에 반영하며 시계 역행과 이전 기간 발행을 차단한다", () => {
  // 기본 시계로 연 뒤 설치한 Date.now spy도 반영해야 한다.
  time = undefined;
  resume();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-30T23:59:59Z"));
  value(ledger.reserve(request));
  value(ledger.issue("one"));
  clock.mockReturnValue(Date.parse("2030-01-31T00:00:00Z"));
  expect(value(ledger.spending("task"))).toEqual({
    task: 630,
    day: 0,
    month: 630,
    evaluation: 630,
  });
  value(ledger.settle("one", usage));
  expect(value(ledger.spending("task"))).toEqual({
    task: 100,
    day: 0,
    month: 100,
    evaluation: 100,
  });
  value(ledger.reserve({ ...attempt("two"), evaluation: false }));
  value(ledger.issue("two"));
  value(ledger.reserve({ ...attempt("stale"), taskId: "stale" }));
  clock.mockReturnValue(Date.parse("2030-02-01T00:00:00Z"));
  expect(ledger.issue("stale").ok).toBe(false);
  value(ledger.release("stale"));
  value(ledger.settle("two", usage));
  resume();
  expect(value(ledger.spending("task"))).toEqual({ task: 200, day: 0, month: 0, evaluation: 100 });
  clock.mockReturnValue(Date.parse("2030-01-31T23:59:59Z"));
  expect(ledger.reserve({ ...attempt("other"), taskId: "other" }).ok).toBe(false);
});

it("2·10·50개 동시 요청이 일간 잔액 하나를 경쟁하면 한 건만 발행 가능하다", async () => {
  const large = { ...request, serialized: "x", maxOutputTokens: 7999 };
  const candidate = (n: number) => ({ ...large, requestId: String(n), taskId: String(n) });
  for (let i = 0; i < 124; i++) value(ledger.reserve(candidate(i)));
  expect(value(ledger.spending("task")).day).toBe(496000);
  for (const count of [2, 10, 50]) {
    const attempts = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        await Promise.resolve();
        const r = candidate(count * 100 + i);
        return ledger.reserve(r).ok ? r.requestId : null;
      }),
    );
    const winners = attempts.filter((id) => id !== null);
    expect(winners).toHaveLength(1);
    expect(value(ledger.spending("task"))).toMatchObject({
      day: 500000,
      month: 500000,
      evaluation: 500000,
    });
    value(ledger.release(String(winners[0])));
  }
  resume();
  expect(value(ledger.spending("task"))).toMatchObject({
    day: 496000,
    month: 496000,
    evaluation: 496000,
  });
}, 20000);

it("정산 교체 직전과 직후 강제 종료에서 각각 보수 정산과 완료 정산을 복원한다", () => {
  for (const phase of ["before", "after"]) {
    const r = { ...attempt(phase), taskId: phase };
    ledger.close();
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
 import fs from "node:fs";
 import {openBudgetLedger} from "@voxelmind/llm-provider";
 const opened=openBudgetLedger(${JSON.stringify(dir)},"resume",{clock:()=>${ledgerEpoch}});
 if(!opened.ok)process.exit(1);
 const ledger=opened.value;
 if(!ledger.reserve(${JSON.stringify(r)}).ok||!ledger.issue("${phase}").ok)process.exit(2);
 const rename=fs.renameSync;
 fs.renameSync=(src,dst)=>{
 if("${phase}"==="after")rename(src,dst);
 process.kill(process.pid,"SIGKILL");
 };
 ledger.settle("${phase}",${JSON.stringify(usage)});`,
    ]);
    expect(
      child.signal,
      "자식 종료 코드 " + child.status + " (1 원장 열기, 2 예약 또는 발행, 3 발행)",
    ).toBe("SIGKILL");
    resume();
    expect(value(ledger.snapshot()).entries.at(-1)?.charged).toBe(phase === "before" ? 630 : 100);
  }
});

it("캐시 정보 없이 보고된 초과 사용량도 기록하고 차단한다", () => {
  value(ledger.reserve({ ...request, cacheMode: "30m" }));
  value(ledger.issue("one"));
  const observed = { inputTokens: 2000, outputTokens: 3000 };
  const settled = value(ledger.settle("one", observed));
  expect(settled).toMatchObject({
    usageUncertain: true,
    state: "overrun",
    charged: 2000,
    outcome: { usage: observed },
  });
  resume();
  expect(ledger.reserve({ ...attempt("next"), taskId: "next" }).ok).toBe(false);
});

it("공급자 상한 미확인 상태에서 실호출 유형은 유효한 예산이 있어도 거절한다", async () => {
  const respond = vi.fn(async () => ({ usage }));
  const source = { kind: "provider", respond };
  // @ts-expect-error 런타임에서 타입 경계를 우회하는 경우도 검사한다.
  const result = await runOfflineCall(ledger, request, source, signal);
  expect(result.ok).toBe(false);
  expect(respond).not.toHaveBeenCalled();
  expect(value(ledger.snapshot()).entries).toHaveLength(0);
});

it("주입 UTC 시계는 시스템 시각과 격리되고 역행·재시작에도 예약일과 누적액을 유지한다", () => {
  if (!time) throw new Error();
  const end = Date.parse("2026-12-31T23:59:59.999Z");
  time.set(end);
  value(ledger.reserve(request));
  value(ledger.issue("one"));
  value(ledger.reserve({ ...attempt("old"), taskId: "old" }));
  time.set(end + 1);
  expect(ledger.issue("old").ok).toBe(false);
  value(ledger.release("old"));
  value(ledger.settle("one", usage));
  expect(value(ledger.spending("task"))).toEqual({ task: 100, day: 0, month: 0, evaluation: 100 });
  time.set(end);
  resume();
  expect(value(ledger.snapshot()).highWater).toBe(end + 1);
  expect(ledger.summary().ok).toBe(false);
  expect(ledger.reserve(attempt("rollback"))).toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
  time.set(end + 1);
  expect(value(ledger.summary())).toMatchObject({
    evaluationRemainingMicroUsd: 999900,
    dayRemainingMicroUsd: 500000,
    monthRemainingMicroUsd: 5000000,
  });
  value(ledger.reserve(attempt("current")));
  time.set(end);
  expect(ledger.issue("current").ok).toBe(false);
  expect(value(ledger.snapshot()).highWater).toBe(end + 1);
});
it("명시적 시계가 유효하지 않을 때 생성·복원·거래를 차단하고 저장값을 보존한다", () => {
  if (!time) throw new Error();
  const original = fs.readFileSync(file);
  ledger.close();
  for (const clock of [
    ...[
      NaN,
      Infinity,
      -Infinity,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      8640000000000001,
      Date.UTC(10000, 0, 1),
    ].map((n) => () => n),
    () => {
      throw new Error("private-clock");
    },
  ]) {
    const options = { clock };
    expect(openBudgetLedger(join(root, "invalid"), "create", options).ok).toBe(false);
    const result = openBudgetLedger(dir, "resume", options);
    expect(result).toMatchObject({ ok: false, error: { code: "JOURNAL_ERROR" } });
    expect(JSON.stringify(result)).not.toContain("private-clock");
  }
  resume();
  time.set(NaN);
  expect(ledger.summary().ok).toBe(false);
  expect(ledger.reserve(request).ok).toBe(false);
  expect(fs.readFileSync(file)).toEqual(original);
  time.set(ledgerEpoch);
  resume();
  value(ledger.reserve(request));
});
it("예약 후 주입 시계 예외가 발생하면 발행을 막고 재시작 시 불명으로 보수 정산한다", () => {
  ledger.close();
  let broken = false;
  const clock = () => {
    if (broken) throw new Error("clock");
    return ledgerEpoch;
  };
  ledger = value(openBudgetLedger(dir, "resume", { clock }));
  value(ledger.reserve(request));
  broken = true;
  expect(ledger.issue("one").ok).toBe(false);
  resume();
  expect(value(ledger.summary())).toMatchObject({
    issuedCalls: 0,
    uncertainCount: 1,
    uncertainMicroUsd: 630,
  });
  expect(ledger.reserve(attempt("again")).ok).toBe(false);
});

it("자식의 원장 시각이 역행하면 강제 종료 지점 전에 예약이 차단된다", () => {
  ledger.close();
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
 import {openBudgetLedger} from "@voxelmind/llm-provider";
 const result=openBudgetLedger(${JSON.stringify(dir)},"resume",{clock:()=>${ledgerEpoch - 1}});
 if(!result.ok) process.exit(1);
 const reservation=result.value.reserve(${JSON.stringify(request)});
 if(!reservation.ok&&reservation.error.code==="LIMIT_EXCEEDED")process.exit(2);
 process.exit(3);`,
  ]);
  expect(child.status).toBe(2);
  resume();
  expect(value(ledger.snapshot())).toMatchObject({ highWater: ledgerEpoch, entries: [] });
});
