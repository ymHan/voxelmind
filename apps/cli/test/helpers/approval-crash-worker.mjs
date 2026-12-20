#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDistUrl = pathToFileURL(path.resolve(here, "../../dist/index.js")).href;
const coreDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/agent-core/dist/index.js"),
).href;
const jsDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/journal-store/dist/index.js"),
).href;
const wlDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/world-lock/dist/index.js"),
).href;
const sharedDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/shared/dist/index.js"),
).href;
const tsDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/test-support/dist/index.js"),
).href;

const { LocalTaskServiceHost } = await import(cliDistUrl);
const {
  AgentCoreService,
  WorldRegistry,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
} = await import(coreDistUrl);
const { FileJournal, createNodeStorageIo, recoverWorldOnRestart } = await import(jsDistUrl);
const { LinuxFlockWorldLockPort } = await import(wlDistUrl);
const { ok } = await import(sharedDistUrl);
const {
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} = await import(tsDistUrl);

function sendIpc(payload) {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload);
  }
}

const config = JSON.parse(process.argv[2]);
const worldId = config.worldId;
const region = createSmallHouseRegion();
const policy = createSmallHousePolicy({ worldId });
const boundary = createSignedConfirmationBoundary();

if (config.mode === "crash-after-approval" || config.mode === "crash-during-revalidating") {
  const baseWorld = new MockWorldAdapter();
  let hangOnSecondRead = false;
  let readCount = 0;
  let capturedTaskId = "";
  let capturedApprovalId = "";

  const worldPort = {
    capabilities: () => baseWorld.capabilities(),
    async read(w, r, sig) {
      readCount += 1;
      if (hangOnSecondRead && readCount >= 2) {
        const view = await host.getAgentCore().get(capturedTaskId);
        const executionId = view.ok ? view.value.executionId : undefined;
        sendIpc({
          type: "READY_SIGKILL",
          pid: process.pid,
          taskId: capturedTaskId,
          approvalId: capturedApprovalId,
          executionId,
        });
        return new Promise(() => {});
      }
      return baseWorld.read(w, r, sig);
    },
    apply: (...args) => baseWorld.apply(...args),
    resolve: (...args) => baseWorld.resolve(...args),
    verifyOwnership: (...args) => baseWorld.verifyOwnership(...args),
  };

  const llm = new MockLlmProvider({
    defaultResponse: {
      kind: "DESIGN",
      design: createSmallHouseDesign(),
      usage: { inputTokens: 400, outputTokens: 300 },
    },
  });

  const host = new LocalTaskServiceHost({
    dataDir: config.dataDir,
    runtimeDir: config.runtimeDir,
    worlds: [{ canonicalWorldId: worldId }],
    worldPort,
    llmPort: llm,
    policyProvider: () => ok(policy),
    userConfirmationVerifier: boundary.verifier,
  });

  const started = await host.start();
  if (!started.ok) {
    sendIpc({ type: "ERROR", error: started.error });
    process.exit(2);
  }

  const core = host.getAgentCore();
  const prep = await core.prepare(
    { goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.", worldId, region },
    "req-crash-worker",
    new AbortController().signal,
  );
  if (!prep.ok) {
    sendIpc({ type: "ERROR", error: prep.error });
    process.exit(3);
  }
  capturedTaskId = prep.value.taskId;
  await core.waitForPreparationIdle(capturedTaskId);

  const viewRes = await core.get(capturedTaskId);
  if (!viewRes.ok) process.exit(4);
  const previewRes = buildVerifiedPlanPreview(viewRes.value);
  if (!previewRes.ok) process.exit(5);

  const proof = boundary.confirmPreview({
    principalId: host.getPrincipalId(),
    preview: previewRes.value,
    confirmedAt: new Date().toISOString(),
  });
  const apprRes = await core.issueApproval({
    taskId: capturedTaskId,
    planHash: previewRes.value.planHash,
    expectedRevision: previewRes.value.revision,
    confirmation: proof,
  });
  if (!apprRes.ok) {
    sendIpc({ type: "ERROR", error: apprRes.error });
    process.exit(6);
  }
  capturedApprovalId = apprRes.value.approvalId;

  if (config.mode === "crash-after-approval") {
    sendIpc({
      type: "READY_SIGKILL",
      pid: process.pid,
      taskId: capturedTaskId,
      approvalId: capturedApprovalId,
      planHash: previewRes.value.planHash,
    });
    setInterval(() => {}, 1000);
  } else {
    hangOnSecondRead = true;
    void core.execute(capturedTaskId, capturedApprovalId, new AbortController().signal);
    setInterval(() => {}, 1000);
  }
} else if (config.mode === "crash-partial-start-execution") {
  // Real OS flock + FileJournal with short-write injection on START_EXECUTION followed by self-SIGKILL
  const baseIo = createNodeStorageIo();
  let truncateNextJournalWrite = false;
  const faultIo = {
    ...baseIo,
    write(fd, buffer, offset, length, position) {
      if (truncateNextJournalWrite && length > 32) {
        truncateNextJournalWrite = false;
        // Write only partial START_EXECUTION frame bytes, then immediately SIGKILL!
        const partialLen = Math.min(24, length - 1);
        baseIo.write(fd, buffer, offset, partialLen, position);
        process.kill(process.pid, "SIGKILL");
      }
      return baseIo.write(fd, buffer, offset, length, position);
    },
  };

  const reg = WorldRegistry.create([{ canonicalWorldId: worldId }]);
  if (!reg.ok) process.exit(2);
  const world = new MockWorldAdapter();
  const llm = new MockLlmProvider({
    defaultResponse: {
      kind: "DESIGN",
      design: createSmallHouseDesign(),
      usage: { inputTokens: 400, outputTokens: 300 },
    },
  });

  const core = new AgentCoreService({
    dataDir: config.dataDir,
    principalId: "local-uid-1000",
    registry: reg.value,
    worldLockPort: new LinuxFlockWorldLockPort(),
    worldPort: world,
    llmPort: llm,
    policyProvider: () => ok(policy),
    userConfirmationVerifier: boundary.verifier,
    journalFactory: (input) =>
      ok(
        new FileJournal({
          dataDir: input.dataDir,
          canonicalWorldId: input.canonicalWorldId,
          ownership: input.ownership,
          io: faultIo,
          onOwnershipLost: input.onOwnershipLost,
        }),
      ),
    restartRecoverer: async ({ journal, worldId: wId }) =>
      recoverWorldOnRestart({ journal, worldId: wId }),
  });

  const started = await core.start();
  if (!started.ok) process.exit(3);

  const prep = await core.prepare(
    { goal: "부분 시작 커밋 종료 테스트", worldId, region },
    "req-partial-start",
    new AbortController().signal,
  );
  if (!prep.ok) process.exit(4);
  const taskId = prep.value.taskId;
  await core.waitForPreparationIdle(taskId);

  const viewRes = await core.get(taskId);
  if (!viewRes.ok) process.exit(5);
  const previewRes = buildVerifiedPlanPreview(viewRes.value);
  if (!previewRes.ok) process.exit(6);

  const proof = boundary.confirmPreview({
    principalId: "local-uid-1000",
    preview: previewRes.value,
    confirmedAt: new Date().toISOString(),
  });
  const apprRes = await core.issueApproval({
    taskId,
    planHash: previewRes.value.planHash,
    expectedRevision: previewRes.value.revision,
    confirmation: proof,
  });
  if (!apprRes.ok) process.exit(7);

  sendIpc({
    type: "ABOUT_TO_CRASH_PARTIAL_START",
    taskId,
    approvalId: apprRes.value.approvalId,
  });

  // Trigger partial write + immediate self-SIGKILL on START_EXECUTION!
  truncateNextJournalWrite = true;
  await core.execute(taskId, apprRes.value.approvalId, new AbortController().signal);
}
