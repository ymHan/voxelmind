import { createCredentialRedactor, createDomainError, type DomainError } from "@voxelmind/shared";

export function createProviderRedactor(secrets: readonly string[] = []) {
  const common = createCredentialRedactor(secrets);
  const redactText = (text: string) =>
    common
      .redactText(text)
      .replace(
        /(?:sk-|AIza|mc(?:own|obs|cls)-v2-|appr_|vmsig_|\bown_|xox[baprs]-)[a-zA-Z0-9._~+/=-]+|[a-zA-Z0-9]{32,}/g,
        "[REDACTED]",
      )
      .replace(
        /(?:bridge[_.-]?(?:token|secret)|(?:write[_.-]?)?approval[_.-]?(?:token|secret|id)|api[_.-]?key|password|secret|authorization|token)["']?\s*[:=]\s*[^\n]+/gi,
        "[REDACTED]",
      );
  return Object.freeze({
    redactText,
    redactDomainError: (error: DomainError) =>
      createDomainError(error.code, redactText(error.message), error.retryable),
    // 외부 예외의 stack, cause, 헤더와 원본 객체를 복사하거나 직렬화하지 않는다.
    fromException: (_error: unknown) =>
      createDomainError("PROVIDER_ERROR", "공급자 요청을 처리하지 못했습니다."),
  });
}
