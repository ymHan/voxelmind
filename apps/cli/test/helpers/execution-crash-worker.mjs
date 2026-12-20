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
const { mode, dataDir, runtimeDir, worldId, externalLedgerPath } = config;

function recordExternalWorldEvent(entry) {
  fs.appendFileSync(externalLedgerPath, JSON.stringify(entry) + "\n", "utf8");
}

const region = createSmallHouseRegion();
const policy = createSmallHousePolicy({ worldId });
const boundary = createSignedConfirmationBoundary();
const baseWorld = new MockWorldAdapter();

let capturedTaskId = "";
let capturedApprovalId = "";
let capturedExecutionId = "";
let capturedPlan = null;
let armed = false;

function signalKillAndHang(extra = {}) {
  sendIpc({
    type: "READY_SIGKILL",
    pid: process.pid,
    mode,
    taskId: capturedTaskId,
    approvalId: capturedApprovalId,
    executionId: capturedExecutionId,
    ...extra,
  });
  return new Promise(() => {
    // Hang until parent delivers SIGKILL
  });
}

// Wrap StorageIo to intercept partial frame writes or exact pre-commit crash points
const baseIo = createNodeStorageIo();
let journalWriteOrdinal = 0;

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
      journalWriteOrdinal += 1;
      const text = Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).toString("utf8");

      if (mode === "before-executing" && text.includes('"toPhase":"EXECUTING"')) {
        signalKillAndHang({ trigger: "before-executing" });
        // Block synchronously using Atomics.wait so write never completes before SIGKILL!
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }

      if (mode === "before-write-intent" && text.includes('"kind":"WRITE_INTENT"')) {
        signalKillAndHang({ trigger: "before-write-intent" });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }

      if (mode === "partial-write-intent" && text.includes('"kind":"WRITE_INTENT"')) {
        const half = Math.max(8, Math.floor(length / 2));
        baseIo.write(fd, buffer, offset, half, position);
        signalKillAndHang({ trigger: "partial-write-intent", partialBytes: half });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }

      if (mode === "after-apply-before-write-result" && text.includes('"kind":"WRITE_RESULT"')) {
        const op2Id = capturedPlan?.operations[2]?.operationId;
        if (op2Id && text.includes(op2Id)) {
          signalKillAndHang({ trigger: "after-apply-before-write-result", operationId: op2Id });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      }

      if (mode === "partial-write-result" && text.includes('"kind":"WRITE_RESULT"')) {
        const op2Id = capturedPlan?.operations[2]?.operationId;
        if (op2Id && text.includes(op2Id)) {
          const half = Math.max(8, Math.floor(length / 2));
          baseIo.write(fd, buffer, offset, half, position);
          signalKillAndHang({
            trigger: "partial-write-result",
            operationId: op2Id,
            partialBytes: half,
          });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      }

      if (mode === "before-next-op" && text.includes('"kind":"WRITE_INTENT"')) {
        const op5Id = capturedPlan?.operations[5]?.operationId;
        if (op5Id && text.includes(op5Id)) {
          signalKillAndHang({ trigger: "before-next-op", operationId: op5Id });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      }

      if (mode === "after-80-before-evaluating" && text.includes('"toPhase":"EVALUATING"')) {
        signalKillAndHang({ trigger: "after-80-before-evaluating" });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    }
    return baseIo.write(fd, buffer, offset, length, position);
  },
};

// External-ledger-backed WorldPort wrapper so every send() and APPLIED block survives SIGKILL!
const worldPort = {
  capabilities: () => baseWorld.capabilities(),
  read: (w, r, sig) => baseWorld.read(w, r, sig),
  readWithEvidence: (w, r, sig) => baseWorld.readWithEvidence(w, r, sig),
  resolve: (w, opId, sig) => baseWorld.resolve(w, opId, sig),
  verifyOwnership: (w, op, ev, sig) => baseWorld.verifyOwnership(w, op, ev, sig),
  async apply(w, op, dispatch, sig, rec) {
    const op0Id = capturedPlan?.operations[0]?.operationId;
    const op2Id = capturedPlan?.operations[2]?.operationId;

    if (mode === "after-write-intent-before-send" && op.operationId === op0Id) {
      await signalKillAndHang({
        trigger: "after-write-intent-before-send",
        operationId: op.operationId,
      });
    }

    const wrappedDispatch = (send) => {
      return dispatch(() => {
        recordExternalWorldEvent({
          kind: "SEND",
          worldId: w,
          operationId: op.operationId,
          position: op.position,
          after: op.after,
        });
        if (mode === "right-after-send" && op.operationId === op2Id) {
          send();
          recordExternalWorldEvent({
            kind: "APPLIED",
            worldId: w,
            operationId: op.operationId,
            position: op.position,
            after: op.after,
          });
          signalKillAndHang({ trigger: "right-after-send", operationId: op.operationId });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return send();
      });
    };

    const res = await baseWorld.apply(w, op, wrappedDispatch, sig, rec);
    if (res.ok && res.value.outcome === "APPLIED") {
      recordExternalWorldEvent({
        kind: "APPLIED",
        worldId: w,
        operationId: op.operationId,
        position: op.position,
        after: op.after,
      });
    }
    return res;
  },
};

const llm = new MockLlmProvider({
  defaultResponse: {
    kind: "DESIGN",
    design: createSmallHouseDesign(),
    usage: { inputTokens: 400, outputTokens: 300 },
  },
});

const host = new LocalTaskServiceHost({
  dataDir,
  runtimeDir,
  worlds: [{ canonicalWorldId: worldId }],
  worldPort,
  llmPort: llm,
  policyProvider: () => ok(policy),
  userConfirmationVerifier: boundary.verifier,
  enableSequentialExecution: true,
  storageIo: wrappedIo,
  onExecutionTrace: (e) => {
    capturedExecutionId = e.executionId;
  },
});

const started = await host.start();
if (!started.ok) {
  sendIpc({ type: "ERROR", error: started.error });
  process.exit(2);
}

const core = host.getAgentCore();
const prep = await core.prepare(
  { goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.", worldId, region },
  "req-m207-crash",
  new AbortController().signal,
);
if (!prep.ok) {
  sendIpc({ type: "ERROR", error: prep.error });
  process.exit(3);
}
capturedTaskId = prep.value.taskId;
await core.waitForPreparationIdle(capturedTaskId);

const viewRes = await core.get(capturedTaskId);
if (!viewRes.ok || !viewRes.value.plan) {
  sendIpc({ type: "ERROR", error: viewRes.ok ? "no plan" : viewRes.error });
  process.exit(4);
}
capturedPlan = viewRes.value.plan;

const previewRes = buildVerifiedPlanPreview(viewRes.value);
if (!previewRes.ok) {
  sendIpc({ type: "ERROR", error: previewRes.error });
  process.exit(5);
}
const proof = boundary.confirmPreview({
  principalId: host.getPrincipalId(),
  preview: previewRes.value,
  confirmedAt: new Date().toISOString(),
});
const approved = await core.issueApproval({
  taskId: capturedTaskId,
  planHash: previewRes.value.planHash,
  expectedRevision: previewRes.value.revision,
  confirmation: proof,
});
if (!approved.ok) {
  sendIpc({ type: "ERROR", error: approved.error });
  process.exit(6);
}
capturedApprovalId = approved.value.approvalId;

// Arm crash interceptor right before execute() so START_EXECUTION commits cleanly first
armed = true;
await core.execute(capturedTaskId, capturedApprovalId, new AbortController().signal);
sendIpc({ type: "UNEXPECTED_COMPLETION", journalWriteOrdinal });
process.exit(9);
