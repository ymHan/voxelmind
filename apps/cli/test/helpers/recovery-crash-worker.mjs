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

let capturedBuildTaskId = "";
let capturedRecoveryTaskId = "";
let capturedRecoveryOpId = "";
let armed = false;

function signalKillAndBlockSync(extra = {}) {
  sendIpc({
    type: "READY_SIGKILL",
    pid: process.pid,
    mode,
    buildTaskId: capturedBuildTaskId,
    recoveryTaskId: capturedRecoveryTaskId,
    recoveryOpId: capturedRecoveryOpId,
    ...extra,
  });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function signalKillAndHangAsync(extra = {}) {
  sendIpc({
    type: "READY_SIGKILL",
    pid: process.pid,
    mode,
    buildTaskId: capturedBuildTaskId,
    recoveryTaskId: capturedRecoveryTaskId,
    recoveryOpId: capturedRecoveryOpId,
    ...extra,
  });
  return new Promise(() => {
    // Wait until parent sends SIGKILL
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

let lastJournalWriteText = "";

const wrappedIo = {
  ...baseIo,
  write(fd, buffer, offset, length, position) {
    if (isJournalBinFd(fd)) {
      const text = Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).toString("utf8");
      lastJournalWriteText = text;

      // Capture recoveryTaskId immediately on REGISTER commit before background pipeline runs!
      if (
        !capturedRecoveryTaskId &&
        text.includes('"kind":"RECOVERY"') &&
        text.includes('"eventType":"REGISTERED"')
      ) {
        const match = /"taskId":"([^"]+)"/.exec(text);
        if (match && match[1]) {
          capturedRecoveryTaskId = match[1];
        }
      }

      if (
        armed &&
        mode === "after-recovery-apply-before-write-result" &&
        capturedRecoveryTaskId &&
        text.includes(capturedRecoveryTaskId) &&
        text.includes('"kind":"WRITE_RESULT"')
      ) {
        signalKillAndBlockSync({ trigger: "before-recovery-write-result" });
      }
    }
    return baseIo.write(fd, buffer, offset, length, position);
  },
  fsync(fd) {
    const res = baseIo.fsync(fd);
    if (armed && isJournalBinFd(fd) && lastJournalWriteText) {
      const text = lastJournalWriteText;
      if (
        mode === "after-recovery-plan-save" &&
        text.includes('"kind":"PLAN"') &&
        text.includes('"kind":"RECOVERY"')
      ) {
        signalKillAndBlockSync({ trigger: "after-recovery-plan-save" });
      }
      if (
        mode === "after-recovery-approval-consume" &&
        capturedRecoveryTaskId &&
        text.includes(capturedRecoveryTaskId) &&
        text.includes('"kind":"EXECUTION_STARTED"')
      ) {
        signalKillAndBlockSync({ trigger: "after-recovery-approval-consume" });
      }
      if (
        mode === "after-recovery-write-intent" &&
        capturedRecoveryTaskId &&
        text.includes(capturedRecoveryTaskId) &&
        text.includes('"kind":"WRITE_INTENT"')
      ) {
        signalKillAndBlockSync({ trigger: "after-recovery-write-intent" });
      }
      if (
        mode === "after-recovery-write-result" &&
        capturedRecoveryTaskId &&
        text.includes(capturedRecoveryTaskId) &&
        text.includes('"kind":"WRITE_RESULT"')
      ) {
        signalKillAndBlockSync({ trigger: "after-recovery-write-result" });
      }
      if (
        mode === "after-recovery-unknown-write" &&
        capturedRecoveryTaskId &&
        text.includes(capturedRecoveryTaskId) &&
        text.includes('"kind":"WRITE_RESULT"') &&
        text.includes('"outcome":"UNKNOWN"')
      ) {
        signalKillAndBlockSync({ trigger: "after-recovery-unknown-write" });
      }
    }
    return res;
  },
};

let verifyOwnershipHits = 0;

const wrappedWorld = {
  capabilities: () => baseWorld.capabilities(),
  async read(wId, reg, sig) {
    return baseWorld.read(wId, reg, sig);
  },
  async readWithEvidence(wId, reg, sig) {
    if (armed && mode === "during-recovery-evaluating") {
      return signalKillAndHangAsync({ trigger: "during-recovery-evaluating" });
    }
    return baseWorld.readWithEvidence(wId, reg, sig);
  },
  async apply(wId, op, dispatch, sig, recovery) {
    const res = await baseWorld.apply(wId, op, dispatch, sig, recovery);
    recordExternalWorldEvent({
      kind: recovery !== undefined ? "RECOVERY_APPLY" : "BUILD_APPLY",
      worldId: wId,
      operationId: op.operationId,
      sourceOperationId: op.sourceOperationId ?? null,
      position: op.position,
      before: op.before,
      after: op.after,
      ok: res.ok,
      outcome: res.ok ? res.value.outcome : res.error.code,
    });
    return res;
  },
  async resolve(wId, opId, sig) {
    return baseWorld.resolve(wId, opId, sig);
  },
  async verifyOwnership(wId, op, ev, sig) {
    verifyOwnershipHits += 1;
    if (armed && mode === "during-recovery-candidate-extraction" && verifyOwnershipHits === 1) {
      return signalKillAndHangAsync({ trigger: "during-recovery-candidate-extraction" });
    }
    return baseWorld.verifyOwnership(wId, op, ev, sig);
  },
};

// Small 4-block design inside house region so crash worker runs fast and deterministically
const fullHouse = createSmallHouseDesign({ x: 0, y: 0, z: 0 });
const smallTarget = fullHouse.target.slice(0, 5);
const smallDesign = {
  schemaVersion: fullHouse.schemaVersion,
  region: fullHouse.region,
  target: smallTarget,
};

const llm = new MockLlmProvider({
  responses: [
    { kind: "DESIGN", design: smallDesign, usage: { inputTokens: 150, outputTokens: 100 } },
  ],
});

let buildAppliedCount = 0;

const host = new LocalTaskServiceHost({
  dataDir,
  runtimeDir,
  worlds: [{ canonicalWorldId: worldId }],
  storageIo: wrappedIo,
  worldPort: wrappedWorld,
  llmPort: llm,
  policyProvider: () => ok(policy),
  userConfirmationVerifier: boundary.verifier,
  closureProofVerifier: baseWorld.control.verifyClosureProof,
  observationProvenanceVerifier: baseWorld.control.verifyObservationProvenance,
  enableSequentialExecution: true,
  enableFinalEvaluation: true,
  onExecutionTrace: (ev) => {
    if (
      mode === "partial-build-restart" &&
      ev.kind === "WRITE_RESULT_DURABLE" &&
      ev.outcome === "APPLIED"
    ) {
      buildAppliedCount += 1;
      if (buildAppliedCount === 3) {
        signalKillAndBlockSync({
          trigger: "partial-build-restart",
          appliedCount: buildAppliedCount,
        });
      }
    }
    if (
      mode === "during-recovery-evaluating" &&
      ev.taskId === capturedRecoveryTaskId &&
      ev.kind === "OPERATION_COMPLETED" &&
      ev.operationIndex === 4
    ) {
      armed = true;
    }
  },
});

async function main() {
  const started = await host.start();
  if (!started.ok) {
    sendIpc({ type: "ERROR", stage: "start", error: started.error });
    process.exit(1);
  }
  const core = host.getAgentCore();
  if (!core) {
    sendIpc({ type: "ERROR", stage: "core-missing" });
    process.exit(1);
  }

  // Step 1: Prepare & execute BUILD task
  const prepBuild = await core.prepare(
    { goal: "build small test blocks", worldId, region },
    `req-build-${mode}`,
    new AbortController().signal,
  );
  if (!prepBuild.ok) {
    sendIpc({ type: "ERROR", stage: "prepare-build", error: prepBuild.error });
    process.exit(1);
  }
  capturedBuildTaskId = prepBuild.value.taskId;
  await core.waitForPreparationIdle(capturedBuildTaskId);
  const bView = await core.get(capturedBuildTaskId);
  if (!bView.ok) {
    sendIpc({ type: "ERROR", stage: "get-build", error: bView.error });
    process.exit(1);
  }
  const bPrev = buildVerifiedPlanPreview(bView.value);
  if (!bPrev.ok) {
    sendIpc({ type: "ERROR", stage: "preview-build", error: bPrev.error });
    process.exit(1);
  }
  const bProof = boundary.confirmPreview({
    principalId: host.getPrincipalId(),
    preview: bPrev.value,
    confirmedAt: new Date().toISOString(),
  });
  const bAppr = await core.issueApproval({
    taskId: capturedBuildTaskId,
    planHash: bPrev.value.planHash,
    expectedRevision: bPrev.value.revision,
    confirmation: bProof,
  });
  if (!bAppr.ok) {
    sendIpc({ type: "ERROR", stage: "approve-build", error: bAppr.error });
    process.exit(1);
  }

  // In partial-build-restart mode, SIGKILL fires inside onExecutionTrace after 3 APPLIED blocks
  const bExec = await core.execute(
    capturedBuildTaskId,
    bAppr.value.approvalId,
    new AbortController().signal,
  );
  if (!bExec.ok) {
    sendIpc({ type: "ERROR", stage: "execute-build", error: bExec.error });
    process.exit(1);
  }

  // Step 2: Arm crash points for recovery preparation
  if (mode === "during-recovery-candidate-extraction" || mode === "after-recovery-plan-save") {
    armed = true;
  }

  const prepRec = await core.prepareRecovery(
    capturedBuildTaskId,
    `req-rec-${mode}`,
    new AbortController().signal,
  );
  if (!prepRec.ok) {
    sendIpc({ type: "ERROR", stage: "prepare-recovery", error: prepRec.error });
    process.exit(1);
  }
  capturedRecoveryTaskId = prepRec.value.taskId;
  await core.waitForPreparationIdle(capturedRecoveryTaskId);

  const rView = await core.get(capturedRecoveryTaskId);
  if (!rView.ok) {
    sendIpc({ type: "ERROR", stage: "get-recovery", error: rView.error });
    process.exit(1);
  }
  capturedRecoveryOpId = rView.value.plan?.operations[0]?.operationId ?? "";

  if (mode === "during-recovery-approval-wait") {
    signalKillAndBlockSync({ trigger: "during-recovery-approval-wait" });
  }

  // Step 3: Approve recovery plan
  const rPrev = buildVerifiedPlanPreview(rView.value);
  if (!rPrev.ok) {
    sendIpc({ type: "ERROR", stage: "preview-recovery", error: rPrev.error });
    process.exit(1);
  }
  const rProof = boundary.confirmPreview({
    principalId: host.getPrincipalId(),
    preview: rPrev.value,
    confirmedAt: new Date().toISOString(),
  });
  const rAppr = await core.issueApproval({
    taskId: capturedRecoveryTaskId,
    planHash: rPrev.value.planHash,
    expectedRevision: rPrev.value.revision,
    confirmation: rProof,
  });
  if (!rAppr.ok) {
    sendIpc({ type: "ERROR", stage: "approve-recovery", error: rAppr.error });
    process.exit(1);
  }

  // Step 4: Arm execution-stage crash points
  if (mode === "after-recovery-unknown-write") {
    baseWorld.control.injectWriteFault(worldId, capturedRecoveryOpId, {
      kind: "UNKNOWN_LOST_RESPONSE",
    });
    armed = true;
  } else if (
    mode === "after-recovery-approval-consume" ||
    mode === "after-recovery-write-intent" ||
    mode === "after-recovery-apply-before-write-result" ||
    mode === "after-recovery-write-result"
  ) {
    armed = true;
  }

  await core.execute(capturedRecoveryTaskId, rAppr.value.approvalId, new AbortController().signal);

  sendIpc({ type: "UNEXPECTED_EXIT", mode });
  process.exit(2);
}

main().catch((err) => {
  sendIpc({ type: "ERROR", stage: "uncaught", message: String(err) });
  process.exit(1);
});
