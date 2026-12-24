import { validateCell, validateDesign, type Cell, type Design, type Policy } from "./contracts.js";
import { errFrom, ok, type DomainError, type Result } from "./errors.js";
import { isPositionInRegion, positionKey, validateRegion, type Region } from "./geometry.js";
import {
  isNonEmptyId,
  isNonEmptyString,
  isNonNegativeSafeInteger,
  validateBlockId,
  validateObjectKeys,
  type BlockId,
} from "./primitives.js";

export const MODEL_WORLD_STATE_ENCODING = "default-exceptions-v1" as const;
export type ModelWorldStateEncoding = typeof MODEL_WORLD_STATE_ENCODING;

export type ModelWorldState = Readonly<{
  encoding: ModelWorldStateEncoding;
  worldId: string;
  region: Region;
  defaultBlock: BlockId;
  exceptions: readonly Cell[];
}>;

export type TokenUsage = Readonly<{
  inputTokens: number;
  outputTokens: number;
}>;

export type LlmGenerateDesignInput = Readonly<{
  goal: string;
  worldState: ModelWorldState;
  allowedBlocks: readonly BlockId[];
  remainingTokens: number;
  remainingCalls: number;
  signal: AbortSignal;
}>;

export type LlmGenerateDesignOutput = Readonly<{
  design: Design;
  usage: TokenUsage;
}>;

/**
 * Error return from LlmPort.generateDesign.
 * Optional `usage` reports confirmed token consumption when known on a failed call;
 * omitting `usage` means consumption is UNKNOWN (callers MUST NOT assume 0 tokens).
 */
export type LlmCallErrorResult = Readonly<{
  ok: false;
  error: DomainError;
  usage?: TokenUsage;
  /** Legacy ports count invocation as dispatch. Only proven pre-send failures report false. */
  callDispatched?: boolean;
  /** Can be true even when token totals are known, e.g. missing cache billing details. */
  usageUncertain?: boolean;
}>;

export type ModelCallAudit = Readonly<{
  llmProfile: string;
  provider: string;
  modelId: string;
  reservedMicroUsd?: number;
  chargedMicroUsd?: number;
  settlement?: "released" | "settled" | "uncertain" | "overrun" | "failed";
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWrite30mTokens?: number;
  cacheWrite12hTokens?: number;
}>;

/** Trusted service-side scope. Never serialize this context into the model request. */
export type LlmAttemptFactory = (
  context: Readonly<{
    taskId: string;
    policy: Policy;
    verifyDispatch: () => Promise<Result<void>>;
  }>,
) => Readonly<{ port: LlmPort; audit: () => ModelCallAudit }>;

export type LlmGenerateDesignResult =
  Readonly<{ ok: true; value: LlmGenerateDesignOutput }> | LlmCallErrorResult;

export type LlmReservationInput = Omit<LlmGenerateDesignInput, "signal">;

export interface LlmPort {
  /**
   * Optional pre-call estimator returning expected input + reserved output tokens
   * so callers can enforce remaining token budgets BEFORE dispatching a provider call.
   */
  estimateReservation?(input: LlmReservationInput): Result<TokenUsage>;
  generateDesign(input: LlmGenerateDesignInput): Promise<Result<LlmGenerateDesignOutput>>;
  /**
   * Optional detailed design generation returning confirmed failure token usage when known.
   * Providers implementing only generateDesign() are treated as reporting unknown usage on error.
   */
  generateDesignDetailed?(input: LlmGenerateDesignInput): Promise<LlmGenerateDesignResult>;
}

export function validateModelWorldState(
  value: unknown,
  label = "modelWorldState",
): Result<ModelWorldState> {
  const objResult = validateObjectKeys(value, label, [
    "encoding",
    "worldId",
    "region",
    "defaultBlock",
    "exceptions",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (record["encoding"] !== MODEL_WORLD_STATE_ENCODING) {
    return errFrom("INVALID_INPUT", `${label}.encoding must be "${MODEL_WORLD_STATE_ENCODING}"`);
  }

  if (!isNonEmptyId(record["worldId"])) {
    return errFrom("INVALID_INPUT", `${label}.worldId must be a non-empty ID`);
  }

  const regionResult = validateRegion(record["region"], `${label}.region`);
  if (!regionResult.ok) {
    return regionResult;
  }
  const region = regionResult.value;

  const defaultBlockResult = validateBlockId(record["defaultBlock"], `${label}.defaultBlock`);
  if (!defaultBlockResult.ok) {
    return defaultBlockResult;
  }
  const defaultBlock = defaultBlockResult.value;

  const rawExceptions = record["exceptions"];
  if (!Array.isArray(rawExceptions)) {
    return errFrom("INVALID_INPUT", `${label}.exceptions must be an array`);
  }

  const exceptions: Cell[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawExceptions.length; i += 1) {
    const cellResult = validateCell(rawExceptions[i], `${label}.exceptions[${i}]`);
    if (!cellResult.ok) {
      return cellResult;
    }
    const cell = cellResult.value;

    if (!isPositionInRegion(cell.position, region)) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `${label}.exceptions[${i}].position is outside the declared region`,
      );
    }

    if (cell.block === defaultBlock) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.exceptions[${i}].block must differ from defaultBlock "${defaultBlock}"`,
      );
    }

    const key = positionKey(cell.position);
    if (seen.has(key)) {
      return errFrom("INVALID_INPUT", `${label}.exceptions[${i}] duplicates position (${key})`);
    }
    seen.add(key);
    exceptions.push(cell);
  }

  return ok({
    encoding: MODEL_WORLD_STATE_ENCODING,
    worldId: record["worldId"],
    region,
    defaultBlock,
    exceptions,
  });
}

export function isModelWorldState(value: unknown): value is ModelWorldState {
  return validateModelWorldState(value).ok;
}

export function validateTokenUsage(value: unknown, label = "usage"): Result<TokenUsage> {
  const objResult = validateObjectKeys(value, label, ["inputTokens", "outputTokens"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonNegativeSafeInteger(record["inputTokens"])) {
    return errFrom("INVALID_INPUT", `${label}.inputTokens must be a non-negative finite integer`);
  }
  if (!isNonNegativeSafeInteger(record["outputTokens"])) {
    return errFrom("INVALID_INPUT", `${label}.outputTokens must be a non-negative finite integer`);
  }

  return ok({
    inputTokens: record["inputTokens"],
    outputTokens: record["outputTokens"],
  });
}

export function isTokenUsage(value: unknown): value is TokenUsage {
  return validateTokenUsage(value).ok;
}

export function validateLlmGenerateDesignInput(
  value: unknown,
  label = "llmGenerateDesignInput",
): Result<LlmGenerateDesignInput> {
  const objResult = validateObjectKeys(value, label, [
    "goal",
    "worldState",
    "allowedBlocks",
    "remainingTokens",
    "remainingCalls",
    "signal",
  ]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  if (!isNonEmptyString(record["goal"])) {
    return errFrom("INVALID_INPUT", `${label}.goal must be a non-empty string`);
  }

  const worldStateResult = validateModelWorldState(record["worldState"], `${label}.worldState`);
  if (!worldStateResult.ok) {
    return worldStateResult;
  }

  const rawAllowedBlocks = record["allowedBlocks"];
  if (!Array.isArray(rawAllowedBlocks)) {
    return errFrom("INVALID_INPUT", `${label}.allowedBlocks must be an array`);
  }
  const allowedBlocks: BlockId[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawAllowedBlocks.length; i += 1) {
    const blockResult = validateBlockId(rawAllowedBlocks[i], `${label}.allowedBlocks[${i}]`);
    if (!blockResult.ok) {
      return blockResult;
    }
    if (seen.has(blockResult.value)) {
      return errFrom(
        "INVALID_INPUT",
        `${label}.allowedBlocks contains duplicate block "${blockResult.value}"`,
      );
    }
    seen.add(blockResult.value);
    allowedBlocks.push(blockResult.value);
  }

  if (!isNonNegativeSafeInteger(record["remainingTokens"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.remainingTokens must be a non-negative finite integer`,
    );
  }
  if (!isNonNegativeSafeInteger(record["remainingCalls"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.remainingCalls must be a non-negative finite integer`,
    );
  }

  if (!(record["signal"] instanceof AbortSignal)) {
    return errFrom("INVALID_INPUT", `${label}.signal must be an AbortSignal`);
  }

  return ok({
    goal: record["goal"],
    worldState: worldStateResult.value,
    allowedBlocks,
    remainingTokens: record["remainingTokens"],
    remainingCalls: record["remainingCalls"],
    signal: record["signal"],
  });
}

export function validateLlmGenerateDesignOutput(
  value: unknown,
  label = "llmGenerateDesignOutput",
): Result<LlmGenerateDesignOutput> {
  const objResult = validateObjectKeys(value, label, ["design", "usage"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  const designResult = validateDesign(record["design"], `${label}.design`);
  if (!designResult.ok) {
    return designResult;
  }
  const usageResult = validateTokenUsage(record["usage"], `${label}.usage`);
  if (!usageResult.ok) {
    return usageResult;
  }

  return ok({
    design: designResult.value,
    usage: usageResult.value,
  });
}

export function isLlmGenerateDesignOutput(value: unknown): value is LlmGenerateDesignOutput {
  return validateLlmGenerateDesignOutput(value).ok;
}
