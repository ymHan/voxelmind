import { randomUUID } from "node:crypto";
import {
  ok,
  errFrom,
  isPositiveSafeInteger as positive,
  type Result,
  type LlmGenerateDesignResult,
} from "@voxelmind/shared";
import { transmissionScopeHash } from "../../consent.js";
import { digest } from "../../ledger-storage.js";
import { openInternalLedger } from "../../ledger.js";
import { notSent } from "./adapter.js";
import { attribution, conditions, inspectScope, kinds, type Kind } from "./safety.js";
import { runCounted, type CountedSimulation } from "./counted.js";
import { approvalStorage, type Checkpoint, type Target } from "./approval-storage.js";

const denied = () => errFrom("FORBIDDEN", "승인 범위 또는 사용 상태를 확인할 수 없습니다.");
const failed = () => errFrom("JOURNAL_ERROR", "승인 기록을 확인할 수 없습니다.");
const action = {
  transfer: "외부 전송 동의",
  count: "별도 계수 동의",
  budget: "평가 예산 승인",
  execute: "개별 시도 승인",
};
export type TrustedSimulation = Omit<CountedSimulation, "lookup" | "ledger"> & {
  principal: () => string;
  // 신뢰된 로컬 확인 UI만 이 함수를 제공한다. 요청/IPC로 확인 문구를 받지 않는다.
  confirm: (notice: string) => Promise<string | undefined>;
  checkpoint: Checkpoint;
};

function parse(raw: unknown) {
  if (!raw || typeof raw !== "object" || Object.getPrototypeOf(raw) !== Object.prototype) return;
  const value = (key: string) => Object.getOwnPropertyDescriptor(raw, key)?.value as unknown;
  const kind = kinds.find((k) => k === value("kind")),
    expiresAt = value("expiresAt");
  if (
    !kind ||
    !positive(expiresAt) ||
    expiresAt >= Date.UTC(10000, 0, 1) ||
    Reflect.ownKeys(raw).length !== (kind === "budget" ? 3 : 2)
  )
    return;
  const amount = kind === "budget" ? value("amount") : null;
  if (kind === "budget" && !positive(amount)) return;
  return { kind, expiresAt, amount: amount as number | null };
}

// 비공개 모의 서비스다. 테스트에서 새로 만든 개인 디렉터리와 외부 기준 보관자만 연결한다.
export function openApprovalAuthority(
  path: string,
  mode: "create" | "resume",
  trusted: TrustedSimulation,
) {
  const service = Object.freeze({ ...trusted });
  const owner = service.principal();
  if (!owner.trim()) return denied();
  let storage: ReturnType<typeof approvalStorage>;
  try {
    storage = approvalStorage(path, mode === "create", owner, service.now, service.checkpoint);
  } catch {
    return failed();
  }
  const opened = openInternalLedger(path, mode, { clock: service.now }, () => storage.ledgerStore);
  if (!opened.ok) {
    storage.ledgerStore.close();
    return opened;
  }
  const ledger = opened.value;
  const authenticated = () => service.principal() === owner;
  function scope() {
    if (!authenticated()) return;
    const result = inspectScope(service, "count", service.now());
    if (!result.ok) return;
    const { context, scopeHash, consentVersion, now } = result.value;
    const { scope: s, terms: t } = context;
    if (
      [
        owner,
        s.project,
        s.run,
        s.dataset,
        s.caseId,
        s.task,
        s.request,
        s.attempt,
        s.policyVersion,
      ].some((v) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v))
    )
      return;
    if (s.principal !== owner || Object.values(conditions(t, now)).some((v) => v !== "ready"))
      return;
    const { run, taskId, attempt } = attribution(s);
    const group = digest(
      JSON.stringify({
        run,
        version: "evaluation-v1",
        purpose: "evaluation",
        dataset: s.dataset,
        manifest: s.manifest,
        retries: s.retries,
        transmissionScopeHash,
        instructions: "design_wire_v1",
        schemaHash: result.value.pair.schemaHash,
        consentVersion,
        terms: t,
        policyVersion: s.policyVersion,
      }),
    );
    const target: Target = { run, group, scopeHash, attempt, task: digest(taskId) };
    return { target, s, t, now, consentVersion };
  }
  async function issue(raw: unknown): Promise<Result<string>> {
    try {
      const request = parse(raw),
        before = scope();
      if (!request || !before || !ledger.summary().ok) return denied();
      const { kind, expiresAt, amount } = request;
      const { s, t, now, consentVersion } = before;
      if (expiresAt <= now || (kind === "budget" && amount !== t.budget)) return denied();
      const answer = action[kind] + " " + randomUUID();
      const notice = [
        "합성 시험 전용 · " + action[kind] + " · 인증 주체 " + owner,
        "제공자 " + t.provider + " / " + t.model + " · 목적 건축 설계 평가",
        "전송 항목은 설계 지시문, 한국어 목표, 상대 영역 크기와 압축 블록, 허용 블록, 출력 JSON Schema입니다.",
        "이 시험은 메모리에서만 처리합니다. 보존 조건 " +
          t.retention +
          " · 실제 API는 기본 학습 제외, 일반 악용 방지 로그 최대 30일(예외 가능), 캐시 별도 보존, 계수 보존 미확인입니다. 실제 전송 시 비용이 발생할 수 있습니다.",
        "계수 상한 " +
          t.countCap +
          " μUSD · " +
          t.accounting +
          " · 평가 예산 " +
          t.budget +
          " μUSD · M4 11 보류 " +
          t.hold +
          " μUSD",
        "프로젝트 " + s.project + " · 실행 " + s.run + " · " + s.dataset + " / " + s.manifest,
        "동의 버전 " +
          consentVersion +
          " · 가격 " +
          t.priceVersion +
          " · 정책 " +
          s.policyVersion +
          " · 허용 재시도 " +
          s.retries,
        kind === "execute"
          ? "사례 " +
            s.caseId +
            " · 회차 " +
            s.round +
            " · 작업 " +
            s.task +
            " · 요청 " +
            s.request +
            " · 시도 " +
            s.attempt +
            " / " +
            s.ordinal +
            " · 한 번만 사용"
          : "해당 평가 실행의 동일한 범위에서만 유효합니다.",
        "만료 " +
          new Date(expiresAt).toISOString() +
          " · 철회하면 새 발행은 중단됩니다. 이미 전송한 자료와 비용은 회수되지 않습니다.",
        "기본 거부 · 확인하려면 다음 문구를 입력하세요",
        answer,
      ].join("\n");
      if ((await service.confirm(notice)) !== answer) return denied();
      const after = scope();
      if (
        !after ||
        after.now < now ||
        after.now >= expiresAt ||
        after.target.scopeHash !== before.target.scopeHash ||
        !ledger.summary().ok
      )
        return denied();
      const id = storage.insert(after.target, kind, expiresAt, amount);
      return id ? ok(id) : denied();
    } catch {
      return failed();
    }
  }
  function revoke(id: string) {
    try {
      return authenticated() && typeof id === "string" && storage.revoke(id) ? ok(true) : denied();
    } catch {
      return failed();
    }
  }
  function audit() {
    try {
      return authenticated() ? ok(storage.audit()) : denied();
    } catch {
      return failed();
    }
  }
  async function run(): Promise<LlmGenerateDesignResult> {
    try {
      const selected = scope();
      if (!selected || storage.consumed(selected.target)) return notSent(denied());
      const lookup = (kind: Kind) =>
        authenticated() ? storage.lookup(selected.target, kind) : undefined;
      return await runCounted({ ...service, ledger, lookup });
    } catch {
      return notSent(failed());
    }
  }
  return ok(
    Object.freeze({
      issue,
      revoke,
      audit,
      run,
      summary: () => (authenticated() ? ledger.summary() : denied()),
      close: ledger.close,
    }),
  );
}
