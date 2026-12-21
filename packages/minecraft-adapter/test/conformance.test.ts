import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import {
  AIR_BLOCK_ID,
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  ok,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  WORLD_PORT_CONFORMANCE_CASES,
  createTestApproval,
  createTestBuildPlan,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import {
  MinecraftWorldAdapter,
  createMinecraftClosureProofVerifier,
  createMinecraftObservationProvenanceVerifier,
} from "../src/index.js";
import { MockBridgeUdsServer } from "./mock-bridge-server.js";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

describe("WORLD_PORT_CONFORMANCE_CASES & FileJournal quarantine causal ordering for MinecraftWorldAdapter", () => {
  let server: MockBridgeUdsServer;
  let adapter: MinecraftWorldAdapter;

  beforeEach(async () => {
    server = new MockBridgeUdsServer();
    await server.start();

    const created = MinecraftWorldAdapter.create({
      socketPath: server.socketPath,
      tokenFilePath: server.tokenFilePath,
      secretFilePath: server.secretFilePath,
      expectedCanonicalWorldId: server.canonicalWorldId,
      worldIdAliases: ["conformance-world"],
      writeScope: {
        authorizedPlanId: server.authorizedPlanId,
        writeApprovalToken: server.writeApprovalToken,
        defaultTaskId: "task-conformance",
        defaultExecutionId: "exec-conformance",
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    adapter = created.value;
    const hs = await adapter.connect();
    expect(hs.ok).toBe(true);
  });

  afterEach(async () => {
    adapter.close();
    await server.cleanup();
  });

  for (const testCase of WORLD_PORT_CONFORMANCE_CASES) {
    it(`WORLD_PORT_CONFORMANCE: ${testCase.name}`, async () => {
      await testCase.run(adapter);
    });
  }

  it("rejects unregistered worldIds with FORBIDDEN", async () => {
    const res = await adapter.read(
      "unregistered-world",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      new AbortController().signal,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("FORBIDDEN");
    }
  });

  it("integrates mccls-v2 closure + mcobs-v2 post-closure re-observation with durable FileJournal.releaseQuarantine", async () => {
    const journalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vm-fj-mc07-"));
    try {
      const worldId = server.canonicalWorldId;
      const closureVerifier = createMinecraftClosureProofVerifier({
        bridgeSecret: server.bridgeSecret,
        serverInstanceId: server.serverInstanceId,
        expectedCanonicalWorldId: worldId,
      });
      const observationVerifier = createMinecraftObservationProvenanceVerifier({
        bridgeSecret: server.bridgeSecret,
        serverInstanceId: server.serverInstanceId,
        expectedCanonicalWorldId: worldId,
      });

      const leaseRes = createIsolatedTestLease(worldId);
      expect(leaseRes.ok).toBe(true);
      if (!leaseRes.ok) throw new Error(leaseRes.error.message);
      const lease = leaseRes.value;

      const journal = createIsolatedTestFileJournal({
        dataDir: journalRoot,
        canonicalWorldId: worldId,
        ownership: lease,
        closureProofVerifier: closureVerifier,
        observationProvenanceVerifier: observationVerifier,
      });
      const opened = await journal.open();
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.error.message);

      try {
        const pos = { x: 0, y: 3, z: 0 };
        const region = createTestRegion(pos, pos);
        const reg = await journal.register(
          { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
          "op-user",
          "req-q-07",
        );
        expect(reg.ok).toBe(true);
        if (!reg.ok) return;
        const { taskId } = reg.value;
        let rev = reg.value.revision;

        for (const [idx, pair] of (
          [
            ["CREATED", "OBSERVING"],
            ["OBSERVING", "PLANNING"],
            ["PLANNING", "VALIDATING"],
            ["VALIDATING", "AWAITING_APPROVAL"],
          ] as const
        ).entries()) {
          const r = await journal.append(taskId, rev, {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: `ev-ph-${idx}`,
            at: new Date().toISOString(),
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
          });
          expect(r.ok).toBe(true);
          if (!r.ok) return;
          rev = r.value.revision;
        }

        const op = createTestOperation({
          operationId: `${taskId}:op-0`,
          position: pos,
          before: AIR_BLOCK_ID,
          after: "minecraft:stone",
        });
        const plan = createTestBuildPlan({
          taskId,
          worldId,
          region,
          target: [{ position: pos, block: "minecraft:stone" }],
          operations: [op],
        });
        const pRes = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-plan",
          at: new Date().toISOString(),
          kind: "PLAN",
          payload: { plan },
        });
        expect(pRes.ok).toBe(true);
        if (!pRes.ok) return;
        rev = pRes.value.revision;

        const aRes = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-appr",
          at: new Date().toISOString(),
          kind: "APPROVAL",
          payload: {
            approvalId: "appr-q-07",
            approval: createTestApproval(plan, {
              principalId: "op-user",
              expiresAt: "2030-01-01T00:00:00.000Z",
            }),
          },
        });
        expect(aRes.ok).toBe(true);
        if (!aRes.ok) return;
        rev = aRes.value.revision;

        const started = await journal.startExecution({
          taskId,
          approvalId: "appr-q-07",
          principalId: "op-user",
          expectedRevision: rev,
        });
        expect(started.ok).toBe(true);
        if (!started.ok) return;
        rev = started.value.revision;
        const { executionId } = started.value;

        const exPhase = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-exec",
          at: new Date().toISOString(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
        });
        expect(exPhase.ok).toBe(true);
        if (!exPhase.ok) return;
        rev = exPhase.value.revision;

        const intent = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-intent",
          at: new Date().toISOString(),
          kind: "WRITE_INTENT",
          payload: {
            worldId,
            executionId,
            operationId: op.operationId,
            position: pos,
            before: AIR_BLOCK_ID,
            after: "minecraft:stone",
            planHash: plan.hash,
          },
        });
        expect(intent.ok).toBe(true);
        if (!intent.ok) return;
        rev = intent.value.revision;

        // Pre-closure observation (must be rejected for quarantine release!)
        const seqBefore = await journal.getCommitSeq(worldId);
        expect(seqBefore.ok).toBe(true);
        const preObsRaw = await adapter.readWithEvidence(
          worldId,
          region,
          new AbortController().signal,
        );
        expect(preObsRaw.ok).toBe(true);
        if (!seqBefore.ok || !preObsRaw.ok) return;

        // Lost response -> UNKNOWN -> durable quarantine
        server.faultMode = "DROP_AFTER_RECEIVE_WITHOUT_REPLY";
        const lost = await adapter.apply(worldId, op, allowDispatch, new AbortController().signal);
        expect(lost.ok).toBe(true);
        if (lost.ok) expect(lost.value.outcome).toBe("UNKNOWN");

        const wr = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-res",
          at: new Date().toISOString(),
          kind: "WRITE_RESULT",
          payload: {
            executionId,
            operationId: op.operationId,
            outcome: "UNKNOWN",
            reason: "WRITE_UNKNOWN",
          },
        });
        expect(wr.ok).toBe(true);
        expect(await journal.listQuarantined(worldId)).toEqual(
          ok([{ taskId, operationId: op.operationId }]),
        );

        // Reconnect and resolve -> CLOSED(APPLIED) with mccls-v2
        server.faultMode = "NONE";
        const resolved = await adapter.resolve(
          worldId,
          op.operationId,
          new AbortController().signal,
        );
        expect(resolved.ok).toBe(true);
        if (!resolved.ok || resolved.value.processing !== "CLOSED") return;

        const clsRec = await journal.recordClosureVerified({
          worldId,
          closed: resolved.value,
        });
        expect(clsRec.ok).toBe(true);

        // Pre-closure observation MUST be rejected!
        const preRelease = await journal.releaseQuarantine({
          worldId,
          closed: [resolved.value],
          observations: [
            {
              snapshot: preObsRaw.value.snapshot,
              receipt: {
                evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                observationId: preObsRaw.value.observationId,
                worldId,
                region,
                snapshotHash: preObsRaw.value.snapshot.hash,
                startedAt: preObsRaw.value.startedAt,
                observedAt: preObsRaw.value.snapshot.observedAt,
                startedAfterCommitSeq: seqBefore.value,
                adapterProvenance: preObsRaw.value.adapterProvenance,
                ...(preObsRaw.value.causalSeq !== undefined
                  ? { causalSeq: preObsRaw.value.causalSeq }
                  : {}),
              },
            },
          ],
        });
        expect(preRelease.ok).toBe(false);

        // Post-closure observation releases quarantine cleanly!
        const seqAfter = await journal.getCommitSeq(worldId);
        const postObsRaw = await adapter.readWithEvidence(
          worldId,
          region,
          new AbortController().signal,
        );
        expect(seqAfter.ok && postObsRaw.ok).toBe(true);
        if (!seqAfter.ok || !postObsRaw.ok) return;

        const released = await journal.releaseQuarantine({
          worldId,
          closed: [resolved.value],
          observations: [
            {
              snapshot: postObsRaw.value.snapshot,
              receipt: {
                evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                observationId: postObsRaw.value.observationId,
                worldId,
                region,
                snapshotHash: postObsRaw.value.snapshot.hash,
                startedAt: postObsRaw.value.startedAt,
                observedAt: postObsRaw.value.snapshot.observedAt,
                startedAfterCommitSeq: seqAfter.value,
                adapterProvenance: postObsRaw.value.adapterProvenance,
                ...(postObsRaw.value.causalSeq !== undefined
                  ? { causalSeq: postObsRaw.value.causalSeq }
                  : {}),
              },
            },
          ],
        });
        expect(released).toEqual(ok({ released: true }));
        expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
      } finally {
        await journal.close();
        lease.release();
      }
    } finally {
      fs.rmSync(journalRoot, { recursive: true, force: true });
    }
  });
});
