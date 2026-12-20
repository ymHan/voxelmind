import {
  APPROVAL_WAIT_TIMEOUT_MS,
  IPC_PROTOCOL_VERSION,
  validateIpcRequestEnvelope,
  validateIpcTaskApproveResult,
  validateIpcTaskExecuteResult,
  validateIssueApprovalInput,
} from "@voxelmind/shared";
import { describe, expect, it } from "vitest";

describe("@voxelmind/shared M2 06 approval & execute IPC contracts", () => {
  const validSha = "a".repeat(64);
  const validProof = {
    confirmationId: "conf-1",
    channel: "CLI_INTERACTIVE" as const,
    taskId: "task-1",
    planHash: validSha,
    expectedRevision: 6,
    previewDigest: "b".repeat(64),
    confirmedAt: "2026-12-20T10:00:00.000Z",
    proofToken: "c".repeat(64),
  };

  it("validates strict task.approve & task.execute IPC envelopes and rejects forged/bypass fields", () => {
    expect(APPROVAL_WAIT_TIMEOUT_MS).toBe(300_000);

    const okApprove = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-1",
      method: "task.approve",
      payload: {
        taskId: "task-1",
        planHash: validSha,
        expectedRevision: 6,
        confirmation: validProof,
      },
    });
    expect(okApprove.ok).toBe(true);

    // Reject client-forged expiresAt / principalId / confirmed / plan on task.approve
    for (const extra of [
      { expiresAt: "2099-01-01T00:00:00.000Z" },
      { principalId: "root" },
      { confirmed: true },
      { approvalId: "appr-fake" },
      { plan: {} },
    ]) {
      const bad = validateIpcRequestEnvelope({
        protocolVersion: IPC_PROTOCOL_VERSION,
        requestId: "req-bad",
        method: "task.approve",
        payload: {
          taskId: "task-1",
          planHash: validSha,
          expectedRevision: 6,
          confirmation: validProof,
          ...extra,
        },
      });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe("FORBIDDEN");
    }

    // Valid task.execute
    const okExec = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-2",
      method: "task.execute",
      payload: { taskId: "task-1", approvalId: "appr_valid_token_123456" },
    });
    expect(okExec.ok).toBe(true);

    // Empty approvalId on task.execute -> APPROVAL_REQUIRED
    const emptyExec = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-3",
      method: "task.execute",
      payload: { taskId: "task-1", approvalId: "   " },
    });
    expect(emptyExec.ok).toBe(false);
    if (!emptyExec.ok) expect(emptyExec.error.code).toBe("APPROVAL_REQUIRED");

    // Reject direct journal append / execution start injection methods
    const badMethod = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-4",
      method: "journal.append",
      payload: {},
    });
    expect(badMethod.ok).toBe(false);
    if (!badMethod.ok) expect(badMethod.error.code).toBe("UNSUPPORTED");

    expect(
      validateIssueApprovalInput({
        taskId: "task-1",
        planHash: validSha,
        expectedRevision: 6,
        confirmation: validProof,
      }).ok,
    ).toBe(true);
  });

  it("validates task.approve and task.execute response payloads", () => {
    const approveRes = validateIpcTaskApproveResult({
      approvalId: "appr_1234567890abcdef",
      revision: 7,
      approval: {
        taskId: "task-1",
        planHash: validSha,
        worldId: "mc:house",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } },
        snapshotHash: "d".repeat(64),
        policyVersion: "v1",
        principalId: "local-uid-1000",
        expiresAt: "2026-12-20T10:05:00.000Z",
      },
    });
    expect(approveRes.ok).toBe(true);

    const execSummaryRes = validateIpcTaskExecuteResult({
      kind: "SUMMARY",
      summary: {
        taskId: "task-1",
        executionId: "exec-1",
        status: "CANCELLED",
        confirmedApplied: [],
        confirmedNotApplied: [],
        notIssued: [],
        unknown: [],
        targetMismatches: [],
        targetUnverified: [],
        recoveryExcluded: [],
        errors: [],
      },
    });
    expect(execSummaryRes.ok).toBe(true);
  });
});
