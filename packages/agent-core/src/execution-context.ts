import { randomBytes } from "node:crypto";
import { type SingleUseWritePermit } from "@voxelmind/build-engine";
import { errFrom, ok, type Result, type TaskPhase } from "@voxelmind/shared";
import { type ExecutionBudgetContext } from "./revalidation.js";

export type ExecutionOwnershipGrantState = "ISSUED" | "CONSUMED" | "DISPOSED";

interface OwnershipGrantRecord {
  readonly grantId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly principalId: string;
  readonly canonicalWorldId: string;
  readonly approvalId: string;
  readonly planHash: string;
  state: ExecutionOwnershipGrantState;
}

/**
 * Non-serializable, process-local, single-use execution runner ownership grant.
 * Minted ONLY by ExecutionStartCoordinator for the sole winner of durable `JournalPort.startExecution()`.
 *
 * Prevents:
 * - Starting a runner from `getValidatedExecutionHandoff()` data alone
 * - Forging a plain object grant
 * - Launching duplicate runners for the same `(taskId, executionId)`
 * - Auto-recreating a runner from journal events after process restart
 */
export interface ExecutionOwnershipGrant {
  readonly grantId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly principalId: string;
  readonly canonicalWorldId: string;
  readonly approvalId: string;
  readonly planHash: string;
  getState(): ExecutionOwnershipGrantState;
}

const OWNERSHIP_GRANT_REGISTRY = new WeakMap<object, OwnershipGrantRecord>();

export function mintExecutionOwnershipGrant(
  input: Readonly<{
    taskId: string;
    executionId: string;
    principalId: string;
    canonicalWorldId: string;
    approvalId: string;
    planHash: string;
  }>,
): ExecutionOwnershipGrant {
  const grantId = `egrant_${randomBytes(16).toString("base64url")}`;
  const record: OwnershipGrantRecord = {
    grantId,
    taskId: input.taskId,
    executionId: input.executionId,
    principalId: input.principalId,
    canonicalWorldId: input.canonicalWorldId,
    approvalId: input.approvalId,
    planHash: input.planHash,
    state: "ISSUED",
  };

  const handle: ExecutionOwnershipGrant = Object.freeze({
    grantId,
    taskId: record.taskId,
    executionId: record.executionId,
    principalId: record.principalId,
    canonicalWorldId: record.canonicalWorldId,
    approvalId: record.approvalId,
    planHash: record.planHash,
    getState: () => record.state,
  });

  OWNERSHIP_GRANT_REGISTRY.set(handle, record);
  return handle;
}

export function consumeExecutionOwnershipGrant(
  grant: ExecutionOwnershipGrant,
  expected: Readonly<{
    taskId: string;
    executionId: string;
    principalId: string;
    canonicalWorldId: string;
    planHash: string;
  }>,
): Result<true> {
  const record = OWNERSHIP_GRANT_REGISTRY.get(grant);
  if (record === undefined) {
    return errFrom(
      "FORBIDDEN",
      "ExecutionOwnershipGrant is forged or not minted by trusted ExecutionStartCoordinator",
    );
  }
  if (
    record.taskId !== expected.taskId ||
    record.executionId !== expected.executionId ||
    record.principalId !== expected.principalId ||
    record.canonicalWorldId !== expected.canonicalWorldId ||
    record.planHash !== expected.planHash
  ) {
    return errFrom("FORBIDDEN", "ExecutionOwnershipGrant does not match target execution handoff");
  }
  if (record.state !== "ISSUED") {
    return errFrom(
      "FORBIDDEN",
      `ExecutionOwnershipGrant has already been ${record.state.toLowerCase()} and cannot launch another runner`,
    );
  }
  record.state = "CONSUMED";
  return ok(true);
}

export function disposeExecutionOwnershipGrant(grant: ExecutionOwnershipGrant): void {
  const record = OWNERSHIP_GRANT_REGISTRY.get(grant);
  if (record !== undefined && record.state === "ISSUED") {
    record.state = "DISPOSED";
  }
}

/**
 * Shared execution runtime context spanning REVALIDATING -> EXECUTING -> EVALUATING.
 * Keeps a single service-owned AbortController, a single ExecutionBudgetContext,
 * live task phase, synchronous cancellation flag, and the sole active SingleUseWritePermit.
 */
export interface ExecutionRuntimeContext {
  readonly taskId: string;
  readonly executionId: string;
  readonly principalId: string;
  readonly canonicalWorldId: string;
  readonly approvalId: string;
  readonly abortController: AbortController;
  readonly budget: ExecutionBudgetContext;
  currentPhase: TaskPhase;
  cancelRequested: boolean;
  shuttingDown: boolean;
  ownedByActiveRunner: boolean;
  activePermit: SingleUseWritePermit | undefined;
  policyUpdatedVersion: string | undefined;
  markCancelled(): void;
  markShuttingDown(): void;
  markPolicyUpdatedSync(nextVersion: string): void;
  dispose(): void;
}

export function createExecutionRuntimeContext(
  input: Readonly<{
    taskId: string;
    executionId: string;
    principalId: string;
    canonicalWorldId: string;
    approvalId: string;
    abortController: AbortController;
    budget: ExecutionBudgetContext;
    initialPhase?: TaskPhase;
  }>,
): ExecutionRuntimeContext {
  const ctx: ExecutionRuntimeContext = {
    taskId: input.taskId,
    executionId: input.executionId,
    principalId: input.principalId,
    canonicalWorldId: input.canonicalWorldId,
    approvalId: input.approvalId,
    abortController: input.abortController,
    budget: input.budget,
    currentPhase: input.initialPhase ?? "REVALIDATING",
    cancelRequested: false,
    shuttingDown: false,
    ownedByActiveRunner: true,
    activePermit: undefined,
    policyUpdatedVersion: undefined,
    markCancelled() {
      ctx.cancelRequested = true;
      if (!ctx.abortController.signal.aborted) {
        ctx.abortController.abort(new Error("TASK_CANCELLED"));
      }
    },
    markShuttingDown() {
      ctx.shuttingDown = true;
      ctx.cancelRequested = true;
      if (!ctx.abortController.signal.aborted) {
        ctx.abortController.abort(new Error("SERVICE_SHUTDOWN"));
      }
    },
    markPolicyUpdatedSync(nextVersion: string) {
      ctx.policyUpdatedVersion = nextVersion;
    },
    dispose() {
      ctx.ownedByActiveRunner = false;
      ctx.activePermit = undefined;
    },
  };
  return ctx;
}
