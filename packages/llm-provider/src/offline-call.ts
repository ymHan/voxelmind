import { MAX_CALL_MS } from "./tokenizer.js";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import type { BudgetLedger, OfflineRequest } from "./ledger.js";
import type { CacheUsage } from "./cost.js";

type SimulatedResponse = { usage?: unknown; cache?: CacheUsage; failed?: boolean };
type Simulation = { kind: "simulation"; respond: () => Promise<SimulatedResponse> };

// 실제 공급자 상한을 검증하기 전에는 모의 응답만 처리한다. 재시도 결정은 agent-core에 남긴다.
export async function runOfflineCall(
  ledger: BudgetLedger,
  request: OfflineRequest,
  source: Simulation,
  signal: AbortSignal,
): Promise<Result<number>> {
  if (source.kind !== "simulation")
    return errFrom("UNSUPPORTED", "공급자 토큰 상한을 확인할 수 없습니다.");
  const id = request.requestId;
  const reservation = ledger.reserve(request);
  if (!reservation.ok) return reservation;
  if (signal.aborted) {
    const release = ledger.release(id);
    return release.ok ? errFrom("CANCELLED", "발행 전에 취소했습니다.") : release;
  }
  const issued = ledger.issue(id);
  if (!issued.ok) return issued;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(MAX_CALL_MS)]);
  let stop: () => void = () => {};
  let response: SimulatedResponse | undefined;
  try {
    const aborted = new Promise<undefined>((resolve) => {
      stop = () => resolve(undefined);
      deadline.addEventListener("abort", stop, { once: true });
    });
    response = await Promise.race([aborted, source.respond()]);
  } catch {
    response = undefined;
  } finally {
    deadline.removeEventListener("abort", stop);
  }
  if (deadline.aborted) response = undefined;
  const settled = ledger.settle(id, response?.usage, response?.cache);
  if (!settled.ok) return settled;
  if (deadline.aborted)
    return errFrom(signal.aborted ? "CANCELLED" : "TIMEOUT", "응답 확인 전에 중단되었습니다.");
  if (settled.value.state === "overrun")
    return errFrom("LIMIT_EXCEEDED", "관측 사용량이 예약을 초과했습니다.");
  if (settled.value.usageUncertain || response?.failed)
    return errFrom("PROVIDER_ERROR", "모의 요청이 실패했습니다.");
  return ok(settled.value.charged);
}
