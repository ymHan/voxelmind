import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIR_BLOCK_ID, errFrom, ok, type Operation, type WriteDispatch } from "@voxelmind/shared";
import { MinecraftWorldAdapter } from "../src/index.js";
import { MockBridgeUdsServer } from "./mock-bridge-server.js";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

describe("MinecraftWorldAdapter synchronous WriteDispatch, transport faults, fencing, and ownership", () => {
  let server: MockBridgeUdsServer;

  beforeEach(async () => {
    server = new MockBridgeUdsServer();
    await server.start();
  });

  afterEach(async () => {
    await server.cleanup();
  });

  function createAdapter(withWriteScope = true): MinecraftWorldAdapter {
    const res = MinecraftWorldAdapter.create({
      socketPath: server.socketPath,
      tokenFilePath: server.tokenFilePath,
      secretFilePath: server.secretFilePath,
      expectedCanonicalWorldId: server.canonicalWorldId,
      callTimeoutMs: 1_500,
      connectTimeoutMs: 1_500,
      ...(withWriteScope
        ? {
            writeScope: {
              authorizedPlanId: server.authorizedPlanId,
              writeApprovalToken: server.writeApprovalToken,
              defaultTaskId: "task-07",
              defaultExecutionId: "exec-07",
            },
          }
        : {}),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  }

  it("keeps productWriteReady=false and enforces read-only when writeScope is omitted", async () => {
    const ro = createAdapter(false);
    try {
      const hs = await ro.connect();
      expect(hs.ok).toBe(true);
      expect(ro.capabilities().conditionalWrite).toBe(false);
      expect(ro.capabilities().writableBlocks).toEqual([]);
      expect(ro.getBridgeReadiness().productWriteReady).toBe(false);
      expect(ro.getBridgeReadiness().cliApprovalIntegrationReady).toBe(false);

      const applyRes = await ro.apply(
        server.canonicalWorldId,
        {
          operationId: "op-ro-blocked",
          position: { x: 0, y: 3, z: 0 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(applyRes.ok).toBe(false);
      if (!applyRes.ok) {
        expect(applyRes.error.code).toBe("APPROVAL_REQUIRED");
      }
      expect(server.receivedApplyFrames).toBe(0);
    } finally {
      ro.close();
    }
  });

  it("writes 0 bytes when WriteDispatch blocks synchronously (NOT_ISSUED) and executes socket.write synchronously on allow", async () => {
    const adapter = createAdapter(true);
    try {
      await adapter.connect();
      let sendCalled = false;
      const blockedDispatch: WriteDispatch = () => errFrom("POLICY_CHANGED", "policy changed");

      const blocked = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-blocked",
          position: { x: 1, y: 3, z: 1 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        blockedDispatch,
        new AbortController().signal,
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.error.code).toBe("POLICY_CHANGED");
      }
      expect(server.receivedApplyFrames).toBe(0);
      expect(adapter.getConnectionStats().inFlightCount).toBe(0);

      // Verify synchronous send() returns undefined (not a Promise!)
      const syncCheckDispatch: WriteDispatch = (send) => {
        sendCalled = true;
        const ret = send();
        expect(ret).toBeUndefined();
        return ok({ issued: true });
      };
      const applied = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-sync-ok",
          position: { x: 1, y: 3, z: 1 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        syncCheckDispatch,
        new AbortController().signal,
      );
      expect(sendCalled).toBe(true);
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(applied.value.outcome).toBe("APPLIED");
        if (applied.value.outcome === "APPLIED") {
          expect(applied.value.ownershipEvidence).toMatch(/^mcown-v2-/);
        }
      }
      expect(server.receivedApplyFrames).toBe(1);
      expect(adapter.getConnectionStats().inFlightCount).toBe(0);
    } finally {
      adapter.close();
    }
  });

  it("classifies post-dispatch socket drop and timeout as UNKNOWN with 0 automatic reissues and resolves cleanly after reconnect", async () => {
    const adapter = createAdapter(true);
    try {
      await adapter.connect();
      server.faultMode = "DROP_AFTER_RECEIVE_WITHOUT_REPLY";

      const dropRes = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-lost-resp",
          position: { x: 2, y: 3, z: 2 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(dropRes.ok).toBe(true);
      if (dropRes.ok) {
        expect(dropRes.value.outcome).toBe("UNKNOWN");
      }
      // Strictly 1 frame sent (0 automatic reissues!)
      expect(server.receivedApplyFrames).toBe(1);

      // Reconnect with rotated token and resolveWrite -> CLOSED(APPLIED)
      server.faultMode = "NONE";
      server.rotateToken();
      const resolved = await adapter.resolve(
        server.canonicalWorldId,
        "op-lost-resp",
        new AbortController().signal,
      );
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.processing).toBe("CLOSED");
        expect(resolved.value.outcome).toBe("APPLIED");
      }
      // Still 1 apply frame total (resolve never re-applies!)
      expect(server.receivedApplyFrames).toBe(1);

      // Timeout after send -> UNKNOWN with 0 automatic reissues
      server.faultMode = "HANG_RESPONSE";
      const timeoutRes = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-timeout",
          position: { x: 3, y: 3, z: 3 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(timeoutRes.ok).toBe(true);
      if (timeoutRes.ok) {
        expect(timeoutRes.value.outcome).toBe("UNKNOWN");
      }
      expect(server.receivedApplyFrames).toBe(2);
      expect(adapter.getConnectionStats().inFlightCount).toBe(0);
    } finally {
      adapter.close();
    }
  });

  it("handles split frames, coalesced multi-frames, duplicate/unknown requestIds, invalid UTF-8, oversized frames, and forged HMACs", async () => {
    const adapter = createAdapter(true);
    try {
      await adapter.connect();

      // 1. Split frames
      server.faultMode = "SPLIT_FRAME_CHUNKS";
      const splitRead = await adapter.read(
        server.canonicalWorldId,
        { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
        new AbortController().signal,
      );
      expect(splitRead.ok).toBe(true);

      // 2. Coalesced unknown + real + duplicate response
      server.faultMode = "COALESCED_DUPLICATE_AND_UNKNOWN_ID";
      const coalRead = await adapter.read(
        server.canonicalWorldId,
        { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
        new AbortController().signal,
      );
      expect(coalRead.ok).toBe(true);
      expect(adapter.getConnectionStats().ignoredUnexpectedResponses).toBeGreaterThanOrEqual(2);

      // 3. Forged mcobs-v2 observation provenance -> FORBIDDEN
      server.faultMode = "FORGE_OBSERVATION_HMAC";
      const forgedObs = await adapter.readWithEvidence(
        server.canonicalWorldId,
        { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
        new AbortController().signal,
      );
      expect(forgedObs.ok).toBe(false);
      if (!forgedObs.ok) {
        expect(forgedObs.error.code).toBe("FORBIDDEN");
      }

      // 4. Forged mccls-v2 closure on resolve -> FORBIDDEN (never trust forged CLOSED!)
      server.faultMode = "FORGE_CLOSURE_HMAC";
      const forgedCls = await adapter.resolve(
        server.canonicalWorldId,
        "op-forged-tomb",
        new AbortController().signal,
      );
      expect(forgedCls.ok).toBe(false);
      if (!forgedCls.ok) {
        expect(forgedCls.error.code).toBe("FORBIDDEN");
      }

      // 5. PENDING state on resolveWrite
      server.faultMode = "RETURN_PENDING_ON_RESOLVE";
      const pending = await adapter.resolve(
        server.canonicalWorldId,
        "op-pending",
        new AbortController().signal,
      );
      expect(pending.ok).toBe(true);
      if (pending.ok) {
        expect(pending.value).toEqual({
          operationId: "op-pending",
          processing: "PENDING",
          outcome: "UNKNOWN",
        });
      }

      // 6. Invalid UTF-8, malformed JSON, oversized >256KiB -> all rejected cleanly without crash
      for (const badMode of [
        "INVALID_UTF8_RESPONSE",
        "MALFORMED_JSON_RESPONSE",
        "OVERSIZED_RESPONSE",
      ] as const) {
        server.faultMode = "NONE";
        await adapter.reconnect();
        server.faultMode = badMode;
        const badRes = await adapter.read(
          server.canonicalWorldId,
          { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
          new AbortController().signal,
        );
        expect(badRes.ok).toBe(false);
        expect(adapter.getConnectionStats().inFlightCount).toBe(0);
      }
    } finally {
      adapter.close();
    }
  });

  it("verifies ownership, executes atomic RecoveryGuard, blocks same-BlockId external edits, and rejects wrong server on reconnect", async () => {
    const adapter = createAdapter(true);
    try {
      await adapter.connect();

      const buildOp1: Operation = {
        operationId: "op-own-1",
        position: { x: 4, y: 3, z: 4 },
        before: AIR_BLOCK_ID,
        after: "minecraft:stone",
      };
      const r1 = await adapter.apply(
        server.canonicalWorldId,
        buildOp1,
        allowDispatch,
        new AbortController().signal,
      );
      expect(r1.ok).toBe(true);
      if (!r1.ok || r1.value.outcome !== "APPLIED" || r1.value.ownershipEvidence === undefined) {
        throw new Error("Expected APPLIED with ownershipEvidence");
      }

      // verifyOwnership succeeds
      const voOk = await adapter.verifyOwnership(
        server.canonicalWorldId,
        buildOp1,
        r1.value.ownershipEvidence,
        new AbortController().signal,
      );
      expect(voOk).toEqual(ok({ owned: true }));

      // Atomic RecoveryGuard restores to air
      const recRes = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-rec-1",
          sourceOperationId: "op-own-1",
          position: { x: 4, y: 3, z: 4 },
          before: "minecraft:stone",
          after: AIR_BLOCK_ID,
        },
        allowDispatch,
        new AbortController().signal,
        {
          sourceTaskId: "task-07",
          sourceOperationId: "op-own-1",
          ownershipEvidence: r1.value.ownershipEvidence,
        },
      );
      expect(recRes.ok).toBe(true);
      expect(server.getBlock({ x: 4, y: 3, z: 4 })).toBe(AIR_BLOCK_ID);

      // Second block: external same-BlockId replacement invalidates ownership -> OWNERSHIP_UNPROVEN (0 mutations)
      const buildOp2: Operation = {
        operationId: "op-own-2",
        position: { x: 5, y: 3, z: 5 },
        before: AIR_BLOCK_ID,
        after: "minecraft:oak_planks",
      };
      const r2 = await adapter.apply(
        server.canonicalWorldId,
        buildOp2,
        allowDispatch,
        new AbortController().signal,
      );
      expect(r2.ok).toBe(true);
      if (!r2.ok || r2.value.outcome !== "APPLIED" || r2.value.ownershipEvidence === undefined) {
        throw new Error("Expected APPLIED");
      }
      server.externalMutateAndInvalidate({ x: 5, y: 3, z: 5 }, "minecraft:oak_planks");
      expect(
        await adapter.verifyOwnership(
          server.canonicalWorldId,
          buildOp2,
          r2.value.ownershipEvidence,
          new AbortController().signal,
        ),
      ).toEqual(ok({ owned: false }));

      const recBlocked = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-rec-2",
          sourceOperationId: "op-own-2",
          position: { x: 5, y: 3, z: 5 },
          before: "minecraft:oak_planks",
          after: AIR_BLOCK_ID,
        },
        allowDispatch,
        new AbortController().signal,
        {
          sourceTaskId: "task-07",
          sourceOperationId: "op-own-2",
          ownershipEvidence: r2.value.ownershipEvidence,
        },
      );
      expect(recBlocked.ok).toBe(false);
      if (!recBlocked.ok) {
        expect(recBlocked.error.code).toBe("OWNERSHIP_UNPROVEN");
      }
      expect(server.getBlock({ x: 5, y: 3, z: 5 })).toBe("minecraft:oak_planks");

      // Reconnect to a DIFFERENT serverInstanceId -> FORBIDDEN
      server.serverInstanceId = "99999999-2222-3333-4444-555555555555";
      server.canonicalWorldId = `mc-paper:${server.serverInstanceId}:${server.worldUid}:${server.dimensionKey}`;
      const wrongReconnect = await adapter.reconnect();
      expect(wrongReconnect.ok).toBe(false);
      if (!wrongReconnect.ok) {
        expect(wrongReconnect.error.code).toBe("FORBIDDEN");
      }
    } finally {
      adapter.close();
    }
  });

  it("enforces requireDynamicExecutionContext=true and cliApprovalIntegrated readiness transitions", async () => {
    let activeCtx:
      | {
          taskId: string;
          executionId: string;
          canonicalWorldId: string;
          allowedOperationIds: ReadonlySet<string>;
        }
      | undefined;

    const created = MinecraftWorldAdapter.create({
      socketPath: server.socketPath,
      tokenFilePath: server.tokenFilePath,
      secretFilePath: server.secretFilePath,
      expectedCanonicalWorldId: server.canonicalWorldId,
      cliApprovalIntegrated: true,
      writeScope: {
        authorizedPlanId: server.authorizedPlanId,
        writeApprovalToken: server.writeApprovalToken,
        requireDynamicExecutionContext: true,
        getExecutionContext: () => activeCtx,
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const adapter = created.value;

    try {
      // Disconnected -> productWriteReady=false
      expect(adapter.getBridgeReadiness().productWriteReady).toBe(false);
      expect((await adapter.connect()).ok).toBe(true);
      expect(adapter.getBridgeReadiness().cliApprovalIntegrationReady).toBe(true);
      expect(adapter.getBridgeReadiness().productWriteReady).toBe(true);

      // No active execution context -> APPROVAL_REQUIRED, 0 frames transmitted
      const noCtx = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-dyn-1",
          position: { x: 6, y: 3, z: 6 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(noCtx.ok).toBe(false);
      if (!noCtx.ok) expect(noCtx.error.code).toBe("APPROVAL_REQUIRED");
      expect(server.receivedApplyFrames).toBe(0);

      // Operation not in allowedOperationIds -> APPROVAL_REQUIRED, 0 frames transmitted
      activeCtx = {
        taskId: "task-dyn-a",
        executionId: "exec-dyn-a",
        canonicalWorldId: server.canonicalWorldId,
        allowedOperationIds: new Set(["op-dyn-allowed"]),
      };
      const notInPlan = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-dyn-other",
          position: { x: 6, y: 3, z: 6 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(notInPlan.ok).toBe(false);
      if (!notInPlan.ok) expect(notInPlan.error.code).toBe("APPROVAL_REQUIRED");
      expect(server.receivedApplyFrames).toBe(0);

      // Matching approved operation -> APPLIED
      const allowed = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-dyn-allowed",
          position: { x: 6, y: 3, z: 6 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(allowed.ok).toBe(true);
      if (allowed.ok) expect(allowed.value.outcome).toBe("APPLIED");

      // After clearing context -> rejected again
      activeCtx = undefined;
      const afterClear = await adapter.apply(
        server.canonicalWorldId,
        {
          operationId: "op-dyn-after-clear",
          position: { x: 7, y: 3, z: 6 },
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        },
        allowDispatch,
        new AbortController().signal,
      );
      expect(afterClear.ok).toBe(false);
      if (!afterClear.ok) expect(afterClear.error.code).toBe("APPROVAL_REQUIRED");

      // Closing drops productWriteReady immediately to false
      adapter.close();
      expect(adapter.getBridgeReadiness().productWriteReady).toBe(false);
    } finally {
      adapter.close();
    }
  });
});
