import {
  err,
  errFrom,
  ok,
  validateLlmGenerateDesignInput,
  validateLlmGenerateDesignOutput,
  type BlockId,
  type Design,
  type DomainError,
  type LlmGenerateDesignInput,
  type LlmGenerateDesignOutput,
  type LlmGenerateDesignResult,
  type LlmPort,
  type LlmReservationInput,
  type ModelWorldState,
  type Result,
  type TokenUsage,
} from "@voxelmind/shared";
import { type SignalGate } from "./clock.js";
import { cloneCell, cloneRegion } from "./fixtures/index.js";

export type MockLlmResponseSpec =
  | Readonly<{
      kind: "DESIGN";
      design: Design;
      usage: TokenUsage;
      gate?: SignalGate;
      ignoreAbort?: boolean;
    }>
  | Readonly<{
      kind: "RAW_UNTRUSTED_OUTPUT";
      rawOutput: unknown;
      gate?: SignalGate;
      ignoreAbort?: boolean;
    }>
  | Readonly<{
      kind: "ERROR";
      error: DomainError;
      usage?: TokenUsage;
      gate?: SignalGate;
      ignoreAbort?: boolean;
    }>;

export type RecordedLlmRequest = Readonly<{
  goal: string;
  worldState: ModelWorldState;
  allowedBlocks: readonly BlockId[];
  remainingTokens: number;
  remainingCalls: number;
}>;

export interface MockLlmOptions {
  readonly defaultResponse?: MockLlmResponseSpec;
  readonly responses?: readonly MockLlmResponseSpec[];
  readonly reservation?: TokenUsage;
}

export interface MockLlmControl {
  enqueue(...responses: readonly MockLlmResponseSpec[]): void;
  setDefaultResponse(response: MockLlmResponseSpec | undefined): void;
  setReservation(reservation: TokenUsage | undefined): void;
  getCallCount(): number;
  getTotalTokenUsage(): TokenUsage;
  getRecordedRequests(): readonly RecordedLlmRequest[];
  reset(): void;
}

function cloneDesign(design: Design): Design {
  return {
    schemaVersion: design.schemaVersion,
    region: cloneRegion(design.region),
    target: design.target.map(cloneCell),
  };
}

function cloneWorldState(worldState: ModelWorldState): ModelWorldState {
  return {
    encoding: worldState.encoding,
    worldId: worldState.worldId,
    region: cloneRegion(worldState.region),
    defaultBlock: worldState.defaultBlock,
    exceptions: worldState.exceptions.map(cloneCell),
  };
}

function waitForGateOrAbort(gate: SignalGate, signal: AbortSignal): Promise<"OPEN" | "ABORTED"> {
  if (signal.aborted) {
    return Promise.resolve("ABORTED");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      resolve("ABORTED");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void gate.promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? "ABORTED" : "OPEN");
    });
  });
}

export class MockLlmProvider implements LlmPort {
  readonly control: MockLlmControl;

  private readonly queue: MockLlmResponseSpec[] = [];
  private defaultResponse: MockLlmResponseSpec | undefined;
  private reservation: TokenUsage | undefined;
  private callCount = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private readonly recordedRequests: RecordedLlmRequest[] = [];

  constructor(options: MockLlmOptions = {}) {
    this.defaultResponse = options.defaultResponse;
    this.reservation = options.reservation;
    if (options.responses !== undefined) {
      this.queue.push(...options.responses);
    }

    this.control = {
      enqueue: (...responses) => {
        this.queue.push(...responses);
      },
      setDefaultResponse: (response) => {
        this.defaultResponse = response;
      },
      setReservation: (reservation) => {
        this.reservation = reservation;
      },
      getCallCount: () => this.callCount,
      getTotalTokenUsage: () => ({
        inputTokens: this.totalInputTokens,
        outputTokens: this.totalOutputTokens,
      }),
      getRecordedRequests: () =>
        this.recordedRequests.map((req) => ({
          goal: req.goal,
          worldState: cloneWorldState(req.worldState),
          allowedBlocks: [...req.allowedBlocks],
          remainingTokens: req.remainingTokens,
          remainingCalls: req.remainingCalls,
        })),
      reset: () => {
        this.queue.length = 0;
        this.reservation = undefined;
        this.callCount = 0;
        this.totalInputTokens = 0;
        this.totalOutputTokens = 0;
        this.recordedRequests.length = 0;
      },
    };
  }

  estimateReservation(_input: LlmReservationInput): Result<TokenUsage> {
    if (this.reservation === undefined) {
      return ok({ inputTokens: 0, outputTokens: 0 });
    }
    return ok({ ...this.reservation });
  }

  async generateDesign(input: LlmGenerateDesignInput): Promise<Result<LlmGenerateDesignOutput>> {
    const res = await this.generateDesignDetailed(input);
    if (res.ok) {
      return res;
    }
    return err(res.error);
  }

  async generateDesignDetailed(input: LlmGenerateDesignInput): Promise<LlmGenerateDesignResult> {
    const inputCheck = validateLlmGenerateDesignInput(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    const validInput = inputCheck.value;

    if (validInput.signal.aborted) {
      return errFrom("CANCELLED", "LLM request aborted before dispatch");
    }

    if (validInput.remainingCalls <= 0 || validInput.remainingTokens <= 0) {
      return errFrom("LIMIT_EXCEEDED", "Model call or token budget exhausted before call");
    }

    this.callCount += 1;
    this.recordedRequests.push({
      goal: validInput.goal,
      worldState: cloneWorldState(validInput.worldState),
      allowedBlocks: [...validInput.allowedBlocks],
      remainingTokens: validInput.remainingTokens,
      remainingCalls: validInput.remainingCalls,
    });

    const spec = this.queue.shift() ?? this.defaultResponse;
    if (spec === undefined) {
      return errFrom("PROVIDER_ERROR", "No scripted mock LLM response configured", false);
    }

    if (spec.gate !== undefined) {
      if (spec.ignoreAbort === true) {
        await spec.gate.promise;
      } else {
        const gateState = await waitForGateOrAbort(spec.gate, validInput.signal);
        if (gateState === "ABORTED") {
          return errFrom("CANCELLED", "LLM request aborted while awaiting response");
        }
      }
    }

    if (spec.ignoreAbort !== true && validInput.signal.aborted) {
      return errFrom("CANCELLED", "LLM request aborted before returning response");
    }

    if (spec.kind === "ERROR") {
      if (spec.usage !== undefined) {
        this.totalInputTokens += spec.usage.inputTokens;
        this.totalOutputTokens += spec.usage.outputTokens;
        return {
          ok: false,
          error: { ...spec.error },
          usage: { ...spec.usage },
        };
      }
      return err({ ...spec.error });
    }

    if (spec.kind === "RAW_UNTRUSTED_OUTPUT") {
      const validated = validateLlmGenerateDesignOutput(spec.rawOutput);
      if (!validated.ok) {
        return errFrom(
          "PROVIDER_ERROR",
          `Invalid model response at LlmPort boundary: ${validated.error.message}`,
          false,
        );
      }
      const total = validated.value.usage.inputTokens + validated.value.usage.outputTokens;
      if (total > validInput.remainingTokens) {
        return errFrom("LIMIT_EXCEEDED", "Model response exceeded remaining token budget", false);
      }
      this.totalInputTokens += validated.value.usage.inputTokens;
      this.totalOutputTokens += validated.value.usage.outputTokens;
      return ok({
        design: cloneDesign(validated.value.design),
        usage: { ...validated.value.usage },
      });
    }

    const candidate: LlmGenerateDesignOutput = {
      design: cloneDesign(spec.design),
      usage: { ...spec.usage },
    };
    const validated = validateLlmGenerateDesignOutput(candidate);
    if (!validated.ok) {
      return errFrom(
        "PROVIDER_ERROR",
        `Invalid scripted design response: ${validated.error.message}`,
        false,
      );
    }

    const total = validated.value.usage.inputTokens + validated.value.usage.outputTokens;
    if (total > validInput.remainingTokens) {
      return errFrom("LIMIT_EXCEEDED", "Model response exceeded remaining token budget", false);
    }

    this.totalInputTokens += validated.value.usage.inputTokens;
    this.totalOutputTokens += validated.value.usage.outputTokens;

    return ok(validated.value);
  }
}
