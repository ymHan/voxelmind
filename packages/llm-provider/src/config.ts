import { errFrom, ok, type Result } from "@voxelmind/shared";
import { consentVersion } from "./consent.js";
import { parseRecord, readPrivateFile } from "./private-file.js";
import { checkLifecycle, registeredModel } from "./registry.js";
import { loadCredentials, type ServiceEnvironment } from "./secrets.js";
import { checkGoal } from "./sensitive-input.js";
import type { createProviderRedactor } from "./redaction.js";

const endpoints = Object.freeze({
  generate: "https://api.openai.com/v1/responses",
  count: "https://api.openai.com/v1/responses/input_tokens",
});
type Destination = Readonly<{
  endpoint: string;
  consentVersion: string;
  warnings: readonly string[];
}>;
export type ProviderConfig = Readonly<{
  provider: typeof registeredModel.provider;
  model: typeof registeredModel.model;
  redactor: ReturnType<typeof createProviderRedactor>;
  authorize: (request: unknown) => Result<Destination>;
}>;

export function checkSelection(directory: string) {
  const file = readPrivateFile(directory, "provider.json");
  if (!file.ok) return file;
  const config = parseRecord(file.value, ["provider", "model"]);
  if (!config) return errFrom("INVALID_INPUT", "공급자 설정 형식이 잘못되었습니다.");
  const { provider, model } = registeredModel;
  if (config.provider !== provider || config.model !== model)
    return errFrom("UNSUPPORTED", "등록되지 않은 공급자 또는 모델입니다.");
  return checkLifecycle(registeredModel);
}

export function loadProviderConfig(
  directory: string,
  env: ServiceEnvironment = process.env as ServiceEnvironment,
): Result<ProviderConfig> {
  const { provider, model } = registeredModel;
  const lifecycle = checkSelection(directory);
  if (!lifecycle.ok) return lifecycle;
  const credentials = loadCredentials(directory, env);
  if (!credentials.ok) return credentials;
  const redactor = credentials.value;
  function authorize(request: unknown): Result<Destination> {
    if (
      !request ||
      typeof request !== "object" ||
      Object.getPrototypeOf(request) !== Object.prototype ||
      Reflect.ownKeys(request).length !== 2
    )
      return errFrom("INVALID_INPUT", "전송 요청 형식이 잘못되었습니다.");
    const operation: unknown = Object.getOwnPropertyDescriptor(request, "operation")?.value;
    const goal: unknown = Object.getOwnPropertyDescriptor(request, "goal")?.value;
    if (operation !== "generate" && operation !== "count")
      return errFrom("FORBIDDEN", "허용되지 않은 요청입니다.");
    const safe = checkGoal(goal, redactor);
    if (!safe.ok) return safe;
    const current = checkSelection(directory);
    if (!current.ok) return current;
    const consent = consentVersion(directory);
    if (!consent.ok) return consent;
    return ok({
      endpoint: endpoints[operation],
      consentVersion: consent.value,
      warnings: current.value,
    });
  }
  return ok(Object.freeze({ provider, model, redactor, authorize }));
}
