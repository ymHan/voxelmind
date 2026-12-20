import { revalidateStoredBuildPlan, type RevalidationReport } from "@voxelmind/build-engine";
import {
  errFrom,
  isRegionSubset,
  ok,
  validatePolicy,
  type Approval,
  type BuildPlan,
  type DomainError,
  type JournalEvent,
  type Policy,
  type Result,
  type Snapshot,
  type WorldCapabilities,
  type WorldPort,
} from "@voxelmind/shared";
import { observeWorld } from "@voxelmind/world-engine";
import { type MonotonicWallClock, type TimerScheduler } from "./clock.js";
import { raceWithMonotonicCallTimeout, type BudgetSnapshot } from "./deadline.js";
import { type ManagedWorldJournal } from "./service-bootstrap.js";
import { type WorldRegistry } from "./world-registry.js";

/**
 * NFR-02 execution time budget defaults.
 * Budget starts strictly when startExecution commits (REVALIDATING entry) — NEVER includes
 * preparation or approval waiting time.
 */
export const NFR02_DEFAULT_MAX_EXECUTION_MS = 120_000 as const;
export const NFR02_DEFAULT_MAX_CALL_MS = 10_000 as const;

export interface ExecutionBudgetContext {
  readonly taskId: string;
  readonly executionId: string;
  readonly startedAtUtc: string;
  readonly startedMonoMs: number;
  readonly maxExecutionMs: number;
  readonly maxCallMs: number;
  readonly deadlineMonoMs: number;
  elapsedMs(): number;
  remainingMs(): number;
  nextCallTimeoutMs(): number;
  isExhausted(): boolean;
  snapshot(): BudgetSnapshot;
}

export function createExecutionBudgetContext(params: {
  taskId: string;
  executionId: string;
  startedAtUtc: string;
  policy: Policy;
  clock: MonotonicWallClock;
}): ExecutionBudgetContext {
  const maxExecutionMs = Math.min(params.policy.maxExecutionMs, NFR02_DEFAULT_MAX_EXECUTION_MS);
  const maxCallMs = Math.min(params.policy.maxCallMs, NFR02_DEFAULT_MAX_CALL_MS);
  const startedMonoMs = params.clock.nowMonoMs();
  const deadlineMonoMs = startedMonoMs + maxExecutionMs;

  const elapsedMs = (): number => Math.max(0, params.clock.nowMonoMs() - startedMonoMs);
  const remainingMs = (): number => Math.max(0, deadlineMonoMs - params.clock.nowMonoMs());
  const isExhausted = (): boolean => params.clock.nowMonoMs() >= deadlineMonoMs;
  const nextCallTimeoutMs = (): number => Math.min(maxCallMs, remainingMs());
  const snapshot = (): BudgetSnapshot => ({
    kind: "EXECUTION",
    taskId: params.taskId,
    executionId: params.executionId,
    startedAtUtc: params.startedAtUtc,
    startedMonoMs,
    deadlineMonoMs,
    maxTotalMs: maxExecutionMs,
    maxCallMs,
    elapsedMs: elapsedMs(),
    remainingMs: remainingMs(),
    nextCallTimeoutMs: nextCallTimeoutMs(),
    exhausted: isExhausted(),
  });

  return {
    taskId: params.taskId,
    executionId: params.executionId,
    startedAtUtc: params.startedAtUtc,
    startedMonoMs,
    maxExecutionMs,
    maxCallMs,
    deadlineMonoMs,
    elapsedMs,
    remainingMs,
    nextCallTimeoutMs,
    isExhausted,
    snapshot,
  };
}

/**
 * Explicit handoff payload produced when REVALIDATING succeeds.
 * In M2 06/12, no block executor is connected yet; M2 07 plugs the sequential block
 * executor into this verified handoff boundary without modifying approval/start contracts.
 */
export type ValidatedExecutionHandoff = Readonly<{
  taskId: string;
  executionId: string;
  principalId: string;
  canonicalWorldId: string;
  revision: number;
  plan: BuildPlan;
  approval: Approval;
  reobservedSnapshot: Snapshot;
  policy: Policy;
  capabilities: WorldCapabilities;
  report: RevalidationReport;
  budget: ExecutionBudgetContext;
  revalidatedAt: string;
}>;

export type RunExecutionRevalidationInput = Readonly<{
  taskId: string;
  executionId: string;
  principalId: string;
  canonicalWorldId: string;
  plan: BuildPlan;
  storedSnapshot?: Snapshot;
  approval: Approval;
  journal: ManagedWorldJournal;
  registry: WorldRegistry;
  worldPort: WorldPort;
  getPolicy: (canonicalWorldId: string) => Result<Policy>;
  verifyLockHeld: () => Result<true>;
  budget: ExecutionBudgetContext;
  scheduler: TimerScheduler;
  signal: AbortSignal;
}>;

export type RunExecutionRevalidationOutput = Readonly<{
  reobservedSnapshot: Snapshot;
  policy: Policy;
  capabilities: WorldCapabilities;
  report: RevalidationReport;
}>;

/**
 * Executes full-region pre-execution world observation and independent policy/capability/plan
 * revalidation during REVALIDATING.
 *
 * Guarantees:
 * - Observes the ENTIRE requested region (never only placement coordinates)
 * - Detects external edits to air cells, matched solid cells, doorway, interior, or destruction -> STALE_PLAN
 * - Re-fetches current trusted Policy and WorldCapabilities AFTER async observation completes
 * - Enforces monotonic execution time budget & per-call min(maxCallMs, remaining) timeout
 * - Issues 0 world writes
 */
export async function runExecutionRevalidation(
  input: RunExecutionRevalidationInput,
): Promise<Result<RunExecutionRevalidationOutput>> {
  const {
    taskId,
    principalId,
    canonicalWorldId,
    plan,
    storedSnapshot,
    approval,
    journal,
    registry,
    worldPort,
    getPolicy,
    verifyLockHeld,
    budget,
    scheduler,
    signal,
  } = input;

  const checkRuntimeGuards = async (): Promise<Result<Policy>> => {
    if (signal.aborted) {
      return errFrom("CANCELLED", "Execution cancelled during REVALIDATING");
    }
    if (budget.isExhausted()) {
      return errFrom("TIMEOUT", "Execution time budget exhausted during REVALIDATING");
    }
    const lockRes = verifyLockHeld();
    if (!lockRes.ok) {
      return lockRes;
    }
    if (registry.getByCanonicalId(canonicalWorldId) === undefined) {
      return errFrom("FORBIDDEN", "World is no longer registered in trusted WorldRegistry");
    }
    const quarantinedRes = await journal.listQuarantined(canonicalWorldId);
    if (!quarantinedRes.ok) {
      return quarantinedRes;
    }
    if (quarantinedRes.value.length > 0) {
      return errFrom(
        "WORLD_QUARANTINED",
        `World "${canonicalWorldId}" became quarantined during REVALIDATING`,
      );
    }
    const rawPolicyRes = getPolicy(canonicalWorldId);
    if (!rawPolicyRes.ok) {
      return rawPolicyRes;
    }
    const validPolicyRes = validatePolicy(rawPolicyRes.value, "policy");
    if (!validPolicyRes.ok) {
      return validPolicyRes;
    }
    return validPolicyRes;
  };

  // Pre-read runtime, policy, and budget check
  const prePolicyRes = await checkRuntimeGuards();
  if (!prePolicyRes.ok) {
    return prePolicyRes;
  }
  const prePolicy = prePolicyRes.value;

  if (prePolicy.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Trusted policy worldId "${prePolicy.worldId}" does not match "${canonicalWorldId}"`,
    );
  }
  if (prePolicy.version !== plan.policyVersion) {
    return errFrom(
      "POLICY_CHANGED",
      `Policy version changed before revalidation read ("${plan.policyVersion}" -> "${prePolicy.version}")`,
    );
  }
  if (!isRegionSubset(plan.region, prePolicy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Plan region is outside current trusted policy region");
  }

  const callTimeoutMs = budget.nextCallTimeoutMs();
  if (callTimeoutMs <= 0) {
    return errFrom("TIMEOUT", "No execution time budget remaining for REVALIDATING world read");
  }

  const obsRes: Result<Snapshot> = await raceWithMonotonicCallTimeout({
    parentSignal: signal,
    timeoutMs: callTimeoutMs,
    scheduler,
    invoke: (callSignal) =>
      observeWorld({
        world: worldPort,
        worldId: canonicalWorldId,
        region: plan.region,
        policy: prePolicy,
        signal: callSignal,
      }),
    timeoutMessage: "REVALIDATING world observation exceeded call timeout",
    cancelledMessage: "Execution cancelled during REVALIDATING world observation",
    throwMessage: "WorldPort threw an unexpected error during REVALIDATING",
  });

  if (signal.aborted) {
    return errFrom("CANCELLED", "Execution cancelled during REVALIDATING world observation");
  }

  if (!obsRes.ok) {
    const normalizedError: DomainError = obsRes.error;
    return { ok: false, error: normalizedError };
  }

  const reobservedSnapshot = obsRes.value;

  // Post-read check: re-fetch CURRENT policy & capabilities after async observation completes
  const postPolicyRes = await checkRuntimeGuards();
  if (!postPolicyRes.ok) {
    return postPolicyRes;
  }
  const postPolicy = postPolicyRes.value;
  const postCapabilities = worldPort.capabilities();

  let sourceEvents: readonly JournalEvent[] | undefined;
  if (plan.kind === "RECOVERY") {
    if (plan.sourceTaskId === undefined) {
      return errFrom("INVALID_INPUT", "RECOVERY plan is missing sourceTaskId during REVALIDATING");
    }
    const srcRead = await journal.read(plan.sourceTaskId);
    if (!srcRead.ok) {
      return srcRead;
    }
    sourceEvents = srcRead.value;
  }

  const revalRes = revalidateStoredBuildPlan({
    expectedTaskId: taskId,
    expectedWorldId: canonicalWorldId,
    expectedPrincipalId: principalId,
    plan,
    ...(storedSnapshot !== undefined ? { storedSnapshot } : {}),
    approval,
    currentSnapshot: reobservedSnapshot,
    policy: postPolicy,
    capabilities: postCapabilities,
    ...(sourceEvents !== undefined
      ? { sourceEvents, requireExactSnapshotMatchForRecovery: false }
      : {}),
  });
  if (!revalRes.ok) {
    return revalRes;
  }

  return ok({
    reobservedSnapshot: structuredClone(reobservedSnapshot),
    policy: structuredClone(postPolicy),
    capabilities: structuredClone(postCapabilities),
    report: revalRes.value,
  });
}
