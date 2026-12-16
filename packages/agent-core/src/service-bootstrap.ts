import {
  type DomainError,
  type JournalPort,
  type QuarantinedWriteRef,
  type Result,
  type WorldLockPort,
  type WorldOwnershipLease,
} from "@voxelmind/shared";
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
  now?: () => string;
  onOwnershipLost?: (event: Readonly<{ canonicalWorldId: string; error: DomainError }>) => void;
}>;
