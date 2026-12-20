import {
  checkAdapterPreconditions,
  checkChangeCountLimit,
  checkRegionScaleLimits,
  verifySingleUseWritePermit,
  type ExecutionSyncGate,
} from "@voxelmind/build-engine";
import {
  AIR_BLOCK_ID,
  errFrom,
  isRegionSubset,
  ok,
  validatePolicy,
  validateWorldCapabilities,
  type BuildPlan,
  type Operation,
  type Policy,
  type Result,
  type WorldPort,
} from "@voxelmind/shared";
import { type ExecutionRuntimeContext } from "./execution-context.js";
import { type ManagedWorldJournal } from "./service-bootstrap.js";
import { type WorldRegistry } from "./world-registry.js";

export type CreateExecutionSyncGateInput = Readonly<{
  runtimeContext: ExecutionRuntimeContext;
  plan: BuildPlan;
  registry: WorldRegistry;
  worldPort: WorldPort;
  journal: ManagedWorldJournal;
  getPolicy: (canonicalWorldId: string) => Result<Policy>;
  verifyLockHeld: () => Result<true>;
  getActiveExecutionId: (taskId: string) => string | undefined;
  isHostShuttingDown: () => boolean;
}>;

/**
 * Synchronous policy check used both before EXECUTING transition and inside WriteDispatch.
 * Zero async/await — executes strictly synchronously against live trusted Policy.
 */
export function checkPlanAgainstCurrentPolicySync(
  plan: BuildPlan,
  canonicalWorldId: string,
  registry: WorldRegistry,
  getPolicy: (canonicalWorldId: string) => Result<Policy>,
): Result<Policy> {
  if (registry.getByCanonicalId(canonicalWorldId) === undefined) {
    return errFrom("FORBIDDEN", "World is no longer permitted by trusted WorldRegistry");
  }

  const rawPolicyRes = getPolicy(canonicalWorldId);
  if (!rawPolicyRes.ok) {
    return rawPolicyRes;
  }
  const policyVal = validatePolicy(rawPolicyRes.value, "policy");
  if (!policyVal.ok) {
    return policyVal;
  }
  const policy = policyVal.value;

  if (policy.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Trusted policy worldId "${policy.worldId}" does not match "${canonicalWorldId}"`,
    );
  }
  if (policy.version !== plan.policyVersion) {
    return errFrom(
      "POLICY_CHANGED",
      `Policy version changed ("${plan.policyVersion}" -> "${policy.version}")`,
    );
  }
  if (!isRegionSubset(plan.region, policy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Plan region is outside current trusted policy region");
  }

  const scaleCheck = checkRegionScaleLimits(plan.region, policy);
  if (!scaleCheck.ok) {
    return scaleCheck;
  }
  const changeCheck = checkChangeCountLimit(plan.operations.length, policy);
  if (!changeCheck.ok) {
    return changeCheck;
  }

  const allowedSet = new Set(policy.allowedBlocks);
  if (plan.kind === "BUILD") {
    for (const op of plan.operations) {
      if (!allowedSet.has(op.after)) {
        return errFrom(
          "POLICY_CHANGED",
          `Block "${op.after}" is no longer permitted by current trusted policy allowedBlocks`,
        );
      }
    }
    for (const cell of plan.target) {
      if (cell.block !== AIR_BLOCK_ID && !allowedSet.has(cell.block)) {
        return errFrom(
          "POLICY_CHANGED",
          `Target block "${cell.block}" is no longer permitted by current trusted policy allowedBlocks`,
        );
      }
    }
  } else {
    for (const op of plan.operations) {
      if (op.before === AIR_BLOCK_ID || op.after !== AIR_BLOCK_ID) {
        return errFrom(
          "FORBIDDEN",
          `RECOVERY operation "${op.operationId}" must restore a placed solid block back to minecraft:air`,
        );
      }
    }
  }

  return ok(policy);
}

/**
 * Synchronous adapter capability check for a single BUILD or RECOVERY operation.
 */
export function checkOperationCapabilitiesSync(
  worldPort: WorldPort,
  operation: Operation,
  planKind: "BUILD" | "RECOVERY" = "BUILD",
): Result<true> {
  const capVal = validateWorldCapabilities(worldPort.capabilities(), "capabilities");
  if (!capVal.ok) {
    return capVal;
  }
  const caps = capVal.value;

  const pre = checkAdapterPreconditions(caps);
  if (!pre.ok) {
    return pre;
  }
  if (!caps.readableBlocks.includes(operation.before)) {
    return errFrom(
      "UNSUPPORTED",
      `World adapter can no longer read required before block "${operation.before}"`,
    );
  }
  if (!caps.readableBlocks.includes(operation.after)) {
    return errFrom(
      "UNSUPPORTED",
      `World adapter can no longer read target block "${operation.after}"`,
    );
  }
  const isAuthorizedAirRecovery =
    planKind === "RECOVERY" &&
    operation.sourceOperationId !== undefined &&
    operation.before !== AIR_BLOCK_ID &&
    operation.after === AIR_BLOCK_ID;
  if (!isAuthorizedAirRecovery && !caps.writableBlocks.includes(operation.after)) {
    return errFrom(
      "UNSUPPORTED",
      `World adapter can no longer write target block "${operation.after}"`,
    );
  }
  return ok(true);
}

/**
 * Creates a strictly synchronous ExecutionSyncGate bound to the active ExecutionRuntimeContext.
 *
 * Quarantine safety:
 * - Allows ONLY the exact single non-serializable `activePermit` currently held by this runner
 *   for the current operationId (minted after a brand-new durable WRITE_INTENT commit).
 * - Rejects missing permit, mismatched operationId, already-consumed permit, or disposed permit.
 */
export function createExecutionSyncGate(input: CreateExecutionSyncGateInput): ExecutionSyncGate {
  const {
    runtimeContext,
    plan,
    registry,
    worldPort,
    journal,
    getPolicy,
    verifyLockHeld,
    getActiveExecutionId,
    isHostShuttingDown,
  } = input;

  return {
    isExecutorOwner(taskId: string, executionId: string): boolean {
      return (
        runtimeContext.ownedByActiveRunner &&
        runtimeContext.taskId === taskId &&
        runtimeContext.executionId === executionId &&
        getActiveExecutionId(taskId) === executionId
      );
    },

    getActiveExecutionId(taskId: string): string | undefined {
      return getActiveExecutionId(taskId);
    },

    isShuttingDown(): boolean {
      return runtimeContext.shuttingDown || isHostShuttingDown();
    },

    getCurrentPhase() {
      return runtimeContext.currentPhase;
    },

    isCancelled(): boolean {
      return runtimeContext.cancelRequested || runtimeContext.abortController.signal.aborted;
    },

    isBudgetExhausted(): boolean {
      return runtimeContext.budget.isExhausted();
    },

    checkCurrentPolicySync(): Result<true> {
      if (
        runtimeContext.policyUpdatedVersion !== undefined &&
        runtimeContext.policyUpdatedVersion !== plan.policyVersion
      ) {
        return errFrom(
          "POLICY_CHANGED",
          `Policy version updated synchronously ("${plan.policyVersion}" -> "${runtimeContext.policyUpdatedVersion}")`,
        );
      }
      const res = checkPlanAgainstCurrentPolicySync(
        plan,
        runtimeContext.canonicalWorldId,
        registry,
        getPolicy,
      );
      if (!res.ok) {
        return res;
      }
      return ok(true);
    },

    checkCapabilitiesSync(operation: Operation): Result<true> {
      return checkOperationCapabilitiesSync(worldPort, operation, plan.kind);
    },

    verifyLockHeldSync(): Result<true> {
      return verifyLockHeld();
    },

    isJournalHealthySync(): boolean {
      return journal.getHealth().status === "READY";
    },

    checkQuarantineAllowingSingleActiveIntentSync(operationId: string): Result<true> {
      const activePermit = runtimeContext.activePermit;
      if (activePermit === undefined) {
        return errFrom(
          "WORLD_QUARANTINED",
          "No active single-use write permit is registered for this operation",
        );
      }
      const verifyRes = verifySingleUseWritePermit(activePermit, {
        taskId: runtimeContext.taskId,
        executionId: runtimeContext.executionId,
        worldId: runtimeContext.canonicalWorldId,
        operationId,
        planHash: plan.hash,
      });
      if (!verifyRes.ok) {
        return verifyRes;
      }
      if (verifyRes.value.state !== "ISSUABLE") {
        return errFrom(
          "WORLD_QUARANTINED",
          `Active write permit for operation "${operationId}" is in state "${verifyRes.value.state}"`,
        );
      }
      return ok(true);
    },
  };
}
