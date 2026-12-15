import { EVIDENCE_CONTRACT_VERSION, JOURNAL_EVENT_SCHEMA_VERSION } from "@voxelmind/shared";
import { InMemoryJournal, createTestTaskRequest } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

describe("InMemoryJournal runtime bypass protection (untyped caller boundary)", () => {
  it("blocks EXECUTION_STARTED, CLOSURE_VERIFIED, WORLD_GATE, REGISTERED, REVALIDATING, and v1 events via general append", async () => {
    const journal = new InMemoryJournal();
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId: "world-runtime-bypass" }) },
      "user-1",
      "req-runtime-bypass",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const bypassEvents = [
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-start",
        at: "2026-12-15T00:00:01.000Z",
        kind: "EXECUTION_STARTED",
        payload: {
          executionId: "exec-fake",
          approvalId: "appr-fake",
          principalId: "user-1",
          planHash: "h",
          policyVersion: "p",
          startedAt: "2026-12-15T00:00:01.000Z",
          phase: "REVALIDATING",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-closure",
        at: "2026-12-15T00:00:01.000Z",
        kind: "CLOSURE_VERIFIED",
        payload: {
          worldId: "world-runtime-bypass",
          operationId: "op-1",
          closureCommitSeq: 2,
          closed: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            worldId: "world-runtime-bypass",
            operationId: "op-1",
            processing: "CLOSED",
            outcome: "NOT_APPLIED",
            closureEvidence: "ev",
            closedAt: "2026-12-15T00:00:01.000Z",
          },
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-gate",
        at: "2026-12-15T00:00:01.000Z",
        kind: "WORLD_GATE",
        payload: {
          action: "QUARANTINED",
          worldId: "world-runtime-bypass",
          operationId: "op-1",
          reason: "WRITE_UNKNOWN",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-registered",
        at: "2026-12-15T00:00:01.000Z",
        kind: "TASK",
        payload: {
          eventType: "REGISTERED",
          phase: "CREATED",
          kind: "BUILD",
          worldId: "world-runtime-bypass",
          principalId: "user-1",
          requestId: "req-fake",
          inputDigest: "digest-fake",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-bypass-revalidating",
        at: "2026-12-15T00:00:01.000Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "REVALIDATING",
        },
      },
      {
        schemaVersion: "1",
        eventId: "ev-bypass-v1",
        at: "2026-12-15T00:00:01.000Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CREATED",
          toPhase: "OBSERVING",
        },
      },
    ];

    for (const badEvent of bypassEvents) {
      const res = await journal.append(reg.value.taskId, 1, badEvent);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_INPUT");
      }
    }

    expect(journal.control.getTaskRevision(reg.value.taskId)).toBe(1);
    expect(journal.control.getTaskPhase(reg.value.taskId)).toBe("CREATED");
  });
});
