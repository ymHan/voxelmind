import { type ExecutionTraceEvent } from "@voxelmind/build-engine";
import {
  type DomainError,
  type JournalPort,
  type LlmPort,
  type Policy,
  type QuarantinedWriteRef,
  type Result,
  type WorldLockPort,
  type WorldOwnershipLease,
  type WorldPort,
} from "@voxelmind/shared";
import { type UserConfirmationVerifier } from "./approval.js";
import { type MonotonicWallClock, type TimerScheduler } from "./clock.js";
import { type EvaluationHandoffHook } from "./execution-runner.js";
import { type ExecutionHandoffHook } from "./execution-start.js";
import { type TaskAuditSink } from "./observability.js";
import { type WorldRegistry } from "./world-registry.js";

export type ManagedJournalHealthStatus =
  "CLOSED" | "READY" | "STORE_UNCERTAIN" | "READ_ONLY_CORRUPTED";

export type ManagedJournalHealth = Readonly<{
  status: ManagedJournalHealthStatus;
  canonicalWorldId: string;
  worldKey: string;
  commitSeq: number;
  lastError?: DomainError;
}>;

/**
 * Abstract journal lifecycle port consumed by AgentCoreService.
 * Concrete FileJournal instances are constructed exclusively by the service assembly layer.
 */
export interface ManagedWorldJournal extends JournalPort {
  open(): Promise<Result<ManagedJournalHealth>>;
  close(): Promise<Result<true>>;
  getHealth(): ManagedJournalHealth;
}

export type WorldJournalFactoryInput = Readonly<{
  dataDir: string;
  canonicalWorldId: string;
  ownership: WorldOwnershipLease;
  onOwnershipLost: (error: DomainError) => void;
}>;

export type WorldJournalFactory = (input: WorldJournalFactoryInput) => Result<ManagedWorldJournal>;

export type WorldRestartRecoverySummary = Readonly<{
  worldId: string;
  interruptedTaskIds: readonly string[];
  remainingUnfinishedTaskIds: readonly string[];
  quarantinedWrites: readonly QuarantinedWriteRef[];
  worldQuarantined: boolean;
}>;

export type WorldRestartRecoverer = (
  input: Readonly<{
    journal: ManagedWorldJournal;
    worldId: string;
  }>,
) => Promise<Result<WorldRestartRecoverySummary>>;

export type StorageEnvironmentValidator = (dataDir: string) => Result<true>;

export type WorldPortResolver = (canonicalWorldId: string) => Result<WorldPort>;
export type PolicyResolver = (canonicalWorldId: string) => Result<Policy>;

export type AgentCoreServiceConfig = Readonly<{
  dataDir: string;
  principalId: string;
  registry: WorldRegistry;
  /**
   * Subset of registered worlds to initialize on startup. Defaults to all worlds in registry.
   */
  initialWorldIds?: readonly string[];
  worldLockPort: WorldLockPort;
  journalFactory: WorldJournalFactory;
  restartRecoverer: WorldRestartRecoverer;
  validateStorageEnvironment?: StorageEnvironmentValidator;
  /**
   * Optional M2 05 preparation ports. When provided, TaskService.prepare() runs the full
   * OBSERVING -> PLANNING -> VALIDATING -> AWAITING_APPROVAL preparation lifecycle.
   * When omitted (e.g. minimal bootstrap mode), prepare() returns explicit UNSUPPORTED.
   */
  worldPort?: WorldPort;
  worldPortResolver?: WorldPortResolver;
  llmPort?: LlmPort;
  policyProvider?: PolicyResolver;
  /**
   * Optional trusted user confirmation boundary verifier (M2 06).
   * Never defaults to an auto-approving implementation; omitting it causes issueApproval()
   * to fail closed with FORBIDDEN.
   */
  userConfirmationVerifier?: UserConfirmationVerifier;
  /**
   * Optional monotonic + wall clock and timer scheduler for deterministic expiration and
   * execution budget testing without real wall-clock sleeps.
   */
  clock?: MonotonicWallClock;
  timerScheduler?: TimerScheduler;
  /**
   * Optional M2 07 sequential block execution flag.
   * Defaults to false so M2 06 execution-start boundary setups preserve 0-write behavior.
   * When true (and onRevalidationSucceeded is not overridden), hands off ValidatedExecutionHandoff
   * via a single-use ExecutionOwnershipGrant to ExecutionRunner (REVALIDATING -> EXECUTING -> EVALUATING).
   */
  enableSequentialExecution?: boolean;
  /**
   * Optional M2 06/07 execution handoff hook invoked strictly after REVALIDATING succeeds.
   */
  onRevalidationSucceeded?: ExecutionHandoffHook;
  /**
   * Optional M2 07 -> M2 09 evaluation handoff hook invoked strictly after all operations succeed
   * and task durably transitions to EVALUATING.
   */
  onExecutionReadyForEvaluation?: EvaluationHandoffHook;
  /**
   * Optional causal execution trace observer for testing / diagnostics.
   */
  onExecutionTrace?: (event: ExecutionTraceEvent) => void;
  /**
   * Optional NFR-07 structured task/execution audit sink (all secrets redacted before emission).
   */
  onAuditLog?: TaskAuditSink;
  /**
   * Optional explicit secret literals (e.g. session tokens or runtime credentials) that MUST
   * always be masked as `[REDACTED]` in audit logs and sanitized error messages.
   */
  secretValuesToRedact?: readonly string[];
  now?: () => string;
  onOwnershipLost?: (event: Readonly<{ canonicalWorldId: string; error: DomainError }>) => void;
}>;
