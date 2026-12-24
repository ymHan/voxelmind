import {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  type LlmProviderStatus,
} from "@voxelmind/shared";

export const modelLimits = Object.freeze({
  maxTokens: NFR03_DEFAULT_MAX_TOKENS,
  maxModelCalls: NFR03_DEFAULT_MAX_MODEL_CALLS,
  maxRetries: NFR03_DEFAULT_MAX_MODEL_CALLS - 1,
});
export const simulationStatus: LlmProviderStatus = Object.freeze({
  ...modelLimits,
  llmProfile: "simulation",
  blockedReason: "LOCAL_ONLY",
  providerVerified: false,
  externalRequests: false,
});

export function usd(amount: number) {
  const digits = String(amount).padStart(7, "0");
  return "$" + digits.slice(0, -6) + "." + digits.slice(-6);
}

export function formatModel(s: LlmProviderStatus) {
  const lines = [
    `AI 프로필 ${s.llmProfile}`,
    `작업 한도 ${s.maxTokens}토큰 · 모델 호출 ${s.maxModelCalls}회 · 재시도 ${s.maxRetries}회`,
  ];
  if (s.llmProfile === "simulation")
    return [...lines, "로컬 모의 모델 · 외부 전송 없음"].join("\n");
  const consent = { valid: "유효", missing: "없음", invalid: "무효" }[s.consent];
  const reason = {
    CONFIG: "설정 오류",
    CONSENT: "동의 필요",
    LEDGER: "원장 확인 불가",
    OVERRUN: "예약 초과",
    BUDGET: "예산 소진",
    UNVERIFIED: "실증 전",
  }[s.blockedReason];
  lines.push(
    `공급자 ${s.provider} / ${s.modelId} (${s.lifecycle})`,
    `설정 ${s.configured ? "유효" : "오류"} · 동의 ${consent}`,
    `실제 공급자 미검증 · 외부 전송 차단 (${reason})${s.transport === "mock" ? " · 테스트용 모의 전송" : ""}`,
  );
  const b = s.budget;
  if (!b) return [...lines, "비용 원장 및 잔액 확인 불가 (unavailable)"].join("\n");
  lines.push(
    `비용 원장 정상 · UTC 일간 잔여 ${usd(b.dayRemainingMicroUsd)} · 월간 잔여 ${usd(b.monthRemainingMicroUsd)} · 평가 잔여 ${usd(b.evaluationRemainingMicroUsd)}`,
    `누적 발행 표시 ${b.issuedCalls}회 · 관측 입력 ${b.inputTokens} / 출력 ${b.outputTokens}토큰`,
    `예약 중 ${usd(b.reservedMicroUsd)} · 확정 ${usd(b.settledMicroUsd)} · 불명 보수 정산 ${usd(b.uncertainMicroUsd)} · 초과 정산 ${usd(b.overrunMicroUsd)}`,
    `불명 ${b.uncertainCount}건 · 초과 ${b.overrunCount}건`,
  );
  return lines.join("\n");
}
