import { openBudgetLedger, type BudgetLedger } from "@voxelmind/llm-provider";

// 원장의 UTC 회계에만 사용한다. 서비스 취소·제한 시간과 단조 시계는 그대로 둔다.
export const ledgerEpoch = Date.parse("2026-12-23T12:00:00Z");
export function ledgerClock(initial = ledgerEpoch) {
  let now = initial;
  return {
    clock: () => now,
    set: (value: number) => {
      now = value;
    },
  };
}
const clocks = new WeakMap<BudgetLedger, () => number>();
export function openTestLedger(path: string, mode: "create" | "resume", time = ledgerClock()) {
  const opened = openBudgetLedger(path, mode, time);
  if (opened.ok) clocks.set(opened.value, time.clock);
  return opened;
}

// 원문·식별자·경로가 없는 실패 진단. 최근 예약 한 건만 표시한다.
export function ledgerDiagnostic(ledger: BudgetLedger) {
  const result = ledger.snapshot();
  if (!result.ok) return { ledgerError: result.error.code };
  const { entries, highWater } = result.value;
  const last = entries.at(-1);
  const now = clocks.get(ledger)?.();
  return {
    deltaMs: now === undefined ? null : now - highWater,
    entries: entries.length,
    last: last?.state ?? "none",
    issued: last !== undefined && last.issueRecordedAt !== null,
    reserved: last?.reserved,
    charged: last?.charged,
  };
}
