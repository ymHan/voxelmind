import { createHash } from "node:crypto";
import {
  SCHEMA_VERSION,
  errFrom,
  isAppendableJournalEventKind,
  isNonEmptyId,
  isNonNegativeSafeInteger,
  isPlainObject,
  isPositiveSafeInteger,
  isUtcIsoTimestamp,
  ok,
  validateJournalEvent,
  type JournalAppend,
  type JournalEvent,
  type Result,
  type TaskRegistration,
} from "@voxelmind/shared";
import {
  RECORD_TYPE_CODES,
  encodeRecordFrame,
  inspectFrameAtOffset,
  type DecodedFrame,
  type RecordTypeCode,
} from "./framing.js";

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const EVENT_SCHEMA_VERSION_V1 = SCHEMA_VERSION;

export type RegisterCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.REGISTER;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskId: string;
  expectedRevision: 0;
  resultingRevision: 1;
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V1;
  events: readonly [Extract<JournalEvent, { kind: "TASK" }>];
}>;

export type AppendCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.APPEND;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskId: string;
  expectedRevision: number;
  resultingRevision: number;
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V1;
  events: readonly [Exclude<JournalEvent, { kind: "EXECUTION_STARTED" | "WORLD_GATE" }>];
}>;

export type StartExecutionCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.START_EXECUTION;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskId: string;
  executionId: string;
  expectedRevision: number;
  resultingRevision: number;
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V1;
  events: readonly [Extract<JournalEvent, { kind: "EXECUTION_STARTED" }>];
}>;

export type SupportedCommitRecord =
  RegisterCommitRecord | AppendCommitRecord | StartExecutionCommitRecord;

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${canonicalStringify(val)}`)
    .join(",")}}`;
}

export function computeCanonicalSha256(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex");
}

/**
 * Computes the ADR-0006 normalized registration input digest so plaintext natural-language
 * goals are never duplicated in a separate idempotency journal field.
 */
export function computeRegistrationInputDigest(
  input: TaskRegistration,
  canonicalWorldId: string,
): string {
  if (input.kind === "BUILD") {
    const canonical = {
      v: 1,
      kind: "BUILD",
      worldId: canonicalWorldId,
      region: {
        min: {
          x: input.request.region.min.x,
          y: input.request.region.min.y,
          z: input.request.region.min.z,
        },
        max: {
          x: input.request.region.max.x,
          y: input.request.region.max.y,
          z: input.request.region.max.z,
        },
      },
      goal: input.request.goal,
      ...(input.request.sourceTaskId !== undefined
        ? { sourceTaskId: input.request.sourceTaskId }
        : {}),
    };
    return computeCanonicalSha256(canonical);
  }
  return computeCanonicalSha256({
    v: 1,
    kind: "RECOVERY",
    sourceTaskId: input.sourceTaskId,
  });
}

export function computeAppendContentDigest(event: JournalAppend): string {
  return computeCanonicalSha256({
    schemaVersion: event.schemaVersion,
    at: event.at,
    kind: event.kind,
    payload: event.payload,
  });
}

export function computeEventContentDigestFromStored(event: JournalEvent): string {
  return computeCanonicalSha256({
    schemaVersion: event.schemaVersion,
    at: event.at,
    kind: event.kind,
    payload: event.payload,
  });
}

function serializeRecordPayload(record: SupportedCommitRecord): Buffer {
  const basePayload = {
    commitSeq: record.commitSeq,
    recordedAt: record.recordedAt,
    worldId: record.worldId,
    taskId: record.taskId,
    ...(record.recordType === RECORD_TYPE_CODES.START_EXECUTION
      ? { executionId: record.executionId }
      : {}),
    expectedRevision: record.expectedRevision,
    resultingRevision: record.resultingRevision,
    eventSchemaVersion: record.eventSchemaVersion,
    events: record.events,
  };
  return Buffer.from(JSON.stringify(basePayload), "utf8");
}

export function encodeCommitRecord(record: SupportedCommitRecord): Result<Buffer> {
  const payloadBytes = serializeRecordPayload(record);
  const validated = validateCommitPayload(
    record.recordType,
    JSON.parse(payloadBytes.toString("utf8")),
  );
  if (!validated.ok) {
    return validated;
  }
  return encodeRecordFrame(record.recordType, payloadBytes);
}

export function decodeUtf8JsonPayload(payloadBytes: Uint8Array): Result<unknown> {
  let jsonText: string;
  try {
    jsonText = STRICT_UTF8_DECODER.decode(payloadBytes);
  } catch {
    return errFrom("JOURNAL_ERROR", "Journal record payload contains invalid UTF-8 bytes");
  }
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return ok(parsed);
  } catch {
    return errFrom("JOURNAL_ERROR", "Journal record payload contains malformed JSON");
  }
}

export function validateExactObjectKeys(
  value: unknown,
  label: string,
  requiredKeys: readonly string[],
): Result<Record<string, unknown>> {
  if (!isPlainObject(value)) {
    return errFrom("JOURNAL_ERROR", `${label} must be a plain object`);
  }
  const allowed = new Set(requiredKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      return errFrom("JOURNAL_ERROR", `${label} contains unknown field "${key}"`);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return errFrom("JOURNAL_ERROR", `${label} is missing required field "${key}"`);
    }
  }
  return ok(value);
}

export function validateCommitPayload(
  recordType: RecordTypeCode,
  rawPayload: unknown,
): Result<SupportedCommitRecord> {
  if (
    recordType === RECORD_TYPE_CODES.RELEASE_QUARANTINE ||
    recordType === RECORD_TYPE_CODES.CLOSURE_VERIFIED
  ) {
    return errFrom(
      "UNSUPPORTED",
      `Journal recordType ${recordType} (ADR-0008 quarantine/closure evidence) is not supported in M2 02 and cannot be skipped`,
    );
  }

  const requiredKeys =
    recordType === RECORD_TYPE_CODES.START_EXECUTION
      ? [
          "commitSeq",
          "recordedAt",
          "worldId",
          "taskId",
          "executionId",
          "expectedRevision",
          "resultingRevision",
          "eventSchemaVersion",
          "events",
        ]
      : [
          "commitSeq",
          "recordedAt",
          "worldId",
          "taskId",
          "expectedRevision",
          "resultingRevision",
          "eventSchemaVersion",
          "events",
        ];

  const obj = validateExactObjectKeys(rawPayload, "journalRecord", requiredKeys);
  if (!obj.ok) {
    return errFrom("JOURNAL_ERROR", obj.error.message);
  }
  const rec = obj.value;

  if (!isPositiveSafeInteger(rec["commitSeq"])) {
    return errFrom("JOURNAL_ERROR", "journalRecord.commitSeq must be a positive safe integer");
  }
  if (!isUtcIsoTimestamp(rec["recordedAt"])) {
    return errFrom("JOURNAL_ERROR", "journalRecord.recordedAt must be a valid UTC ISO timestamp");
  }
  if (!isNonEmptyId(rec["worldId"])) {
    return errFrom("JOURNAL_ERROR", "journalRecord.worldId must be a non-empty ID");
  }
  if (!isNonEmptyId(rec["taskId"])) {
    return errFrom("JOURNAL_ERROR", "journalRecord.taskId must be a non-empty ID");
  }
  if (rec["eventSchemaVersion"] !== EVENT_SCHEMA_VERSION_V1) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unsupported journalRecord.eventSchemaVersion "${String(rec["eventSchemaVersion"])}"`,
    );
  }

  const rawEvents = rec["events"];
  if (!Array.isArray(rawEvents) || rawEvents.length !== 1) {
    return errFrom("JOURNAL_ERROR", "journalRecord.events must contain exactly 1 domain event");
  }

  const eventRes = validateJournalEvent(rawEvents[0], "journalRecord.events[0]");
  if (!eventRes.ok) {
    return errFrom("JOURNAL_ERROR", eventRes.error.message);
  }
  const event = eventRes.value;
  if (event.taskId !== rec["taskId"]) {
    return errFrom(
      "JOURNAL_ERROR",
      "journalRecord.events[0].taskId must match journalRecord.taskId",
    );
  }

  const commitSeq = rec["commitSeq"];
  const recordedAt = rec["recordedAt"];
  const worldId = rec["worldId"];
  const taskId = rec["taskId"];

  if (recordType === RECORD_TYPE_CODES.REGISTER) {
    if (rec["expectedRevision"] !== 0 || rec["resultingRevision"] !== 1) {
      return errFrom(
        "JOURNAL_ERROR",
        "REGISTER record must have expectedRevision=0 and resultingRevision=1",
      );
    }
    if (event.kind !== "TASK" || event.payload.eventType !== "REGISTERED") {
      return errFrom("JOURNAL_ERROR", "REGISTER record must contain a TASK(REGISTERED) event");
    }
    if (event.sequence !== 1) {
      return errFrom("JOURNAL_ERROR", "REGISTER event must have sequence=1");
    }
    if (event.payload.worldId !== worldId) {
      return errFrom("JOURNAL_ERROR", "REGISTER event worldId must match journalRecord.worldId");
    }
    return ok({
      recordType: RECORD_TYPE_CODES.REGISTER,
      commitSeq,
      recordedAt,
      worldId,
      taskId,
      expectedRevision: 0,
      resultingRevision: 1,
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
      events: [event],
    });
  }

  if (recordType === RECORD_TYPE_CODES.APPEND) {
    if (!isPositiveSafeInteger(rec["expectedRevision"])) {
      return errFrom("JOURNAL_ERROR", "APPEND expectedRevision must be a positive safe integer");
    }
    if (
      !isPositiveSafeInteger(rec["resultingRevision"]) ||
      rec["resultingRevision"] !== rec["expectedRevision"] + 1
    ) {
      return errFrom("JOURNAL_ERROR", "APPEND resultingRevision must equal expectedRevision + 1");
    }
    if (event.kind === "EXECUTION_STARTED" || event.kind === "WORLD_GATE") {
      return errFrom(
        "JOURNAL_ERROR",
        `APPEND record cannot carry non-appendable event kind "${event.kind}"`,
      );
    }
    if (!isAppendableJournalEventKind(event.kind)) {
      return errFrom(
        "JOURNAL_ERROR",
        `APPEND record cannot carry non-appendable event kind "${String(event.kind)}"`,
      );
    }
    if (event.kind === "TASK" && event.payload.eventType !== "PHASE_CHANGED") {
      return errFrom("JOURNAL_ERROR", "APPEND TASK event must have eventType PHASE_CHANGED");
    }
    if (event.sequence !== rec["resultingRevision"]) {
      return errFrom(
        "JOURNAL_ERROR",
        "APPEND event.sequence must match journalRecord.resultingRevision",
      );
    }
    return ok({
      recordType: RECORD_TYPE_CODES.APPEND,
      commitSeq,
      recordedAt,
      worldId,
      taskId,
      expectedRevision: rec["expectedRevision"],
      resultingRevision: rec["resultingRevision"],
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
      events: [event],
    });
  }

  // START_EXECUTION
  if (!isNonEmptyId(rec["executionId"])) {
    return errFrom("JOURNAL_ERROR", "START_EXECUTION executionId must be a non-empty ID");
  }
  if (!isPositiveSafeInteger(rec["expectedRevision"])) {
    return errFrom("JOURNAL_ERROR", "START_EXECUTION expectedRevision must be a positive integer");
  }
  if (
    !isNonNegativeSafeInteger(rec["resultingRevision"]) ||
    rec["resultingRevision"] !== rec["expectedRevision"] + 1
  ) {
    return errFrom(
      "JOURNAL_ERROR",
      "START_EXECUTION resultingRevision must equal expectedRevision + 1",
    );
  }
  if (event.kind !== "EXECUTION_STARTED") {
    return errFrom("JOURNAL_ERROR", "START_EXECUTION record must contain EXECUTION_STARTED event");
  }
  if (event.payload.executionId !== rec["executionId"]) {
    return errFrom(
      "JOURNAL_ERROR",
      "START_EXECUTION event.payload.executionId must match journalRecord.executionId",
    );
  }
  if (event.sequence !== rec["resultingRevision"]) {
    return errFrom(
      "JOURNAL_ERROR",
      "START_EXECUTION event.sequence must match journalRecord.resultingRevision",
    );
  }

  return ok({
    recordType: RECORD_TYPE_CODES.START_EXECUTION,
    commitSeq,
    recordedAt,
    worldId,
    taskId,
    executionId: rec["executionId"],
    expectedRevision: rec["expectedRevision"],
    resultingRevision: rec["resultingRevision"],
    eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
    events: [event],
  });
}

export function decodeCommitFrame(frame: DecodedFrame): Result<SupportedCommitRecord> {
  const jsonRes = decodeUtf8JsonPayload(frame.payloadBytes);
  if (!jsonRes.ok) {
    return jsonRes;
  }
  return validateCommitPayload(frame.recordType, jsonRes.value);
}

/**
 * Convenience pure decoder for a single framed binary buffer (used in codec unit tests).
 */
export function decodeSingleRecordBuffer(
  frameBytes: Uint8Array,
): Result<Readonly<{ frame: DecodedFrame; record: SupportedCommitRecord }>> {
  const inspected = inspectFrameAtOffset(frameBytes, 0);
  if (inspected.status !== "VALID") {
    return errFrom("JOURNAL_ERROR", inspected.reason);
  }
  if (inspected.frame.nextOffset !== frameBytes.byteLength) {
    return errFrom("JOURNAL_ERROR", "Buffer contains trailing bytes beyond single record frame");
  }
  const decoded = decodeCommitFrame(inspected.frame);
  if (!decoded.ok) {
    return decoded;
  }
  return ok({ frame: inspected.frame, record: decoded.value });
}
