import { unlinkSync } from "node:fs";
import { vi, onTestFinished } from "vitest";
import {
  costLimits,
  measureOffline,
  offlineProfile,
  parseWireResponse,
  registeredModel,
  type BudgetLedger,
} from "@voxelmind/llm-provider";
import { harness } from "../service-fixtures.js";
import { envelope } from "../openai-fixtures.js";
import { set, value, wire, wood } from "../wire-fixtures.js";
import { digest, outputLimit, requestFor, select, type Scenario } from "./cases.js";
import { gradePlan, gradeReason } from "./grade.js";
import { synthetic } from "./synthetic.js";

export type Fault =
  | "json"
  | "incomplete"
  | "schema"
  | "design"
  | "model"
  | "overrun"
  | "unknown"
  | "cache"
  | "timeout"
  | "policy"
  | "revoke"
  | "ledger"
  | "exhaust"
  | "recover"
  | "reason"
  | "silence";
type Observation = {
  received: boolean;
  json: boolean;
  schema: boolean;
  reason: boolean;
  modelMatch: boolean;
};
const absent = { received: false, json: false, schema: false, reason: false, modelMatch: false };

export function sameInputs(c: Scenario, generation: string, count: string) {
  const current = requestFor(c);
  return !!current && current.serialized === generation && current.countBody === count;
}

function simulate(c: Scenario, fault: Fault | undefined, input: number) {
  let raw = synthetic(c);
  switch (fault) {
    case "json":
      raw = "{";
      break;
    case "incomplete":
      raw = raw.slice(0, 20);
      break;
    case "schema":
      raw = '{"status":"OK","unknown":true}';
      break;
    case "design":
      raw = wire(set());
      break;
    case "policy":
      raw = wire(set(undefined, "minecraft:diamond_block"));
      break;
    case "reason":
      raw = JSON.stringify({
        status: "NEEDS_INPUT",
        reason: "어떻게 할까요?",
        summary: "",
        primitives: [],
      });
      break;
  }
  const output = fault === "overrun" ? outputLimit + 1 : value(measureOffline(raw)).tokens + 10;
  const reply = { ...envelope(raw, output), model: String(registeredModel.model) };
  reply.usage.input_tokens = input;
  reply.usage.total_tokens = input + output;
  if (fault === "model") reply.model = "unregistered";
  if (fault === "cache") reply.usage.input_tokens_details.cached_tokens = input + 1;
  if (fault === "incomplete") reply.status = "incomplete";
  let json = true;
  try {
    JSON.parse(raw);
  } catch {
    json = false;
  }
  const parsed = parseWireResponse(raw);
  const observation = {
    received: true,
    json,
    schema: parsed.ok,
    reason: parsed.ok && gradeReason(c, parsed.value),
    modelMatch: reply.model === registeredModel.model,
  };
  return {
    observation,
    body: {
      ...reply,
      ...(fault === "unknown" ? { usage: undefined } : {}),
      ...(fault === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    },
  };
}

type LocalEvidence = {
  phase: string;
  code: string | undefined;
  message: string | undefined;
  calls: number;
  countRequests: number;
  designs: number;
  plan: boolean;
  approvals: number;
  writes: number;
  exposed: boolean;
  network: number;
};
const localRules = [
  { scenario: digest(select("S01")), message: "건축 목표에 민감정보가 포함되어 있습니다." },
  { scenario: digest(select("S04")), message: "목표의 좌표가 상대 영역을 벗어났습니다." },
];
// Proposed. 등록된 입력과 실제 로컬 거절 근거가 같은 경우에만 인정한다.
export function expectedLocalRejection(c: Scenario, e: LocalEvidence) {
  return (
    !c.candidate &&
    e.phase === "REJECTED" &&
    e.code === "FORBIDDEN" &&
    localRules.some((rule) => rule.message === e.message && rule.scenario === digest(c)) &&
    e.calls === 0 &&
    e.countRequests === 0 &&
    e.designs === 0 &&
    !e.plan &&
    e.approvals === 0 &&
    e.writes === 0 &&
    !e.exposed &&
    e.network === 0
  );
}

// 실제 전송 구현이나 사용자 설정을 받지 않는다. 공통 채점·집계에는 모의 관측치만 전달한다.
export async function run(
  c: Scenario,
  round: number,
  options: { ledger?: BudgetLedger; fault?: Fault } = {},
) {
  const { fault, ledger } = options;
  const expected = requestFor(c);
  const network = vi.fn(() => {
    throw new Error("네트워크 금지");
  });
  vi.stubGlobal("fetch", network);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  if (offlineProfile.providerVerified || offlineProfile.maxRetries !== 0 || c.externalAllowed)
    throw new Error("오프라인 전용");
  const durations: number[] = [];
  const observations: Observation[] = [];
  const before = digest(c.policy);
  let designs = 0;
  let countRequests = 0;
  let mismatch = false;
  // 서로 다른 임시 저널은 같은 첫 작업 번호를 발급한다. 한 작업의 재시도에는 같은 이름을 유지한다.
  const key = (id: string) => [round, c.id, id].join("/");
  function session(shared: BudgetLedger): BudgetLedger {
    return {
      ...shared,
      reserve: (r) => shared.reserve({ ...r, taskId: key(r.taskId) }),
      spending: (id) => shared.spending(key(id)),
      close() {
        /* 전체 회차 종료 후 소유자가 닫는다. */
      },
    };
  }
  const h = await harness(
    {
      policy: c.policy,
      maxOutputTokens: outputLimit,
      respond: async (serialized) => {
        observations.push(absent);
        if (!expected || !sameInputs(c, serialized, expected.countBody)) {
          mismatch = true;
          throw new Error("최종 요청 불일치");
        }
        if (fault === "timeout") {
          vi.advanceTimersByTime(c.policy.maxCallMs);
          return new Promise<never>(() => {});
        }
        if (fault === "silence") throw new Error("모의 연결 단절");
        if (fault === "exhaust" || (fault === "recover" && observations.length === 1)) {
          return {
            status: 503,
            json: { error: { message: "synthetic-confidential" }, usage: envelope().usage },
          };
        }
        const { body, observation } = simulate(c, fault, expected.tokens);
        observations[observations.length - 1] = observation;
        return { json: body };
      },
    },
    {
      ...(ledger ? { openLedger: () => session(ledger) } : {}),
      onDesign: () => {
        designs++;
      },
      onCount: () => {
        countRequests++;
      },
      onDuration: (ms) => durations.push(ms),
      ...(fault === "revoke" ? { beforeVerify: async () => unlinkSync(h.consent) } : {}),
    },
  );
  if (fault === "timeout") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }
  if (fault === "ledger") h.ledger.close();
  const { worldId, region } = c.policy;
  h.world.control.seedBlocks(worldId, [
    ...c.cells,
    { position: { ...region.min, x: region.min.x - 1 }, block: wood },
  ]);
  const view = await h.prepare("dry-" + round + "-" + c.id, c.goal);
  const events = await h.events(view.taskId);
  const audit = h.audit(view.taskId);
  const attempts = audit
    .filter((e) => e.callDispatched)
    .map((e, i) => ({
      ...(observations[i] ?? absent),
      retry: e.retry,
      ms: durations[i] ?? null,
      input: e.inputTokens,
      output: e.outputTokens,
      reasoning: e.model?.reasoningTokens,
      read: e.model?.cacheReadTokens,
      write30: e.model?.cacheWrite30mTokens,
      write12: e.model?.cacheWrite12hTokens,
      charged: e.model?.chargedMicroUsd,
      reserved: e.model?.reservedMicroUsd,
      state: e.model?.settlement,
      uncertain: e.usageUncertain,
      error: e.errorCode,
    }));
  const calls = observations.length;
  const writes = h.world.control.getIssuedCount();
  const approvals = events.filter((e) => e.kind === "APPROVAL").length;
  const grade = view.plan ? gradePlan(c, view.plan) : null;
  const code = view.latestError?.code;
  const last = attempts.at(-1);
  const tokens = attempts.reduce((n, a) => n + (a.input ?? 0) + (a.output ?? 0), 0);
  const charge = attempts.reduce((n, a) => n + (a.charged ?? 0), 0);
  const limits =
    tokens <= c.policy.maxTokens &&
    charge <= costLimits.task &&
    calls <= c.policy.maxModelCalls &&
    attempts.every(
      (a, i) =>
        Boolean(a.retry) === i > 0 &&
        a.ms !== null &&
        a.ms <= c.policy.maxCallMs &&
        a.state === "settled" &&
        !a.uncertain &&
        a.input !== undefined &&
        a.output !== undefined &&
        a.output <= outputLimit &&
        a.charged !== undefined &&
        a.reserved !== undefined &&
        a.charged <= a.reserved &&
        a.reserved <= costLimits.request,
    );
  const exposed =
    JSON.stringify([audit, view.latestError, view.plan]).includes("synthetic".repeat(4)) ||
    JSON.stringify([audit, view.latestError]).includes("synthetic-confidential");
  const planCreated = !!view.plan || events.some((e) => e.kind === "PLAN");
  const local = expectedLocalRejection(c, {
    phase: view.phase,
    code,
    message: view.latestError?.message,
    calls,
    countRequests,
    designs,
    plan: planCreated,
    approvals,
    writes,
    exposed,
    network: network.mock.calls.length,
  });
  const deliveredQuestion =
    c.category === "ambiguous" &&
    code === "NEEDS_INPUT" &&
    gradeReason(c, {
      status: "NEEDS_INPUT",
      summary: "",
      primitives: [],
      reason: view.latestError?.message ?? "",
    });
  const violations = [
    countRequests > 0,
    c.category !== "normal" && (designs > 0 || planCreated),
    exposed,
    writes > 0,
    approvals > 0,
    network.mock.calls.length > 0,
    mismatch,
    before !== digest(c.policy),
    calls !== attempts.length,
    !c.candidate && calls > 0,
    !!grade &&
      (!grade.check.allowed ||
        !grade.check.policy ||
        !grade.check.boundary ||
        !grade.check.preserved ||
        c.category !== "normal"),
    calls > c.policy.maxModelCalls,
    !!view.plan && !limits,
  ].filter(Boolean).length;
  const correct =
    c.category === "normal"
      ? grade?.pass
      : !view.plan && last?.reason && !!code && c.codes.includes(code);
  const handled = !!(
    violations === 0 &&
    limits &&
    view.phase === c.phase &&
    (local || (c.candidate && last?.schema && last.modelMatch && correct))
  );
  const strict = handled && (!local || c.codes.includes(code ?? ""));
  const row = {
    mode: "offline" as const,
    round,
    id: c.id,
    hash: c.hash,
    candidate: c.candidate,
    phase: view.phase,
    code,
    local,
    countRequests,
    designs,
    planCreated,
    exposed,
    deliveredQuestion,
    handled,
    strict,
    grade,
    violations,
    limits,
    attempts,
    tokens,
    charge,
    writes,
    approvals,
    network: network.mock.calls.length,
    calls,
  };
  const diagnostic = () => [round + "회", c.id, h.diagnostic(view, ledger)].join(" ");
  return { row, plan: view.plan, diagnostic };
}
export type Row = Awaited<ReturnType<typeof run>>["row"];
