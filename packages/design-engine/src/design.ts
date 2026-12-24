import {
  errFrom,
  ok,
  validateTokenUsage,
  type Design,
  type DomainError,
  type LlmPort,
  type ModelWorldState,
  type Policy,
  type Snapshot,
  type TokenUsage,
} from "@voxelmind/shared";
import { type DesignCallBudgetView } from "./budget.js";
import { encodeSnapshotToModelWorldState } from "./model-world-state.js";
import { validateGenerateDesignInputs, validateProviderDesignOutput } from "./validation.js";

export type GenerateDesignInput = Readonly<{
  goal: string;
  snapshot: Snapshot;
  policy: Policy;
  llm: LlmPort;
  budget: DesignCallBudgetView;
  signal: AbortSignal;
}>;

export type GenerateDesignSuccess = Readonly<{
  ok: true;
  value: Readonly<{
    design: Design;
    worldState: ModelWorldState;
    usage: TokenUsage;
  }>;
  callDispatched: true;
}>;

export type GenerateDesignFailure = Readonly<{
  ok: false;
  error: DomainError;
  /**
   * Legacy ports count invocation. Metered ports can prove a failure preceded dispatch.
   */
  callDispatched: boolean;
  /**
   * Confirmed token usage if reported and valid; undefined means unknown (never assumed 0).
   */
  usage?: TokenUsage;
  usageUncertain?: boolean;
}>;

export type GenerateDesignResult = GenerateDesignSuccess | GenerateDesignFailure;

function failBeforeDispatch(error: DomainError): GenerateDesignFailure {
  return {
    ok: false,
    error,
    callDispatched: false,
  };
}

/**
 * Orchestrates a single design generation call via injected LlmPort:
 * 1. Validates inputs, trusted policy scope, and Snapshot SHA-256 integrity
 * 2. Checks pre-call cancellation and remaining call/token/reservation budget
 * 3. Losslessly compresses Snapshot into `default-exceptions-v1` ModelWorldState
 * 4. Calls LlmPort.generateDesign() with minimal data (no secrets/approvals/journal)
 * 5. Runtime-validates Design structure, region scope, and TokenUsage bounds
 *
 * Does NOT generate Operation/BuildPlan (delegated to @voxelmind/voxel-engine)
 * and does NOT perform final policy authorization (delegated to @voxelmind/build-engine).
 */
export async function generateDesign(input: GenerateDesignInput): Promise<GenerateDesignResult> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return failBeforeDispatch(
      errFrom("INVALID_INPUT", "generateDesign input must be an object").error,
    );
  }
  if (
    typeof input.llm !== "object" ||
    input.llm === null ||
    typeof input.llm.generateDesign !== "function"
  ) {
    return failBeforeDispatch(
      errFrom("INVALID_INPUT", "llm must implement LlmPort.generateDesign").error,
    );
  }

  const checked = validateGenerateDesignInputs({
    goal: input.goal,
    snapshot: input.snapshot,
    policy: input.policy,
    budget: input.budget,
    signal: input.signal,
  });
  if (!checked.ok) {
    return failBeforeDispatch(checked.error);
  }
  const { goal, snapshot, policy, budget, signal } = checked.value;

  if (signal.aborted) {
    return failBeforeDispatch(errFrom("CANCELLED", "Design generation aborted before call").error);
  }

  if (budget.usageUncertain === true) {
    return failBeforeDispatch(
      errFrom(
        "LIMIT_EXCEEDED",
        "Previous model call token usage is unknown; refusing further model calls",
        false,
      ).error,
    );
  }

  if (budget.remainingCalls <= 0) {
    return failBeforeDispatch(
      errFrom("LIMIT_EXCEEDED", "Model call budget exhausted before dispatch", false).error,
    );
  }

  if (budget.remainingTokens <= 0) {
    return failBeforeDispatch(
      errFrom("LIMIT_EXCEEDED", "Model token budget exhausted before dispatch", false).error,
    );
  }

  if (budget.reservation !== undefined) {
    const reservedTotal = budget.reservation.inputTokens + budget.reservation.outputTokens;
    if (reservedTotal > budget.remainingTokens) {
      return failBeforeDispatch(
        errFrom(
          "LIMIT_EXCEEDED",
          `Reserved input+output tokens (${reservedTotal}) exceed remaining token budget (${budget.remainingTokens})`,
          false,
        ).error,
      );
    }
  }

  const worldStateRes = encodeSnapshotToModelWorldState(snapshot);
  if (!worldStateRes.ok) {
    return failBeforeDispatch(worldStateRes.error);
  }
  const worldState = worldStateRes.value;

  const allowedBlocks = [...policy.allowedBlocks];

  // Optional provider-side pre-call token reservation check (before dispatching call)
  if (typeof input.llm.estimateReservation === "function") {
    let estRes: ReturnType<NonNullable<LlmPort["estimateReservation"]>>;
    try {
      estRes = input.llm.estimateReservation({
        goal,
        worldState,
        allowedBlocks,
        remainingTokens: budget.remainingTokens,
        remainingCalls: budget.remainingCalls,
      });
    } catch {
      return failBeforeDispatch(
        errFrom("PROVIDER_ERROR", "Model provider failed during pre-call token reservation", false)
          .error,
      );
    }
    if (!estRes.ok) {
      return failBeforeDispatch(estRes.error);
    }
    const validEst = validateTokenUsage(estRes.value, "reservation");
    if (!validEst.ok) {
      return failBeforeDispatch(
        errFrom(
          "PROVIDER_ERROR",
          `Model provider returned invalid pre-call token reservation: ${validEst.error.message}`,
          false,
        ).error,
      );
    }
    const estTotal = validEst.value.inputTokens + validEst.value.outputTokens;
    if (estTotal > budget.remainingTokens) {
      return failBeforeDispatch(
        errFrom(
          "LIMIT_EXCEEDED",
          `Provider pre-call token reservation (${estTotal}) exceeds remaining token budget (${budget.remainingTokens})`,
          false,
        ).error,
      );
    }
  }

  if (signal.aborted) {
    return failBeforeDispatch(
      errFrom("CANCELLED", "Design generation aborted before provider dispatch").error,
    );
  }

  let llmRes: Awaited<ReturnType<NonNullable<LlmPort["generateDesignDetailed"]>>>;
  try {
    const callPayload = {
      goal,
      worldState,
      allowedBlocks,
      remainingTokens: budget.remainingTokens,
      remainingCalls: budget.remainingCalls,
      signal,
    };
    llmRes =
      typeof input.llm.generateDesignDetailed === "function"
        ? await input.llm.generateDesignDetailed(callPayload)
        : await input.llm.generateDesign(callPayload);
  } catch {
    return {
      ok: false,
      error: errFrom(
        "PROVIDER_ERROR",
        "Model provider threw an unexpected error during design generation",
        false,
      ).error,
      callDispatched: true,
    };
  }

  if (!llmRes.ok) {
    // Validate optional confirmed usage attached to a failed provider call
    let confirmedUsage: TokenUsage | undefined;
    if (llmRes.usage !== undefined) {
      const validUsage = validateTokenUsage(llmRes.usage, "usage");
      if (!validUsage.ok) {
        return {
          ok: false,
          error: errFrom(
            "PROVIDER_ERROR",
            `Model provider returned malformed usage on error: ${validUsage.error.message}`,
            false,
          ).error,
          callDispatched: true,
        };
      }
      confirmedUsage = validUsage.value;
    }

    const notSent =
      llmRes.callDispatched === false &&
      llmRes.usageUncertain === false &&
      confirmedUsage?.inputTokens === 0 &&
      confirmedUsage.outputTokens === 0;
    return {
      ok: false,
      error:
        signal.aborted && llmRes.error.code !== "CANCELLED"
          ? errFrom("CANCELLED", "Design generation cancelled while awaiting provider response")
              .error
          : { ...llmRes.error },
      callDispatched: !notSent,
      ...(llmRes.usageUncertain !== undefined ? { usageUncertain: llmRes.usageUncertain } : {}),
      ...(confirmedUsage !== undefined ? { usage: confirmedUsage } : {}),
    };
  }

  const validatedOutput = validateProviderDesignOutput(llmRes.value, {
    region: snapshot.region,
    remainingTokens: budget.remainingTokens,
  });

  if (!validatedOutput.ok) {
    // Preserve valid usage if the design itself failed scope/schema check (or exceeded budget)
    let rawUsage: TokenUsage | undefined;
    if (typeof llmRes.value === "object" && llmRes.value !== null && "usage" in llmRes.value) {
      const uRes = validateTokenUsage((llmRes.value as { usage?: unknown }).usage, "usage");
      if (uRes.ok) {
        rawUsage = uRes.value;
      }
    }
    return {
      ok: false,
      error: validatedOutput.error,
      callDispatched: true,
      ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
    };
  }

  if (signal.aborted) {
    return {
      ok: false,
      error: errFrom("CANCELLED", "Design generation cancelled after receiving provider response")
        .error,
      callDispatched: true,
      usage: validatedOutput.value.usage,
    };
  }

  return {
    ...ok({
      design: validatedOutput.value.design,
      worldState,
      usage: validatedOutput.value.usage,
    }),
    callDispatched: true,
  };
}
