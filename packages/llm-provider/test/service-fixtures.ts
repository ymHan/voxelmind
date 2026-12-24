import { openTestLedger, ledgerDiagnostic } from "./ledger-fixtures.js";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import {
  AgentCoreService,
  WorldRegistry,
  createSignedConfirmationBoundary,
  type TaskAuditSink,
} from "@voxelmind/agent-core";
import { FileJournal, recoverWorldOnRestart } from "@voxelmind/journal-store";
import { LinuxFlockWorldLockPort } from "@voxelmind/world-lock";
import { MockWorldAdapter } from "@voxelmind/test-support";
import { ok, type Policy } from "@voxelmind/shared";
import {
  createOfflineOpenAIProvider,
  type OpenAISimulation,
  type BudgetLedger,
} from "@voxelmind/llm-provider";
import { fixture } from "./openai-fixtures.js";
import { value } from "./wire-fixtures.js";

export async function harness(
  overrides: Partial<OpenAISimulation> = {},
  hooks: {
    onCount?: () => void;
    onDesign?: () => void;
    onDuration?: (ms: number) => void;
    onAuditLog?: TaskAuditSink;
    openLedger?: (path: string) => BudgetLedger;
    beforeVerify?: (taskId: string) => Promise<void>;
  } = {},
) {
  const { onAuditLog, beforeVerify } = hooks;
  const { dir, consent, options } = fixture(overrides);
  const policy: Policy = options.policy;
  const { region, worldId } = policy;
  const principalId = "test-owner-08";
  const registry = value(WorldRegistry.create([{ canonicalWorldId: worldId, aliases: [] }]));
  const world = new MockWorldAdapter();
  const boundary = createSignedConfirmationBoundary();
  const path = join(dir, "ledger");
  const ledger = hooks.openLedger?.(path) ?? value(openTestLedger(path, "create"));
  onTestFinished(ledger.close);
  const respond = vi.fn(options.respond);
  const provider = createOfflineOpenAIProvider({
    ledger,
    config: hooks.onCount
      ? {
          ...options.config,
          authorize(request) {
            if ((request as { operation?: unknown })?.operation === "count") hooks.onCount?.();
            return options.config.authorize(request);
          },
        }
      : options.config,
    maxOutputTokens: options.maxOutputTokens,
    respond,
  });
  let journal: FileJournal;
  const service = new AgentCoreService({
    principalId,
    registry,
    dataDir: join(dir, "service"),
    worldPort: world,
    worldLockPort: new LinuxFlockWorldLockPort(),
    llmPort(context) {
      const attempt = provider(
        beforeVerify
          ? {
              ...context,
              async verifyDispatch() {
                await beforeVerify(context.taskId);
                return context.verifyDispatch();
              },
            }
          : context,
      );
      const generate = attempt.port.generateDesignDetailed;
      const record = hooks.onDuration;
      if (!record || !generate) return attempt;
      return {
        ...attempt,
        port: {
          ...attempt.port,
          async generateDesignDetailed(input) {
            const start = performance.now();
            try {
              const result = await generate(input);
              if (result.ok) hooks.onDesign?.();
              return result;
            } finally {
              record(performance.now() - start);
            }
          },
        },
      };
    },
    policyProvider: () => ok(policy),
    userConfirmationVerifier: boundary.verifier,
    enableSequentialExecution: true,
    enableFinalEvaluation: true,
    closureProofVerifier: world.control.verifyClosureProof,
    observationProvenanceVerifier: world.control.verifyObservationProvenance,
    ...(onAuditLog ? { onAuditLog } : {}),
    journalFactory(input) {
      journal = new FileJournal({
        ...input,
        closureProofVerifier: world.control.verifyClosureProof,
        observationProvenanceVerifier: world.control.verifyObservationProvenance,
      });
      return ok(journal);
    },
    restartRecoverer: ({ worldId }) => recoverWorldOnRestart({ journal, worldId }),
  });
  value(await service.start());
  onTestFinished(async () => {
    await service.shutdown();
  });
  const request = { goal: "작은 돌집을 지어 줘", worldId, region };
  const signal: AbortSignal = new AbortController().signal;
  async function start(id = "req", goal = request.goal) {
    return value(await service.prepare({ ...request, goal }, id, signal)).taskId;
  }
  async function finish(taskId: string) {
    await service.waitForPreparationIdle(taskId);
    return value(await service.get(taskId));
  }
  async function prepare(id?: string, goal?: string) {
    return finish(await start(id, goal));
  }
  const audit = (taskId: string) =>
    service.getTaskAuditLog(taskId).filter((e) => e.event === "MODEL_CALL_RECORDED");
  const entries = () => value(ledger.snapshot()).entries;
  const events = async (taskId: string) => value(await journal.read(taskId));
  return {
    service,
    ledger,
    world,
    boundary,
    principalId,
    consent,
    dir,
    path,
    respond,
    request,
    signal,
    policy,
    start,
    finish,
    prepare,
    audit,
    entries,
    diagnostic(view: Awaited<ReturnType<typeof finish>>, source = ledger) {
      const attempt = audit(view.taskId).at(-1);
      return JSON.stringify({
        phase: view.phase,
        code: view.latestError?.code,
        calls: respond.mock.calls.length,
        timeout: view.latestError?.code === "TIMEOUT",
        dispatched: attempt?.callDispatched ?? false,
        taskReservation: attempt?.model?.reservedMicroUsd ?? 0,
        taskSettlement: attempt?.model?.settlement ?? "none",
        ...ledgerDiagnostic(source),
      });
    },
    events,
  };
}
