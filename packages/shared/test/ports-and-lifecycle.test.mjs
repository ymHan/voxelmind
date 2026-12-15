import {
  APPENDABLE_JOURNAL_EVENT_KINDS,
  BUILD_PLAN_SCHEMA_VERSION,
  DESIGN_SCHEMA_VERSION,
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_KINDS,
  JOURNAL_EVENT_SCHEMA_VERSION,
  MODEL_WORLD_STATE_ENCODING,
  NON_TERMINAL_TASK_PHASES,
  OPERATION_ID_VERSION,
  SCHEMA_VERSION,
  SNAPSHOT_HASH_VERSION,
  TASK_PHASES,
  TASK_PHASE_TRANSITIONS,
  TERMINAL_TASK_PHASES,
  canTransitionTaskPhase,
  computeSnapshotHash,
  doesApprovalMatchPlan,
  isAppendableJournalEventKind,
  isApproval,
  isCancelTaskResult,
  isClosedWrite,
  isExecutionSummary,
  isJournalAppend,
  isJournalEvent,
  isJournalEventKind,
  isLlmGenerateDesignOutput,
  isModelWorldState,
  isNonTerminalTaskPhase,
  isObservationReceipt,
  isReconciliation,
  isRecordClosureVerifiedInput,
  isRecoveryGuard,
  isReleaseQuarantineInput,
  isRevision,
  isStartExecutionInput,
  isTaskError,
  isTaskPhase,
  isTaskReceipt,
  isTaskRegistration,
  isTaskView,
  isTerminalTaskPhase,
  isTokenUsage,
  isVerifiedObservation,
  isWorldCapabilities,
  isWorldGate,
  isWriteReceipt,
  isWriteResolution,
  ok,
  validateApproval,
  validateCancelTaskResult,
  validateClosedWrite,
  validateExecutionSummary,
  validateJournalAppend,
  validateJournalEvent,
  validateLlmGenerateDesignInput,
  validateLlmGenerateDesignOutput,
  validateModelWorldState,
  validateObservationReceipt,
  validateOwnershipVerificationResult,
  validateReconciliation,
  validateRecordClosureVerifiedInput,
  validateRecoveryExclusion,
  validateRecoveryGuard,
  validateReleaseQuarantineInput,
  validateRevision,
  validateStartExecutionInput,
  validateTaskError,
  validateTaskPhaseTransition,
  validateTaskProgress,
  validateTaskReceipt,
  validateTaskRegistration,
  validateTaskView,
  validateTokenUsage,
  validateVerifiedObservation,
  validateWorldCapabilities,
  validateWorldGate,
  validateWriteDispatchResult,
  validateWriteReceipt,
  validateWriteResolution,
} from "@voxelmind/shared";
import { describe, expect, it } from "vitest";

const region = {
  min: { x: 0, y: 0, z: 0 },
  max: { x: 1, y: 0, z: 0 },
};

const snapshotCells = [
  { position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" },
  { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
];
const snapshotHash = computeSnapshotHash({
  worldId: "creative-main",
  region,
  cells: snapshotCells,
});
const snapshot = {
  worldId: "creative-main",
  region,
  cells: snapshotCells,
  hash: snapshotHash,
  observedAt: "2026-12-15T01:00:00Z",
};

const plan = {
  schemaVersion: SCHEMA_VERSION,
  kind: "BUILD",
  taskId: "task-1",
  worldId: "creative-main",
  region,
  snapshotHash,
  policyVersion: "policy-v1",
  target: [
    { position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" },
    { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
  ],
  operations: [
    {
      operationId: "task-1:op-0",
      position: { x: 0, y: 0, z: 0 },
      before: "minecraft:air",
      after: "minecraft:stone",
    },
  ],
  hash: "plan-hash-1",
};

const approval = {
  taskId: "task-1",
  planHash: "plan-hash-1",
  worldId: "creative-main",
  region,
  snapshotHash,
  policyVersion: "policy-v1",
  principalId: "local-user",
  expiresAt: "2026-12-15T01:05:00Z",
};

const closedWrite = {
  evidenceVersion: EVIDENCE_CONTRACT_VERSION,
  worldId: "creative-main",
  operationId: "task-1:op-0",
  processing: "CLOSED",
  outcome: "UNKNOWN",
  closureEvidence: "server-closed-ref-1",
  closedAt: "2026-12-15T01:00:00Z",
  causalSeq: 5,
};

const observationReceipt = {
  evidenceVersion: EVIDENCE_CONTRACT_VERSION,
  observationId: "obs-1",
  worldId: "creative-main",
  region,
  snapshotHash,
  startedAt: "2026-12-15T01:00:00Z",
  observedAt: "2026-12-15T01:00:00Z",
  startedAfterCommitSeq: 3,
  adapterProvenance: "mock-prov-v2:verified",
  causalSeq: 6,
};

const verifiedObservation = {
  snapshot,
  receipt: observationReceipt,
};

describe("TaskPhase lifecycle and transitions", () => {
  it("defines exact 17 fixed phases split into 9 non-terminal and 8 terminal phases", () => {
    expect(TASK_PHASES).toHaveLength(17);
    expect(NON_TERMINAL_TASK_PHASES).toHaveLength(9);
    expect(TERMINAL_TASK_PHASES).toHaveLength(8);

    for (const phase of NON_TERMINAL_TASK_PHASES) {
      expect(isTaskPhase(phase)).toBe(true);
      expect(isNonTerminalTaskPhase(phase)).toBe(true);
      expect(isTerminalTaskPhase(phase)).toBe(false);
    }
    for (const phase of TERMINAL_TASK_PHASES) {
      expect(isTaskPhase(phase)).toBe(true);
      expect(isTerminalTaskPhase(phase)).toBe(true);
      expect(isNonTerminalTaskPhase(phase)).toBe(false);
    }

    expect(isTaskPhase("RUNNING")).toBe(false);
    expect(isTaskPhase("")).toBe(false);
    expect(isTaskPhase(null)).toBe(false);
  });

  it("allows documented happy-path, cancel, expiry, error, and restart transitions", () => {
    const allowedPairs = [
      ["CREATED", "OBSERVING"],
      ["OBSERVING", "PLANNING"],
      ["PLANNING", "VALIDATING"],
      ["PLANNING", "NEEDS_INPUT"],
      ["VALIDATING", "AWAITING_APPROVAL"],
      ["VALIDATING", "REJECTED"],
      ["AWAITING_APPROVAL", "REVALIDATING"],
      ["AWAITING_APPROVAL", "EXPIRED"],
      ["REVALIDATING", "EXECUTING"],
      ["EXECUTING", "EVALUATING"],
      ["EXECUTING", "PARTIAL"],
      ["EVALUATING", "COMPLETED"],
      ["EVALUATING", "PARTIAL"],
      ["CREATED", "CANCELLING"],
      ["PLANNING", "CANCELLING"],
      ["AWAITING_APPROVAL", "CANCELLING"],
      ["CANCELLING", "CANCELLED"],
      ["CANCELLING", "PARTIAL"],
      ["CANCELLING", "INTERRUPTED"],
      ["EXECUTING", "INTERRUPTED"],
    ];

    for (const [from, to] of allowedPairs) {
      expect(canTransitionTaskPhase(from, to)).toBe(true);
      expect(validateTaskPhaseTransition(from, to)).toEqual(ok({ from, to }));
    }
  });

  it("forbids stage skipping, cancel rollback to AWAITING_APPROVAL, and self-transitions", () => {
    const forbiddenPairs = [
      ["CREATED", "CREATED"],
      ["CREATED", "AWAITING_APPROVAL"],
      ["CREATED", "COMPLETED"],
      ["OBSERVING", "VALIDATING"],
      ["PLANNING", "AWAITING_APPROVAL"],
      ["AWAITING_APPROVAL", "EXECUTING"],
      ["AWAITING_APPROVAL", "COMPLETED"],
      ["REVALIDATING", "PARTIAL"],
      ["CANCELLING", "AWAITING_APPROVAL"],
      ["CANCELLING", "PLANNING"],
      ["CANCELLING", "EXECUTING"],
      ["CANCELLING", "COMPLETED"],
      ["EVALUATING", "EXECUTING"],
    ];

    for (const [from, to] of forbiddenPairs) {
      expect(canTransitionTaskPhase(from, to)).toBe(false);
      const res = validateTaskPhaseTransition(from, to);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_INPUT");
      }
    }
  });

  it("forbids any outgoing transition from every terminal phase", () => {
    for (const terminal of TERMINAL_TASK_PHASES) {
      expect(TASK_PHASE_TRANSITIONS[terminal]).toEqual([]);
      for (const target of TASK_PHASES) {
        expect(canTransitionTaskPhase(terminal, target)).toBe(false);
        expect(validateTaskPhaseTransition(terminal, target).ok).toBe(false);
      }
    }
  });
});

describe("WorldPort boundary contracts and write result combinations", () => {
  it("validates WorldCapabilities, RecoveryGuard, dispatch, and ownership results", () => {
    const caps = {
      conditionalWrite: true,
      exclusiveEditing: true,
      placementWithoutSupport: true,
      readableBlocks: ["minecraft:air", "minecraft:stone"],
      writableBlocks: ["minecraft:stone", "minecraft:oak_planks"],
    };
    expect(isWorldCapabilities(caps)).toBe(true);
    expect(validateWorldCapabilities(caps)).toEqual(ok(caps));
    expect(
      validateWorldCapabilities({ ...caps, writableBlocks: ["minecraft:stone", "minecraft:stone"] })
        .ok,
    ).toBe(false);
    expect(validateWorldCapabilities({ ...caps, extra: true }).ok).toBe(false);

    const guard = {
      sourceTaskId: "task-1",
      sourceOperationId: "task-1:op-0",
      ownershipEvidence: "own-ref-1",
    };
    expect(isRecoveryGuard(guard)).toBe(true);
    expect(validateRecoveryGuard(guard)).toEqual(ok(guard));
    expect(validateRecoveryGuard({ ...guard, ownershipEvidence: "" }).ok).toBe(false);
    expect(validateRecoveryGuard({ ...guard, extra: 1 }).ok).toBe(false);

    expect(validateWriteDispatchResult({ issued: true })).toEqual(ok({ issued: true }));
    expect(validateWriteDispatchResult({ issued: false }).ok).toBe(false);

    expect(validateOwnershipVerificationResult({ owned: true })).toEqual(ok({ owned: true }));
    expect(validateOwnershipVerificationResult({ owned: "yes" }).ok).toBe(false);
  });

  it("validates WriteReceipt and rejects invalid write receipt combinations", () => {
    expect(
      isWriteReceipt({ operationId: "op-1", outcome: "APPLIED", ownershipEvidence: "ev-1" }),
    ).toBe(true);
    expect(isWriteReceipt({ operationId: "op-1", outcome: "NOT_APPLIED" })).toBe(true);
    expect(isWriteReceipt({ operationId: "op-1", outcome: "UNKNOWN" })).toBe(true);

    const invalidReceipts = [
      { operationId: "", outcome: "APPLIED" },
      { operationId: "op-1", outcome: "NOT_ISSUED" },
      { operationId: "op-1", outcome: "NOT_APPLIED", ownershipEvidence: "ev-1" },
      { operationId: "op-1", outcome: "APPLIED", ownershipEvidence: "   " },
      { operationId: "op-1", outcome: "UNKNOWN", extra: true },
    ];
    for (const candidate of invalidReceipts) {
      expect(validateWriteReceipt(candidate).ok).toBe(false);
    }
  });

  it("validates ClosedWrite v2, ObservationReceipt, VerifiedObservation, and WriteResolution strictly", () => {
    expect(SCHEMA_VERSION).toBe("1");
    expect(DESIGN_SCHEMA_VERSION).toBe("1");
    expect(BUILD_PLAN_SCHEMA_VERSION).toBe("1");
    expect(SNAPSHOT_HASH_VERSION).toBe("1");
    expect(OPERATION_ID_VERSION).toBe("1");
    expect(EVIDENCE_CONTRACT_VERSION).toBe("2");
    expect(JOURNAL_EVENT_SCHEMA_VERSION).toBe("2");

    expect(isClosedWrite(closedWrite)).toBe(true);
    expect(isWriteResolution(closedWrite)).toBe(true);
    expect(
      isWriteResolution({
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        worldId: "creative-main",
        operationId: "op-1",
        processing: "CLOSED",
        outcome: "APPLIED",
        closureEvidence: "close-1",
        closedAt: "2026-12-15T01:00:00Z",
        ownershipEvidence: "own-1",
      }),
    ).toBe(true);
    expect(
      isWriteResolution({ operationId: "op-1", processing: "PENDING", outcome: "UNKNOWN" }),
    ).toBe(true);
    expect(
      isWriteResolution({ operationId: "op-1", processing: "UNKNOWN", outcome: "UNKNOWN" }),
    ).toBe(true);

    const invalidResolutions = [
      // Missing v2 required fields (legacy v1 ClosedWrite must NOT be silently promoted)
      { operationId: "op-1", processing: "CLOSED", outcome: "APPLIED", closureEvidence: "close-1" },
      { ...closedWrite, evidenceVersion: "1" },
      { ...closedWrite, worldId: "" },
      { ...closedWrite, closedAt: "not-utc" },
      { ...closedWrite, causalSeq: 0 },
      { ...closedWrite, outcome: "NOT_APPLIED", ownershipEvidence: "own-1" },
      { ...closedWrite, unknownExtra: true },
      { operationId: "op-1", processing: "PENDING", outcome: "APPLIED" },
      { operationId: "op-1", processing: "UNKNOWN", outcome: "NOT_APPLIED" },
      {
        operationId: "op-1",
        processing: "PENDING",
        outcome: "UNKNOWN",
        closureEvidence: "close-1",
      },
      {
        operationId: "op-1",
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
        ownershipEvidence: "own-1",
      },
      { operationId: "", processing: "PENDING", outcome: "UNKNOWN" },
    ];
    for (const candidate of invalidResolutions) {
      expect(validateWriteResolution(candidate).ok).toBe(false);
    }
    expect(
      validateClosedWrite({ operationId: "op-1", processing: "PENDING", outcome: "UNKNOWN" }).ok,
    ).toBe(false);

    // ObservationReceipt & VerifiedObservation checks
    expect(isObservationReceipt(observationReceipt)).toBe(true);
    expect(isVerifiedObservation(verifiedObservation)).toBe(true);
    expect(validateObservationReceipt({ ...observationReceipt, evidenceVersion: "1" }).ok).toBe(
      false,
    );
    expect(
      validateObservationReceipt({ ...observationReceipt, startedAfterCommitSeq: -1 }).ok,
    ).toBe(false);
    expect(
      validateObservationReceipt({
        ...observationReceipt,
        startedAt: "2026-12-15T02:00:00Z",
        observedAt: "2026-12-15T01:00:00Z",
      }).ok,
    ).toBe(false);
    expect(validateObservationReceipt({ ...observationReceipt, adapterProvenance: "" }).ok).toBe(
      false,
    );
    expect(
      validateVerifiedObservation({
        snapshot: { ...snapshot, hash: "0".repeat(64) },
        receipt: { ...observationReceipt, snapshotHash: "0".repeat(64) },
      }).ok,
    ).toBe(false);
    expect(
      validateVerifiedObservation({
        snapshot,
        receipt: { ...observationReceipt, worldId: "other-world" },
      }).ok,
    ).toBe(false);
  });
});

describe("LlmPort boundary contracts", () => {
  it("validates ModelWorldState, TokenUsage, and LlmGenerateDesign input/output", () => {
    const worldState = {
      encoding: MODEL_WORLD_STATE_ENCODING,
      worldId: "creative-main",
      region,
      defaultBlock: "minecraft:air",
      exceptions: [{ position: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" }],
    };
    expect(isModelWorldState(worldState)).toBe(true);
    expect(validateModelWorldState(worldState)).toEqual(ok(worldState));

    // Exception equal to defaultBlock must be rejected
    expect(
      validateModelWorldState({
        ...worldState,
        exceptions: [{ position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" }],
      }).ok,
    ).toBe(false);
    // Out-of-bounds exception must return OUT_OF_BOUNDS
    const oob = validateModelWorldState({
      ...worldState,
      exceptions: [{ position: { x: 9, y: 0, z: 0 }, block: "minecraft:stone" }],
    });
    expect(oob.ok).toBe(false);
    if (!oob.ok) {
      expect(oob.error.code).toBe("OUT_OF_BOUNDS");
    }

    expect(isTokenUsage({ inputTokens: 120, outputTokens: 80 })).toBe(true);
    expect(validateTokenUsage({ inputTokens: -1, outputTokens: 0 }).ok).toBe(false);
    expect(validateTokenUsage({ inputTokens: 1.5, outputTokens: 0 }).ok).toBe(false);

    const controller = new AbortController();
    const input = {
      goal: "Build a tiny house",
      worldState,
      allowedBlocks: ["minecraft:stone", "minecraft:oak_planks"],
      remainingTokens: 8000,
      remainingCalls: 2,
      signal: controller.signal,
    };
    expect(validateLlmGenerateDesignInput(input).ok).toBe(true);
    expect(validateLlmGenerateDesignInput({ ...input, signal: {} }).ok).toBe(false);
    expect(validateLlmGenerateDesignInput({ ...input, remainingCalls: -1 }).ok).toBe(false);

    const output = {
      design: {
        schemaVersion: SCHEMA_VERSION,
        region,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" }],
      },
      usage: { inputTokens: 200, outputTokens: 150 },
    };
    expect(isLlmGenerateDesignOutput(output)).toBe(true);
    expect(validateLlmGenerateDesignOutput(output)).toEqual(ok(output));
    expect(validateLlmGenerateDesignOutput({ ...output, extra: 1 }).ok).toBe(false);
  });
});

describe("Approval, ExecutionSummary, Reconciliation, WorldGate, and TaskView contracts", () => {
  it("validates Approval and checks strict binding with stored BuildPlan", () => {
    expect(isApproval(approval)).toBe(true);
    expect(validateApproval(approval)).toEqual(ok(approval));
    expect(doesApprovalMatchPlan(approval, plan)).toBe(true);

    expect(doesApprovalMatchPlan({ ...approval, planHash: "other-hash" }, plan)).toBe(false);
    expect(doesApprovalMatchPlan({ ...approval, taskId: "task-2" }, plan)).toBe(false);
    expect(doesApprovalMatchPlan({ ...approval, policyVersion: "policy-v2" }, plan)).toBe(false);
    expect(doesApprovalMatchPlan({ ...approval, snapshotHash: "snap-hash-2" }, plan)).toBe(false);
    expect(doesApprovalMatchPlan({ ...approval, worldId: "other-world" }, plan)).toBe(false);

    expect(validateApproval({ ...approval, principalId: "" }).ok).toBe(false);
    expect(validateApproval({ ...approval, expiresAt: "2026-12-15T10:05:00+09:00" }).ok).toBe(
      false,
    );
    expect(validateApproval({ ...approval, extra: 1 }).ok).toBe(false);
  });

  it("validates revision and rejects 0, negative, decimal, string, NaN, and Infinity", () => {
    expect(isRevision(1)).toBe(true);
    expect(validateRevision(42)).toEqual(ok(42));

    for (const bad of [0, -1, 1.5, "1", NaN, Infinity, -Infinity, null]) {
      expect(isRevision(bad)).toBe(false);
      expect(validateRevision(bad).ok).toBe(false);
    }
  });

  it("enforces ExecutionSummary outcome partitioning and status consistency", () => {
    const completed = {
      taskId: "task-1",
      executionId: "exec-1",
      status: "COMPLETED",
      confirmedApplied: ["task-1:op-0"],
      confirmedNotApplied: [],
      notIssued: [],
      unknown: [],
      targetMismatches: [],
      targetUnverified: [],
      recoveryExcluded: [],
      errors: [],
    };
    expect(isExecutionSummary(completed)).toBe(true);
    expect(validateExecutionSummary(completed)).toEqual(ok(completed));

    const partial = {
      ...completed,
      status: "PARTIAL",
      confirmedApplied: [],
      unknown: ["task-1:op-0"],
      targetUnverified: [{ x: 0, y: 0, z: 0 }],
      errors: [{ code: "WRITE_UNKNOWN", message: "lost response", retryable: false }],
    };
    expect(isExecutionSummary(partial)).toBe(true);

    const invalidSummaries = [
      // COMPLETED without executionId
      { ...completed, executionId: undefined },
      // COMPLETED with unknown write
      { ...completed, confirmedApplied: [], unknown: ["task-1:op-0"] },
      // COMPLETED with targetUnverified (final read failure cannot complete)
      { ...completed, targetUnverified: [{ x: 0, y: 0, z: 0 }] },
      // COMPLETED with targetMismatches
      { ...completed, targetMismatches: [{ x: 1, y: 0, z: 0 }] },
      // CANCELLED with confirmedApplied (must be PARTIAL)
      { ...completed, status: "CANCELLED" },
      // FAILED with unknown (must be PARTIAL)
      { ...completed, status: "FAILED", confirmedApplied: [], unknown: ["task-1:op-0"] },
      // Same operationId in two outcome lists
      { ...completed, status: "PARTIAL", notIssued: ["task-1:op-0"] },
      // Missing taskId
      { ...completed, taskId: "" },
    ];
    for (const candidate of invalidSummaries) {
      expect(validateExecutionSummary(candidate).ok).toBe(false);
    }
  });

  it("validates Reconciliation, TaskError, WorldGate, TaskReceipt, TaskView, and CancelTaskResult", () => {
    const recon = {
      checkedAt: "2026-12-15T01:10:00Z",
      writes: [{ operationId: "task-1:op-0", processing: "CLOSED", outcome: "UNKNOWN" }],
      targetMismatches: [],
      targetUnverified: [],
      recoveryExcluded: [
        {
          sourceOperationId: "task-1:op-0",
          position: { x: 0, y: 0, z: 0 },
          reason: "OWNERSHIP_UNPROVEN",
        },
      ],
      errors: [],
    };
    expect(isReconciliation(recon)).toBe(true);
    expect(
      validateReconciliation({
        ...recon,
        writes: [{ operationId: "task-1:op-0", processing: "PENDING", outcome: "APPLIED" }],
      }).ok,
    ).toBe(false);

    expect(
      isTaskError({
        phase: "EXECUTING",
        code: "WRITE_UNKNOWN",
        message: "unknown outcome",
        operationId: "task-1:op-0",
      }),
    ).toBe(true);
    expect(
      validateTaskError({ phase: "INVALID_PHASE", code: "WRITE_UNKNOWN", message: "bad" }).ok,
    ).toBe(false);
    expect(
      validateRecoveryExclusion({
        sourceOperationId: "op-1",
        position: { x: 0, y: 0, z: 0 },
        reason: "UNKNOWN_REASON",
      }).ok,
    ).toBe(false);

    const availableGate = { status: "AVAILABLE", unresolvedOperationIds: [], closureEvidence: [] };
    const quarantinedGate = {
      status: "QUARANTINED",
      unresolvedOperationIds: ["task-1:op-0"],
      closureEvidence: [],
    };
    expect(isWorldGate(availableGate)).toBe(true);
    expect(isWorldGate(quarantinedGate)).toBe(true);
    // Quarantined without cause or Available with unresolved cause must fail
    expect(
      validateWorldGate({ status: "QUARANTINED", unresolvedOperationIds: [], closureEvidence: [] })
        .ok,
    ).toBe(false);
    expect(
      validateWorldGate({
        status: "AVAILABLE",
        unresolvedOperationIds: ["task-1:op-0"],
        closureEvidence: [],
      }).ok,
    ).toBe(false);

    expect(isTaskReceipt({ taskId: "task-1", phase: "CREATED" })).toBe(true);
    expect(validateTaskReceipt({ taskId: "task-1", phase: "OBSERVING" }).ok).toBe(false);
    expect(validateTaskReceipt({ taskId: "", phase: "CREATED" }).ok).toBe(false);

    expect(isCancelTaskResult({ accepted: true })).toBe(true);
    expect(validateCancelTaskResult({ accepted: "true" }).ok).toBe(false);

    expect(validateTaskProgress({ planned: 1, confirmedApplied: 1, unknown: 1 }).ok).toBe(false);

    const taskView = {
      taskId: "task-1",
      phase: "AWAITING_APPROVAL",
      revision: 3,
      planHash: "plan-hash-1",
      plan,
      progress: { planned: 1, confirmedApplied: 0, unknown: 0 },
      worldGate: availableGate,
    };
    expect(isTaskView(taskView)).toBe(true);
    expect(validateTaskView(taskView)).toEqual(ok(taskView));

    // Invalid TaskView checks
    expect(validateTaskView({ ...taskView, revision: 0 }).ok).toBe(false);
    expect(validateTaskView({ ...taskView, phase: "EXECUTING" }).ok).toBe(false); // missing executionId
    expect(validateTaskView({ ...taskView, planHash: "wrong-hash" }).ok).toBe(false);
    expect(
      validateTaskView({ ...taskView, progress: { planned: 5, confirmedApplied: 0, unknown: 0 } })
        .ok,
    ).toBe(false);
    expect(validateTaskView({ ...taskView, unknownKey: 123 }).ok).toBe(false);
  });
});

describe("JournalPort contracts and bypass prevention", () => {
  it("validates TaskRegistration, StartExecutionInput, and ReleaseQuarantineInput", () => {
    const buildReg = {
      kind: "BUILD",
      request: { goal: "Build house", worldId: "creative-main", region },
    };
    const recReg = { kind: "RECOVERY", sourceTaskId: "task-1" };
    expect(isTaskRegistration(buildReg)).toBe(true);
    expect(isTaskRegistration(recReg)).toBe(true);
    expect(validateTaskRegistration({ kind: "RECOVERY", sourceTaskId: "" }).ok).toBe(false);
    expect(validateTaskRegistration({ kind: "BUILD", sourceTaskId: "task-1" }).ok).toBe(false);

    const startInput = {
      taskId: "task-1",
      approvalId: "appr-1",
      principalId: "local-user",
      expectedRevision: 3,
    };
    expect(isStartExecutionInput(startInput)).toBe(true);
    expect(validateStartExecutionInput({ ...startInput, expectedRevision: 0 }).ok).toBe(false);
    expect(validateStartExecutionInput({ ...startInput, approvalId: "" }).ok).toBe(false);

    const closureInput = { worldId: "creative-main", closed: closedWrite };
    expect(isRecordClosureVerifiedInput(closureInput)).toBe(true);
    expect(
      validateRecordClosureVerifiedInput({
        worldId: "other-world",
        closed: closedWrite,
      }).ok,
    ).toBe(false);

    const releaseInput = {
      worldId: "creative-main",
      closed: [closedWrite],
      observations: [verifiedObservation],
    };
    expect(isReleaseQuarantineInput(releaseInput)).toBe(true);
    expect(validateReleaseQuarantineInput({ ...releaseInput, closed: [] }).ok).toBe(false);
    expect(validateReleaseQuarantineInput({ ...releaseInput, observations: [] }).ok).toBe(false);
    expect(
      validateReleaseQuarantineInput({
        ...releaseInput,
        closed: [{ ...closedWrite, worldId: "other-world" }],
      }).ok,
    ).toBe(false);
    expect(
      validateReleaseQuarantineInput({
        ...releaseInput,
        observations: [
          {
            snapshot: {
              ...snapshot,
              worldId: "other-world",
              hash: computeSnapshotHash({ worldId: "other-world", region, cells: snapshotCells }),
            },
            receipt: {
              ...observationReceipt,
              worldId: "other-world",
              snapshotHash: computeSnapshotHash({
                worldId: "other-world",
                region,
                cells: snapshotCells,
              }),
            },
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it("blocks EXECUTION_STARTED, CLOSURE_VERIFIED, WORLD_GATE, REGISTERED, REVALIDATING, and v1 events via general append", () => {
    expect(JOURNAL_EVENT_KINDS).toHaveLength(10);
    expect(APPENDABLE_JOURNAL_EVENT_KINDS).toHaveLength(7);
    expect(isJournalEventKind("EXECUTION_STARTED")).toBe(true);
    expect(isJournalEventKind("CLOSURE_VERIFIED")).toBe(true);
    expect(isJournalEventKind("WORLD_GATE")).toBe(true);
    expect(isAppendableJournalEventKind("EXECUTION_STARTED")).toBe(false);
    expect(isAppendableJournalEventKind("CLOSURE_VERIFIED")).toBe(false);
    expect(isAppendableJournalEventKind("WORLD_GATE")).toBe(false);

    const bypassAttempts = [
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-1",
        at: "2026-12-15T01:01:00Z",
        kind: "EXECUTION_STARTED",
        payload: {
          executionId: "exec-1",
          approvalId: "appr-1",
          principalId: "local-user",
          planHash: "plan-hash-1",
          policyVersion: "policy-v1",
          startedAt: "2026-12-15T01:01:00Z",
          phase: "REVALIDATING",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-closure",
        at: "2026-12-15T01:01:00Z",
        kind: "CLOSURE_VERIFIED",
        payload: {
          worldId: "creative-main",
          operationId: "task-1:op-0",
          closureCommitSeq: 2,
          closed: closedWrite,
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-2",
        at: "2026-12-15T01:01:00Z",
        kind: "WORLD_GATE",
        payload: {
          action: "RELEASED",
          worldId: "creative-main",
          closed: [closedWrite],
          observations: [verifiedObservation],
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-3",
        at: "2026-12-15T01:01:00Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "REVALIDATING",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-4",
        at: "2026-12-15T01:01:00Z",
        kind: "TASK",
        payload: {
          eventType: "REGISTERED",
          phase: "CREATED",
          kind: "BUILD",
          worldId: "creative-main",
          principalId: "local-user",
          requestId: "req-1",
          inputDigest: "digest-1",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-5",
        at: "2026-12-15T01:01:00Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CANCELLING",
          toPhase: "AWAITING_APPROVAL",
        },
      },
      // Legacy v1 schemaVersion on JournalAppend must be rejected
      {
        schemaVersion: SCHEMA_VERSION,
        eventId: "ev-legacy-v1",
        at: "2026-12-15T01:01:00Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CREATED",
          toPhase: "OBSERVING",
        },
      },
      // Caller cannot supply sequence or taskId in JournalAppend
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-6",
        taskId: "task-1",
        sequence: 99,
        at: "2026-12-15T01:01:00Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CREATED",
          toPhase: "OBSERVING",
        },
      },
    ];

    for (const attempt of bypassAttempts) {
      const res = validateJournalAppend(attempt);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_INPUT");
      }
    }
  });

  it("validates appendable WRITE_INTENT and all four WRITE_RESULT outcomes strictly", () => {
    const writeIntent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-intent-1",
      at: "2026-12-15T01:01:01Z",
      kind: "WRITE_INTENT",
      payload: {
        worldId: "creative-main",
        executionId: "exec-1",
        operationId: "task-1:op-0",
        position: { x: 0, y: 0, z: 0 },
        before: "minecraft:air",
        after: "minecraft:stone",
        planHash: "plan-hash-1",
      },
    };
    expect(isJournalAppend(writeIntent)).toBe(true);

    const validResults = [
      { executionId: "exec-1", operationId: "op-1", outcome: "APPLIED", ownershipEvidence: "ev-1" },
      {
        executionId: "exec-1",
        operationId: "op-2",
        outcome: "NOT_APPLIED",
        reason: "WORLD_CONFLICT",
      },
      { executionId: "exec-1", operationId: "op-3", outcome: "NOT_ISSUED", reason: "CANCELLED" },
      { executionId: "exec-1", operationId: "op-4", outcome: "UNKNOWN", reason: "WRITE_UNKNOWN" },
    ];
    for (const payload of validResults) {
      expect(
        isJournalAppend({
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-${payload.operationId}`,
          at: "2026-12-15T01:01:02Z",
          kind: "WRITE_RESULT",
          payload,
        }),
      ).toBe(true);
    }

    const invalidResults = [
      { executionId: "exec-1", operationId: "op-1", outcome: "APPLIED", reason: "CANCELLED" },
      {
        executionId: "exec-1",
        operationId: "op-2",
        outcome: "NOT_APPLIED",
        ownershipEvidence: "ev-1",
      },
      { executionId: "exec-1", operationId: "op-3", outcome: "NOT_ISSUED" },
      { executionId: "exec-1", operationId: "op-4", outcome: "UNKNOWN" },
      {
        executionId: "exec-1",
        operationId: "op-5",
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
        ownershipEvidence: "ev-1",
      },
    ];
    for (const payload of invalidResults) {
      expect(
        validateJournalAppend({
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-bad-result",
          at: "2026-12-15T01:01:02Z",
          kind: "WRITE_RESULT",
          payload,
        }).ok,
      ).toBe(false);
    }
  });

  it("validates stored JournalEvent v2 including REGISTERED, EXECUTION_STARTED, CLOSURE_VERIFIED, and WORLD_GATE", () => {
    const registeredEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-1",
      taskId: "task-1",
      sequence: 1,
      at: "2026-12-15T01:00:00Z",
      kind: "TASK",
      payload: {
        eventType: "REGISTERED",
        phase: "CREATED",
        kind: "BUILD",
        worldId: "creative-main",
        principalId: "local-user",
        requestId: "req-1",
        inputDigest: "sha256:abc",
      },
    };
    const startedEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-2",
      taskId: "task-1",
      sequence: 2,
      at: "2026-12-15T01:01:00Z",
      kind: "EXECUTION_STARTED",
      payload: {
        executionId: "exec-1",
        approvalId: "appr-1",
        principalId: "local-user",
        planHash: "plan-hash-1",
        policyVersion: "policy-v1",
        startedAt: "2026-12-15T01:01:00Z",
        phase: "REVALIDATING",
      },
    };
    const closureVerifiedEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-3a",
      taskId: "task-1",
      sequence: 3,
      at: "2026-12-15T01:01:05Z",
      kind: "CLOSURE_VERIFIED",
      payload: {
        worldId: "creative-main",
        operationId: "task-1:op-0",
        closureCommitSeq: 3,
        closed: closedWrite,
      },
    };
    const gateQuarantinedEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-3",
      taskId: "task-1",
      sequence: 3,
      at: "2026-12-15T01:01:10Z",
      kind: "WORLD_GATE",
      payload: {
        action: "QUARANTINED",
        worldId: "creative-main",
        operationId: "task-1:op-0",
        reason: "WRITE_UNKNOWN",
      },
    };
    const gateReleasedEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-4",
      taskId: "task-1",
      sequence: 4,
      at: "2026-12-15T01:02:00Z",
      kind: "WORLD_GATE",
      payload: {
        action: "RELEASED",
        worldId: "creative-main",
        closed: [closedWrite],
        observations: [verifiedObservation],
      },
    };

    expect(isJournalEvent(registeredEvent)).toBe(true);
    expect(isJournalEvent(startedEvent)).toBe(true);
    expect(isJournalEvent(closureVerifiedEvent)).toBe(true);
    expect(isJournalEvent(gateQuarantinedEvent)).toBe(true);
    expect(isJournalEvent(gateReleasedEvent)).toBe(true);

    // Invalid JournalEvents (including legacy schemaVersion "1")
    expect(validateJournalEvent({ ...registeredEvent, schemaVersion: SCHEMA_VERSION }).ok).toBe(
      false,
    );
    expect(validateJournalEvent({ ...registeredEvent, sequence: 0 }).ok).toBe(false);
    expect(validateJournalEvent({ ...registeredEvent, taskId: "" }).ok).toBe(false);
    expect(validateJournalEvent({ ...startedEvent, at: "not-utc" }).ok).toBe(false);
    expect(
      validateJournalEvent({
        ...registeredEvent,
        payload: { ...registeredEvent.payload, kind: "RECOVERY" }, // missing sourceTaskId
      }).ok,
    ).toBe(false);
    expect(
      validateJournalEvent({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-plan-mismatch",
        taskId: "task-other",
        sequence: 5,
        at: "2026-12-15T01:00:05Z",
        kind: "PLAN",
        payload: { plan },
      }).ok,
    ).toBe(false);
  });
});
