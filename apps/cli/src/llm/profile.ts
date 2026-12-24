import fs from "node:fs";
import path from "node:path";
import {
  checkConsent,
  checkSelection,
  createOfflineOpenAIProvider,
  inspectConsent,
  loadProviderConfig,
  offlineProfile,
  openBudgetLedger,
  registeredModel,
  type OpenAISimulation,
  type ServiceEnvironment,
} from "@voxelmind/llm-provider";
import { errFrom, ok, type Result, type BudgetSummary } from "@voxelmind/shared";
import type { ServiceModel } from "../service/bootstrap.js";
import { modelLimits } from "./status.js";

export function providerDirectory(
  env: Readonly<Record<string, string | undefined>>,
): Result<string> {
  const root = env.XDG_CONFIG_HOME || (env.HOME && env.HOME + "/.config");
  if (!root || !path.isAbsolute(root) || path.resolve(root) !== root)
    return errFrom("FORBIDDEN", "정규화된 개인 설정 디렉터리 절대 경로가 필요합니다.");
  return ok(path.join(root, "voxelmind"));
}

export function checkOpenAI(directory: string) {
  const selection = checkSelection(directory);
  if (!selection.ok) return selection;
  return checkConsent(directory);
}
export function validateOpenAI(directory: string, env: ServiceEnvironment) {
  const consent = checkOpenAI(directory);
  if (!consent.ok) return consent;
  return loadProviderConfig(directory, env);
}

function reason(configured: boolean, consent: string, budget: BudgetSummary | null) {
  if (!configured) return "CONFIG";
  if (consent !== "valid") return "CONSENT";
  if (!budget) return "LEDGER";
  if (budget.overrunCount) return "OVERRUN";
  if (
    !budget.dayRemainingMicroUsd ||
    !budget.monthRemainingMicroUsd ||
    !budget.evaluationRemainingMicroUsd
  )
    return "BUDGET";
  return "UNVERIFIED";
}

// 모의 전송은 격리된 테스트 조립부에서만 전달한다. 제품 진입점에는 전송 구현이 없다.
export function openServiceModel(
  directory: string,
  env: ServiceEnvironment,
  respond?: OpenAISimulation["respond"],
  mockLedgerClock?: () => number,
): Result<ServiceModel> {
  const loaded = validateOpenAI(directory, env);
  if (!loaded.ok) return loaded;
  const config = loaded.value;
  const location = path.join(directory, "budget");
  function open() {
    try {
      return openBudgetLedger(
        location,
        fs.lstatSync(location, { throwIfNoEntry: false }) ? "resume" : "create",
        respond && mockLedgerClock ? { clock: mockLedgerClock } : {},
      );
    } catch {
      return errFrom("JOURNAL_ERROR", "비용 원장을 열 수 없습니다.");
    }
  }
  const result = open();
  const ledger = result.ok ? result.value : undefined;
  const port =
    ledger && respond
      ? createOfflineOpenAIProvider({ ledger, config, respond, maxOutputTokens: 1000 })
      : undefined;
  return ok({
    port,
    close: () => ledger?.close(),
    authorize(goal) {
      const current = loadProviderConfig(directory, env);
      if (!current.ok) return current;
      const checked = config.authorize({ operation: "generate", goal });
      if (!checked.ok) return checked;
      if (!ledger?.summary().ok) return errFrom("JOURNAL_ERROR", "비용 원장을 확인할 수 없습니다.");
      if (!port)
        return errFrom("FORBIDDEN", "OpenAI 실증 전입니다. 외부 전송과 원격 계수는 차단됩니다.");
      return ok(undefined);
    },
    status() {
      const configured = loadProviderConfig(directory, env).ok;
      const grant = inspectConsent(directory);
      const consent = !grant.ok
        ? "invalid"
        : !grant.value.exists
          ? "missing"
          : configured && grant.value.valid
            ? "valid"
            : "invalid";
      const summary = ledger?.summary();
      const budget = summary?.ok ? summary.value : null;
      const blockedReason = reason(configured, consent, budget);
      return {
        ...modelLimits,
        llmProfile: "openai",
        provider: config.provider,
        modelId: config.model,
        configured,
        consent,
        lifecycle: registeredModel.lifecycleStatus,
        providerVerified: offlineProfile.providerVerified,
        externalRequests: false,
        blockedReason,
        transport: port ? "mock" : "disabled",
        budget,
      };
    },
  });
}
