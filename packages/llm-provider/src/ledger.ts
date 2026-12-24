import {
  errFrom,
  ok,
  isPositiveSafeInteger as positive,
  isNonNegativeSafeInteger as natural,
  validateTokenUsage,
  TaskModelBudgetTracker,
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  type Result,
  type BudgetSummary,
  type TokenUsage,
  type ModelBudgetLimits,
} from "@voxelmind/shared";
import {
  costLimits,
  checkCostLimits,
  costMicroUsd,
  reservationCost,
  type Spent,
  type CacheUsage,
  type CacheMode,
} from "./cost.js";
import { digest, openStorage } from "./ledger-storage.js";
import { registeredModel, checkLifecycle, type Rates } from "./registry.js";
import { measureOffline } from "./tokenizer.js";

// 합성 평가에서만 검증하는 별도 과금 정책이다. 생성 호출·토큰에는 계수를 더하지 않는다.
export type Experiment = Readonly<{
  kind: "count" | "generate";
  accounting: "separate-fee-v1";
  run: string;
  attempt: string;
  binding: string;
  countHash: string;
  generationHash: string;
  ordinal: number;
  budget: number;
  hold: number;
  countCap: number;
  maxInput: number;
  createdAt: number;
  expiresAt: number;
}>;
type CountOutcome = { fee: number | null; inputTokens: number | null };

// 패키지 내부에서만 사용하는 키다. 일반 JSON 옵션이 계수 예약 방식을 선택할 수 없다.
export const experimentKey = Symbol("counted");
export type OfflineRequest = Readonly<{
  taskId: string;
  requestId: string;
  serialized: string;
  maxOutputTokens: number;
  evaluation: boolean;
  cacheMode: CacheMode;
  limits: ModelBudgetLimits;
  [experimentKey]?: Experiment;
}>;
type Outcome = { usage: TokenUsage; cache: CacheUsage | null };
type State = "reserved" | "issued" | "released" | "settled" | "uncertain" | "overrun";
type Entry = {
  experiment?: Experiment;
  count?: CountOutcome;
  task: string;
  id: string;
  inputHash: string;
  day: string;
  evaluation: boolean;
  cacheMode: CacheMode;
  limits: ModelBudgetLimits;
  reservation: TokenUsage;
  pricingTableVersion: string;
  rates: Rates;
  reserved: number;
  state: State;
  issueRecordedAt: number | null;
  outcome: Outcome | null;
  charged: number;
  usageUncertain: boolean;
};
export type Snapshot = { schemaVersion: 1 | 2; highWater: number; entries: Entry[] };
const persistentError = () =>
  errFrom("JOURNAL_ERROR", "비용 원장 검증 또는 저장 실패로 호출을 차단했습니다.");
const conflict = () => errFrom("INVALID_INPUT", "요청 내용 또는 원장 상태가 일치하지 않습니다.");
const blocked = () =>
  errFrom("LIMIT_EXCEEDED", "예산 또는 미확인 사용량으로 추가 호출이 차단되었습니다.");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pending = (e: Entry) => e.state === "reserved" || e.state === "issued";
// 일·월 키는 네 자리 연도의 ISO UTC 문자열을 전제로 한다.
const validClock = (now: number) => natural(now) && now < Date.UTC(10000, 0, 1);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function totals(entries: Entry[], day: string, task: string) {
  const spent: Spent = { task: 0, day: 0, month: 0, evaluation: 0 };
  for (const e of entries) {
    const amount = pending(e) ? e.reserved : e.charged;
    if (e.task === task) spent.task += amount;
    if (e.day === day) spent.day += amount;
    if (e.day.slice(0, 7) === day.slice(0, 7)) spent.month += amount;
    if (e.evaluation) spent.evaluation += amount;
  }
  return spent;
}

function validExperiment(x: Experiment) {
  return (
    Object.keys(x).length === 14 &&
    (x.kind === "count" || x.kind === "generate") &&
    x.accounting === "separate-fee-v1" &&
    [x.run, x.attempt, x.binding, x.countHash, x.generationHash].every(
      (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
    ) &&
    positive(x.ordinal) &&
    x.ordinal <= 2 &&
    positive(x.budget) &&
    x.budget <= costLimits.evaluation &&
    natural(x.hold) &&
    x.hold <= costLimits.evaluation &&
    positive(x.countCap) &&
    x.countCap <= costLimits.request &&
    positive(x.maxInput) &&
    x.maxInput <= NFR03_DEFAULT_MAX_TOKENS - 1000 &&
    validClock(x.createdAt) &&
    validClock(x.expiresAt) &&
    x.createdAt < x.expiresAt
  );
}

function countOutcome(e: Entry, raw: unknown): Entry {
  const data = raw as Partial<CountOutcome> | undefined;
  const fee = typeof data?.fee === "number" && natural(data.fee) ? data.fee : null;
  const inputTokens =
    typeof data?.inputTokens === "number" && positive(data.inputTokens) ? data.inputTokens : null;
  const overrun =
    (fee !== null && fee > e.reserved) ||
    (inputTokens !== null && inputTokens > (e.experiment?.maxInput ?? 0));
  const unknown = fee === null || inputTokens === null;
  return {
    ...e,
    count: { fee, inputTokens },
    state: overrun ? "overrun" : unknown ? "uncertain" : "settled",
    charged: unknown ? Math.max(fee ?? 0, e.reserved) : fee,
    usageUncertain: unknown,
    outcome: null,
  };
}

function priceOutcome(e: Entry, raw: unknown, details?: CacheUsage | null): Entry {
  if (e.experiment?.kind === "count") return countOutcome(e, raw);
  const usage = validateTokenUsage(raw);
  const cache = details
    ? { read: details.read, write30m: details.write30m, write12h: details.write12h }
    : undefined;
  // 저장된 null은 캐시 근거 불명이다. off에서 처음부터 생략한 내역만 0으로 계산한다.
  if (usage.ok && (cache || (details === undefined && e.cacheMode === "off"))) {
    const counted = cache ?? { read: 0, write30m: 0, write12h: 0 };
    const cost = costMicroUsd(usage.value, counted, e.rates);
    if (cost.ok) {
      const exceeded =
        cost.value > e.reserved ||
        usage.value.inputTokens > e.reservation.inputTokens ||
        usage.value.outputTokens > e.reservation.outputTokens;
      return {
        ...e,
        state: exceeded ? "overrun" : "settled",
        charged: cost.value,
        outcome: { usage: usage.value, cache: counted },
        usageUncertain: false,
      };
    }
  }
  // 캐시 내역이 불완전해도 관측 토큰의 초과 사실을 버리지 않는다.
  if (
    usage.ok &&
    (usage.value.inputTokens > e.reservation.inputTokens ||
      usage.value.outputTokens > e.reservation.outputTokens)
  ) {
    const upper = reservationCost(usage.value, "12h", e.rates);
    if (upper.ok)
      return {
        ...e,
        state: "overrun",
        charged: Math.max(e.reserved, upper.value),
        outcome: { usage: usage.value, cache: null },
        usageUncertain: true,
      };
  }
  return {
    ...e,
    state: "uncertain",
    charged: e.reserved,
    outcome: usage.ok ? { usage: usage.value, cache: null } : null,
    usageUncertain: true,
  };
}

function encode(data: Snapshot) {
  return JSON.stringify({ data, checksum: digest(JSON.stringify(data)) });
}

function decode(raw: string) {
  const { data } = JSON.parse(raw) as { data: Snapshot };
  if (
    (data.schemaVersion !== 1 && data.schemaVersion !== 2) ||
    !validClock(data.highWater) ||
    !Array.isArray(data.entries) ||
    encode(data) !== raw
  )
    throw new Error();
  const ids = new Set<string>();
  const counts = new Map<string, Entry>();
  const generations = new Set<string>();
  for (const e of data.entries) {
    if (
      ids.has(e.id) ||
      (e.issueRecordedAt !== null &&
        (!natural(e.issueRecordedAt) ||
          e.issueRecordedAt > data.highWater ||
          dayOf(e.issueRecordedAt) !== e.day)) ||
      (e.state !== "uncertain" &&
        (e.state === "reserved" || e.state === "released") !== (e.issueRecordedAt === null)) ||
      ![e.id, e.task, e.inputHash].every((v) => /^[0-9a-f]{64}$/.test(v)) ||
      !positive(e.limits.maxCalls) ||
      !positive(e.limits.maxTokens) ||
      typeof e.pricingTableVersion !== "string" ||
      !e.pricingTableVersion ||
      !e.rates ||
      typeof e.evaluation !== "boolean" ||
      e.day !== dayOf(Date.parse(e.day)) ||
      e.day > dayOf(data.highWater) ||
      (e.experiment !== undefined &&
        (data.schemaVersion !== 2 ||
          !validExperiment(e.experiment) ||
          !e.evaluation ||
          e.inputHash !==
            (e.experiment.kind === "count"
              ? e.experiment.countHash
              : e.experiment.generationHash))) ||
      (e.count !== undefined &&
        (e.experiment?.kind !== "count" || pending(e) || e.state === "released")) ||
      (e.experiment?.kind === "count"
        ? e.reservation.inputTokens !== 0 || e.reservation.outputTokens !== 0
        : !positive(e.reservation.inputTokens) || !positive(e.reservation.outputTokens)) ||
      e.reservation.inputTokens + e.reservation.outputTokens > NFR03_DEFAULT_MAX_TOKENS
    )
      throw new Error();
    ids.add(e.id);
    const x = e.experiment;
    if (x) {
      if (
        e.cacheMode !== "12h" ||
        x.createdAt > data.highWater ||
        (e.issueRecordedAt !== null &&
          (e.issueRecordedAt < x.createdAt || e.issueRecordedAt >= x.expiresAt))
      )
        throw new Error();
      if (x.kind === "count") {
        if (counts.has(x.attempt)) throw new Error();
        counts.set(x.attempt, e);
      } else {
        const receipt = counts.get(x.attempt);
        if (
          generations.has(x.attempt) ||
          !receipt ||
          !matches(receipt, x, e.task, e.limits) ||
          receipt.count?.inputTokens !== e.reservation.inputTokens ||
          e.reservation.outputTokens !== 1000 ||
          !same(receipt.rates, e.rates) ||
          receipt.pricingTableVersion !== e.pricingTableVersion
        )
          throw new Error();
        generations.add(x.attempt);
      }
    }
    const cost = reservationCost(e.reservation, e.cacheMode, e.rates);
    if (
      !cost.ok ||
      (e.experiment?.kind === "count" ? e.experiment.countCap : cost.value) !== e.reserved
    )
      throw new Error();
    if (pending(e) || e.state === "released") {
      if (e.charged !== 0 || e.outcome !== null || e.usageUncertain !== false) throw new Error();
    } else if (
      !same(
        priceOutcome(
          e,
          e.experiment?.kind === "count" ? e.count : e.outcome?.usage,
          e.outcome?.cache,
        ),
        e,
      )
    )
      throw new Error();
  }
  if (data.schemaVersion === 2 && counts.size === 0) throw new Error();
  return data;
}

function matches(receipt: Entry, experiment: Experiment, task: string, limits: ModelBudgetLimits) {
  return (
    receipt.task === task &&
    receipt.state === "settled" &&
    receipt.limits.maxCalls === limits.maxCalls &&
    receipt.limits.maxTokens === limits.maxTokens &&
    same(receipt.experiment, { ...experiment, kind: "count" })
  );
}
function makeEntry(r: OfflineRequest, day: string, entries: Entry[]): Result<Entry> {
  if (
    !r ||
    ![r.taskId, r.requestId].every((x) => typeof x === "string" && x.trim() && x.isWellFormed()) ||
    !positive(r.maxOutputTokens) ||
    typeof r.evaluation !== "boolean" ||
    !positive(r.limits?.maxCalls) ||
    !positive(r.limits.maxTokens)
  )
    return conflict();
  const experiment = r[experimentKey] === undefined ? undefined : structuredClone(r[experimentKey]);
  let reservation: TokenUsage;
  if (experiment) {
    if (
      !validExperiment(experiment) ||
      !r.evaluation ||
      r.maxOutputTokens !== 1000 ||
      r.cacheMode !== "12h" ||
      digest(r.serialized) !==
        (experiment.kind === "count" ? experiment.countHash : experiment.generationHash)
    )
      return conflict();
    if (experiment.kind === "count") reservation = { inputTokens: 0, outputTokens: 0 };
    else {
      const receipt = entries.find(
        (e) => e.experiment?.attempt === experiment.attempt && e.experiment.kind === "count",
      );
      if (
        !receipt?.count?.inputTokens ||
        !matches(receipt, experiment, digest(r.taskId), r.limits) ||
        receipt.pricingTableVersion !== registeredModel.pricingTableVersion
      )
        return blocked();
      reservation = { inputTokens: receipt.count.inputTokens, outputTokens: r.maxOutputTokens };
    }
  } else {
    if (r[experimentKey] !== undefined) return conflict();
    const measurement = measureOffline(r.serialized);
    if (!measurement.ok || !measurement.value.bytes) return conflict();
    reservation = { inputTokens: measurement.value.bytes, outputTokens: r.maxOutputTokens };
  }
  const rates = registeredModel.microUsdPerMillionTokens;
  const price = reservationCost(reservation, r.cacheMode, rates);
  if (!price.ok) return price;
  return ok({
    task: digest(r.taskId),
    id: digest(r.requestId),
    inputHash: digest(r.serialized),
    day,
    evaluation: r.evaluation,
    cacheMode: r.cacheMode,
    limits: { maxCalls: r.limits.maxCalls, maxTokens: r.limits.maxTokens },
    reservation,
    pricingTableVersion: registeredModel.pricingTableVersion,
    rates,
    ...(experiment ? { experiment } : {}),
    reserved: experiment?.kind === "count" ? experiment.countCap : price.value,
    state: "reserved",
    issueRecordedAt: null,
    outcome: null,
    charged: 0,
    usageUncertain: false,
  });
}

function checkTask(entries: Entry[], next: Entry) {
  let maxCalls = Math.min(next.limits.maxCalls, NFR03_DEFAULT_MAX_MODEL_CALLS);
  let maxTokens = Math.min(next.limits.maxTokens, NFR03_DEFAULT_MAX_TOKENS);
  const history = entries.filter((e) => e.task === next.task && e.state !== "released");
  for (const e of history) {
    if (e.usageUncertain || pending(e) || e.state === "overrun") return blocked();
    maxCalls = Math.min(e.limits.maxCalls, maxCalls);
    maxTokens = Math.min(e.limits.maxTokens, maxTokens);
  }
  const tracker = new TaskModelBudgetTracker({ maxCalls, maxTokens });
  for (const e of history)
    if (e.experiment?.kind !== "count" && !tracker.recordDispatchedCall(e.outcome?.usage).ok)
      return blocked();
  const x = next.experiment;
  if (x) {
    if (tracker.getSnapshot().callsUsed + 1 !== x.ordinal) return blocked();
    if (
      x.kind === "count" &&
      history.some((e) => e.experiment?.kind === "count" && e.experiment.ordinal === x.ordinal)
    )
      return blocked();
    if (x.kind === "count")
      return tracker.canReserveCall({ inputTokens: x.maxInput, outputTokens: 1000 });
  }
  return tracker.canReserveCall(next.reservation);
}

// 예약과 발행 모두 같은 동기 거래 안에서 미정산분까지 포함해 다시 검사한다.
function experimentBudget(entries: Entry[], entry: Entry, now: number) {
  const x = entry.experiment;
  if (!x && !entries.some((e) => e.experiment)) return true;
  const spent = totals(entries, entry.day, entry.task);
  let hold = x?.hold ?? 0;
  for (const prior of entries) hold = Math.max(hold, prior.experiment?.hold ?? 0);
  if (entry.evaluation && spent.evaluation + entry.reserved + hold > costLimits.evaluation)
    return false;
  if (!x) return true;
  if (
    now < x.createdAt ||
    now >= x.expiresAt ||
    entry.pricingTableVersion !== registeredModel.pricingTableVersion
  )
    return false;
  let runSpent = 0;
  for (const prior of entries) {
    const p = prior.experiment;
    if (!p) continue;
    if (p.attempt === x.attempt && p.kind === x.kind) return false;
    if (p.run === x.run) {
      if (p.budget !== x.budget || p.hold !== x.hold) return false;
      runSpent += pending(prior) ? prior.reserved : prior.charged;
    }
  }
  const amount = entry.reserved;
  return runSpent + amount <= x.budget && checkCostLimits(spent, amount, true).ok;
}

export type BudgetLedger = {
  reserve: (request: OfflineRequest) => Result<Readonly<Entry>>;
  issue: (requestId: string) => Result<true>;
  release: (requestId: string) => Result<true>;
  settle: (requestId: string, usage: unknown, cache?: CacheUsage) => Result<Readonly<Entry>>;
  spending: (taskId: string) => Result<Spent>;
  summary: () => Result<BudgetSummary>;
  snapshot: () => Result<Readonly<Snapshot>>;
  close: () => void;
};

type BudgetLedgerOptions = Readonly<{
  /**
   * 원장 벽시계(ms). 기본값은 Date.now다. 역행(now < highWater) 차단은 주입한 시계에도 그대로 적용된다.
   * 시험은 호스트 시각 보정과 무관한 결정론적 시계를 주입할 수 있다.
   */
  clock?: () => number;
}>;

// 단일 소유자 안에서 상태 확인부터 디렉터리 동기화까지 await 없이 직렬화한다.
export function openBudgetLedger(
  directory: string,
  mode: "create" | "resume",
  options: BudgetLedgerOptions = {},
): Result<BudgetLedger> {
  return openInternalLedger(directory, mode, options, openStorage);
}

// 시험 전용 승인 저장소는 같은 비용 원장을 단일 원자 저장에 포함한다.
export function openInternalLedger(
  directory: string,
  mode: "create" | "resume",
  options: BudgetLedgerOptions,
  storageFactory: (path: string, create: boolean) => ReturnType<typeof openStorage>,
): Result<BudgetLedger> {
  let storage: ReturnType<typeof openStorage> | undefined;
  try {
    const { clock = () => Date.now() } = options;
    function readClock() {
      const now = clock();
      if (!validClock(now)) throw new Error();
      return now;
    }
    const openedAt = readClock();
    const store = storageFactory(directory, mode === "create");
    storage = store;
    let previous = mode === "create" ? undefined : store.read();
    let data: Snapshot =
      previous === undefined
        ? { schemaVersion: 1, highWater: openedAt, entries: [] }
        : decode(previous);
    function commit(entries: Entry[], now: number) {
      const next: Snapshot = {
        schemaVersion: entries.some((e) => e.experiment) ? 2 : data.schemaVersion,
        highWater: Math.max(now, data.highWater),
        entries,
      };
      const raw = encode(next);
      store.save(raw, previous);
      previous = raw;
      data = next;
    }
    if (previous === undefined || data.entries.some(pending)) {
      commit(
        data.entries.map((e) => (pending(e) ? priceOutcome(e, undefined) : e)),
        openedAt,
      );
    }
    let busy = false;
    function transaction<T>(fn: (now: number) => Result<T>, readOnly = false): Result<T> {
      if (busy) return errFrom("BUSY", "원장 변경 중입니다.");
      busy = true;
      try {
        if (store.read() !== previous) throw new Error();
        return fn(readClock());
      } catch {
        // 조회 실패로 서비스의 잠금과 기존 정산 기회를 잃지 않는다. 쓰기 경로는 재검증한다.
        if (!readOnly) store.close();
        return persistentError();
      } finally {
        busy = false;
      }
    }
    function replace(entry: Entry, now: number) {
      commit(
        data.entries.map((e) => (e.id === entry.id ? entry : e)),
        now,
      );
    }
    function transition(id: string, state: "released" | "issued"): Result<true> {
      return transaction<true>((now) => {
        const hash = digest(id);
        const e = data.entries.find((row) => row.id === hash);
        if (!e || e.state !== "reserved") return conflict();
        const others = data.entries.filter((row) => row !== e);
        if (
          state === "issued" &&
          (now < data.highWater ||
            dayOf(now) !== e.day ||
            data.entries.some((row) => row.state === "overrun") ||
            !experimentBudget(others, e, now) ||
            (e.experiment !== undefined && !checkTask(others, e).ok) ||
            !checkLifecycle(registeredModel).ok)
        )
          return blocked();
        replace({ ...e, state, issueRecordedAt: state === "issued" ? now : null }, now);
        return ok(true);
      });
    }
    return ok<BudgetLedger>({
      close: store.close,
      spending: (taskId) =>
        transaction((now) => ok(totals(data.entries, dayOf(now), digest(taskId)))),
      summary: () =>
        transaction((now) => {
          if (now < data.highWater) return persistentError();
          const spent = totals(data.entries, dayOf(now), "");
          const summary = {
            dayRemainingMicroUsd: Math.max(0, costLimits.day - spent.day),
            monthRemainingMicroUsd: Math.max(0, costLimits.month - spent.month),
            evaluationRemainingMicroUsd: Math.max(0, costLimits.evaluation - spent.evaluation),
            reservedMicroUsd: 0,
            settledMicroUsd: 0,
            uncertainMicroUsd: 0,
            overrunMicroUsd: 0,
            issuedCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            uncertainCount: 0,
            overrunCount: 0,
          };
          for (const entry of data.entries) {
            if (pending(entry)) summary.reservedMicroUsd += entry.reserved;
            if (entry.state === "settled") summary.settledMicroUsd += entry.charged;
            if (entry.state === "uncertain") summary.uncertainMicroUsd += entry.charged;
            if (entry.state === "overrun") {
              summary.overrunCount++;
              summary.overrunMicroUsd += entry.charged;
            }
            if (entry.issueRecordedAt !== null && entry.experiment?.kind !== "count")
              summary.issuedCalls++;
            if (entry.usageUncertain) summary.uncertainCount++;
            summary.inputTokens += entry.outcome?.usage.inputTokens ?? 0;
            summary.outputTokens += entry.outcome?.usage.outputTokens ?? 0;
          }
          return Object.values(summary).every(natural) ? ok(summary) : persistentError();
        }, true),
      snapshot: () => transaction(() => ok(structuredClone(data))),
      reserve: (r) =>
        transaction((now) => {
          if (now < data.highWater || data.entries.some((e) => e.state === "overrun"))
            return blocked();
          const life = checkLifecycle(registeredModel);
          if (!life.ok) return life;
          const entry = makeEntry(r, dayOf(now), data.entries);
          if (!entry.ok) return entry;
          const e = entry.value;
          const existing = data.entries.find((row) => row.id === e.id);
          if (existing)
            return !e.experiment && same(existing, e) ? ok(structuredClone(existing)) : conflict();
          if (!experimentBudget(data.entries, e, now)) return blocked();
          const allowed = checkTask(data.entries, e);
          if (!allowed.ok) return allowed;
          const cost = checkCostLimits(
            totals(data.entries, e.day, e.task),
            e.reserved,
            e.evaluation,
          );
          if (!cost.ok) return cost;
          commit([...data.entries, e], now);
          return ok(structuredClone(e));
        }),
      issue: (id) => transition(id, "issued"),
      release: (id) => transition(id, "released"),
      settle: (id, usage, cache) =>
        transaction((now) => {
          const hash = digest(id);
          const entry = data.entries.find((e) => e.id === hash);
          if (!entry || entry.state === "released" || entry.state === "reserved") return conflict();
          const next = priceOutcome(entry, usage, cache);
          if (entry.state !== "issued" && (entry.experiment || !same(next, entry)))
            return conflict();
          if (entry.state === "issued") replace(next, now);
          return ok(structuredClone(next));
        }),
    });
  } catch {
    storage?.close();
    return persistentError();
  }
}
