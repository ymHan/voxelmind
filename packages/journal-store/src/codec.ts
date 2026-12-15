import { createHash } from "node:crypto";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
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

export const EVENT_SCHEMA_VERSION_V2 = JOURNAL_EVENT_SCHEMA_VERSION;

export type TaskRevisionTransition = Readonly<{
  taskId: string;
  expectedRevision: number;
  resultingRevision: number;
}>;

export type RegisterCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.REGISTER;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskId: string;
  expectedRevision: 0;
  resultingRevision: 1;
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V2;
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
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V2;
  events: readonly [
    Exclude<JournalEvent, { kind: "EXECUTION_STARTED" | "WORLD_GATE" | "CLOSURE_VERIFIED" }>,
  ];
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
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V2;
  events: readonly [Extract<JournalEvent, { kind: "EXECUTION_STARTED" }>];
}>;

export type ClosureVerifiedCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.CLOSURE_VERIFIED;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskId: string;
  operationId: string;
  expectedRevision: number;
  resultingRevision: number;
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V2;
  events: readonly [Extract<JournalEvent, { kind: "CLOSURE_VERIFIED" }>];
}>;

export type ReleaseQuarantineCommitRecord = Readonly<{
  recordType: typeof RECORD_TYPE_CODES.RELEASE_QUARANTINE;
  commitSeq: number;
  recordedAt: string;
  worldId: string;
  taskRevisions: readonly TaskRevisionTransition[];
  eventSchemaVersion: typeof EVENT_SCHEMA_VERSION_V2;
  events: readonly Extract<JournalEvent, { kind: "WORLD_GATE" }>[];
}>;

export type SupportedCommitRecord =
  | RegisterCommitRecord
  | AppendCommitRecord
  | StartExecutionCommitRecord
  | ClosureVerifiedCommitRecord
  | ReleaseQuarantineCommitRecord;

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
  if (record.recordType === RECORD_TYPE_CODES.RELEASE_QUARANTINE) {
    return Buffer.from(
      JSON.stringify({
        commitSeq: record.commitSeq,
        recordedAt: record.recordedAt,
        worldId: record.worldId,
        taskRevisions: record.taskRevisions,
        eventSchemaVersion: record.eventSchemaVersion,
        events: record.events,
      }),
      "utf8",
    );
  }

  const basePayload = {
    commitSeq: record.commitSeq,
    recordedAt: record.recordedAt,
    worldId: record.worldId,
    taskId: record.taskId,
    ...(record.recordType === RECORD_TYPE_CODES.START_EXECUTION
      ? { executionId: record.executionId }
      : {}),
    ...(record.recordType === RECORD_TYPE_CODES.CLOSURE_VERIFIED
      ? { operationId: record.operationId }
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

function validateReleaseQuarantinePayload(
  rawPayload: unknown,
): Result<ReleaseQuarantineCommitRecord> {
  const obj = validateExactObjectKeys(rawPayload, "journalRecord", [
    "commitSeq",
    "recordedAt",
    "worldId",
    "taskRevisions",
    "eventSchemaVersion",
    "events",
  ]);
  if (!obj.ok) {
    return obj;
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
  if (rec["eventSchemaVersion"] !== EVENT_SCHEMA_VERSION_V2) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported journalRecord.eventSchemaVersion "${String(rec["eventSchemaVersion"])}" (expected "${EVENT_SCHEMA_VERSION_V2}")`,
    );
  }

  const rawTaskRevisions = rec["taskRevisions"];
  const rawEvents = rec["events"];
  if (!Array.isArray(rawTaskRevisions) || rawTaskRevisions.length === 0) {
    return errFrom("JOURNAL_ERROR", "RELEASE_QUARANTINE taskRevisions must be a non-empty array");
  }
  if (!Array.isArray(rawEvents) || rawEvents.length !== rawTaskRevisions.length) {
    return errFrom(
      "JOURNAL_ERROR",
      "RELEASE_QUARANTINE events length must match taskRevisions length",
    );
  }

  const worldId = rec["worldId"];
  const taskRevisions: TaskRevisionTransition[] = [];
  const events: Extract<JournalEvent, { kind: "WORLD_GATE" }>[] = [];
  const seenTaskIds = new Set<string>();
  let referencePayloadDigest: string | undefined;

  for (let i = 0; i < rawTaskRevisions.length; i += 1) {
    const trObj = validateExactObjectKeys(rawTaskRevisions[i], `taskRevisions[${i}]`, [
      "taskId",
      "expectedRevision",
      "resultingRevision",
    ]);
    if (!trObj.ok) {
      return trObj;
    }
    const tr = trObj.value;
    if (!isNonEmptyId(tr["taskId"])) {
      return errFrom("JOURNAL_ERROR", `taskRevisions[${i}].taskId must be a non-empty ID`);
    }
    if (seenTaskIds.has(tr["taskId"])) {
      return errFrom(
        "JOURNAL_ERROR",
        `Duplicate taskId "${tr["taskId"]}" in RELEASE_QUARANTINE taskRevisions`,
      );
    }
    seenTaskIds.add(tr["taskId"]);

    if (!isPositiveSafeInteger(tr["expectedRevision"])) {
      return errFrom(
        "JOURNAL_ERROR",
        `taskRevisions[${i}].expectedRevision must be a positive safe integer`,
      );
    }
    if (
      !isPositiveSafeInteger(tr["resultingRevision"]) ||
      tr["resultingRevision"] !== tr["expectedRevision"] + 1
    ) {
      return errFrom(
        "JOURNAL_ERROR",
        `taskRevisions[${i}].resultingRevision must equal expectedRevision + 1`,
      );
    }

    const evRes = validateJournalEvent(rawEvents[i], `journalRecord.events[${i}]`);
    if (!evRes.ok) {
      return errFrom("JOURNAL_ERROR", evRes.error.message);
    }
    const ev = evRes.value;
    if (ev.kind !== "WORLD_GATE" || ev.payload.action !== "RELEASED") {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE events[${i}] must be a WORLD_GATE(RELEASED) event`,
      );
    }
    if (ev.taskId !== tr["taskId"]) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE events[${i}].taskId must match taskRevisions[${i}].taskId`,
      );
    }
    if (ev.sequence !== tr["resultingRevision"]) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE events[${i}].sequence must match taskRevisions[${i}].resultingRevision`,
      );
    }
    if (ev.payload.worldId !== worldId) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE events[${i}].payload.worldId must match journalRecord.worldId`,
      );
    }

    const payloadDigest = computeCanonicalSha256(ev.payload);
    if (referencePayloadDigest === undefined) {
      referencePayloadDigest = payloadDigest;
    } else if (payloadDigest !== referencePayloadDigest) {
      return errFrom(
        "JOURNAL_ERROR",
        `RELEASE_QUARANTINE events[${i}] payload differs from other tasks in the same atomic commit`,
      );
    }

    taskRevisions.push({
      taskId: tr["taskId"],
      expectedRevision: tr["expectedRevision"],
      resultingRevision: tr["resultingRevision"],
    });
    events.push(ev);
  }

  return ok({
    recordType: RECORD_TYPE_CODES.RELEASE_QUARANTINE,
    commitSeq: rec["commitSeq"],
    recordedAt: rec["recordedAt"],
    worldId,
    taskRevisions,
    eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
    events,
  });
}

export function validateCommitPayload(
  recordType: RecordTypeCode,
  rawPayload: unknown,
): Result<SupportedCommitRecord> {
  if (recordType === RECORD_TYPE_CODES.RELEASE_QUARANTINE) {
    return validateReleaseQuarantinePayload(rawPayload);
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
      : recordType === RECORD_TYPE_CODES.CLOSURE_VERIFIED
        ? [
            "commitSeq",
            "recordedAt",
            "worldId",
            "taskId",
            "operationId",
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
  if (rec["eventSchemaVersion"] !== EVENT_SCHEMA_VERSION_V2) {
    return errFrom(
      "UNSUPPORTED",
      `Unsupported journalRecord.eventSchemaVersion "${String(rec["eventSchemaVersion"])}" (expected "${EVENT_SCHEMA_VERSION_V2}")`,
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
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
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
    if (
      event.kind === "EXECUTION_STARTED" ||
      event.kind === "WORLD_GATE" ||
      event.kind === "CLOSURE_VERIFIED"
    ) {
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
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [event],
    });
  }

  if (recordType === RECORD_TYPE_CODES.CLOSURE_VERIFIED) {
    if (!isNonEmptyId(rec["operationId"])) {
      return errFrom("JOURNAL_ERROR", "CLOSURE_VERIFIED operationId must be a non-empty ID");
    }
    if (!isPositiveSafeInteger(rec["expectedRevision"])) {
      return errFrom(
        "JOURNAL_ERROR",
        "CLOSURE_VERIFIED expectedRevision must be a positive safe integer",
      );
    }
    if (
      !isPositiveSafeInteger(rec["resultingRevision"]) ||
      rec["resultingRevision"] !== rec["expectedRevision"] + 1
    ) {
      return errFrom(
        "JOURNAL_ERROR",
        "CLOSURE_VERIFIED resultingRevision must equal expectedRevision + 1",
      );
    }
    if (event.kind !== "CLOSURE_VERIFIED") {
      return errFrom(
        "JOURNAL_ERROR",
        "CLOSURE_VERIFIED record must contain CLOSURE_VERIFIED event",
      );
    }
    if (event.sequence !== rec["resultingRevision"]) {
      return errFrom(
        "JOURNAL_ERROR",
        "CLOSURE_VERIFIED event.sequence must match journalRecord.resultingRevision",
      );
    }
    if (
      event.payload.worldId !== worldId ||
      event.payload.operationId !== rec["operationId"] ||
      event.payload.closureCommitSeq !== commitSeq ||
      event.payload.closed.worldId !== worldId ||
      event.payload.closed.operationId !== rec["operationId"]
    ) {
      return errFrom(
        "JOURNAL_ERROR",
        "CLOSURE_VERIFIED event payload fields must match record commitSeq/worldId/operationId",
      );
    }
    return ok({
      recordType: RECORD_TYPE_CODES.CLOSURE_VERIFIED,
      commitSeq,
      recordedAt,
      worldId,
      taskId,
      operationId: rec["operationId"],
      expectedRevision: rec["expectedRevision"],
      resultingRevision: rec["resultingRevision"],
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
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
    eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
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
