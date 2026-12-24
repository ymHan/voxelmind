import {
  beginConsent,
  checkSelection,
  costLimits,
  costMicroUsd,
  inspectConsent,
  registeredModel,
  revokeConsent,
  transmissionScope,
} from "@voxelmind/llm-provider";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import type { CliIo } from "../cli-runner.js";
import { providerDirectory } from "./profile.js";
import { modelLimits, usd } from "./status.js";

export async function consentCommand(
  action: string,
  io: CliIo,
  json: boolean,
): Promise<Result<void>> {
  const resolved = providerDirectory(io.env);
  if (!resolved.ok) return resolved;
  const directory = resolved.value;
  const { provider, model } = registeredModel;
  if (action === "revoke") {
    const result = revokeConsent(directory);
    if (!result.ok) return result;
    io.stdout(
      json
        ? JSON.stringify({ ok: true, revoked: true })
        : "외부 전송 동의를 철회했습니다. 기존 정산과 감사 기록은 유지됩니다.",
    );
    return ok(undefined);
  }
  const selected = checkSelection(directory);
  if (!selected.ok) return selected;
  if (action === "grant") {
    const pending = beginConsent(directory);
    if (!pending.ok) return pending;
    const example = costMicroUsd({ inputTokens: 1000, outputTokens: 1000 });
    if (!example.ok) return example;
    const notice = [
      "OpenAI / " + model + "에 건축 설계를 요청하기 위한 외부 전송 동의",
      "전송 항목 " + transmissionScope.join(", "),
      "원격 토큰 계수도 외부 전송입니다. 현재 실제 요청과 원격 계수는 차단됩니다.",
      `캐시 없이 입력·출력 각 1,000토큰 예상 ${usd(example.value)} (실제 비용은 사용량에 따라 다릅니다).`,
      `상한 1회 ${usd(costLimits.request)} · 작업 ${usd(costLimits.task)} · UTC 일간 ${usd(costLimits.day)} · 월간 ${usd(costLimits.month)} · 평가 누적 ${usd(costLimits.evaluation)}`,
      `작업당 ${modelLimits.maxTokens}토큰, 최대 ${modelLimits.maxModelCalls}회 (재시도 ${modelLimits.maxRetries}회 포함)`,
      "철회 명령은 llm consent revoke입니다. 건축·복구는 저장한 계획에 별도 승인이 필요합니다.",
    ].join("\n");
    if (json) io.stderr(notice);
    else io.stdout(notice);
    const rejected = errFrom("FORBIDDEN", "대화형 명시적 동의가 없어 거부했습니다.");
    if (!io.isInteractiveStdin || io.isInteractiveOutput?.(json) === false) return rejected;
    try {
      const answer = await io.promptLine(
        "외부 전송에 동의하면 '동의'를 입력하세요 [기본 거부] ",
        json,
      );
      if (answer?.trim() !== "동의") return rejected;
    } catch {
      return rejected;
    }
    const stored = pending.value();
    if (!stored.ok) return stored;
  }
  const consent = inspectConsent(directory);
  if (!consent.ok) return consent;
  const { valid, exists, acceptedAt } = consent.value;
  const status = {
    provider,
    model,
    ...consent.value,
    requiresConsent: !valid,
    transmissionScope,
    externalRequests: false,
  };
  io.stdout(
    json
      ? JSON.stringify({ ok: true, consent: status })
      : [
          "OpenAI / " + model + " · 외부 전송 차단 (실증 전)",
          "동의 " +
            (valid ? "유효" : exists ? "무효 · 재동의 필요" : "없음 · 동의 필요") +
            " · 확인 시각 " +
            (acceptedAt ?? "없음"),
          "전송 항목 " + transmissionScope.join(", "),
        ].join("\n"),
  );
  return ok(undefined);
}
