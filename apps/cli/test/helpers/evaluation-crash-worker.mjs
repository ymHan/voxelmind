#!/usr/bin/env node
import fs from "node:fs";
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
const sharedDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/shared/dist/index.js"),
).href;
const tsDistUrl = pathToFileURL(
  path.resolve(here, "../../../../packages/test-support/dist/index.js"),
).href;

const { LocalTaskServiceHost } = await import(cliDistUrl);
const { buildVerifiedPlanPreview, createSignedConfirmationBoundary } = await import(coreDistUrl);
const { createNodeStorageIo } = await import(jsDistUrl);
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
const { mode, dataDir, runtimeDir, worldId, externalLedgerPath, provenanceSecret } = config;

function recordExternalWorldEvent(entry) {
  fs.appendFileSync(externalLedgerPath, JSON.stringify(entry) + "\n", "utf8");
}

const region = createSmallHouseRegion();
const policy = createSmallHousePolicy({ worldId });
const boundary = createSignedConfirmationBoundary();
const baseWorld = new MockWorldAdapter({ provenanceSecret });

let capturedTaskId = "";
let capturedApprovalId = "";
let capturedExecutionId = "";
let capturedPlan = null;
let capturedUnknownOpId = "";
let armed = false;

function signalKillAndBlockSync(extra = {}) {
  sendIpc({
    type: "READY_SIGKILL",
    pid: process.pid,
    mode,
    taskId: capturedTaskId,
    approvalId: capturedApprovalId,
    executionId: capturedExecutionId,
    unknownOpId: capturedUnknownOpId,
    ...extra,
  });
  // Block synchronously so the current syscall / post-commit return never completes before SIGKILL
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function signalKillAndHangAsync(extra = {}) {
  sendIpc({
    type: "READY_SIGKILL",
    pid: process.pid,
    mode,
    taskId: capturedTaskId,
    approvalId: capturedApprovalId,
    executionId: capturedExecutionId,
    unknownOpId: capturedUnknownOpId,
    ...extra,
  });
  return new Promise(() => {
    // Hang until parent delivers SIGKILL
  });
}

const baseIo = createNodeStorageIo();

function isJournalBinFd(fd) {
  try {
    const link = fs.readlinkSync(`/proc/self/fd/${fd}`);
    return link.endsWith("world.journal");
  } catch {
    return false;
  }
}

const wrappedIo = {
  ...baseIo,
  write(fd, buffer, offset, length, position) {
    if (armed && isJournalBinFd(fd)) {
      const text = Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).toString("utf8");

      if (mode === "before-last-write-result" && text.includes('"kind":"WRITE_RESULT"')) {
        const lastOpId = capturedPlan?.operations[79]?.operationId;
        if (lastOpId && text.includes(lastOpId)) {
          signalKillAndBlockSync({ trigger: "before-last-write-result", operationId: lastOpId });
        }
      }

      if (mode === "after-eval-before-final-commit" && text.includes('"kind":"SUMMARY"')) {
        signalKillAndBlockSync({ trigger: "after-eval-before-final-commit" });
      }

      if (mode === "during-closure-verified" && text.includes('"kind":"CLOSURE_VERIFIED"')) {
        // Write partial truncated bytes then freeze before SIGKILL
        const half = Math.max(8, Math.floor(length / 2));
        baseIo.write(fd, buffer, offset, half, position);
        signalKillAndBlockSync({ trigger: "during-closure-verified", partialBytes: half });
      }
    }
    return baseIo.write(fd, buffer, offset, length, position);
  },
};

let holdEvalRead = false;

const wrappedWorld = {
  capabilities: () => baseWorld.capabilities(),
  read: (w, r, s) => baseWorld.read(w, r, s),
  readWithEvidence: async (w, r, s) => {
    if (armed && mode === "during-target-reobserve" && holdEvalRead) {
      await signalKillAndHangAsync({ trigger: "during-target-reobserve" });
    }
    return baseWorld.readWithEvidence(w, r, s);
  },
  resolve: (w, opId, s) => baseWorld.resolve(w, opId, s),
  verifyOwnership: (w, op, ev, s) => baseWorld.verifyOwnership(w, op, ev, s),
  apply: async (w, op, dispatch, signal, recovery) => {
    const wrappedDispatch = (send) =>
      dispatch(() => {
        recordExternalWorldEvent({ kind: "SEND", opId: op.operationId, pos: op.position });
        return send();
      });
    const res = await baseWorld.apply(w, op, wrappedDispatch, signal, recovery);
    if (res.ok && res.value.outcome === "APPLIED") {
      recordExternalWorldEvent({ kind: "APPLIED", opId: op.operationId, pos: op.position });
    }
    return res;
  },
};

const host = new LocalTaskServiceHost({
  dataDir,
  runtimeDir,
  worlds: [{ canonicalWorldId: worldId }],
  worldPort: wrappedWorld,
  llmPort: new MockLlmProvider({
    defaultResponse: {
      kind: "DESIGN",
      design: createSmallHouseDesign(),
      usage: { inputTokens: 420, outputTokens: 310 },
    },
  }),
  policyProvider: () => ok(policy),
  userConfirmationVerifier: boundary.verifier,
  closureProofVerifier: baseWorld.control.verifyClosureProof,
  observationProvenanceVerifier: baseWorld.control.verifyObservationProvenance,
  storageIo: wrappedIo,
  enableSequentialExecution: true,
  enableFinalEvaluation: true,
  onExecutionTrace: (ev) => {
    if (!armed) return;
    if (
      mode === "after-last-write-result" &&
      ev.kind === "WRITE_RESULT_DURABLE" &&
      ev.operationIndex === 79
    ) {
      signalKillAndBlockSync({ trigger: "after-last-write-result", operationId: ev.operationId });
    }
  },
  onEvaluationTrace: (ev) => {
    if (!armed) return;
    if (mode === "after-evaluating-entered" && ev.kind === "EVALUATION_START") {
      signalKillAndBlockSync({ trigger: "after-evaluating-entered" });
    }
    if (mode === "during-target-reobserve" && ev.kind === "EVALUATION_READ_START") {
      holdEvalRead = true;
    }
  },
  onReconciliationTrace: (ev) => {
    if (!armed) return;
    if (
      mode === "after-closure-verified-before-reobserve" &&
      ev.kind === "CLOSURE_VERIFIED_DURABLE"
    ) {
      signalKillAndBlockSync({
        trigger: "after-closure-verified-before-reobserve",
        operationId: ev.operationId,
        commitSeq: ev.commitSeq,
      });
    }
    if (
      mode === "after-reobserve-before-release-commit" &&
      ev.kind === "RELEASE_QUARANTINE_BEFORE_COMMIT"
    ) {
      signalKillAndBlockSync({ trigger: "after-reobserve-before-release-commit" });
    }
    if (mode === "after-release-commit" && ev.kind === "RELEASE_QUARANTINE_DURABLE") {
      signalKillAndBlockSync({ trigger: "after-release-commit" });
    }
  },
});

const started = await host.start();
if (!started.ok) {
  sendIpc({ type: "ERROR", error: started.error });
  process.exit(1);
}

const core = host.getAgentCore();
const prepRes = await core.prepare(
  {
    goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
    worldId,
    region,
  },
  `req-eval-crash-${mode}`,
  new AbortController().signal,
);
if (!prepRes.ok) {
  sendIpc({ type: "ERROR", error: prepRes.error });
  process.exit(1);
}
capturedTaskId = prepRes.value.taskId;
await core.waitForPreparationIdle(capturedTaskId);

const viewRes = await core.get(capturedTaskId);
if (!viewRes.ok || !viewRes.value.plan) {
  sendIpc({ type: "ERROR", error: viewRes.ok ? "no plan" : viewRes.error });
  process.exit(1);
}
capturedPlan = viewRes.value.plan;

const previewRes = buildVerifiedPlanPreview(viewRes.value);
if (!previewRes.ok) {
  sendIpc({ type: "ERROR", error: previewRes.error });
  process.exit(1);
}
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
  process.exit(1);
}
capturedApprovalId = apprRes.value.approvalId;

const quarantineModes = new Set([
  "during-closure-verified",
  "after-closure-verified-before-reobserve",
  "after-reobserve-before-release-commit",
  "after-release-commit",
]);

if (quarantineModes.has(mode)) {
  const op2 = capturedPlan.operations[2];
  capturedUnknownOpId = op2.operationId;
  baseWorld.control.injectWriteFault(worldId, op2.operationId, { kind: "DELAYED_APPLY" });

  const execRes = await core.execute(
    capturedTaskId,
    capturedApprovalId,
    new AbortController().signal,
  );
  if (!execRes.ok) {
    sendIpc({ type: "ERROR", error: execRes.error });
    process.exit(1);
  }
  capturedExecutionId = execRes.value.executionId ?? "";

  // Now apply delayed write & close on adapter, arm SIGKILL trigger, and run reconcileWorldQuarantine()!
  baseWorld.control.applyDelayedWrite(worldId, op2.operationId);
  baseWorld.control.closeWrite(worldId, op2.operationId, "APPLIED");
  armed = true;
  await core.reconcileWorldQuarantine(worldId, { reason: "RESTART_RECOVERY" });
} else {
  armed = true;
  const execRes = await core.execute(
    capturedTaskId,
    capturedApprovalId,
    new AbortController().signal,
  );
  if (mode === "after-final-commit-lost-response" && execRes.ok) {
    capturedExecutionId = execRes.value.executionId ?? "";
    signalKillAndBlockSync({ trigger: "after-final-commit-lost-response" });
  }
}

sendIpc({ type: "UNEXPECTED_EXIT", mode });
await host.shutdown();
process.exit(2);
