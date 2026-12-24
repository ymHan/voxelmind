import { randomUUID } from "node:crypto";
import {
  isNonNegativeSafeInteger as natural,
  isPositiveSafeInteger as positive,
} from "@voxelmind/shared";
import { openStorage, digest } from "../../ledger-storage.js";
import type { Snapshot } from "../../ledger.js";
import { costLimits } from "../../cost.js";
import { kinds, type Kind, type Grant } from "./safety.js";

// 시험에서만 서비스 수명 밖의 신뢰된 최신본 보관자를 조립한다. 파일 옆에 기준을 저장하지 않는다.
export interface Checkpoint {
  matches: (hash: string | undefined) => boolean;
  advance: (expected: string | undefined, next: string) => boolean;
}
export type Target = {
  run: string;
  group: string;
  scopeHash: string;
  attempt: string;
  task: string;
};
type Row = {
  id: string;
  kind: Kind;
  run: string;
  group: string;
  scopeHash: string | null;
  attempt: string | null;
  task: string | null;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  amount: number | null;
};
type FileData = {
  version: 1;
  owner: string;
  highWater: number;
  records: Row[];
  budget: { data: Snapshot; checksum: string };
};
const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
function valid(r: Row, highWater: number) {
  return (
    Object.keys(r).length === 11 &&
    kinds.includes(r.kind) &&
    typeof r.id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(r.id) &&
    hash(r.run) &&
    hash(r.group) &&
    natural(r.issuedAt) &&
    r.issuedAt <= highWater &&
    positive(r.expiresAt) &&
    r.expiresAt > r.issuedAt &&
    (r.revokedAt === null ||
      (natural(r.revokedAt) && r.revokedAt >= r.issuedAt && r.revokedAt <= highWater)) &&
    (r.kind === "budget"
      ? positive(r.amount) && r.amount <= costLimits.evaluation
      : r.amount === null) &&
    (r.kind === "execute"
      ? hash(r.attempt) && hash(r.scopeHash) && hash(r.task)
      : r.attempt === null && r.scopeHash === null && r.task === null)
  );
}
function key(r: Row) {
  return JSON.stringify([r.kind, r.kind === "budget" ? r.run : (r.attempt ?? r.group)]);
}
function grant(r: Row, scopeHash: string, principal: string): Grant {
  return {
    kind: r.kind,
    principal,
    id: r.id,
    scopeHash,
    issuedAt: r.issuedAt,
    expiresAt: r.expiresAt,
    revokedAt: r.revokedAt,
    ...(r.amount === null ? {} : { amount: r.amount }),
  };
}
// 범위 해시와 네 원본 식별자를 비용 거래에 다시 연결한다. 이후의 철회는 과거 발행을 지우지 않는다.
function verify(file: FileData, principal: string) {
  const { records, highWater, budget } = file;
  if (
    file.version !== 1 ||
    Object.keys(file).length !== 5 ||
    file.owner !== digest(principal) ||
    !Array.isArray(records) ||
    !natural(highWater) ||
    highWater < budget.data.highWater ||
    digest(JSON.stringify(budget.data)) !== budget.checksum
  )
    throw new Error();
  const ids = new Set<string>(),
    keys = new Set<string>();
  const groups = new Map<string, Map<Kind, Row>>(),
    executions = new Map<string, Row>();
  for (const r of records) {
    if (!valid(r, highWater) || ids.has(r.id) || keys.has(key(r))) throw new Error();
    ids.add(r.id);
    keys.add(key(r));
    if (r.attempt) executions.set(r.attempt, r);
    else {
      const grants = groups.get(r.group) ?? new Map<Kind, Row>();
      grants.set(r.kind, r);
      groups.set(r.group, grants);
    }
  }
  for (const e of budget.data.entries) {
    const x = e.experiment;
    if (!x) throw new Error();
    const execute = executions.get(x.attempt);
    if (!execute?.scopeHash || execute.task !== e.task || execute.run !== x.run) throw new Error();
    const scopeHash = execute.scopeHash;
    const grants = kinds.map((kind) => {
      const r = kind === "execute" ? execute : groups.get(execute.group)?.get(kind);
      if (
        !r ||
        r.run !== x.run ||
        r.issuedAt > x.createdAt ||
        r.expiresAt < x.expiresAt ||
        (kind === "budget" && r.amount !== x.budget) ||
        (r.revokedAt !== null && r.revokedAt < (e.issueRecordedAt ?? x.createdAt))
      )
        throw new Error();
      return { ...grant(r, scopeHash, principal), revokedAt: null };
    });
    if (x.binding !== digest(JSON.stringify([scopeHash, grants]))) throw new Error();
  }
}

export function approvalStorage(
  directory: string,
  create: boolean,
  principal: string,
  clock: () => number,
  checkpoint: Checkpoint,
) {
  const store = openStorage(directory, create, "offline-evaluation.json");
  let previous: string | undefined;
  let data: FileData | undefined;
  function current() {
    if (!data || !previous || !checkpoint.matches(digest(previous)) || store.read() !== previous)
      throw new Error();
    return data;
  }
  function save(budget: FileData["budget"], records: Row[], now: number) {
    const next: FileData = {
      version: 1,
      owner: digest(principal),
      highWater: Math.max(data?.highWater ?? 0, budget.data.highWater, now),
      records,
      budget,
    };
    verify(next, principal);
    const raw = JSON.stringify(next);
    try {
      // 기준 갱신 후 원자 교체 전에 중단되면 불일치 자체가 차단 근거다.
      if (!checkpoint.advance(previous === undefined ? undefined : digest(previous), digest(raw)))
        throw new Error();
      store.save(raw, previous);
      previous = raw;
      data = next;
    } catch {
      store.close();
      throw new Error();
    }
  }
  try {
    if (create) {
      if (!checkpoint.matches(undefined)) throw new Error();
    } else {
      previous = store.read();
      if (!checkpoint.matches(digest(previous))) throw new Error();
      const saved = JSON.parse(previous) as FileData;
      verify(saved, principal);
      if (JSON.stringify(saved) !== previous || clock() < saved.highWater) throw new Error();
      data = saved;
    }
  } catch {
    store.close();
    throw new Error();
  }
  const ledgerStore = {
    close: store.close,
    read: () => JSON.stringify(current().budget),
    save: (raw: string, last: string | undefined) => {
      if (last === undefined ? data !== undefined : JSON.stringify(current().budget) !== last)
        throw new Error();
      const budget = JSON.parse(raw) as FileData["budget"];
      save(budget, data?.records ?? [], budget.data.highWater);
    },
  };
  function read() {
    const file = current(),
      now = clock();
    if (!natural(now) || now < file.highWater) throw new Error();
    // 한번 관측한 만료가 시계 역행으로 다시 활성화되지 않도록 고수위를 보존한다.
    if (file.records.some((r) => r.expiresAt > file.highWater && r.expiresAt <= now)) {
      save(file.budget, file.records, now);
    }
    return { file, now };
  }
  function lookup(t: Target, kind: Kind) {
    const { file, now } = read();
    const r = file.records.find(
      (row) =>
        row.kind === kind &&
        row.group === t.group &&
        row.run === t.run &&
        (kind !== "execute" ||
          (row.scopeHash === t.scopeHash && row.attempt === t.attempt && row.task === t.task)),
    );
    if (!r || r.revokedAt !== null || now >= r.expiresAt) return;
    return grant(r, t.scopeHash, principal);
  }
  function insert(t: Target, kind: Kind, expiresAt: number, amount: number | null) {
    const { file, now } = read();
    const row: Row = {
      id: randomUUID(),
      kind,
      run: t.run,
      group: t.group,
      scopeHash: kind === "execute" ? t.scopeHash : null,
      attempt: kind === "execute" ? t.attempt : null,
      task: kind === "execute" ? t.task : null,
      issuedAt: now,
      expiresAt,
      revokedAt: null,
      amount,
    };
    if (!valid(row, now) || file.records.some((r) => key(r) === key(row))) return;
    save(file.budget, [...file.records, row], now);
    return row.id;
  }
  function revoke(id: string) {
    const { file, now } = read();
    const row = file.records.find((r) => r.id === id);
    if (!row || row.revokedAt !== null) return false;
    save(
      file.budget,
      file.records.map((r) => (r === row ? { ...r, revokedAt: now } : r)),
      now,
    );
    return true;
  }
  function audit() {
    const { file, now } = read();
    return file.records.map((r) => {
      const entries = r.attempt
        ? file.budget.data.entries.filter((e) => e.experiment?.attempt === r.attempt)
        : [];
      const last = entries.at(-1);
      return {
        id: r.id,
        kind: r.kind,
        issuedAt: r.issuedAt,
        expiresAt: r.expiresAt,
        revokedAt: r.revokedAt,
        status: r.revokedAt !== null ? "revoked" : now >= r.expiresAt ? "expired" : "active",
        use: !last
          ? "unused"
          : last.usageUncertain
            ? "uncertain"
            : last.experiment?.kind === "generate" && last.state === "settled"
              ? "completed"
              : "consumed",
        amount: r.amount,
      };
    });
  }
  function consumed(t: Target) {
    return read().file.budget.data.entries.some((e) => e.experiment?.attempt === t.attempt);
  }
  return { ledgerStore, lookup, insert, revoke, audit, consumed };
}
