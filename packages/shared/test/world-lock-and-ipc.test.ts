import { describe, expect, it } from "vitest";
import {
  IPC_PROTOCOL_VERSION,
  WORLD_KEY_PATTERN,
  attachWorldLeaseConsumer,
  computeWorldKey,
  createBrandedWorldOwnershipLease,
  detachWorldLeaseConsumer,
  errFrom,
  ok,
  validateIpcRequestEnvelope,
  validateIpcResponseEnvelope,
  validateIpcServiceStatusResult,
  verifyWorldOwnershipLease,
  type WorldOwnershipLease,
} from "@voxelmind/shared";

describe("shared world-key, branded WorldOwnershipLease, and IPC contracts", () => {
  it("computes deterministic worldKey matching ADR-0006/ADR-0007 format", () => {
    const r1 = computeWorldKey("mc:local-25565");
    const r2 = computeWorldKey("mc:local-25565");
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(WORLD_KEY_PATTERN.test(r1.value)).toBe(true);
    }
    expect(computeWorldKey("").ok).toBe(false);
    expect(computeWorldKey("  padded ").ok).toBe(false);
  });

  it("rejects forged plain-object WorldOwnershipLease and enforces kind, world, and dataDir", () => {
    const worldId = "world-shared-lock";
    const keyRes = computeWorldKey(worldId);
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const worldKey = keyRes.value;

    // 1. Plain object forgery MUST fail
    const forged: WorldOwnershipLease = {
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      dataDir: "/tmp/a",
      isHeld: () => true,
      assertHeld: () => ok(true),
    };
    const forgedRes = verifyWorldOwnershipLease(forged, {
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/a",
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) {
      expect(forgedRes.error.code).toBe("FORBIDDEN");
    }

    // 2. Trusted ISOLATED_TEST_LEASE rejected by default, accepted only when explicitly allowed
    const testLeaseRes = createBrandedWorldOwnershipLease({
      kind: "ISOLATED_TEST_LEASE",
      canonicalWorldId: worldId,
      worldKey,
      acquiredAt: "2026-12-16T00:00:00.000Z",
      verifyHeld: () => ok(true),
    });
    expect(testLeaseRes.ok).toBe(true);
    if (!testLeaseRes.ok) return;

    const prodCheck = verifyWorldOwnershipLease(testLeaseRes.value, {
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/a",
    });
    expect(prodCheck.ok).toBe(false);
    if (!prodCheck.ok) {
      expect(prodCheck.error.code).toBe("FORBIDDEN");
    }

    const optInCheck = verifyWorldOwnershipLease(testLeaseRes.value, {
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/a",
      allowIsolatedTestLease: true,
    });
    expect(optInCheck.ok).toBe(true);

    // 3. Trusted OS_WORLD_LOCK enforces dataDir match, held status, and consumer attach/detach
    let held = true;
    const consumers = new Set<object>();
    const osLeaseRes = createBrandedWorldOwnershipLease({
      kind: "OS_WORLD_LOCK",
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/data-a",
      acquiredAt: "2026-12-16T00:00:00.000Z",
      verifyHeld: () => (held ? ok(true) : errFrom("JOURNAL_ERROR", "Lock released")),
      attachConsumer: (c) => {
        consumers.add(c);
        return ok(true);
      },
      detachConsumer: (c) => {
        consumers.delete(c);
      },
    });
    expect(osLeaseRes.ok).toBe(true);
    if (!osLeaseRes.ok) return;

    expect(
      verifyWorldOwnershipLease(osLeaseRes.value, {
        canonicalWorldId: worldId,
        worldKey,
        dataDir: "/tmp/data-a",
      }).ok,
    ).toBe(true);

    // Wrong dataDir -> FORBIDDEN
    const wrongDir = verifyWorldOwnershipLease(osLeaseRes.value, {
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/data-b",
    });
    expect(wrongDir.ok).toBe(false);
    if (!wrongDir.ok) {
      expect(wrongDir.error.code).toBe("FORBIDDEN");
    }

    const consumerObj = {};
    expect(attachWorldLeaseConsumer(osLeaseRes.value, consumerObj).ok).toBe(true);
    expect(consumers.size).toBe(1);
    detachWorldLeaseConsumer(osLeaseRes.value, consumerObj);
    expect(consumers.size).toBe(0);

    // Released -> JOURNAL_ERROR
    held = false;
    const relCheck = verifyWorldOwnershipLease(osLeaseRes.value, {
      canonicalWorldId: worldId,
      worldKey,
      dataDir: "/tmp/data-a",
    });
    expect(relCheck.ok).toBe(false);
    if (!relCheck.ok) {
      expect(relCheck.error.code).toBe("JOURNAL_ERROR");
    }
  });

  it("validates IPC request and response envelopes and blocks principalId injection and unknown fields", () => {
    const validPing = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-1",
      method: "service.ping",
      payload: {},
    });
    expect(validPing.ok).toBe(true);

    // Top-level principalId injection -> FORBIDDEN
    const topInject = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-2",
      method: "service.ping",
      principalId: "admin",
      payload: {},
    });
    expect(topInject.ok).toBe(false);
    if (!topInject.ok) {
      expect(topInject.error.code).toBe("FORBIDDEN");
    }

    // Payload principalId injection -> FORBIDDEN
    const payloadInject = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "req-3",
      method: "world.status",
      payload: { worldId: "w1", principalId: "root" },
    });
    expect(payloadInject.ok).toBe(false);
    if (!payloadInject.ok) {
      expect(payloadInject.error.code).toBe("FORBIDDEN");
    }

    // Unknown method / wrong version / unknown field
    expect(
      validateIpcRequestEnvelope({
        protocolVersion: "99",
        requestId: "req-4",
        method: "service.ping",
        payload: {},
      }).ok,
    ).toBe(false);
    expect(
      validateIpcRequestEnvelope({
        protocolVersion: IPC_PROTOCOL_VERSION,
        requestId: "req-5",
        method: "journal.append",
        payload: {},
      }).ok,
    ).toBe(false);
    expect(
      validateIpcRequestEnvelope({
        protocolVersion: IPC_PROTOCOL_VERSION,
        requestId: "req-6",
        method: "service.ping",
        payload: { extra: 1 },
      }).ok,
    ).toBe(false);

    // Valid service.status response envelope
    const keyRes = computeWorldKey("mc:local-25565");
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const resp = validateIpcResponseEnvelope(
      {
        protocolVersion: IPC_PROTOCOL_VERSION,
        requestId: "req-7",
        result: ok({
          state: "READY",
          principalId: "os-uid-1000",
          protocolVersion: IPC_PROTOCOL_VERSION,
          startedAt: "2026-12-16T00:00:00.000Z",
          worlds: [
            {
              canonicalWorldId: "mc:local-25565",
              worldKey: keyRes.value,
              state: "READY",
              gate: { status: "AVAILABLE", unresolvedOperationIds: [], closureEvidence: [] },
              unfinishedTaskCount: 0,
              quarantinedWriteCount: 0,
              commitSeq: 0,
            },
          ],
        }),
      },
      validateIpcServiceStatusResult,
    );
    expect(resp.ok).toBe(true);
  });
});
