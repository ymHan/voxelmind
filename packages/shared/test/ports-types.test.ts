import type {
  AppendEventResult,
  Approval,
  BuildPlan,
  CancelTaskResult,
  ClosedWrite,
  ExecutionSummary,
  JournalAppend,
  JournalEvent,
  JournalPort,
  LlmGenerateDesignInput,
  LlmGenerateDesignOutput,
  LlmPort,
  ObservationReceipt,
  Operation,
  OwnershipVerificationResult,
  QuarantinedWriteRef,
  RecordClosureVerifiedInput,
  RecordClosureVerifiedResult,
  RecoveryGuard,
  Region,
  RegisterTaskResult,
  ReleaseQuarantineInput,
  ReleaseQuarantineResult,
  Result,
  Snapshot,
  StartExecutionInput,
  StartExecutionResult,
  TaskPhaseChangedPayload,
  TaskReceipt,
  TaskRegistration,
  TaskRequest,
  TaskService,
  TaskView,
  VerifiedObservation,
  WorldCapabilities,
  WorldPort,
  WriteDispatch,
  WriteReceipt,
  WriteResolution,
  WriteResultJournalPayload,
} from "@voxelmind/shared";
import { describe, expectTypeOf, it } from "vitest";

describe("Port and contract TypeScript conformance", () => {
  it("matches WorldPort, LlmPort, TaskService, and JournalPort method signatures", () => {
    expectTypeOf<WorldPort["capabilities"]>().toEqualTypeOf<() => WorldCapabilities>();
    expectTypeOf<WorldPort["read"]>().toEqualTypeOf<
      (worldId: string, region: Region, signal: AbortSignal) => Promise<Result<Snapshot>>
    >();
    expectTypeOf<WorldPort["apply"]>().toEqualTypeOf<
      (
        worldId: string,
        operation: Operation,
        dispatch: WriteDispatch,
        signal: AbortSignal,
        recovery?: RecoveryGuard,
      ) => Promise<Result<WriteReceipt>>
    >();
    expectTypeOf<WorldPort["resolve"]>().toEqualTypeOf<
      (
        worldId: string,
        operationId: string,
        signal: AbortSignal,
      ) => Promise<Result<WriteResolution>>
    >();
    expectTypeOf<WorldPort["verifyOwnership"]>().toEqualTypeOf<
      (
        worldId: string,
        operation: Operation,
        evidence: string,
        signal: AbortSignal,
      ) => Promise<Result<OwnershipVerificationResult>>
    >();

    expectTypeOf<LlmPort["generateDesign"]>().toEqualTypeOf<
      (input: LlmGenerateDesignInput) => Promise<Result<LlmGenerateDesignOutput>>
    >();

    expectTypeOf<TaskService["prepare"]>().toEqualTypeOf<
      (request: TaskRequest, requestId: string, signal: AbortSignal) => Promise<Result<TaskReceipt>>
    >();
    expectTypeOf<TaskService["execute"]>().toEqualTypeOf<
      (
        taskId: string,
        approvalId: string,
        signal: AbortSignal,
      ) => Promise<Result<ExecutionSummary | TaskView>>
    >();
    expectTypeOf<TaskService["cancel"]>().toEqualTypeOf<
      (taskId: string) => Promise<Result<CancelTaskResult>>
    >();
    expectTypeOf<TaskService["get"]>().toEqualTypeOf<
      (taskId: string) => Promise<Result<TaskView>>
    >();
    expectTypeOf<TaskService["prepareRecovery"]>().toEqualTypeOf<
      (taskId: string, requestId: string, signal: AbortSignal) => Promise<Result<TaskReceipt>>
    >();

    expectTypeOf<JournalPort["register"]>().toEqualTypeOf<
      (
        input: TaskRegistration,
        principalId: string,
        requestId: string,
      ) => Promise<Result<RegisterTaskResult>>
    >();
    expectTypeOf<JournalPort["append"]>().toEqualTypeOf<
      (
        taskId: string,
        expectedRevision: number,
        event: JournalAppend,
      ) => Promise<Result<AppendEventResult>>
    >();
    expectTypeOf<JournalPort["startExecution"]>().toEqualTypeOf<
      (input: StartExecutionInput) => Promise<Result<StartExecutionResult>>
    >();
    expectTypeOf<JournalPort["getCommitSeq"]>().toEqualTypeOf<
      (worldId: string) => Promise<Result<number>>
    >();
    expectTypeOf<JournalPort["recordClosureVerified"]>().toEqualTypeOf<
      (input: RecordClosureVerifiedInput) => Promise<Result<RecordClosureVerifiedResult>>
    >();
    expectTypeOf<JournalPort["listUnfinished"]>().toEqualTypeOf<
      (worldId: string) => Promise<Result<readonly string[]>>
    >();
    expectTypeOf<JournalPort["listQuarantined"]>().toEqualTypeOf<
      (worldId: string) => Promise<Result<readonly QuarantinedWriteRef[]>>
    >();
    expectTypeOf<JournalPort["releaseQuarantine"]>().toEqualTypeOf<
      (input: ReleaseQuarantineInput) => Promise<Result<ReleaseQuarantineResult>>
    >();
    expectTypeOf<JournalPort["read"]>().toEqualTypeOf<
      (taskId: string) => Promise<Result<readonly JournalEvent[]>>
    >();
  });

  it("enforces safety invariants at the TypeScript type level", () => {
    // 1. TaskReceipt fixes phase to "CREATED"
    expectTypeOf<TaskReceipt["phase"]>().toEqualTypeOf<"CREATED">();

    // 2. JournalAppend excludes EXECUTION_STARTED, CLOSURE_VERIFIED, and WORLD_GATE
    expectTypeOf<JournalAppend["kind"]>().not.toExtend<"EXECUTION_STARTED">();
    expectTypeOf<JournalAppend["kind"]>().not.toExtend<"CLOSURE_VERIFIED">();
    expectTypeOf<JournalAppend["kind"]>().not.toExtend<"WORLD_GATE">();

    // 3. ObservationReceipt & VerifiedObservation carry v2 evidence contract
    expectTypeOf<ObservationReceipt["evidenceVersion"]>().toEqualTypeOf<"2">();
    expectTypeOf<ClosedWrite["evidenceVersion"]>().toEqualTypeOf<"2">();
    expectTypeOf<VerifiedObservation["receipt"]>().toEqualTypeOf<ObservationReceipt>();

    // Compile-time negative checks verified by `tsc -p tsconfig.typecheck.json --noEmit`
    const checkNegativeTypes = (
      _approval: Approval,
      _plan: BuildPlan,
      _closed: ClosedWrite,
      startEvent: Extract<JournalEvent, { kind: "EXECUTION_STARTED" }>,
      closureEvent: Extract<JournalEvent, { kind: "CLOSURE_VERIFIED" }>,
      gateEvent: Extract<JournalEvent, { kind: "WORLD_GATE" }>,
    ): void => {
      const closureCandidate = {
        schemaVersion: closureEvent.schemaVersion,
        eventId: closureEvent.eventId,
        at: closureEvent.at,
        kind: closureEvent.kind,
        payload: closureEvent.payload,
      };
      // @ts-expect-error CLOSURE_VERIFIED cannot be appended via JournalAppend
      const badClosureAppend: JournalAppend = closureCandidate;
      void badClosureAppend;
      const startCandidate = {
        schemaVersion: startEvent.schemaVersion,
        eventId: startEvent.eventId,
        at: startEvent.at,
        kind: startEvent.kind,
        payload: startEvent.payload,
      };
      // @ts-expect-error EXECUTION_STARTED cannot be appended via JournalAppend
      const badStartAppend: JournalAppend = startCandidate;

      const gateCandidate = {
        schemaVersion: gateEvent.schemaVersion,
        eventId: gateEvent.eventId,
        at: gateEvent.at,
        kind: gateEvent.kind,
        payload: gateEvent.payload,
      };
      // @ts-expect-error WORLD_GATE cannot be appended via JournalAppend
      const badGateAppend: JournalAppend = gateCandidate;

      const badRevalidatingTransition: TaskPhaseChangedPayload = {
        eventType: "PHASE_CHANGED",
        fromPhase: "AWAITING_APPROVAL",
        // @ts-expect-error REVALIDATING transition cannot be submitted via TaskPhaseChangedPayload
        toPhase: "REVALIDATING",
      };

      const badTerminalFrom: TaskPhaseChangedPayload = {
        eventType: "PHASE_CHANGED",
        // @ts-expect-error Terminal phase cannot be fromPhase in TaskPhaseChangedPayload
        fromPhase: "COMPLETED",
        toPhase: "FAILED",
      };

      const badReceipt: WriteReceipt = {
        operationId: "op-1",
        outcome: "NOT_APPLIED",
        // @ts-expect-error NOT_APPLIED WriteReceipt cannot carry ownershipEvidence
        ownershipEvidence: "ev-1",
      };

      // @ts-expect-error PENDING WriteResolution must have outcome "UNKNOWN"
      const badResolution: WriteResolution = {
        operationId: "op-1",
        processing: "PENDING",
        outcome: "APPLIED",
      };

      // @ts-expect-error UNKNOWN WriteResultJournalPayload requires a reason ErrorCode
      const badUnknownResult: WriteResultJournalPayload = {
        executionId: "exec-1",
        operationId: "op-1",
        outcome: "UNKNOWN",
      };

      void [
        badStartAppend,
        badGateAppend,
        badRevalidatingTransition,
        badTerminalFrom,
        badReceipt,
        badResolution,
        badUnknownResult,
      ];
    };

    expectTypeOf(checkNegativeTypes).toBeFunction();
  });
});
