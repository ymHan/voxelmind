import { createHash } from "node:crypto";
import { type BuildPlan, type Cell, type Operation } from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import {
  hasOwn,
  isNonEmptyId,
  isNonEmptyString,
  isPlainObject,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  validateObjectKeys,
} from "./primitives.js";
import { verifyBuildPlanIntegrity } from "./plan-hash.js";
import { isSha256Hex } from "./snapshot-hash.js";
import { validateApproval, type Approval } from "./task.js";

/**
 * Maximum waiting duration from AWAITING_APPROVAL entry to approval expiration (INTERFACES.md §4).
 * Issued approval expiresAt is also capped by min(issuedAt + 300_000ms, waitingDeadline).
 */
export const APPROVAL_WAIT_TIMEOUT_MS = 300_000 as const;

export const APPROVAL_CONFIRMATION_CHANNELS = [
  "CLI_INTERACTIVE",
  "TRUSTED_HOST",
  "TEST_HARNESS",
] as const;

export type ApprovalConfirmationChannel = (typeof APPROVAL_CONFIRMATION_CHANNELS)[number];

const CONFIRMATION_CHANNEL_SET: ReadonlySet<string> = new Set(APPROVAL_CONFIRMATION_CHANNELS);

/**
 * Structured evidence produced by a trusted user confirmation boundary after the user
 * inspects the complete plan preview and explicitly confirms (taskId, planHash, expectedRevision).
 * Never replaced by a bare boolean flag such as `confirmed: true`.
 */
export type UserConfirmationProof = Readonly<{
  confirmationId: string;
  channel: ApprovalConfirmationChannel;
  taskId: string;
  planHash: string;
  expectedRevision: number;
  previewDigest: string;
  confirmedAt: string;
  proofToken: string;
}>;

export type IssueApprovalInput = Readonly<{
  taskId: string;
  planHash: string;
  expectedRevision: number;
  confirmation: UserConfirmationProof;
}>;

export type IssuedApprovalResult = Readonly<{
  approvalId: string;
  approval: Approval;
  revision: number;
}>;

/**
 * Computes a deterministic SHA-256 preview digest binding the complete stored BuildPlan identity,
 * world, region, snapshot, policy version, and target/operation counts so a confirmation proof
 * cannot be replayed across different plans or modified previews.
 */
export function computePlanPreviewDigest(plan: BuildPlan): string {
  const canonical = JSON.stringify({
    v: 1,
    taskId: plan.taskId,
    planHash: plan.hash,
    worldId: plan.worldId,
    region: {
      min: { x: plan.region.min.x, y: plan.region.min.y, z: plan.region.min.z },
      max: { x: plan.region.max.x, y: plan.region.max.y, z: plan.region.max.z },
    },
    snapshotHash: plan.snapshotHash,
    policyVersion: plan.policyVersion,
    totalTargetCells: plan.target.length,
    totalOperations: plan.operations.length,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function isApprovalConfirmationChannel(
  value: unknown,
): value is ApprovalConfirmationChannel {
  return typeof value === "string" && CONFIRMATION_CHANNEL_SET.has(value);
}

const FORBIDDEN_APPROVAL_INPUT_FIELDS = [
  "principalId",
  "approvalId",
  "approval",
  "expiresAt",
  "plan",
  "confirmed",
  "approved",
  "autoApprove",
] as const;

export function validateUserConfirmationProof(
  value: unknown,
  label = "confirmation",
): Result<UserConfirmationProof> {
  if (isPlainObject(value)) {
    for (const forbidden of FORBIDDEN_APPROVAL_INPUT_FIELDS) {
      if (hasOwn(value, forbidden)) {
        return errFrom(
          "FORBIDDEN",
          `${label} MUST NOT supply privileged or bypass field "${forbidden}"`,
        );
      }
    }
  }

  const objRes = validateObjectKeys(value, label, [
    "confirmationId",
    "channel",
    "taskId",
    "planHash",
    "expectedRevision",
    "previewDigest",
    "confirmedAt",
    "proofToken",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;

  if (!isNonEmptyId(r["confirmationId"])) {
    return errFrom("INVALID_INPUT", `${label}.confirmationId must be a non-empty trimmed ID`);
  }
  if (!isApprovalConfirmationChannel(r["channel"])) {
    return errFrom(
      "INVALID_INPUT",
      `${label}.channel must be one of: ${APPROVAL_CONFIRMATION_CHANNELS.join(", ")}`,
    );
  }
  if (!isNonEmptyId(r["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty trimmed ID`);
  }
  if (!isSha256Hex(r["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a valid SHA-256 hex digest`);
  }
  if (!isPositiveSafeInteger(r["expectedRevision"])) {
    return errFrom("INVALID_INPUT", `${label}.expectedRevision must be a positive safe integer`);
  }
  if (!isSha256Hex(r["previewDigest"])) {
    return errFrom("INVALID_INPUT", `${label}.previewDigest must be a valid SHA-256 hex digest`);
  }
  if (!isUtcIsoTimestamp(r["confirmedAt"])) {
    return errFrom("INVALID_INPUT", `${label}.confirmedAt must be a valid UTC ISO 8601 timestamp`);
  }
  if (!isNonEmptyString(r["proofToken"]) || r["proofToken"].trim().length < 16) {
    return errFrom("FORBIDDEN", `${label}.proofToken must be a valid non-empty confirmation proof`);
  }

  return ok({
    confirmationId: r["confirmationId"],
    channel: r["channel"],
    taskId: r["taskId"],
    planHash: r["planHash"],
    expectedRevision: r["expectedRevision"],
    previewDigest: r["previewDigest"],
    confirmedAt: r["confirmedAt"],
    proofToken: r["proofToken"],
  });
}

export function isUserConfirmationProof(value: unknown): value is UserConfirmationProof {
  return validateUserConfirmationProof(value).ok;
}

export function validateIssueApprovalInput(
  value: unknown,
  label = "issueApprovalInput",
): Result<IssueApprovalInput> {
  if (isPlainObject(value)) {
    for (const forbidden of FORBIDDEN_APPROVAL_INPUT_FIELDS) {
      if (hasOwn(value, forbidden)) {
        return errFrom(
          "FORBIDDEN",
          `${label} MUST NOT supply privileged or client-forged field "${forbidden}"`,
        );
      }
    }
  }

  const objRes = validateObjectKeys(value, label, [
    "taskId",
    "planHash",
    "expectedRevision",
    "confirmation",
  ]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;

  if (!isNonEmptyId(r["taskId"])) {
    return errFrom("INVALID_INPUT", `${label}.taskId must be a non-empty trimmed ID`);
  }
  if (!isSha256Hex(r["planHash"])) {
    return errFrom("INVALID_INPUT", `${label}.planHash must be a valid SHA-256 hex digest`);
  }
  if (!isPositiveSafeInteger(r["expectedRevision"])) {
    return errFrom("INVALID_INPUT", `${label}.expectedRevision must be a positive safe integer`);
  }
  const confRes = validateUserConfirmationProof(r["confirmation"], `${label}.confirmation`);
  if (!confRes.ok) {
    return confRes;
  }

  return ok({
    taskId: r["taskId"],
    planHash: r["planHash"],
    expectedRevision: r["expectedRevision"],
    confirmation: confRes.value,
  });
}

export function isIssueApprovalInput(value: unknown): value is IssueApprovalInput {
  return validateIssueApprovalInput(value).ok;
}

export function validateIssuedApprovalResult(
  value: unknown,
  label = "issuedApprovalResult",
): Result<IssuedApprovalResult> {
  const objRes = validateObjectKeys(value, label, ["approvalId", "approval", "revision"]);
  if (!objRes.ok) {
    return objRes;
  }
  const r = objRes.value;

  if (!isNonEmptyId(r["approvalId"])) {
    return errFrom("INVALID_INPUT", `${label}.approvalId must be a non-empty trimmed ID`);
  }
  const approvalRes = validateApproval(r["approval"], `${label}.approval`);
  if (!approvalRes.ok) {
    return approvalRes;
  }
  if (!isPositiveSafeInteger(r["revision"])) {
    return errFrom("INVALID_INPUT", `${label}.revision must be a positive safe integer`);
  }

  return ok({
    approvalId: r["approvalId"],
    approval: approvalRes.value,
    revision: r["revision"],
  });
}

export function isIssuedApprovalResult(value: unknown): value is IssuedApprovalResult {
  return validateIssuedApprovalResult(value).ok;
}

export type PlanPageMeta = Readonly<{
  taskId: string;
  planHash: string;
  revision: number;
  offset: number;
  totalCount: number;
  nextOffset: number | null;
}>;

export type TargetPlanPage = PlanPageMeta &
  Readonly<{
    section: "target";
    items: readonly Cell[];
  }>;

export type OperationsPlanPage = PlanPageMeta &
  Readonly<{
    section: "operations";
    items: readonly Operation[];
  }>;

export type ReassemblePlanPagesDescriptor = Readonly<{
  taskId: string;
  planHash: string;
  revision: number;
  schemaVersion: BuildPlan["schemaVersion"];
  kind: BuildPlan["kind"];
  sourceTaskId?: string;
  worldId: string;
  region: BuildPlan["region"];
  snapshotHash: string;
  policyVersion: string;
  totalTargetCells: number;
  totalOperations: number;
}>;

function validateContiguousPages<T>(
  pages: readonly (PlanPageMeta & Readonly<{ section: string; items: readonly T[] }>)[],
  expected: Readonly<{
    taskId: string;
    planHash: string;
    revision: number;
    section: "target" | "operations";
    totalCount: number;
  }>,
): Result<readonly T[]> {
  if (expected.totalCount === 0) {
    if (pages.length === 0) {
      return ok([]);
    }
    if (pages.length > 1) {
      return errFrom(
        "INVALID_INPUT",
        `Duplicate pages supplied for empty section "${expected.section}"`,
      );
    }
    const only = pages[0];
    if (only === undefined) {
      return ok([]);
    }
    if (
      only.taskId !== expected.taskId ||
      only.planHash !== expected.planHash ||
      only.revision !== expected.revision ||
      only.section !== expected.section ||
      only.totalCount !== 0 ||
      only.offset !== 0 ||
      only.items.length !== 0 ||
      only.nextOffset !== null
    ) {
      return errFrom(
        "STALE_PLAN",
        `Page metadata mismatch for empty section "${expected.section}"`,
      );
    }
    return ok([]);
  }

  if (pages.length === 0) {
    return errFrom(
      "INVALID_INPUT",
      `Missing pages for section "${expected.section}" (expected ${expected.totalCount} items)`,
    );
  }

  const assembled: T[] = [];
  let expectedOffset = 0;

  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    if (page === undefined) {
      return errFrom("INVALID_INPUT", `Missing page at index ${i}`);
    }
    if (page.section !== expected.section) {
      return errFrom(
        "STALE_PLAN",
        `Page section "${page.section}" does not match expected "${expected.section}"`,
      );
    }
    if (page.taskId !== expected.taskId || page.planHash !== expected.planHash) {
      return errFrom("STALE_PLAN", `Page at index ${i} belongs to a different taskId or planHash`);
    }
    if (page.revision !== expected.revision) {
      return errFrom(
        "REVISION_CONFLICT",
        `Page at index ${i} revision ${page.revision} does not match expected revision ${expected.revision}`,
      );
    }
    if (page.totalCount !== expected.totalCount) {
      return errFrom(
        "STALE_PLAN",
        `Page at index ${i} totalCount (${page.totalCount}) does not match descriptor (${expected.totalCount})`,
      );
    }
    if (page.offset < expectedOffset) {
      return errFrom(
        "INVALID_INPUT",
        `Duplicate or overlapping page offset ${page.offset} (expected ${expectedOffset})`,
      );
    }
    if (page.offset > expectedOffset) {
      return errFrom(
        "INVALID_INPUT",
        `Missing page gap before offset ${page.offset} (expected ${expectedOffset})`,
      );
    }
    if (page.items.length === 0) {
      return errFrom(
        "INVALID_INPUT",
        `Empty page received at offset ${page.offset} before reaching totalCount ${expected.totalCount}`,
      );
    }

    assembled.push(...page.items);
    const nextExpectedOffset = expectedOffset + page.items.length;
    const isLast = i === pages.length - 1;
    if (isLast) {
      if (page.nextOffset !== null || nextExpectedOffset !== expected.totalCount) {
        return errFrom(
          "INVALID_INPUT",
          `Incomplete page sequence for section "${expected.section}": got ${nextExpectedOffset}/${expected.totalCount}`,
        );
      }
    } else if (page.nextOffset !== nextExpectedOffset) {
      return errFrom(
        "INVALID_INPUT",
        `Page nextOffset (${String(page.nextOffset)}) does not match contiguous offset ${nextExpectedOffset}`,
      );
    }
    expectedOffset = nextExpectedOffset;
  }

  if (assembled.length !== expected.totalCount) {
    return errFrom(
      "INVALID_INPUT",
      `Assembled item count (${assembled.length}) does not match expected (${expected.totalCount})`,
    );
  }

  return ok(assembled);
}

/**
 * Strictly reassembles paginated target & operations pages into a verified BuildPlan preview.
 * Rejects missing pages, duplicate/overlapping offsets, out-of-order pages, or mixed
 * taskId / planHash / revision metadata, then verifies canonical BuildPlan SHA-256 integrity.
 */
export function reassembleBuildPlanFromPages(
  descriptor: ReassemblePlanPagesDescriptor,
  targetPages: readonly TargetPlanPage[],
  operationPages: readonly OperationsPlanPage[],
): Result<BuildPlan> {
  const targetRes = validateContiguousPages(targetPages, {
    taskId: descriptor.taskId,
    planHash: descriptor.planHash,
    revision: descriptor.revision,
    section: "target",
    totalCount: descriptor.totalTargetCells,
  });
  if (!targetRes.ok) {
    return targetRes;
  }

  const opsRes = validateContiguousPages(operationPages, {
    taskId: descriptor.taskId,
    planHash: descriptor.planHash,
    revision: descriptor.revision,
    section: "operations",
    totalCount: descriptor.totalOperations,
  });
  if (!opsRes.ok) {
    return opsRes;
  }

  const plan: BuildPlan = {
    schemaVersion: descriptor.schemaVersion,
    kind: descriptor.kind,
    taskId: descriptor.taskId,
    ...(descriptor.sourceTaskId !== undefined ? { sourceTaskId: descriptor.sourceTaskId } : {}),
    worldId: descriptor.worldId,
    region: structuredClone(descriptor.region),
    snapshotHash: descriptor.snapshotHash,
    policyVersion: descriptor.policyVersion,
    target: structuredClone(targetRes.value),
    operations: structuredClone(opsRes.value),
    hash: descriptor.planHash,
  };

  const integrity = verifyBuildPlanIntegrity(plan);
  if (!integrity.ok) {
    return errFrom(
      "STALE_PLAN",
      `Reassembled BuildPlan failed integrity verification: ${integrity.error.message}`,
    );
  }

  return ok(plan);
}
