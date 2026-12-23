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
  type TokenUsage,
  type ModelBudgetLimits,
} from "@voxelmind/shared";
import {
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

export type OfflineRequest = Readonly<{
  taskId: string;
  requestId: string;
  serialized: string;
  maxOutputTokens: number;
  evaluation: boolean;
  cacheMode: CacheMode;
  limits: ModelBudgetLimits;
}>;
type Outcome = { usage: TokenUsage; cache: CacheUsage | null };
type State = "reserved" | "issued" | "released" | "settled" | "uncertain" | "overrun";
type Entry = {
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
type Snapshot = { schemaVersion: 1; highWater: number; entries: Entry[] };
const persistentError = () =>
  errFrom("JOURNAL_ERROR", "비용 원장 검증 또는 저장 실패로 호출을 차단했습니다.");
const conflict = () => errFrom("INVALID_INPUT", "요청 내용 또는 원장 상태가 일치하지 않습니다.");
const blocked = () =>
  errFrom("LIMIT_EXCEEDED", "예산 또는 미확인 사용량으로 추가 호출이 차단되었습니다.");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pending = (e: Entry) => e.state === "reserved" || e.state === "issued";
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

function priceOutcome(e: Entry, raw: unknown, details?: CacheUsage): Entry {
  const usage = validateTokenUsage(raw);
  const cache = details
    ? { read: details.read, write30m: details.write30m, write12h: details.write12h }
    : undefined;
  if (usage.ok && (cache || e.cacheMode === "off")) {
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
  return { ...e, state: "uncertain", charged: e.reserved, outcome: null, usageUncertain: true };
}

function encode(data: Snapshot) {
  return JSON.stringify({ data, checksum: digest(JSON.stringify(data)) });
}

function decode(raw: string) {
  const { data } = JSON.parse(raw) as { data: Snapshot };
  if (
    data.schemaVersion !== 1 ||
    !natural(data.highWater) ||
    !Number.isFinite(new Date(data.highWater).valueOf()) ||
    !Array.isArray(data.entries) ||
    encode(data) !== raw
  )
    throw new Error();
  const ids = new Set<string>();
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
      !positive(e.reservation.inputTokens) ||
      !positive(e.reservation.outputTokens) ||
      e.reservation.inputTokens + e.reservation.outputTokens > NFR03_DEFAULT_MAX_TOKENS
    )
      throw new Error();
    ids.add(e.id);
    const cost = reservationCost(e.reservation, e.cacheMode, e.rates);
    if (!cost.ok || cost.value !== e.reserved) throw new Error();
    if (pending(e) || e.state === "released") {
      if (e.charged !== 0 || e.outcome !== null || e.usageUncertain !== false) throw new Error();
    } else if (!same(priceOutcome(e, e.outcome?.usage, e.outcome?.cache ?? undefined), e))
      throw new Error();
  }
  return data;
}

function makeEntry(r: OfflineRequest, day: string): Result<Entry> {
  if (
    !r ||
    ![r.taskId, r.requestId].every((x) => typeof x === "string" && x.trim() && x.isWellFormed()) ||
    !positive(r.maxOutputTokens) ||
    typeof r.evaluation !== "boolean" ||
    !positive(r.limits?.maxCalls) ||
    !positive(r.limits.maxTokens)
  )
    return conflict();
  const measurement = measureOffline(r.serialized);
  if (!measurement.ok || !measurement.value.bytes) return conflict();
  const reservation = { inputTokens: measurement.value.bytes, outputTokens: r.maxOutputTokens };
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
    reserved: price.value,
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
  for (const e of history) if (!tracker.recordDispatchedCall(e.outcome?.usage).ok) return blocked();
  return tracker.canReserveCall(next.reservation);
}

export type BudgetLedger = {
  reserve: (request: OfflineRequest) => Result<Readonly<Entry>>;
  issue: (requestId: string) => Result<true>;
  release: (requestId: string) => Result<true>;
  settle: (requestId: string, usage: unknown, cache?: CacheUsage) => Result<Readonly<Entry>>;
  spending: (taskId: string) => Result<Spent>;
  snapshot: () => Result<Readonly<Snapshot>>;
  close: () => void;
};

// 단일 소유자 안에서 상태 확인부터 디렉터리 동기화까지 await 없이 직렬화한다.
export function openBudgetLedger(
  directory: string,
  mode: "create" | "resume",
): Result<BudgetLedger> {
  let storage: ReturnType<typeof openStorage> | undefined;
  try {
    const store = openStorage(directory, mode === "create");
    storage = store;
    let previous = mode === "create" ? undefined : store.read();
    let data: Snapshot =
      previous === undefined
        ? { schemaVersion: 1, highWater: Date.now(), entries: [] }
        : decode(previous);
    function commit(entries: Entry[], now: number) {
      const next: Snapshot = {
        schemaVersion: 1,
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
        Date.now(),
      );
    }
    let busy = false;
    function transaction<T>(fn: (now: number) => Result<T>): Result<T> {
      if (busy) return errFrom("BUSY", "원장 변경 중입니다.");
      busy = true;
      try {
        if (store.read() !== previous) throw new Error();
        return fn(Date.now());
      } catch {
        store.close();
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
        if (
          state === "issued" &&
          (now < data.highWater ||
            dayOf(now) !== e.day ||
            data.entries.some((row) => row.state === "overrun") ||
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
      snapshot: () => transaction(() => ok(structuredClone(data))),
      reserve: (r) =>
        transaction((now) => {
          if (now < data.highWater || data.entries.some((e) => e.state === "overrun"))
            return blocked();
          const life = checkLifecycle(registeredModel);
          if (!life.ok) return life;
          const entry = makeEntry(r, dayOf(now));
          if (!entry.ok) return entry;
          const e = entry.value;
          const existing = data.entries.find((row) => row.id === e.id);
          if (existing) return same(existing, e) ? ok(structuredClone(existing)) : conflict();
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
          if (entry.state !== "issued" && !same(next, entry)) return conflict();
          if (entry.state === "issued") replace(next, now);
          return ok(structuredClone(next));
        }),
    });
  } catch {
    storage?.close();
    return persistentError();
  }
}
