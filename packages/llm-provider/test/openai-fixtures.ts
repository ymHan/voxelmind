import type { LlmGenerateDesignInput } from "@voxelmind/shared";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { ok } from "@voxelmind/shared";
import {
  createOfflineOpenAIAdapter,
  registeredModel,
  loadProviderConfig,
  transmissionScopeHash,
  type OpenAISimulation,
} from "@voxelmind/llm-provider";
import { scope, set, wire, value } from "./wire-fixtures.js";

export function envelope(text = wire(set()), count = 80) {
  return {
    object: "response",
    model: registeredModel.model,
    status: "completed",
    error: null,
    incomplete_details: null,
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: {
      input_tokens: 500,
      output_tokens: count,
      total_tokens: 500 + count,
      input_tokens_details: {
        cached_tokens: 50,
        cache_write_tokens: 30,
        cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 10 },
      },
      output_tokens_details: { reasoning_tokens: 10 },
    },
  };
}
export function fixture(overrides: Partial<OpenAISimulation> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vm06-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { provider, model } = registeredModel;
  const consent = join(dir, "consent.json");
  writeFileSync(join(dir, "provider.json"), JSON.stringify({ provider, model }), { mode: 0o600 });
  writeFileSync(
    consent,
    JSON.stringify({ provider, model, transmissionScopeHash, acceptedAt: "2025-01-01T00:00:00Z" }),
    { mode: 0o600 },
  );
  const config = value(
    loadProviderConfig(dir, { VOXELMIND_OPENAI_API_KEY: "sk-" + "synthetic".repeat(4) }),
  );
  const { state, policy } = scope();
  const input: LlmGenerateDesignInput = {
    goal: "돌집",
    worldState: state,
    allowedBlocks: policy.allowedBlocks,
    remainingTokens: 8000,
    remainingCalls: 2,
    signal: new AbortController().signal,
  };
  const options = {
    policy,
    config,
    maxOutputTokens: 1000,
    issue: () => ok(undefined),
    respond: async () => ({ json: envelope() }),
    ...overrides,
  };
  return { dir, consent, input, options, adapter: createOfflineOpenAIAdapter(options) };
}
