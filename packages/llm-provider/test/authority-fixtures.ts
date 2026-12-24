import { join } from "node:path";
import { vi, onTestFinished } from "vitest";
import {
  openApprovalAuthority,
  type TrustedSimulation,
} from "../src/providers/openai/authority.js";
import { kinds, type Kind } from "../src/providers/openai/safety.js";
import { simulationInputs } from "./counted-fixtures.js";
import { value } from "./wire-fixtures.js";

// 서비스의 키·개인 설정과 분리된 시험 보호 영역. 원장 인스턴스를 다시 열어도 기준이 유지된다.
export function witness() {
  let head: string | undefined;
  return {
    matches: (v: string | undefined) => v === head,
    advance: (from: string | undefined, next: string) => {
      if (head !== from) return false;
      head = next;
      return true;
    },
  };
}
export function authorityFixture() {
  const f = simulationInputs();
  const { verifyDispatch, count, respond } = f;
  const { config } = f.options,
    signal = f.controller.signal,
    now = f.time.clock,
    current = () => f.context;
  const dir = join(f.dir, "authority"),
    file = join(dir, "offline-evaluation.json");
  let owner = f.context.scope.principal;
  const confirm = vi.fn<TrustedSimulation["confirm"]>(async (text) => text.split("\n").at(-1));
  const service: TrustedSimulation = {
    config,
    current,
    signal,
    now,
    verifyDispatch,
    count,
    respond,
    checkpoint: witness(),
    confirm,
    principal: () => owner,
  };
  const open = (mode: "create" | "resume") => {
    const result = openApprovalAuthority(dir, mode, service);
    if (result.ok) onTestFinished(result.value.close);
    return result;
  };
  const auth = value(open("create"));
  const request = (kind: Kind) => ({
    kind,
    expiresAt: now() + 60000,
    ...(kind === "budget" ? { amount: f.context.terms.budget } : {}),
  });
  async function approve() {
    const ids = {} as Record<Kind, string>;
    for (const k of kinds) ids[k] = value(await auth.issue(request(k)));
    return ids;
  }
  const resume = () => {
    auth.close();
    return open("resume");
  };
  return {
    ...f,
    auth,
    dir,
    file,
    service,
    confirm,
    request,
    approve,
    resume,
    changeOwner: (id: string) => {
      owner = id;
    },
  };
}
