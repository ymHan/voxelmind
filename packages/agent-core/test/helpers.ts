import {
  AgentCoreService,
  WorldRegistry,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  type EvaluationHandoffHook,
  type EvaluationTraceEvent,
  type ExecutionTraceEvent,
  type ManagedJournalHealth,
  type ManagedWorldJournal,
  type MonotonicWallClock,
  type ReconciliationTraceEvent,
  type SignedConfirmationBoundary,
  type TaskAuditSink,
  type TimerHandle,
  type TimerScheduler,
  type VerifiedPlanPreview,
} from "@voxelmind/agent-core";
import {
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  errFrom,
  ok,
  type ClosureProofVerifier,
  type IssuedApprovalResult,
  type JournalAppend,
  type ObservationProvenanceVerifier,
  type Policy,
  type Result,
  type StartExecutionInput,
  type TaskRequest,
  type UserConfirmationProof,
  type WorldLockHandle,
  type WorldLockPort,
  type WorldLockStatus,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  type SignalGate,
} from "@voxelmind/test-support";

export interface ControllableClock extends MonotonicWallClock {
  advanceBothMs(deltaMs: number): void;
  advanceMonoOnlyMs(deltaMs: number): void;
  shiftWallClockMs(deltaMs: number): void;
  toTestClock(): {
    now(): string;
    nowMs(): number;
    advanceMs(deltaMs: number): string;
    setIso(iso: string): void;
  };
}

export function createControllableClock(
  initialIso = "2026-12-20T10:00:00.000Z",
  initialMonoMs = 1_000_000,
): ControllableClock {
  let wallMs = Date.parse(initialIso);
  let monoMs = initialMonoMs;

  return {
    nowIso(): string {
      return new Date(wallMs).toISOString();
    },
    nowWallMs(): number {
      return wallMs;
    },
    nowMonoMs(): number {
      return monoMs;
    },
    advanceBothMs(deltaMs: number): void {
      if (deltaMs < 0) {
        throw new Error("advanceBothMs requires non-negative deltaMs");
      }
      wallMs += deltaMs;
      monoMs += deltaMs;
    },
    advanceMonoOnlyMs(deltaMs: number): void {
      if (deltaMs < 0) {
        throw new Error("advanceMonoOnlyMs requires non-negative deltaMs");
      }
      monoMs += deltaMs;
    },
    shiftWallClockMs(deltaMs: number): void {
      wallMs += deltaMs;
    },
    toTestClock() {
      return {
        now: () => new Date(wallMs).toISOString(),
        nowMs: () => wallMs,
        advanceMs: (deltaMs: number) => {
          wallMs += deltaMs;
          monoMs += deltaMs;
          return new Date(wallMs).toISOString();
        },
        setIso: (iso: string) => {
          wallMs = Date.parse(iso);
        },
      };
    },
  };
}

interface ScheduledTimerEntry {
  readonly id: number;
  readonly fireAtMonoMs: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export interface VirtualTimerScheduler extends TimerScheduler {
  getPendingCount(): number;
  flushDueTimers(): Promise<void>;
  advanceAndFlush(clock: ControllableClock, deltaMs: number): Promise<void>;
}

export function createVirtualTimerScheduler(clock: MonotonicWallClock): VirtualTimerScheduler {
  let nextId = 1;
  const timers = new Map<number, ScheduledTimerEntry>();

  const flushDueTimers = async (): Promise<void> => {
    for (;;) {
      const now = clock.nowMonoMs();
      const due = [...timers.values()]
        .filter((t) => !t.cancelled && t.fireAtMonoMs <= now)
        .sort((a, b) => a.fireAtMonoMs - b.fireAtMonoMs || a.id - b.id);
      if (due.length === 0) {
        break;
      }
      for (const entry of due) {
        if (entry.cancelled) {
          continue;
        }
        timers.delete(entry.id);
        entry.callback();
        // Yield microtasks so async timer callbacks can commit to journal
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
    }
  };

  return {
    schedule(delayMs: number, callback: () => void): TimerHandle {
      const id = nextId;
      nextId += 1;
      const entry: ScheduledTimerEntry = {
        id,
        fireAtMonoMs: clock.nowMonoMs() + Math.max(0, Math.floor(delayMs)),
        callback,
        cancelled: false,
      };
      timers.set(id, entry);
      return {
        cancel(): void {
          entry.cancelled = true;
          timers.delete(id);
        },
      };
    },
    getPendingCount(): number {
      return timers.size;
    },
    flushDueTimers,
    async advanceAndFlush(ctrlClock: ControllableClock, deltaMs: number): Promise<void> {
      ctrlClock.advanceBothMs(deltaMs);
      await flushDueTimers();
    },
  };
}

export function createTestWorldLockPort(): {
  port: WorldLockPort;
  loseLock: (worldId: string) => void;
} {
  const heldByWorld = new Map<string, boolean>();
  const port: WorldLockPort = {
    acquire(input): Result<WorldLockHandle> {
      const keyRes = computeWorldKey(input.canonicalWorldId);
      if (!keyRes.ok) return keyRes;
      const worldKey = keyRes.value;
      heldByWorld.set(input.canonicalWorldId, true);
      let status: WorldLockStatus = "HELD";
      const consumers = new Set<object>();

      const verifyHeld = (): Result<true> => {
        if (status !== "HELD" || heldByWorld.get(input.canonicalWorldId) !== true) {
          return errFrom("JOURNAL_ERROR", `OS lock lost for ${input.canonicalWorldId}`);
        }
        return ok(true);
      };

      const leaseRes = createBrandedWorldOwnershipLease({
        kind: "OS_WORLD_LOCK",
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-20T10:00:00.000Z",
        verifyHeld,
        attachConsumer: (c) => {
          consumers.add(c);
          return ok(true);
        },
        detachConsumer: (c) => {
          consumers.delete(c);
        },
      });
      if (!leaseRes.ok) return leaseRes;

      return ok({
        canonicalWorldId: input.canonicalWorldId,
        worldKey,
        dataDir: input.dataDir,
        acquiredAt: "2026-12-20T10:00:00.000Z",
        getStatus: () => status,
        isHeld: () => verifyHeld().ok,
        assertHeld: () => verifyHeld(),
        toOwnershipLease: () => leaseRes.value,
        getAttachedConsumerCount: () => consumers.size,
        release(): Result<true> {
          if (status === "RELEASED") return ok(true);
          if (consumers.size > 0) return errFrom("JOURNAL_ERROR", "Consumer attached");
          status = "RELEASED";
          heldByWorld.set(input.canonicalWorldId, false);
          return ok(true);
        },
      });
    },
  };

  return {
    port,
    loseLock: (worldId: string) => {
      heldByWorld.set(worldId, false);
    },
  };
}

export interface JournalTestHooks {
  failAppendOnKindOnce?: string | undefined;
  failAppendAfterCommitOnKindOnce?: string | undefined;
  beforeAppendApprovalGate?: SignalGate | undefined;
  onBeforeAppendApproval?: (() => void) | undefined;
  beforeStartExecutionGate?: SignalGate | undefined;
  onBeforeStartExecution?: ((input: StartExecutionInput) => void) | undefined;
  onBeforeAppend?:
    | ((
        taskId: string,
        expectedRevision: number,
        event: JournalAppend,
      ) => Promise<Result<never> | undefined> | Result<never> | undefined)
    | undefined;
}

export function wrapManagedInMemoryJournal(
  worldId: string,
  worldKey: string,
  mem: InMemoryJournal,
  hooks?: JournalTestHooks,
): ManagedWorldJournal {
  let health: ManagedJournalHealth = {
    status: "CLOSED",
    canonicalWorldId: worldId,
    worldKey,
    commitSeq: 0,
  };

  return {
    async open() {
      health = { status: "READY", canonicalWorldId: worldId, worldKey, commitSeq: 0 };
      return ok(health);
    },
    async close() {
      health = { ...health, status: "CLOSED" };
      return ok(true);
    },
    getHealth: () => health,
    getCommitSeq: (w) => mem.getCommitSeq(w),
    register: (input, principalId, requestId) => mem.register(input, principalId, requestId),
    async append(taskId: string, expectedRevision: number, event: JournalAppend) {
      if (hooks?.onBeforeAppend !== undefined) {
        const intercepted = await hooks.onBeforeAppend(taskId, expectedRevision, event);
        if (intercepted !== undefined) {
          return intercepted;
        }
      }
      if (event.kind === "APPROVAL") {
        hooks?.onBeforeAppendApproval?.();
        if (hooks?.beforeAppendApprovalGate !== undefined) {
          const gate = hooks.beforeAppendApprovalGate;
          hooks.beforeAppendApprovalGate = undefined;
          await gate.promise;
        }
      }
      if (hooks?.failAppendOnKindOnce !== undefined && event.kind === hooks.failAppendOnKindOnce) {
        hooks.failAppendOnKindOnce = undefined;
        return errFrom("JOURNAL_ERROR", `Injected journal failure before ${event.kind}`);
      }
      const res = await mem.append(taskId, expectedRevision, event);
      if (
        res.ok &&
        hooks?.failAppendAfterCommitOnKindOnce !== undefined &&
        event.kind === hooks.failAppendAfterCommitOnKindOnce
      ) {
        hooks.failAppendAfterCommitOnKindOnce = undefined;
        return errFrom("JOURNAL_ERROR", `Simulated response loss after ${event.kind} commit`);
      }
      return res;
    },
    async startExecution(input: StartExecutionInput) {
      hooks?.onBeforeStartExecution?.(input);
      if (hooks?.beforeStartExecutionGate !== undefined) {
        const gate = hooks.beforeStartExecutionGate;
        hooks.beforeStartExecutionGate = undefined;
        await gate.promise;
      }
      return mem.startExecution(input);
    },
    recordClosureVerified: (input) => mem.recordClosureVerified(input),
    listUnfinished: (w) => mem.listUnfinished(w),
    listQuarantined: (w) => mem.listQuarantined(w),
    releaseQuarantine: (input) => mem.releaseQuarantine(input),
    read: (t) => mem.read(t),
  };
}

export interface ApprovalExecutionHarness {
  readonly service: AgentCoreService;
  readonly world: MockWorldAdapter;
  readonly llm: MockLlmProvider;
  readonly policies: Map<string, Policy>;
  readonly journals: Map<string, InMemoryJournal>;
  readonly journalHooks: JournalTestHooks;
  readonly clock: ControllableClock;
  readonly scheduler: VirtualTimerScheduler;
  readonly confirmationBoundary: SignedConfirmationBoundary;
  readonly principalId: string;
  readonly loseLock: (worldId: string) => void;
  getJournal(worldId?: string): InMemoryJournal;
  setOnBeforeWorldRead(cb: (() => void) | undefined): void;
  prepareSmallHouse(options?: {
    worldId?: string;
    requestId?: string;
    region?: TaskRequest["region"];
    goal?: string;
  }): Promise<{ taskId: string; preview: VerifiedPlanPreview }>;
  approvePreview(
    preview: VerifiedPlanPreview,
    options?: { principalId?: string; confirmationId?: string },
  ): Promise<{ proof: UserConfirmationProof; result: Result<IssuedApprovalResult> }>;
}

export async function createApprovalExecutionHarness(options?: {
  worldIds?: readonly { canonicalWorldId: string; aliases?: readonly string[] }[];
  world?: MockWorldAdapter;
  llm?: MockLlmProvider;
  policies?: Map<string, Policy>;
  principalId?: string;
  omitConfirmationVerifier?: boolean;
  clock?: ControllableClock;
  journalHooks?: JournalTestHooks;
  enableSequentialExecution?: boolean;
  enableFinalEvaluation?: boolean;
  enableRestartReconciliation?: boolean;
  closureProofVerifier?: ClosureProofVerifier;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  onExecutionReadyForEvaluation?: EvaluationHandoffHook;
  onExecutionTrace?: (event: ExecutionTraceEvent) => void;
  onEvaluationTrace?: (event: EvaluationTraceEvent) => void;
  onReconciliationTrace?: (event: ReconciliationTraceEvent) => void;
  onAuditLog?: TaskAuditSink;
  secretValuesToRedact?: readonly string[];
}): Promise<ApprovalExecutionHarness> {
  const principalId = options?.principalId ?? "local-uid-1000";
  const clock = options?.clock ?? createControllableClock("2026-12-20T10:00:00.000Z");
  const scheduler = createVirtualTimerScheduler(clock);
  const testClock = clock.toTestClock();

  const worldConfigs = options?.worldIds ?? [
    { canonicalWorldId: "mc:house-world", aliases: ["localhost:25565", "127.0.0.1:25565"] },
    { canonicalWorldId: "mc:second-world", aliases: ["localhost:25566"] },
  ];
  const regRes = WorldRegistry.create(worldConfigs);
  if (!regRes.ok) throw new Error(regRes.error.message);

  const world = options?.world ?? new MockWorldAdapter({ clock: testClock });
  let onBeforeWorldRead: (() => void) | undefined;
  const interceptedWorld: typeof world = new Proxy(world, {
    get(target, prop, receiver) {
      if (prop === "read") {
        return (...args: Parameters<MockWorldAdapter["read"]>) => {
          onBeforeWorldRead?.();
          return target.read(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const llm =
    options?.llm ??
    new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 420, outputTokens: 310 },
      },
    });

  const policies =
    options?.policies ??
    new Map<string, Policy>(
      worldConfigs.map((w) => [
        w.canonicalWorldId,
        createSmallHousePolicy({ worldId: w.canonicalWorldId }),
      ]),
    );

  const journals = new Map<string, InMemoryJournal>();
  const journalHooks: JournalTestHooks = options?.journalHooks ?? {};
  const { port: lockPort, loseLock } = createTestWorldLockPort();
  const confirmationBoundary = createSignedConfirmationBoundary();

  const service = new AgentCoreService({
    dataDir: "/tmp/agent-core-m2-06-test",
    principalId,
    registry: regRes.value,
    worldLockPort: lockPort,
    worldPort: interceptedWorld,
    llmPort: llm,
    policyProvider: (worldId) => {
      const p = policies.get(worldId);
      return p !== undefined ? ok(p) : errFrom("FORBIDDEN", `No policy for ${worldId}`);
    },
    ...(options?.omitConfirmationVerifier === true
      ? {}
      : { userConfirmationVerifier: confirmationBoundary.verifier }),
    clock,
    timerScheduler: scheduler,
    ...(options?.enableSequentialExecution !== undefined
      ? { enableSequentialExecution: options.enableSequentialExecution }
      : {}),
    ...(options?.enableFinalEvaluation !== undefined
      ? { enableFinalEvaluation: options.enableFinalEvaluation }
      : {}),
    ...(options?.enableRestartReconciliation !== undefined
      ? { enableRestartReconciliation: options.enableRestartReconciliation }
      : {}),
    ...(() => {
      const worldControl = (world as Partial<MockWorldAdapter>).control;
      const closureVerifier = options?.closureProofVerifier ?? worldControl?.verifyClosureProof;
      const obsVerifier =
        options?.observationProvenanceVerifier ?? worldControl?.verifyObservationProvenance;
      return {
        ...(closureVerifier !== undefined ? { closureProofVerifier: closureVerifier } : {}),
        ...(obsVerifier !== undefined ? { observationProvenanceVerifier: obsVerifier } : {}),
      };
    })(),
    ...(options?.onExecutionReadyForEvaluation !== undefined
      ? { onExecutionReadyForEvaluation: options.onExecutionReadyForEvaluation }
      : {}),
    ...(options?.onExecutionTrace !== undefined
      ? { onExecutionTrace: options.onExecutionTrace }
      : {}),
    ...(options?.onEvaluationTrace !== undefined
      ? { onEvaluationTrace: options.onEvaluationTrace }
      : {}),
    ...(options?.onReconciliationTrace !== undefined
      ? { onReconciliationTrace: options.onReconciliationTrace }
      : {}),
    ...(options?.onAuditLog !== undefined ? { onAuditLog: options.onAuditLog } : {}),
    ...(options?.secretValuesToRedact !== undefined
      ? { secretValuesToRedact: options.secretValuesToRedact }
      : {}),
    journalFactory: (input) => {
      const keyRes = computeWorldKey(input.canonicalWorldId);
      if (!keyRes.ok) return keyRes;
      const worldControl = (world as Partial<MockWorldAdapter>).control;
      const mem = new InMemoryJournal({
        clock: testClock,
        ...(worldControl !== undefined
          ? {
              closureProofVerifier: worldControl.verifyClosureProof,
              observationProvenanceVerifier: worldControl.verifyObservationProvenance,
            }
          : {}),
      });
      journals.set(input.canonicalWorldId, mem);
      return ok(
        wrapManagedInMemoryJournal(input.canonicalWorldId, keyRes.value, mem, journalHooks),
      );
    },
    restartRecoverer: async ({ worldId }) =>
      ok({
        worldId,
        interruptedTaskIds: [],
        remainingUnfinishedTaskIds: [],
        quarantinedWrites: [],
        worldQuarantined: false,
      }),
  });

  const started = await service.start();
  if (!started.ok) {
    throw new Error(`Harness failed to start: ${started.error.message}`);
  }

  let reqCounter = 0;

  return {
    service,
    world,
    llm,
    policies,
    journals,
    journalHooks,
    clock,
    scheduler,
    confirmationBoundary,
    principalId,
    loseLock,
    getJournal(worldId = "mc:house-world"): InMemoryJournal {
      const j = journals.get(worldId);
      if (j === undefined) {
        throw new Error(`Journal not found for world "${worldId}"`);
      }
      return j;
    },
    setOnBeforeWorldRead(cb) {
      onBeforeWorldRead = cb;
    },
    async prepareSmallHouse(opts) {
      reqCounter += 1;
      const worldId = opts?.worldId ?? "mc:house-world";
      const region = opts?.region ?? createSmallHouseRegion();
      const goal = opts?.goal ?? "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.";
      const requestId = opts?.requestId ?? `req-house-${reqCounter}`;

      const prepRes = await service.prepare(
        { goal, worldId, region },
        requestId,
        new AbortController().signal,
      );
      if (!prepRes.ok) {
        throw new Error(`prepare failed: ${prepRes.error.code} ${prepRes.error.message}`);
      }
      const taskId = prepRes.value.taskId;
      await service.waitForPreparationIdle(taskId);

      const viewRes = await service.get(taskId);
      if (!viewRes.ok) {
        throw new Error(`get failed: ${viewRes.error.code} ${viewRes.error.message}`);
      }
      const previewRes = buildVerifiedPlanPreview(viewRes.value);
      if (!previewRes.ok) {
        throw new Error(
          `buildVerifiedPlanPreview failed: ${previewRes.error.code} ${previewRes.error.message}`,
        );
      }
      return { taskId, preview: previewRes.value };
    },
    async approvePreview(preview, opts) {
      const targetPrincipal = opts?.principalId ?? principalId;
      const proof = confirmationBoundary.confirmPreview({
        principalId: targetPrincipal,
        preview,
        confirmedAt: clock.nowIso(),
        ...(opts?.confirmationId !== undefined ? { confirmationId: opts.confirmationId } : {}),
      });
      const result = await service.issueApprovalForPrincipal(targetPrincipal, {
        taskId: preview.taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        confirmation: proof,
      });
      return { proof, result };
    },
  };
}
