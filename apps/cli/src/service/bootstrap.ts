import fs from "node:fs";
import path from "node:path";
import {
  AgentCoreService,
  WorldRegistry,
  type ActiveExecutionScope,
  type ActiveRecoveryVerificationScope,
  type EvaluationHandoffHook,
  type EvaluationTraceEvent,
  type ExecutionHandoffHook,
  type ExecutionTraceEvent,
  type ManagedWorldBootstrapRecord,
  type MonotonicWallClock,
  type PolicyResolver,
  type ReconciliationTraceEvent,
  type ServiceStartReport,
  type TaskAuditSink,
  type TimerScheduler,
  type TrustedWorldConfig,
  type UserConfirmationVerifier,
  type WorldPortResolver,
} from "@voxelmind/agent-core";
import {
  FileJournal,
  createNodeStorageIo,
  recoverWorldOnRestart,
  validateFilesystemSupport,
  type StorageIo,
} from "@voxelmind/journal-store";
import {
  err,
  errFrom,
  ok,
  type ClosureProofVerifier,
  type DomainError,
  type IpcServiceStatusResult,
  type IpcTaskReconcileResult,
  type LlmPort,
  type LlmAttemptFactory,
  type LlmProviderStatus,
  type ObservationProvenanceVerifier,
  type Result,
  type ServiceLifecycleState,
  type WorldPort,
} from "@voxelmind/shared";
import {
  LinuxFlockWorldLockPort,
  acquireServiceEndpointLock,
  type LinuxFlockWorldLockOptions,
  type ServiceEndpointLockHandle,
} from "@voxelmind/world-lock";
import {
  ensureSecureRuntimeDirectory,
  resolveRuntimePaths,
  type RuntimePaths,
} from "./runtime-paths.js";
import { UdsIpcServer } from "./server.js";
import {
  createSessionToken,
  resolveOsPrincipalId,
  writeSessionTokenFileAtomic,
} from "./session.js";

export type ServiceModel = Readonly<{
  port: LlmAttemptFactory | undefined;
  authorize(goal: string): Result<void>;
  status(): LlmProviderStatus;
  close(): void;
}>;

export type LocalTaskServiceOptions = Readonly<{
  dataDir: string;
  runtimeDir: string;
  worlds: readonly TrustedWorldConfig[];
  initialWorldIds?: readonly string[];
  worldLockOptions?: LinuxFlockWorldLockOptions;
  worldPort?: WorldPort;
  worldPortResolver?: WorldPortResolver;
  llmPort?: LlmPort | LlmAttemptFactory;
  openModel?: () => Result<ServiceModel>;
  policyProvider?: PolicyResolver;
  userConfirmationVerifier?: UserConfirmationVerifier;
  clock?: MonotonicWallClock;
  timerScheduler?: TimerScheduler;
  enableSequentialExecution?: boolean;
  enableFinalEvaluation?: boolean;
  enableRestartReconciliation?: boolean;
  onRevalidationSucceeded?: ExecutionHandoffHook;
  onExecutionReadyForEvaluation?: EvaluationHandoffHook;
  onExecutionTrace?: (event: ExecutionTraceEvent) => void;
  onEvaluationTrace?: (event: EvaluationTraceEvent) => void;
  onReconciliationTrace?: (event: ReconciliationTraceEvent) => void;
  onAuditLog?: TaskAuditSink;
  onExecutionScopeChanged?: (scope: ActiveExecutionScope | undefined) => void;
  onRecoveryVerificationScopeChanged?: (scope: ActiveRecoveryVerificationScope | undefined) => void;
  /**
   * Optional hook invoked strictly AFTER service.lock + AgentCoreService.start() (world locks +
   * FileJournal + restart recovery) succeed and BEFORE session.token / UdsIpcServer open.
   * Ensures external bridge handshakes NEVER run before exclusive OS locks are acquired.
   */
  onAfterCoreStarted?: () => Promise<Result<true>>;
  /**
   * Optional hook to enrich `service.status` with profile/bridge metadata.
   */
  enrichServiceStatus?: (
    status: IpcServiceStatusResult,
  ) => Promise<Result<IpcServiceStatusResult>> | Result<IpcServiceStatusResult>;
  secretValuesToRedact?: readonly string[];
  closureProofVerifier?: ClosureProofVerifier;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  storageIo?: StorageIo;
  onAfterJournalCommit?: (commitSeq: number) => DomainError | undefined;
  maxMessageBytes?: number;
  maxConnections?: number;
  idleTimeoutMs?: number;
  installSignalHandlers?: boolean;
  now?: () => string;
  onStopRequested?: () => void;
  onEmergencyShutdown?: (event: Readonly<{ canonicalWorldId: string; error: DomainError }>) => void;
}>;

export type LocalTaskServiceStarted = Readonly<{
  report: ServiceStartReport;
  runtimePaths: RuntimePaths;
  principalId: string;
}>;

/**
 * Concrete local task service assembly host (apps/cli service entrypoint).
 * ONLY this layer instantiates concrete LinuxFlockWorldLockPort, FileJournal,
 * recoverWorldOnRestart, and UdsIpcServer and wires them into AgentCoreService.
 */
export class LocalTaskServiceHost {
  private readonly options: LocalTaskServiceOptions;
  private readonly principalId: string;

  private runtimePaths: RuntimePaths | undefined;
  private serviceLock: ServiceEndpointLockHandle | undefined;
  private agentCore: AgentCoreService | undefined;
  private model: ServiceModel | undefined;
  private ipcServer: UdsIpcServer | undefined;
  private ownsTokenFile = false;
  private shutdownPromise: Promise<Result<true>> | undefined;
  private sigtermListener: (() => void) | undefined;

  constructor(options: LocalTaskServiceOptions) {
    this.options = options;
    this.principalId = resolveOsPrincipalId();
  }

  getPrincipalId(): string {
    return this.principalId;
  }

  getRuntimePaths(): RuntimePaths | undefined {
    return this.runtimePaths;
  }

  getLifecycleState(): ServiceLifecycleState {
    if (this.agentCore === undefined) {
      return "STOPPED";
    }
    return this.agentCore.getLifecycleState();
  }

  getAgentCore(): AgentCoreService | undefined {
    return this.agentCore;
  }

  getActiveConnectionCount(): number {
    return this.ipcServer?.getActiveConnectionCount() ?? 0;
  }

  async attachWorld(rawWorldId: string): Promise<Result<ManagedWorldBootstrapRecord>> {
    if (this.agentCore === undefined) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not started");
    }
    return this.agentCore.attachWorld(rawWorldId);
  }

  /**
   * Startup sequence guaranteeing service endpoint protection and lock-before-journal order:
   * 1. Validate WorldRegistry & runtime directory paths (including 107-byte sun_path check)
   * 2. Acquire exclusive OS flock on <runtimeDir>/service.lock BEFORE touching service.sock/token
   * 3. Start AgentCoreService (per-world OS flock -> FileJournal.open -> recoverWorldOnRestart)
   * 4. Generate fresh 32-byte CSPRNG session.token (0600 atomic write)
   * 5. Clean provably stale service.sock and bind 0600 UDS NDJSON IPC server
   */
  async start(): Promise<Result<LocalTaskServiceStarted>> {
    if (
      this.ipcServer !== undefined &&
      this.agentCore !== undefined &&
      this.runtimePaths !== undefined
    ) {
      const coreReport = await this.agentCore.start();
      if (coreReport.ok) {
        return ok({
          report: coreReport.value,
          runtimePaths: this.runtimePaths,
          principalId: this.principalId,
        });
      }
    }

    const registryRes = WorldRegistry.create(this.options.worlds);
    if (!registryRes.ok) {
      return registryRes;
    }

    const runtimePathsRes = resolveRuntimePaths(this.options.runtimeDir);
    if (!runtimePathsRes.ok) {
      return runtimePathsRes;
    }
    const runtimePaths = runtimePathsRes.value;

    const runtimeDirRes = ensureSecureRuntimeDirectory(runtimePaths.runtimeDir);
    if (!runtimeDirRes.ok) {
      return runtimeDirRes;
    }

    // Acquire exclusive endpoint service lock FIRST — protects active service's socket & token!
    const svcLockRes = acquireServiceEndpointLock({
      runtimeDir: runtimePaths.runtimeDir,
      ...(this.options.worldLockOptions !== undefined
        ? { options: this.options.worldLockOptions }
        : {}),
    });
    if (!svcLockRes.ok) {
      return svcLockRes;
    }
    this.serviceLock = svcLockRes.value;
    this.runtimePaths = runtimePaths;

    if (this.options.openModel) {
      const opened = this.options.openModel();
      if (!opened.ok) {
        await this.cleanupAfterStartFailure();
        return opened;
      }
      this.model = opened.value;
    }
    const llmPort = this.model ? this.model.port : this.options.llmPort;
    const storageIo = this.options.storageIo ?? createNodeStorageIo();
    const worldLockPort = new LinuxFlockWorldLockPort(this.options.worldLockOptions);

    const clockOpt = this.options.clock;
    const journalClock =
      clockOpt !== undefined
        ? {
            now: () => clockOpt.nowIso(),
            nowMs: () => clockOpt.nowWallMs(),
          }
        : undefined;

    // Pre-generate fresh 32-byte CSPRNG session token so its literal value is registered in
    // secret redaction BEFORE any service operations run (file is still written ONLY after core.start()).
    const { rawToken, manager: tokenManager } = createSessionToken();
    const secretsToRedact = [rawToken, ...(this.options.secretValuesToRedact ?? [])];

    const core = new AgentCoreService({
      dataDir: path.resolve(this.options.dataDir),
      principalId: this.principalId,
      registry: registryRes.value,
      ...(this.options.initialWorldIds !== undefined
        ? { initialWorldIds: this.options.initialWorldIds }
        : {}),
      worldLockPort,
      validateStorageEnvironment: (dataDir) => {
        const fsRes = validateFilesystemSupport(storageIo, dataDir);
        if (!fsRes.ok) {
          return fsRes;
        }
        return ok(true);
      },
      journalFactory: (input) => {
        const journal = new FileJournal({
          dataDir: input.dataDir,
          canonicalWorldId: input.canonicalWorldId,
          ownership: input.ownership,
          onOwnershipLost: input.onOwnershipLost,
          io: storageIo,
          ...(this.options.closureProofVerifier !== undefined
            ? { closureProofVerifier: this.options.closureProofVerifier }
            : {}),
          ...(this.options.observationProvenanceVerifier !== undefined
            ? { observationProvenanceVerifier: this.options.observationProvenanceVerifier }
            : {}),
          ...(this.options.onAfterJournalCommit !== undefined
            ? { onAfterCommit: this.options.onAfterJournalCommit }
            : {}),
          ...(journalClock !== undefined ? { clock: journalClock } : {}),
        });
        return ok(journal);
      },
      restartRecoverer: async ({ journal, worldId }) => {
        // journal was constructed by journalFactory above as FileJournal
        return recoverWorldOnRestart({
          journal: journal as FileJournal,
          worldId,
          ...(journalClock !== undefined ? { clock: journalClock } : {}),
        });
      },
      ...(this.options.worldPort !== undefined ? { worldPort: this.options.worldPort } : {}),
      ...(this.options.worldPortResolver !== undefined
        ? { worldPortResolver: this.options.worldPortResolver }
        : {}),
      ...(llmPort !== undefined ? { llmPort } : {}),
      ...(this.options.policyProvider !== undefined
        ? { policyProvider: this.options.policyProvider }
        : {}),
      ...(this.options.userConfirmationVerifier !== undefined
        ? { userConfirmationVerifier: this.options.userConfirmationVerifier }
        : {}),
      ...(this.options.clock !== undefined ? { clock: this.options.clock } : {}),
      ...(this.options.timerScheduler !== undefined
        ? { timerScheduler: this.options.timerScheduler }
        : {}),
      ...(this.options.enableSequentialExecution !== undefined
        ? { enableSequentialExecution: this.options.enableSequentialExecution }
        : {}),
      ...(this.options.enableFinalEvaluation !== undefined
        ? { enableFinalEvaluation: this.options.enableFinalEvaluation }
        : {}),
      ...(this.options.enableRestartReconciliation !== undefined
        ? { enableRestartReconciliation: this.options.enableRestartReconciliation }
        : {}),
      ...(this.options.closureProofVerifier !== undefined
        ? { closureProofVerifier: this.options.closureProofVerifier }
        : {}),
      ...(this.options.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: this.options.observationProvenanceVerifier }
        : {}),
      ...(this.options.onRevalidationSucceeded !== undefined
        ? { onRevalidationSucceeded: this.options.onRevalidationSucceeded }
        : {}),
      ...(this.options.onExecutionReadyForEvaluation !== undefined
        ? { onExecutionReadyForEvaluation: this.options.onExecutionReadyForEvaluation }
        : {}),
      ...(this.options.onExecutionTrace !== undefined
        ? { onExecutionTrace: this.options.onExecutionTrace }
        : {}),
      ...(this.options.onEvaluationTrace !== undefined
        ? { onEvaluationTrace: this.options.onEvaluationTrace }
        : {}),
      ...(this.options.onReconciliationTrace !== undefined
        ? { onReconciliationTrace: this.options.onReconciliationTrace }
        : {}),
      ...(this.options.onAuditLog !== undefined ? { onAuditLog: this.options.onAuditLog } : {}),
      ...(this.options.onExecutionScopeChanged !== undefined
        ? { onExecutionScopeChanged: this.options.onExecutionScopeChanged }
        : {}),
      ...(this.options.onRecoveryVerificationScopeChanged !== undefined
        ? {
            onRecoveryVerificationScopeChanged: this.options.onRecoveryVerificationScopeChanged,
          }
        : {}),
      secretValuesToRedact: secretsToRedact,
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
      onOwnershipLost: (event) => {
        if (this.options.onEmergencyShutdown !== undefined) {
          try {
            this.options.onEmergencyShutdown(event);
          } catch {
            // Ignore observer error
          }
        }
        void this.shutdown();
      },
    });
    this.agentCore = core;

    const coreStartRes = await core.start();
    if (!coreStartRes.ok) {
      await this.cleanupAfterStartFailure();
      return coreStartRes;
    }

    if (this.options.onAfterCoreStarted !== undefined) {
      const hookRes = await this.options.onAfterCoreStarted();
      if (!hookRes.ok) {
        await this.cleanupAfterStartFailure();
        return hookRes;
      }
    }

    // Write pre-generated 32-byte CSPRNG session token atomically (0600) after core is READY
    const tokenWriteRes = writeSessionTokenFileAtomic(runtimePaths.tokenPath, rawToken);
    if (!tokenWriteRes.ok) {
      await this.cleanupAfterStartFailure();
      return tokenWriteRes;
    }
    this.ownsTokenFile = true;

    const ipcServer = new UdsIpcServer({
      socketPath: runtimePaths.socketPath,
      tokenManager,
      handler: {
        principalId: this.principalId,
        getServiceStatus: async () => {
          const baseRes = await core.getServiceStatus();
          if (!baseRes.ok) {
            return baseRes;
          }
          const enriched = (await this.options.enrichServiceStatus?.(baseRes.value)) ?? baseRes;
          if (!this.model || !enriched.ok) return enriched;
          return ok({ ...enriched.value, llmProvider: this.model.status() });
        },
        getWorldStatus: (worldId) => core.getWorldStatus(worldId),
        prepareTask: async (request, requestId, signal) => {
          const verified = this.model?.authorize(request.goal);
          if (verified && !verified.ok) return verified;
          return core.prepare(request, requestId, signal);
        },
        prepareRecoveryTask: (taskId, requestId, signal) =>
          core.prepareRecovery(taskId, requestId, signal),
        getTask: (taskId) => core.get(taskId),
        approveTask: (input) => core.issueApproval(input),
        executeTask: (taskId, approvalId, signal) => core.execute(taskId, approvalId, signal),
        cancelTask: (taskId) => core.cancel(taskId),
        reconcileTask: async (taskId, opts): Promise<Result<IpcTaskReconcileResult>> => {
          const recRes = await core.reconcileTask(taskId);
          if (!recRes.ok) {
            return recRes;
          }
          const taskViewBefore = await core.get(taskId);
          if (!taskViewBefore.ok) {
            return taskViewBefore;
          }
          const worldId = taskViewBefore.value.plan?.worldId;
          let worldGate = taskViewBefore.value.worldGate;
          let quarantineChecked = false;
          let quarantineReleased = false;
          let remainingQuarantinedCount = worldGate.unresolvedOperationIds.length;
          let resolvedWorldId = worldId ?? "";

          if (resolvedWorldId.length === 0) {
            const svcStatus = await core.getServiceStatus();
            if (svcStatus.ok && svcStatus.value.worlds[0] !== undefined) {
              resolvedWorldId = svcStatus.value.worlds[0].canonicalWorldId;
            }
          }

          if (
            opts?.releaseQuarantine !== false &&
            resolvedWorldId.length > 0 &&
            worldGate.status === "QUARANTINED"
          ) {
            quarantineChecked = true;
            const qRes = await core.reconcileWorldQuarantine(resolvedWorldId);
            if (qRes.ok) {
              quarantineReleased = qRes.value.released;
              remainingQuarantinedCount = qRes.value.remainingQuarantined.length;
            }
            const refreshedView = await core.get(taskId);
            if (refreshedView.ok) {
              worldGate = refreshedView.value.worldGate;
              remainingQuarantinedCount = worldGate.unresolvedOperationIds.length;
            }
          }

          return ok({
            taskId,
            worldId: resolvedWorldId,
            reconciliation: recRes.value.reconciliation,
            worldGate,
            quarantineChecked,
            quarantineReleased,
            remainingQuarantinedCount,
          });
        },
        stopService: async () => {
          setImmediate(() => {
            void this.shutdown().finally(() => {
              this.options.onStopRequested?.();
            });
          });
          return ok({ stopping: true as const });
        },
      },
      ...(this.options.maxMessageBytes !== undefined
        ? { maxMessageBytes: this.options.maxMessageBytes }
        : {}),
      ...(this.options.maxConnections !== undefined
        ? { maxConnections: this.options.maxConnections }
        : {}),
      ...(this.options.idleTimeoutMs !== undefined
        ? { idleTimeoutMs: this.options.idleTimeoutMs }
        : {}),
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
    });

    const serverStartRes = await ipcServer.start();
    if (!serverStartRes.ok) {
      await this.cleanupAfterStartFailure();
      return serverStartRes;
    }
    this.ipcServer = ipcServer;

    if (this.options.installSignalHandlers === true) {
      this.sigtermListener = () => {
        void this.shutdown();
      };
      process.once("SIGTERM", this.sigtermListener);
    }

    return ok({
      report: coreStartRes.value,
      runtimePaths,
      principalId: this.principalId,
    });
  }

  /**
   * Idempotent 10-step graceful shutdown in strict reverse resource order:
   * 1-4. Stop accepting requests, drain in-flight, close UDS clients & server, remove owned service.sock
   * 5. Remove owned session.token (ONLY if this service holds service.lock!)
   * 6-9. AgentCoreService.shutdown() -> FileJournal.close() -> detach consumer -> WorldLockHandle.release()
   * 10. Release service.lock (never unlinking lock files!) and remove signal handlers
   */
  async shutdown(): Promise<Result<true>> {
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async (): Promise<Result<true>> => {
      const errors: DomainError[] = [];

      if (this.sigtermListener !== undefined) {
        process.removeListener("SIGTERM", this.sigtermListener);
        this.sigtermListener = undefined;
      }

      if (this.ipcServer !== undefined) {
        const srv = this.ipcServer;
        this.ipcServer = undefined;
        await srv.stop();
      }

      if (
        this.ownsTokenFile &&
        this.runtimePaths !== undefined &&
        this.serviceLock !== undefined &&
        this.serviceLock.isHeld({ verifyPathInode: true })
      ) {
        this.ownsTokenFile = false;
        try {
          const st = fs.lstatSync(this.runtimePaths.tokenPath);
          if (st.isFile()) {
            fs.unlinkSync(this.runtimePaths.tokenPath);
          }
        } catch {
          // Ignore ENOENT during shutdown
        }
      }

      if (this.agentCore !== undefined) {
        const coreRes = await this.agentCore.shutdown();
        if (!coreRes.ok) {
          errors.push(coreRes.error);
        }
      }

      this.model?.close();
      this.model = undefined;
      if (this.serviceLock !== undefined) {
        const svcRel = this.serviceLock.release();
        this.serviceLock = undefined;
        if (!svcRel.ok) {
          errors.push(svcRel.error);
        }
      }

      if (errors.length > 0 && errors[0] !== undefined) {
        return err(errors[0]);
      }
      return ok(true);
    })();

    return this.shutdownPromise;
  }

  private async cleanupAfterStartFailure(): Promise<void> {
    if (this.ipcServer !== undefined) {
      await this.ipcServer.stop();
      this.ipcServer = undefined;
    }
    if (this.ownsTokenFile && this.runtimePaths !== undefined) {
      this.ownsTokenFile = false;
      try {
        fs.unlinkSync(this.runtimePaths.tokenPath);
      } catch {
        // Ignore cleanup unlink error
      }
    }
    if (this.agentCore !== undefined) {
      await this.agentCore.shutdown();
      this.agentCore = undefined;
    }
    this.model?.close();
    this.model = undefined;
    if (this.serviceLock !== undefined) {
      this.serviceLock.release();
      this.serviceLock = undefined;
    }
  }
}
