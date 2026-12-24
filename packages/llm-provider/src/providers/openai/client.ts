import OpenAI from "openai";
import { offlineProfile } from "../../tokenizer.js";

const baseURL = "https://offline.invalid/v1";
const allowedHeaders = new Set([
  "accept",
  "authorization",
  "content-type",
  "user-agent",
  "x-stainless-arch",
  "x-stainless-lang",
  "x-stainless-os",
  "x-stainless-package-version",
  "x-stainless-retry-count",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-timeout",
]);
export function offlineClient(
  timeout: number,
  send: (body: string, signal: AbortSignal) => Promise<Response>,
  operation: "generate" | "count" = "generate",
) {
  return new OpenAI({
    baseURL,
    apiKey: "sk-synthetic-offline-only",
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    logLevel: "off",
    maxRetries: offlineProfile.maxRetries,
    timeout,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      if (
        String(url) !==
          baseURL + (operation === "count" ? "/responses/input_tokens" : "/responses") ||
        !init ||
        Object.keys(init).some((k) => !["signal", "method", "headers", "body"].includes(k)) ||
        [...headers.keys()].some((name) => !allowedHeaders.has(name)) ||
        headers.get("authorization") !== "Bearer sk-synthetic-offline-only" ||
        headers.get("accept") !== "application/json" ||
        headers.get("x-stainless-timeout") !== String(Math.trunc(timeout / 1000)) ||
        headers.get("user-agent") !== "OpenAI/JS " + headers.get("x-stainless-package-version") ||
        headers.get("content-type") !== "application/json" ||
        headers.get("x-stainless-retry-count") !== "0" ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        !init.signal
      )
        throw new Error("모의 전송 범위를 벗어났습니다.");
      return send(init.body, init.signal);
    },
  });
}
