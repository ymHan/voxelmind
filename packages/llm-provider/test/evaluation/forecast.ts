import {
  costLimits,
  costMicroUsd,
  reservationCost,
  registeredModel,
  offlineProfile,
} from "@voxelmind/llm-provider";
import { TaskModelBudgetTracker } from "@voxelmind/shared";
import { value } from "../wire-fixtures.js";
import { dataset, requestFor, digest, outputLimit, manifestHash, version } from "./cases.js";
import { sum } from "./metrics.js";
import type { Row } from "./run.js";

export function forecast(rows: Row[]) {
  const items = dataset.flatMap((c) => {
    const req = requestFor(c);
    if (!req) return [];
    const attempt = rows.find((r) => r.id === c.id)?.attempts[0];
    if (
      !attempt?.output ||
      attempt.input !== req.tokens ||
      attempt.state !== "settled" ||
      attempt.uncertain
    )
      throw new Error("합성 사용량 누락");
    const inputTokens = req.tokens;
    const usage = { inputTokens, outputTokens: attempt.output };
    const reservation = { inputTokens: req.bytes, outputTokens: outputLimit };
    const tracker = new TaskModelBudgetTracker({
      maxCalls: c.policy.maxModelCalls,
      maxTokens: c.policy.maxTokens,
    });
    value(tracker.canReserveCall(reservation));
    value(tracker.recordDispatchedCall(usage));
    const retry = tracker.canReserveCall(reservation).ok;
    const reserved = value(reservationCost(reservation, "12h"));
    if (attempt.reserved !== reserved) throw new Error("원장 예약 불일치");
    return [
      {
        id: c.id,
        inputTokens,
        outputTokens: attempt.output,
        bytes: req.bytes,
        retry,
        reserved,
        requestHash: digest(req.body),
        countHash: digest(JSON.parse(req.countBody)),
        off: value(costMicroUsd(usage)),
        read: value(costMicroUsd(usage, { read: inputTokens, write30m: 0, write12h: 0 })),
        write30: value(reservationCost(usage, "30m")),
        write12: value(reservationCost(usage, "12h")),
      },
    ];
  });
  const request = dataset.map(requestFor).find((r) => r !== null);
  if (!request) throw new Error("전송 후보 없음");
  const total = (retry: boolean) => {
    const all = items.flatMap((i) => (retry && i.retry ? [i, i] : [i]));
    const add = (
      key:
        | "off"
        | "read"
        | "write30"
        | "write12"
        | "reserved"
        | "inputTokens"
        | "outputTokens"
        | "bytes",
    ) => sum(all.map((i) => i[key]));
    return {
      calls: all.length,
      input: add("inputTokens"),
      output: add("outputTokens"),
      bytes: add("bytes"),
      off: add("off"),
      read: add("read"),
      write30: add("write30"),
      write12: add("write12"),
      reserved: add("reserved"),
    };
  };
  // 준비 실증에는 재시도를 제안하지 않는다. 비용과 호출량 모두 본평가에 더한다.
  function scenario(subset: typeof items, repeats: number) {
    const ids = new Set(subset.map((i) => i.id));
    const add = (key: "inputTokens" | "outputTokens" | "reserved" | "off") =>
      sum(subset.map((i) => i[key])) * repeats;
    return {
      calls: subset.length * repeats,
      input: add("inputTokens"),
      output: add("outputTokens"),
      estimated: add("off"),
      reserved: add("reserved"),
      mockSettled: sum(rows.filter((r) => ids.has(r.id)).map((r) => r.charge)) * repeats,
      includingCount: null,
    };
  }
  const pilots = ["EVAL-N01", "EVAL-N02", "EVAL-N03"];
  const minimal = scenario(
    items.filter((i) => i.id === pilots[0]),
    1,
  );
  const representative = scenario(
    items.filter((i) => pilots.includes(i.id)),
    1,
  );
  const evaluation = scenario(items, 3);
  const withPilots = [minimal, representative, evaluation];
  return {
    contracts: { legacy: "m4-10a", proposed: "m4-10b1", adopted: false },
    planning: {
      minimal,
      representative,
      evaluation,
      estimated: sum(withPilots.map((s) => s.estimated)),
      reservedWithRetry: minimal.reserved + representative.reserved + 3 * total(true).reserved,
      callsWithRetry: minimal.calls + representative.calls + 3 * total(true).calls,
      proposedHold: 60000,
      approvedBudget: null,
      countUpperBound: null,
      totalUpperBound: null,
    },
    version,
    manifestHash,
    profile: offlineProfile,
    pricing: registeredModel.pricingTableVersion,
    outputLimit,
    effort: null,
    temperature: null,
    instructionsHash: digest(request.body.instructions),
    schemaHash: digest(request.body.text.format.schema),
    countCost: null,
    items,
    first: total(false),
    withRetry: total(true),
    limits: costLimits,
  };
}
