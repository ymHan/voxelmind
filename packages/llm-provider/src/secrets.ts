import { errFrom, ok, type Result } from "@voxelmind/shared";
import { readPrivateFile } from "./private-file.js";
import { createProviderRedactor } from "./redaction.js";

export type ServiceEnvironment = Readonly<{ VOXELMIND_OPENAI_API_KEY?: string }>;

// 키는 서비스 내부 클로저에만 유지한다. 설정, 로그, 반환 객체에 평문을 넣지 않는다.
export function loadCredentials(
  directory: string,
  env: ServiceEnvironment,
): Result<ReturnType<typeof createProviderRedactor>> {
  const file = readPrivateFile(directory, "openai.key");
  if (!file.ok) return file;
  const key =
    file.value === undefined ? env.VOXELMIND_OPENAI_API_KEY : file.value.replace(/\r?\n$/, "");
  if (
    typeof key !== "string" ||
    !/^sk-[A-Za-z0-9_-]{16,509}$/.test(key) ||
    key.startsWith("sk-ant-")
  )
    return errFrom("FORBIDDEN", "유효한 서비스 전용 API 키가 필요합니다.");
  return ok(createProviderRedactor([key]));
}
