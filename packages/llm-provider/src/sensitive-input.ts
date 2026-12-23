import { errFrom, ok, type Result } from "@voxelmind/shared";
import { createProviderRedactor } from "./redaction.js";

const privatePath =
  /[a-zA-Z]:[\\/]|\\\\|(?:^|[\s"'(`=:[{,>])\/[^\s]|\/(?:home|root|etc|var|srv|usr|opt|mnt|tmp|proc|run|data)\//u;
const sensitive =
  /(?:mc-paper:|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?:bridge[._-]?(?:token|secret)|(?:write[._-]?)?approval[._-]?(?:token|secret|id)|api[._-]?key)\s+\S+|canonicalWorldId|worldId\s*[:=]|bridge\.(?:secret|token)|write-approval\.token|-----BEGIN .*PRIVATE KEY-----|(?:Bearer|Basic)\s+\S+|[a-zA-Z0-9_-]{43,})/i;

export function checkGoal(goal: unknown, redactor = createProviderRedactor()): Result<void> {
  if (typeof goal !== "string" || !goal.trim())
    return errFrom("INVALID_INPUT", "건축 목표가 필요합니다.");
  const normalized = goal.normalize("NFKC");
  if (
    privatePath.test(normalized) ||
    sensitive.test(normalized) ||
    redactor.redactText(normalized) !== normalized
  ) {
    return errFrom("FORBIDDEN", "건축 목표에 민감정보가 포함되어 있습니다.");
  }
  return ok(undefined);
}
