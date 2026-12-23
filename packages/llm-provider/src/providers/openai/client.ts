import OpenAI from "openai";
import { offlineProfile } from "../../tokenizer.js";

const baseURL = "https://offline.invalid/v1";
export function offlineClient(
  timeout: number,
  send: (body: string, signal: AbortSignal) => Promise<Response>,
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
      if (
        String(url) !== baseURL + "/responses" ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        !init.signal
      )
        throw new Error("모의 전송 범위를 벗어났습니다.");
      return send(init.body, init.signal);
    },
  });
}
