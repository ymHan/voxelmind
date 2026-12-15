import { SCHEMA_VERSION } from "@voxelmind/shared";
import { InMemoryJournal, createTestTaskRequest } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

describe("InMemoryJournal runtime bypass protection (untyped caller boundary)", () => {
  it("blocks EXECUTION_STARTED, WORLD_GATE, REGISTERED, and REVALIDATING via general append", async () => {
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
        schemaVersion: SCHEMA_VERSION,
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
        schemaVersion: SCHEMA_VERSION,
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
        schemaVersion: SCHEMA_VERSION,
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
        schemaVersion: SCHEMA_VERSION,
        eventId: "ev-bypass-revalidating",
        at: "2026-12-15T00:00:01.000Z",
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "AWAITING_APPROVAL",
          toPhase: "REVALIDATING",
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
