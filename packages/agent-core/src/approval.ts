import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { revalidateStoredBuildPlan } from "@voxelmind/build-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  computePlanPreviewDigest,
  doesApprovalMatchPlan,
  errFrom,
  isNonEmptyId,
  ok,
  validateApproval,
  validateIssueApprovalInput,
  validatePolicy,
  verifyBuildPlanIntegrity,
  type Approval,
  type ApprovalConfirmationChannel,
  type BlockId,
  type BuildPlan,
  type Cell,
  type DomainError,
  type IssueApprovalInput,
  type IssuedApprovalResult,
  type JournalEvent,
  type Operation,
  type PlanKind,
  type Policy,
  type RecoveryExclusion,
  type Region,
  type Result,
  type TaskPhase,
  type TaskView,
  type UserConfirmationProof,
  type Vec3,
  type WorldPort,
} from "@voxelmind/shared";
import { type ApprovalExpirationManager } from "./approval-expiration.js";
import { type MonotonicWallClock } from "./clock.js";
import { type TaskAuditLogger } from "./observability.js";
import { type ManagedWorldJournal } from "./service-bootstrap.js";
import { extractTaskSummaryFromEvents, type TaskJournalSummary } from "./task-view.js";
import { type WorldRegistry } from "./world-registry.js";

export type UserConfirmationVerificationInput = Readonly<{
  principalId: string;
  taskId: string;
  planHash: string;
  expectedRevision: number;
  previewDigest: string;
  confirmation: UserConfirmationProof;
  nowWallMs: number;
}>;

/**
 * Trusted user confirmation verifier injected by the service assembly layer.
 * Production services MUST NOT configure a permissive auto-approve verifier.
 */
export type UserConfirmationVerifier = (
  input: UserConfirmationVerificationInput,
) => Result<true> | Promise<Result<true>>;

export type PlanChangePreviewEntry = Readonly<{
  operationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
}>;

export type VerifiedPlanPreview = Readonly<{
  taskId: string;
  kind?: PlanKind;
  sourceTaskId?: string;
  planHash: string;
  revision: number;
  phase: TaskPhase;
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  target: readonly Cell[];
  operations: readonly Operation[];
  changes: readonly PlanChangePreviewEntry[];
  changeCount: number;
  recoveryExcluded?: readonly RecoveryExclusion[];
  previewDigest: string;
}>;

/**
 * Builds a complete, verified plan preview from a TaskView (with inline or strictly
 * reassembled BuildPlan). Viewing a preview NEVER grants approval or confirmation evidence.
 */
export function buildVerifiedPlanPreview(view: TaskView): Result<VerifiedPlanPreview> {
  if (view.phase !== "AWAITING_APPROVAL") {
    return errFrom(
      "INVALID_INPUT",
      `Task "${view.taskId}" is in phase "${view.phase}", not "AWAITING_APPROVAL"`,
    );
  }
  if (view.plan === undefined) {
    return errFrom(
      "INVALID_INPUT",
      `Task "${view.taskId}" does not include a complete plan preview`,
    );
  }
  const integrity = verifyBuildPlanIntegrity(view.plan);
  if (!integrity.ok) {
    return errFrom(
      "STALE_PLAN",
      `Plan preview failed integrity verification: ${integrity.error.message}`,
    );
  }
  if (view.planHash !== undefined && view.planHash !== view.plan.hash) {
    return errFrom("STALE_PLAN", "TaskView planHash does not match plan.hash");
  }
  if (view.plan.taskId !== view.taskId) {
    return errFrom("STALE_PLAN", "Plan preview taskId does not match TaskView taskId");
  }

  const clonedPlan = structuredClone(view.plan);
  const changes: PlanChangePreviewEntry[] = clonedPlan.operations.map((op) => ({
    operationId: op.operationId,
    position: { ...op.position },
    before: op.before,
    after: op.after,
  }));

  return ok({
    taskId: view.taskId,
    kind: clonedPlan.kind,
    ...(clonedPlan.sourceTaskId !== undefined ? { sourceTaskId: clonedPlan.sourceTaskId } : {}),
    planHash: clonedPlan.hash,
    revision: view.revision,
    phase: view.phase,
    worldId: clonedPlan.worldId,
    region: clonedPlan.region,
    snapshotHash: clonedPlan.snapshotHash,
    policyVersion: clonedPlan.policyVersion,
    target: clonedPlan.target,
    operations: clonedPlan.operations,
    changes,
    changeCount: clonedPlan.operations.length,
    ...(view.recoveryExcluded !== undefined
      ? { recoveryExcluded: structuredClone(view.recoveryExcluded) }
      : {}),
    previewDigest: computePlanPreviewDigest(clonedPlan),
  });
}

export type SignedConfirmationBoundary = Readonly<{
  verifier: UserConfirmationVerifier;
  confirmPreview: (
    input: Readonly<{
      principalId: string;
      preview: VerifiedPlanPreview;
      confirmedAt: string;
      confirmationId?: string;
      channel?: ApprovalConfirmationChannel;
    }>,
  ) => UserConfirmationProof;
}>;

function computeConfirmationHmac(
  secret: Buffer,
  fields: Readonly<{
    principalId: string;
    confirmationId: string;
    channel: ApprovalConfirmationChannel;
    taskId: string;
    planHash: string;
    expectedRevision: number;
    previewDigest: string;
    confirmedAt: string;
  }>,
): string {
  const canonical = JSON.stringify({
    v: 1,
    principalId: fields.principalId,
    confirmationId: fields.confirmationId,
    channel: fields.channel,
    taskId: fields.taskId,
    planHash: fields.planHash,
    expectedRevision: fields.expectedRevision,
    previewDigest: fields.previewDigest,
    confirmedAt: fields.confirmedAt,
  });
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

/**
 * Helper to construct a paired HMAC-SHA256 trusted user confirmation boundary.
 * The secret stays strictly within the trusted confirmation UI/harness and service verifier;
 * untrusted IPC clients or model outputs cannot forge valid UserConfirmationProof tokens.
 *
 * NOTE: AgentCoreService NEVER creates a default confirmation boundary automatically.
 */
export function createSignedConfirmationBoundary(
  options?: Readonly<{
    secret?: Buffer;
    defaultChannel?: ApprovalConfirmationChannel;
  }>,
): SignedConfirmationBoundary {
  const secret = options?.secret !== undefined ? Buffer.from(options.secret) : randomBytes(32);
  const defaultChannel: ApprovalConfirmationChannel = options?.defaultChannel ?? "TEST_HARNESS";

  const confirmPreview: SignedConfirmationBoundary["confirmPreview"] = (input) => {
    const confirmationId = input.confirmationId ?? `conf_${randomBytes(16).toString("base64url")}`;
    const channel = input.channel ?? defaultChannel;
    const proofToken = computeConfirmationHmac(secret, {
      principalId: input.principalId,
      confirmationId,
      channel,
      taskId: input.preview.taskId,
      planHash: input.preview.planHash,
      expectedRevision: input.preview.revision,
      previewDigest: input.preview.previewDigest,
      confirmedAt: input.confirmedAt,
    });
    return {
      confirmationId,
      channel,
      taskId: input.preview.taskId,
      planHash: input.preview.planHash,
      expectedRevision: input.preview.revision,
      previewDigest: input.preview.previewDigest,
      confirmedAt: input.confirmedAt,
      proofToken,
    };
  };

  const verifier: UserConfirmationVerifier = (input) => {
    const c = input.confirmation;
    if (
      c.taskId !== input.taskId ||
      c.planHash !== input.planHash ||
      c.expectedRevision !== input.expectedRevision ||
      c.previewDigest !== input.previewDigest
    ) {
      return errFrom(
        "STALE_PLAN",
        "User confirmation proof does not match target taskId, planHash, revision, or previewDigest",
      );
    }

    const expected = computeConfirmationHmac(secret, {
      principalId: input.principalId,
      confirmationId: c.confirmationId,
      channel: c.channel,
      taskId: input.taskId,
      planHash: input.planHash,
      expectedRevision: input.expectedRevision,
      previewDigest: input.previewDigest,
      confirmedAt: c.confirmedAt,
    });

    const expectedBuf = Buffer.from(expected, "utf8");
    const actualBuf = Buffer.from(c.proofToken, "utf8");
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return errFrom("FORBIDDEN", "User confirmation proof verification failed");
    }

    return ok(true);
  };

  return { verifier, confirmPreview };
}

export interface ApprovalHostContext {
  readonly registry: WorldRegistry;
  readonly clock: MonotonicWallClock;
  readonly expiration: ApprovalExpirationManager;
  readonly auditLogger?: TaskAuditLogger;
  isAcceptingWork(): boolean;
  getUserConfirmationVerifier(): UserConfirmationVerifier | undefined;
  locateTaskAcrossWorlds(taskId: string): Promise<
    Result<
      Readonly<{
        canonicalWorldId: string;
        journal: ManagedWorldJournal;
        verifyLockHeld: () => Result<true>;
        events: readonly import("@voxelmind/shared").JournalEvent[];
      }>
    >
  >;
  getWorldPort(canonicalWorldId: string): Result<WorldPort>;
  getPolicy(canonicalWorldId: string): Result<Policy>;
}

function generateSecureApprovalId(): string {
  // 192 bits of cryptographic entropy from Node CSPRNG (unpredictable, never time/counter/taskId)
  return `appr_${randomBytes(24).toString("base64url")}`;
}

function computeApprovalEventId(
  taskId: string,
  planHash: string,
  principalId: string,
  confirmationId: string,
): string {
  const digest = createHash("sha256")
    .update(`${taskId}\0${planHash}\0${principalId}\0${confirmationId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `ev-approval-${digest}`;
}

/**
 * Trusted service-side approval coordinator.
 * Constructs Approval strictly from trusted service data, verifies user confirmation proof
 * through the injected boundary, checks current policy & capabilities, computes non-extending
 * expiration, generates CSPRNG approvalId, and persists durably via expectedRevision before
 * returning success.
 */
export class ApprovalCoordinator {
  private readonly host: ApprovalHostContext;

  constructor(host: ApprovalHostContext) {
    this.host = host;
  }

  async issueApproval(
    principalId: string,
    rawInput: IssueApprovalInput,
  ): Promise<Result<IssuedApprovalResult>> {
    if (!this.host.isAcceptingWork()) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not accepting approval requests");
    }

    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }

    const inputRes = validateIssueApprovalInput(rawInput, "approvalRequest");
    if (!inputRes.ok) {
      return inputRes;
    }
    const input = inputRes.value;

    const verifier = this.host.getUserConfirmationVerifier();
    if (verifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "No trusted user confirmation boundary is configured; automatic approval is forbidden",
      );
    }

    // Check confirmation target binding early before hitting journal
    if (input.confirmation.taskId !== input.taskId) {
      return errFrom("STALE_PLAN", "User confirmation taskId does not match requested taskId");
    }
    if (input.confirmation.planHash !== input.planHash) {
      return errFrom("STALE_PLAN", "User confirmation planHash does not match requested planHash");
    }
    if (input.confirmation.expectedRevision !== input.expectedRevision) {
      return errFrom(
        "REVISION_CONFLICT",
        "User confirmation expectedRevision does not match requested expectedRevision",
      );
    }

    const located = await this.host.locateTaskAcrossWorlds(input.taskId);
    if (!located.ok) {
      return located;
    }
    const { canonicalWorldId, journal, verifyLockHeld } = located.value;

    // Verify OS lock ownership & journal health
    const lockCheck = verifyLockHeld();
    if (!lockCheck.ok) {
      return lockCheck;
    }
    const health = journal.getHealth();
    if (health.status !== "READY") {
      return errFrom("JOURNAL_ERROR", `World journal is in "${health.status}" state`);
    }

    // Verify world is permitted in trusted WorldRegistry
    if (this.host.registry.getByCanonicalId(canonicalWorldId) === undefined) {
      return errFrom("FORBIDDEN", "World is not permitted by trusted WorldRegistry");
    }

    // Check live expiration first against authoritative durable events
    const initialSummaryRes = extractTaskSummaryFromEvents(located.value.events);
    if (!initialSummaryRes.ok) {
      return initialSummaryRes;
    }
    if (initialSummaryRes.value.principalId !== principalId) {
      return errFrom("FORBIDDEN", "Caller is not authorized to approve this task");
    }

    const expCheck = await this.host.expiration.expireIfOverdue({
      taskId: input.taskId,
      journal,
      verifyLockHeld,
    });
    if (!expCheck.ok) {
      return expCheck;
    }
    const summary: TaskJournalSummary = expCheck.value.summary;

    if (expCheck.value.expired || summary.phase === "EXPIRED") {
      const code = expCheck.value.code ?? "APPROVAL_TIMEOUT";
      return errFrom(
        code,
        code === "APPROVAL_EXPIRED"
          ? "Approval has already expired"
          : "Approval waiting window expired before approval was issued",
      );
    }

    if (summary.phase === "CANCELLING" || summary.phase === "CANCELLED") {
      return errFrom("CANCELLED", "Cannot issue approval for a cancelled task");
    }

    if (summary.phase !== "AWAITING_APPROVAL") {
      return errFrom(
        "INVALID_INPUT",
        `Task "${input.taskId}" must be in "AWAITING_APPROVAL" phase to approve (current: "${summary.phase}")`,
      );
    }

    // Check world quarantine
    const quarantinedRes = await journal.listQuarantined(canonicalWorldId);
    if (!quarantinedRes.ok) {
      return quarantinedRes;
    }
    if (quarantinedRes.value.length > 0) {
      return errFrom("WORLD_QUARANTINED", `World "${canonicalWorldId}" is currently quarantined`);
    }

    const storedPlan: BuildPlan | undefined = summary.plan;
    if (storedPlan === undefined) {
      return errFrom("INVALID_INPUT", `Task "${input.taskId}" has no stored validated plan`);
    }

    const planIntegrity = verifyBuildPlanIntegrity(storedPlan);
    if (!planIntegrity.ok) {
      return errFrom("STALE_PLAN", "Stored BuildPlan failed cryptographic integrity verification");
    }

    if (input.planHash !== storedPlan.hash) {
      return errFrom("STALE_PLAN", "Requested planHash does not match stored validated plan");
    }

    // Deterministic eventId for idempotent retry of the EXACT same confirmation after response loss
    const eventId = computeApprovalEventId(
      input.taskId,
      storedPlan.hash,
      principalId,
      input.confirmation.confirmationId,
    );

    // Check if this exact confirmation already persisted an approval on this task
    for (const stored of summary.approvals.values()) {
      if (stored.eventId === eventId) {
        if (stored.approval.principalId !== principalId) {
          return errFrom("FORBIDDEN", "Stored approval belongs to a different principal");
        }
        if (stored.approval.planHash !== storedPlan.hash || stored.consumed) {
          return errFrom("STALE_PLAN", "Stored approval is no longer valid for this plan");
        }
        // Verify confirmation proof before returning cached approval
        const expectedPreviewDigest = computePlanPreviewDigest(storedPlan);
        const proofCheck = await this.verifyConfirmationProof(verifier, {
          principalId,
          taskId: input.taskId,
          planHash: storedPlan.hash,
          expectedRevision: input.expectedRevision,
          previewDigest: expectedPreviewDigest,
          confirmation: input.confirmation,
          nowWallMs: this.host.clock.nowWallMs(),
        });
        if (!proofCheck.ok) {
          return proofCheck;
        }
        if (this.host.expiration.isOverdueNow(input.taskId, summary, stored.approval.expiresAt)) {
          await this.host.expiration.expireIfOverdue({
            taskId: input.taskId,
            journal,
            verifyLockHeld,
            specificApprovalExpiresAt: stored.approval.expiresAt,
          });
          return errFrom("APPROVAL_EXPIRED", "Approval has expired");
        }
        return ok({
          approvalId: stored.approvalId,
          approval: structuredClone(stored.approval),
          revision: stored.revision,
        });
      }
    }

    // Prevent contradictory active approvals on the same task
    if (summary.revision !== input.expectedRevision) {
      return errFrom(
        "REVISION_CONFLICT",
        `Expected revision ${input.expectedRevision} for task "${input.taskId}" but current revision is ${summary.revision}`,
      );
    }

    if (summary.hasValidTargetApproval) {
      return errFrom(
        "REVISION_CONFLICT",
        "An active valid approval has already been issued for this task",
      );
    }

    // Verify preview digest and trusted user confirmation proof
    const expectedPreviewDigest = computePlanPreviewDigest(storedPlan);
    if (input.confirmation.previewDigest !== expectedPreviewDigest) {
      return errFrom(
        "STALE_PLAN",
        "User confirmation previewDigest does not match the current stored plan preview",
      );
    }

    const proofRes = await this.verifyConfirmationProof(verifier, {
      principalId,
      taskId: input.taskId,
      planHash: storedPlan.hash,
      expectedRevision: input.expectedRevision,
      previewDigest: expectedPreviewDigest,
      confirmation: input.confirmation,
      nowWallMs: this.host.clock.nowWallMs(),
    });
    if (!proofRes.ok) {
      return proofRes;
    }

    // Validate stored plan against CURRENT trusted Policy and CURRENT adapter capabilities
    const policyRes = this.host.getPolicy(canonicalWorldId);
    if (!policyRes.ok) {
      return policyRes;
    }
    const validPolicyRes = validatePolicy(policyRes.value, "policy");
    if (!validPolicyRes.ok) {
      return validPolicyRes;
    }
    const currentPolicy = validPolicyRes.value;

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }

    if (summary.storedSnapshot === undefined) {
      return errFrom(
        "STALE_PLAN",
        "Stored BuildPlan is missing its authoritative Snapshot binding required for validation",
      );
    }

    let sourceEvents: readonly JournalEvent[] | undefined;
    if (storedPlan.kind === "RECOVERY") {
      if (storedPlan.sourceTaskId === undefined) {
        return errFrom("INVALID_INPUT", "Stored RECOVERY plan is missing sourceTaskId");
      }
      const srcRead = await journal.read(storedPlan.sourceTaskId);
      if (!srcRead.ok) {
        return srcRead;
      }
      sourceEvents = srcRead.value;
    }

    const planPolicyCheck = revalidateStoredBuildPlan({
      expectedTaskId: input.taskId,
      expectedWorldId: canonicalWorldId,
      expectedPrincipalId: principalId,
      plan: storedPlan,
      storedSnapshot: summary.storedSnapshot,
      currentSnapshot: summary.storedSnapshot,
      policy: currentPolicy,
      capabilities: worldPortRes.value.capabilities(),
      ...(sourceEvents !== undefined
        ? { sourceEvents, requireExactSnapshotMatchForRecovery: true }
        : {}),
    });
    if (!planPolicyCheck.ok) {
      return planPolicyCheck;
    }

    // Re-check expiration right before constructing & persisting Approval
    const expiry = this.host.expiration.computeApprovalExpiry(input.taskId, summary);
    if (expiry.expired) {
      await this.host.expiration.expireIfOverdue({
        taskId: input.taskId,
        journal,
        verifyLockHeld,
      });
      return errFrom(
        expiry.code,
        expiry.code === "APPROVAL_EXPIRED"
          ? "Approval expired before persistence"
          : "Approval waiting window expired before persistence",
      );
    }

    // Construct Approval strictly from trusted service data
    const approval: Approval = {
      taskId: input.taskId,
      planHash: storedPlan.hash,
      worldId: canonicalWorldId,
      region: structuredClone(storedPlan.region),
      snapshotHash: storedPlan.snapshotHash,
      policyVersion: currentPolicy.version,
      principalId,
      expiresAt: expiry.expiresAtIso,
    };

    const approvalVal = validateApproval(approval, "approval");
    if (!approvalVal.ok) {
      return approvalVal;
    }
    if (!doesApprovalMatchPlan(approvalVal.value, storedPlan)) {
      return errFrom("STALE_PLAN", "Constructed approval failed plan binding verification");
    }

    const lockBeforeWrite = verifyLockHeld();
    if (!lockBeforeWrite.ok) {
      return lockBeforeWrite;
    }

    const approvalId = generateSecureApprovalId();
    const appendRes = await journal.append(input.taskId, input.expectedRevision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      at: this.host.clock.nowIso(),
      kind: "APPROVAL",
      payload: {
        approvalId,
        approval: approvalVal.value,
      },
    });

    if (!appendRes.ok) {
      if (appendRes.error.code === "REVISION_CONFLICT") {
        // Re-read authoritative state so cancel/expiration race returns exact domain reason
        const reread = await journal.read(input.taskId);
        if (reread.ok) {
          const latest = extractTaskSummaryFromEvents(reread.value);
          if (latest.ok) {
            if (latest.value.phase === "CANCELLING" || latest.value.phase === "CANCELLED") {
              return errFrom("CANCELLED", "Task was cancelled before approval could be saved");
            }
            if (latest.value.phase === "EXPIRED") {
              const code =
                latest.value.latestError?.code === "APPROVAL_EXPIRED"
                  ? "APPROVAL_EXPIRED"
                  : "APPROVAL_TIMEOUT";
              return errFrom(code, "Task expired before approval could be saved");
            }
          }
        }
      }
      return appendRes;
    }

    // Post-append boundary check: if deadline elapsed while queued in journal append,
    // immediately expire the task and NEVER hand back an already-expired approval as usable!
    this.host.expiration.recordIssuedApproval({
      taskId: input.taskId,
      deadlineMonoMs: expiry.deadlineMonoMs,
      expiresAtWallMs: expiry.expiresAtWallMs,
    });

    if (
      this.host.clock.nowMonoMs() >= expiry.deadlineMonoMs ||
      this.host.clock.nowWallMs() >= expiry.expiresAtWallMs
    ) {
      await this.host.expiration.expireIfOverdue({
        taskId: input.taskId,
        journal,
        verifyLockHeld,
        specificApprovalExpiresAt: approvalVal.value.expiresAt,
      });
      return errFrom(
        "APPROVAL_EXPIRED",
        "Approval deadline was reached during approval persistence",
      );
    }

    this.host.auditLogger?.emit({
      event: "APPROVAL_ISSUED",
      taskId: input.taskId,
      worldId: canonicalWorldId,
      planHash: storedPlan.hash,
      phase: "AWAITING_APPROVAL",
      policyVersion: currentPolicy.version,
      outcome: "SUCCESS",
    });

    return ok({
      approvalId,
      approval: structuredClone(approvalVal.value),
      revision: appendRes.value.revision,
    });
  }

  private async verifyConfirmationProof(
    verifier: UserConfirmationVerifier,
    input: UserConfirmationVerificationInput,
  ): Promise<Result<true>> {
    try {
      const res = await verifier(input);
      if (!res.ok) {
        return res;
      }
      return ok(true);
    } catch {
      const err: DomainError = errFrom(
        "FORBIDDEN",
        "User confirmation verifier rejected confirmation proof",
      ).error;
      return { ok: false, error: err };
    }
  }
}
