import { randomUUID } from "node:crypto";
import {
  errFrom,
  ok,
  type LlmAttemptFactory,
  type LlmGenerateDesignInput,
  type LlmGenerateDesignResult,
  type ModelCallAudit,
  type Result,
} from "@voxelmind/shared";
import { experimentKey, type BudgetLedger, type Experiment } from "../../ledger.js";
import { registeredModel } from "../../registry.js";
import { createAdapter, notSent, type OpenAISimulation } from "./adapter.js";
import type { OpenAIDetailedResult } from "./response.js";

type Options = Pick<OpenAISimulation, "config" | "maxOutputTokens" | "respond"> & {
  ledger: BudgetLedger;
};

// 서비스가 원장 수명과 재시도를 소유한다. 이 팩터리는 단일 시도만 조립한다.
export function createOfflineOpenAIProvider(options: Options): LlmAttemptFactory {
  return internalProvider(options);
}
// 계수 증거 연결은 패키지 내부 조립부에서만 가능하다.
export function internalProvider(
  options: Options,
  counted?: { experiment: Experiment; recheck: (body: string) => Result<void> },
): LlmAttemptFactory {
  const { ledger, config, maxOutputTokens, respond } = options;
  return ({ taskId, policy, verifyDispatch }) => {
    const requestId = randomUUID();
    let audit: ModelCallAudit = {
      llmProfile: "offline",
      provider: registeredModel.provider,
      modelId: registeredModel.model,
    };
    let reserved = false;
    let issued = false;
    let started = false;
    const adapter = createAdapter(
      {
        config,
        policy,
        maxOutputTokens,
        respond,
        issue(serialized, output) {
          if (typeof respond !== "function")
            return errFrom("UNSUPPORTED", "모의 전송이 필요합니다.");
          if (counted) {
            const verified = counted.recheck(serialized);
            if (!verified.ok) return verified;
          }
          const entry = ledger.reserve({
            ...(counted ? { [experimentKey]: counted.experiment } : {}),
            taskId,
            requestId,
            serialized,
            maxOutputTokens: output,
            limits: { maxTokens: policy.maxTokens, maxCalls: policy.maxModelCalls },
            evaluation: true,
            cacheMode: "12h",
          });
          if (!entry.ok) return entry;
          reserved = true;
          audit = { ...audit, reservedMicroUsd: entry.value.reserved };
          return ok(undefined);
        },
      },
      {
        verify: verifyDispatch,
        ...(counted ? { recheck: counted.recheck } : {}),
        commit() {
          const result = ledger.issue(requestId);
          issued = result.ok;
          return result;
        },
      },
    );

    async function generateDesignDetailed(
      input: LlmGenerateDesignInput,
    ): Promise<LlmGenerateDesignResult> {
      if (started) return notSent(errFrom("INVALID_INPUT", "이미 사용한 설계 시도입니다."));
      started = true;
      let result: OpenAIDetailedResult;
      try {
        result = await adapter.generateDesignDetailed(input);
      } catch {
        result = {
          ...errFrom("PROVIDER_ERROR", "모의 설계 요청에 실패했습니다."),
          usageUncertain: issued,
        };
      }
      if (!issued) {
        if (reserved) {
          const released = ledger.release(requestId);
          audit = { ...audit, settlement: released.ok ? "released" : "failed" };
          if (!released.ok) return notSent(released);
        }
        return notSent(result.ok ? errFrom("PROVIDER_ERROR", "발행 기록이 없습니다.") : result);
      }

      const usage = result.ok ? result.value.usage : result.usage;
      const cache = result.cache;
      audit = {
        ...audit,
        ...(result.reasoningTokens !== undefined
          ? { reasoningTokens: result.reasoningTokens }
          : {}),
        ...(cache
          ? {
              cacheReadTokens: cache.read,
              cacheWrite30mTokens: cache.write30m,
              cacheWrite12hTokens: cache.write12h,
            }
          : {}),
      };
      const settled = ledger.settle(requestId, usage, result.usageUncertain ? undefined : cache);
      if (!settled.ok) {
        audit = { ...audit, settlement: "failed" };
        return { ...settled, usageUncertain: true, ...(usage ? { usage } : {}) };
      }
      const { state, charged, usageUncertain } = settled.value;
      if (state !== "settled" && state !== "uncertain" && state !== "overrun") {
        audit = { ...audit, settlement: "failed" };
        return {
          ...errFrom("JOURNAL_ERROR", "비용 정산을 확인할 수 없습니다."),
          usageUncertain: true,
          ...(usage ? { usage } : {}),
        };
      }
      audit = { ...audit, chargedMicroUsd: charged, settlement: state };
      if (!result.ok) return { ...result, usageUncertain };
      if (usageUncertain || state !== "settled")
        return {
          ...errFrom("LIMIT_EXCEEDED", "비용 정산을 확인할 수 없습니다."),
          usage: result.value.usage,
          usageUncertain,
        };
      return result;
    }

    return {
      audit: () => audit,
      port: {
        estimateReservation(input) {
          const consent = config.authorize({ operation: "generate", goal: input.goal });
          return consent.ok ? adapter.estimateReservation(input) : consent;
        },
        generateDesignDetailed,
        generateDesign: generateDesignDetailed,
      },
    };
  };
}
