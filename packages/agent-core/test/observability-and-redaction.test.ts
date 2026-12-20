import { createSecretRedactor, type TaskAuditEvent } from "@voxelmind/agent-core";
import { errFrom, type ExecutionSummary, type WorldPort } from "@voxelmind/shared";
import { MockLlmProvider, MockWorldAdapter, createSmallHouseRegion } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import { createApprovalExecutionHarness } from "./helpers.js";

describe("@voxelmind/agent-core M2 08 NFR-07 structured audit traceability & secret redaction", () => {
  it("NFR-07/AT-08: records complete structured audit trail (taskId, executionId, planHash, operationId, phase, timestamps, elapsed/remaining budget, model calls & tokens, confirmed/unknown counts) without exposing approvalId", async () => {
    const emitted: TaskAuditEvent[] = [];
    const h = await createApprovalExecutionHarness({
      enableSequentialExecution: true,
      onAuditLog: (entry) => emitted.push(entry),
    });

    const { taskId, preview } = await h.prepareSmallHouse();
    const approved = await h.approvePreview(preview);
    expect(approved.result.ok).toBe(true);
    if (!approved.result.ok) return;
    const rawApprovalId = approved.result.value.approvalId;

    const execRes = await h.service.execute(taskId, rawApprovalId, new AbortController().signal);
    expect(execRes.ok).toBe(true);

    const taskLog = h.service.getTaskAuditLog(taskId);
    expect(taskLog.length).toBeGreaterThan(0);
    expect(emitted.filter((e) => e.taskId === taskId).length).toBe(taskLog.length);

    // Verify all required lifecycle audit events exist
    const kinds = new Set(taskLog.map((e) => e.event));
    expect(kinds.has("TASK_REGISTERED")).toBe(true);
    expect(kinds.has("MODEL_CALL_RECORDED")).toBe(true);
    expect(kinds.has("APPROVAL_ISSUED")).toBe(true);
    expect(kinds.has("EXECUTION_STARTED")).toBe(true);
    expect(kinds.has("REVALIDATION_COMPLETED")).toBe(true);
    expect(kinds.has("WRITE_INTENT_PERSISTED")).toBe(true);
    expect(kinds.has("WRITE_RESULT_PERSISTED")).toBe(true);
    expect(kinds.has("EVALUATION_HANDOFF")).toBe(true);

    // Check model call & token usage tracking
    const modelEv = taskLog.find((e) => e.event === "MODEL_CALL_RECORDED");
    expect(modelEv?.modelCallsUsed).toBe(1);
    expect(modelEv?.tokensUsed).toBe(730); // 420 input + 310 output

    // Check execution start & evaluation handoff traceability fields
    const startEv = taskLog.find((e) => e.event === "EXECUTION_STARTED");
    expect(startEv?.taskId).toBe(taskId);
    expect(startEv?.executionId).toBeDefined();
    expect(startEv?.planHash).toBe(preview.planHash);
    expect(startEv?.elapsedMs).toBe(0);
    expect(startEv?.remainingBudgetMs).toBe(120_000);

    const intentEvs = taskLog.filter((e) => e.event === "WRITE_INTENT_PERSISTED");
    const resultEvs = taskLog.filter((e) => e.event === "WRITE_RESULT_PERSISTED");
    expect(intentEvs.length).toBe(80);
    expect(resultEvs.length).toBe(80);
    expect(intentEvs[0]?.operationId).toBeDefined();
    expect(resultEvs[0]?.outcome).toBe("APPLIED");

    const handoffEv = taskLog.find((e) => e.event === "EVALUATION_HANDOFF");
    expect(handoffEv?.confirmedAppliedCount).toBe(80);
    expect(handoffEv?.unknownCount).toBe(0);
    expect(handoffEv?.planHash).toBe(preview.planHash);

    // Raw approvalId MUST NEVER appear anywhere in audit log!
    const serializedLog = JSON.stringify(taskLog);
    expect(serializedLog.includes(rawApprovalId)).toBe(false);

    await h.service.shutdown();
  });

  it("NFR-07/SECURITY §5: redacts API keys, Bearer tokens, passwords, custom env secrets, and confirmation proofs from audit logs, TaskView errors, ExecutionSummary errors, and journal records", async () => {
    const FAKE_OPENAI_KEY = "sk-live-FAKEOPENAIKEY1234567890";
    const FAKE_ANTHROPIC_KEY = "sk-ant-FAKEANTHROPIC9876543210";
    const FAKE_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.SUPERSECRETJWT";
    const FAKE_PASSWORD = "SuperSecretDbPassword99!";
    const FAKE_CUSTOM_ENV_SECRET = "VOXELMIND_SECRET_TOKEN_XYZ_998877";

    // 1. Direct redactor verification (API keys, JWTs, URL creds, JSON quoted keys, camelCase, plain token/secret, double-redaction idempotency)
    const FAKE_GOOGLE_KEY = "AIzaSyFAKEGOOGLEAPIKEY1234567890ABCD";
    const FAKE_AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
    const FAKE_GH_TOKEN = "ghp_FAKEGITHUBTOKEN1234567890";
    const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SIGNATURESECRET99";
    const FAKE_URL_PASS = "UrlEmbeddedSecretPass42";
    const FAKE_JSON_SECRET = "JsonQuotedSecretVal88";
    const FAKE_CAMEL_KEY = "CamelCaseApiKeyVal77";
    const FAKE_PLAIN_TOKEN = "PlainTokenVal66";
    const redactor = createSecretRedactor([FAKE_CUSTOM_ENV_SECRET]);
    const redactedText = redactor.redactText(
      `Failed auth with ${FAKE_OPENAI_KEY}, ${FAKE_ANTHROPIC_KEY}, ${FAKE_GOOGLE_KEY}, ${FAKE_AWS_KEY}, ${FAKE_GH_TOKEN}, ${FAKE_BEARER}, ${FAKE_JWT}, https://admin:${FAKE_URL_PASS}@mc.local, {"password":"${FAKE_JSON_SECRET}"}, apiKey=${FAKE_CAMEL_KEY}, token=${FAKE_PLAIN_TOKEN}, password=${FAKE_PASSWORD}, env=${FAKE_CUSTOM_ENV_SECRET}, appr_secret123456, vmsig_proof987654`,
    );
    for (const secret of [
      FAKE_OPENAI_KEY,
      FAKE_ANTHROPIC_KEY,
      FAKE_GOOGLE_KEY,
      FAKE_AWS_KEY,
      FAKE_GH_TOKEN,
      "SUPERSECRETJWT",
      "SIGNATURESECRET99",
      FAKE_URL_PASS,
      FAKE_JSON_SECRET,
      FAKE_CAMEL_KEY,
      FAKE_PLAIN_TOKEN,
      FAKE_PASSWORD,
      FAKE_CUSTOM_ENV_SECRET,
      "appr_secret123456",
      "vmsig_proof987654",
    ]) {
      expect(redactedText.includes(secret)).toBe(false);
    }
    expect(redactedText.includes("[REDACTED]")).toBe(true);
    // Re-running redaction on already-redacted text must be idempotent (no "[REDACTED]]" corruption!)
    expect(redactor.redactText(redactedText)).toBe(redactedText);
    expect(redactedText.includes("[REDACTED]]")).toBe(false);

    // 2. Leaky LLM provider error during PLANNING -> scrubbed in TaskView, journal, and audit log!
    {
      const emitted: TaskAuditEvent[] = [];
      const leakyLlm = new MockLlmProvider({
        responses: [
          {
            kind: "ERROR",
            error: {
              code: "PROVIDER_ERROR",
              message: `Upstream 401 rejected api_key=${FAKE_OPENAI_KEY} ${FAKE_BEARER} secret=${FAKE_CUSTOM_ENV_SECRET}`,
              retryable: false,
            },
            usage: { inputTokens: 120, outputTokens: 0 },
          },
        ],
      });

      const h = await createApprovalExecutionHarness({
        llm: leakyLlm,
        onAuditLog: (e) => emitted.push(e),
        secretValuesToRedact: [FAKE_CUSTOM_ENV_SECRET],
      });

      const prep = await h.service.prepare(
        { goal: "house", worldId: "mc:house-world", region: createSmallHouseRegion() },
        "req-leaky-llm",
        new AbortController().signal,
      );
      expect(prep.ok).toBe(true);
      if (prep.ok) {
        await h.service.waitForPreparationIdle(prep.value.taskId);
        const view = await h.service.get(prep.value.taskId);
        const evs = await h.getJournal().read(prep.value.taskId);
        const combined = JSON.stringify({
          view,
          evs,
          audit: h.service.getTaskAuditLog(prep.value.taskId),
          emitted,
        });
        expect(combined.includes(FAKE_OPENAI_KEY)).toBe(false);
        expect(combined.includes("SUPERSECRETJWT")).toBe(false);
        expect(combined.includes(FAKE_CUSTOM_ENV_SECRET)).toBe(false);
        expect(combined.includes("[REDACTED]")).toBe(true);
      }
      await h.service.shutdown();
    }

    // 3. Leaky WorldPort error during EXECUTING -> scrubbed in ExecutionSummary, TaskView, journal, and audit log!
    {
      const baseWorld = new MockWorldAdapter();
      const leakyWorld: WorldPort = {
        capabilities: () => baseWorld.capabilities(),
        read: (...a) => baseWorld.read(...a),
        resolve: (...a) => baseWorld.resolve(...a),
        verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
        async apply() {
          return errFrom(
            "WORLD_UNAVAILABLE",
            `RCON failed password=${FAKE_PASSWORD} key=${FAKE_ANTHROPIC_KEY} custom=${FAKE_CUSTOM_ENV_SECRET}`,
          );
        },
      };

      const h = await createApprovalExecutionHarness({
        world: leakyWorld as unknown as MockWorldAdapter,
        enableSequentialExecution: true,
        secretValuesToRedact: [FAKE_CUSTOM_ENV_SECRET],
      });

      const { taskId, preview } = await h.prepareSmallHouse();
      const approved = await h.approvePreview(preview);
      if (!approved.result.ok) throw new Error(approved.result.error.message);

      const execRes = await h.service.execute(
        taskId,
        approved.result.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(true);
      const summary = execRes.ok ? (execRes.value as ExecutionSummary) : undefined;
      const view = await h.service.get(taskId);
      const evs = await h.getJournal().read(taskId);
      const combinedWithJournal = JSON.stringify({
        summary,
        view,
        evs,
        audit: h.service.getTaskAuditLog(taskId),
      });
      const logsAndViews = JSON.stringify({
        summary,
        view,
        audit: h.service.getTaskAuditLog(taskId),
      });

      expect(combinedWithJournal.includes(FAKE_PASSWORD)).toBe(false);
      expect(combinedWithJournal.includes(FAKE_ANTHROPIC_KEY)).toBe(false);
      expect(combinedWithJournal.includes(FAKE_CUSTOM_ENV_SECRET)).toBe(false);
      expect(logsAndViews.includes(approved.result.value.approvalId)).toBe(false);
      expect(combinedWithJournal.includes("[REDACTED]")).toBe(true);

      await h.service.shutdown();
    }
  });
});
