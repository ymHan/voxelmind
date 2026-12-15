import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
} from "@voxelmind/shared";
import {
  EVENT_SCHEMA_VERSION_V2,
  FILE_HEADER_SIZE,
  FILE_MAGIC,
  MAX_RECORD_BYTES,
  RECORD_HEADER_SIZE,
  RECORD_OVERHEAD_SIZE,
  RECORD_TYPE_CODES,
  computeRecordChecksum,
  decodeFileHeader,
  decodeSingleRecordBuffer,
  decodeUtf8JsonPayload,
  encodeCommitRecord,
  encodeFileHeader,
  encodeRecordFrame,
  inspectFrameAtOffset,
  type ClosureVerifiedCommitRecord,
  type RegisterCommitRecord,
  type ReleaseQuarantineCommitRecord,
} from "@voxelmind/journal-store";
import { describe, expect, it } from "vitest";

describe("Binary framing and record codec (ADR-0006 + ADR-0008 v2)", () => {
  it("matches independently computed binary frame and SHA-256 vector with multibyte Korean UTF-8 payload", () => {
    const fileHeader = encodeFileHeader();
    expect(fileHeader.byteLength).toBe(FILE_HEADER_SIZE);
    expect(fileHeader.toString("hex")).toBe("564d4a31000100000000000000000000");
    expect(decodeFileHeader(fileHeader)).toEqual({
      ok: true,
      value: { formatVersion: 1, flags: 0 },
    });

    // Independent vector: {"hello":"한글테스트","n":1}
    // JS length = 23, UTF-8 byte length = 33 (0x00000021)
    const payloadStr = '{"hello":"한글테스트","n":1}';
    expect(payloadStr.length).toBe(23);
    const payloadBytes = Buffer.from(payloadStr, "utf8");
    expect(payloadBytes.byteLength).toBe(33);

    const frameRes = encodeRecordFrame(RECORD_TYPE_CODES.APPEND, payloadBytes);
    expect(frameRes.ok).toBe(true);
    if (!frameRes.ok) return;

    const expectedFullHex =
      "524543310001000200000021" +
      "7b2268656c6c6f223a22ed959ceab880ed858cec8aa4ed8ab8222c226e223a317d" +
      "e4a43576d5541895fabc7e058987463237dd80d230ee1e216e56adc5d933e44b" +
      "454e4431";
    const expectedSha256 = "e4a43576d5541895fabc7e058987463237dd80d230ee1e216e56adc5d933e44b";

    expect(frameRes.value.byteLength).toBe(81);
    expect(frameRes.value.toString("hex")).toBe(expectedFullHex);

    const inspected = inspectFrameAtOffset(frameRes.value, 0);
    expect(inspected.status).toBe("VALID");
    if (inspected.status === "VALID") {
      expect(inspected.frame.payloadLength).toBe(33);
      expect(inspected.frame.nextOffset).toBe(81);
      expect(inspected.frame.checksumHex).toBe(expectedSha256);
      expect(decodeUtf8JsonPayload(inspected.frame.payloadBytes)).toEqual({
        ok: true,
        value: { hello: "한글테스트", n: 1 },
      });
    }
  });

  it("round-trips valid v2 commit records (REGISTER, CLOSURE_VERIFIED, RELEASE_QUARANTINE) and rejects legacy v1, invalid headers/markers/lengths/UTF-8/unknown fields", () => {
    const regRecord: RegisterCommitRecord = {
      recordType: RECORD_TYPE_CODES.REGISTER,
      commitSeq: 1,
      recordedAt: "2026-12-15T00:00:00.000Z",
      worldId: "world-1",
      taskId: "task-1",
      expectedRevision: 0,
      resultingRevision: 1,
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "sys-reg-1",
          taskId: "task-1",
          sequence: 1,
          at: "2026-12-15T00:00:00.000Z",
          kind: "TASK",
          payload: {
            eventType: "REGISTERED",
            phase: "CREATED",
            kind: "BUILD",
            worldId: "world-1",
            principalId: "operator-1",
            requestId: "req-1",
            inputDigest: "a".repeat(64),
          },
        },
      ],
    };

    const encoded = encodeCommitRecord(regRecord);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = decodeSingleRecordBuffer(encoded.value);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.value.record).toEqual(regRecord);
    }

    // Round-trip CLOSURE_VERIFIED (type 5)
    const closedWrite = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: "world-1",
      operationId: "op-1",
      processing: "CLOSED" as const,
      outcome: "NOT_APPLIED" as const,
      closureEvidence: "mock-closed-v2:" + "a".repeat(64),
      closedAt: "2026-12-15T00:00:05.000Z",
      causalSeq: 2,
    };
    const closureRecord: ClosureVerifiedCommitRecord = {
      recordType: RECORD_TYPE_CODES.CLOSURE_VERIFIED,
      commitSeq: 2,
      recordedAt: "2026-12-15T00:00:05.000Z",
      worldId: "world-1",
      taskId: "task-1",
      operationId: "op-1",
      expectedRevision: 1,
      resultingRevision: 2,
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "sys-closure-2",
          taskId: "task-1",
          sequence: 2,
          at: "2026-12-15T00:00:05.000Z",
          kind: "CLOSURE_VERIFIED",
          payload: {
            worldId: "world-1",
            operationId: "op-1",
            closureCommitSeq: 2,
            closed: closedWrite,
          },
        },
      ],
    };
    const encClosure = encodeCommitRecord(closureRecord);
    expect(encClosure.ok).toBe(true);
    if (encClosure.ok) {
      const decClosure = decodeSingleRecordBuffer(encClosure.value);
      expect(decClosure.ok).toBe(true);
      if (decClosure.ok) {
        expect(decClosure.value.record).toEqual(closureRecord);
      }
    }

    // Round-trip RELEASE_QUARANTINE (type 4)
    const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
    const cells = [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" }];
    const snapHash = computeSnapshotHash({ worldId: "world-1", region, cells });
    const releaseRecord: ReleaseQuarantineCommitRecord = {
      recordType: RECORD_TYPE_CODES.RELEASE_QUARANTINE,
      commitSeq: 3,
      recordedAt: "2026-12-15T00:00:06.000Z",
      worldId: "world-1",
      taskRevisions: [{ taskId: "task-1", expectedRevision: 2, resultingRevision: 3 }],
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "sys-release-3-0",
          taskId: "task-1",
          sequence: 3,
          at: "2026-12-15T00:00:06.000Z",
          kind: "WORLD_GATE",
          payload: {
            action: "RELEASED",
            worldId: "world-1",
            closed: [closedWrite],
            observations: [
              {
                snapshot: {
                  worldId: "world-1",
                  region,
                  cells,
                  hash: snapHash,
                  observedAt: "2026-12-15T00:00:06.000Z",
                },
                receipt: {
                  evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                  observationId: "obs-1",
                  worldId: "world-1",
                  region,
                  snapshotHash: snapHash,
                  startedAt: "2026-12-15T00:00:06.000Z",
                  observedAt: "2026-12-15T00:00:06.000Z",
                  startedAfterCommitSeq: 2,
                  adapterProvenance: "mock-obs-v2:" + "b".repeat(64),
                  causalSeq: 3,
                },
              },
            ],
          },
        },
      ],
    };
    const encRelease = encodeCommitRecord(releaseRecord);
    expect(encRelease.ok).toBe(true);
    if (encRelease.ok) {
      const decRelease = decodeSingleRecordBuffer(encRelease.value);
      expect(decRelease.ok).toBe(true);
      if (decRelease.ok) {
        expect(decRelease.value.record).toEqual(releaseRecord);
      }
    }

    // Legacy v1 eventSchemaVersion is explicitly rejected with UNSUPPORTED (never auto-upgraded)
    const { recordType: _ignoredType, ...regPayloadBody } = regRecord;
    void _ignoredType;
    const legacyV1Payload = Buffer.from(
      JSON.stringify({
        ...regPayloadBody,
        eventSchemaVersion: "1",
        events: [{ ...regRecord.events[0], schemaVersion: "1" }],
      }),
      "utf8",
    );
    const legacyFrame = encodeRecordFrame(RECORD_TYPE_CODES.REGISTER, legacyV1Payload);
    expect(legacyFrame.ok).toBe(true);
    if (legacyFrame.ok) {
      const decLegacy = decodeSingleRecordBuffer(legacyFrame.value);
      expect(decLegacy.ok).toBe(false);
      if (!decLegacy.ok) {
        expect(decLegacy.error.code).toBe("UNSUPPORTED");
      }
    }

    // Invalid file headers
    expect(decodeFileHeader(Buffer.from("VMJ1", "ascii")).ok).toBe(false);
    const badMagic = Buffer.concat([Buffer.from("BAD1", "ascii"), Buffer.alloc(12, 0)]);
    expect(decodeFileHeader(badMagic)).toMatchObject({ ok: false, kind: "CORRUPT_MARKER" });

    const badVer = Buffer.concat([FILE_MAGIC, Buffer.from([0, 2, 0, 0]), Buffer.alloc(8, 0)]);
    expect(decodeFileHeader(badVer)).toMatchObject({ ok: false, kind: "UNSUPPORTED_VERSION" });

    const badFlags = Buffer.concat([FILE_MAGIC, Buffer.from([0, 1, 0, 1]), Buffer.alloc(8, 0)]);
    expect(decodeFileHeader(badFlags)).toMatchObject({ ok: false, kind: "UNSUPPORTED_VERSION" });

    const badReserved = Buffer.concat([
      FILE_MAGIC,
      Buffer.from([0, 1, 0, 0]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
    ]);
    expect(decodeFileHeader(badReserved)).toMatchObject({ ok: false, kind: "CORRUPT_MARKER" });

    // Payload length bounds (0 and > 4MiB rejected before allocation)
    expect(encodeRecordFrame(RECORD_TYPE_CODES.APPEND, new Uint8Array(0)).ok).toBe(false);
    expect(
      encodeRecordFrame(RECORD_TYPE_CODES.APPEND, new Uint8Array(MAX_RECORD_BYTES + 1)).ok,
    ).toBe(false);

    // Crafted frame header claiming 0x7fffffff bytes must be rejected immediately without huge allocation
    const hugeLenHeader = Buffer.alloc(RECORD_HEADER_SIZE);
    Buffer.from("REC1", "ascii").copy(hugeLenHeader, 0);
    hugeLenHeader.writeUInt16BE(1, 4);
    hugeLenHeader.writeUInt16BE(2, 6);
    hugeLenHeader.writeUInt32BE(0x7fffffff, 8);
    expect(inspectFrameAtOffset(hugeLenHeader, 0)).toMatchObject({ status: "CORRUPT_LENGTH" });

    // Invalid UTF-8 bytes must NOT silently produce replacement characters
    const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    expect(decodeUtf8JsonPayload(invalidUtf8).ok).toBe(false);
    const utf8Frame = encodeRecordFrame(RECORD_TYPE_CODES.REGISTER, invalidUtf8);
    expect(utf8Frame.ok).toBe(true);
    if (utf8Frame.ok) {
      expect(decodeSingleRecordBuffer(utf8Frame.value).ok).toBe(false);
    }

    // Unknown field in JSON payload rejected
    const withUnknown = Buffer.from(
      JSON.stringify({ ...regRecord, extraForbiddenField: true }),
      "utf8",
    );
    const unknownFrame = encodeRecordFrame(RECORD_TYPE_CODES.REGISTER, withUnknown);
    expect(unknownFrame.ok).toBe(true);
    if (unknownFrame.ok) {
      expect(decodeSingleRecordBuffer(unknownFrame.value).ok).toBe(false);
    }

    // Bad checksum on complete frame
    const corrupted = Buffer.from(encoded.value);
    const checksumStart = corrupted.byteLength - (RECORD_OVERHEAD_SIZE - RECORD_HEADER_SIZE);
    corrupted[checksumStart] = (corrupted[checksumStart] ?? 0) ^ 0x01;
    expect(inspectFrameAtOffset(corrupted, 0)).toMatchObject({
      status: "CORRUPT_CHECKSUM",
      atEof: true,
    });
    expect(computeRecordChecksum(corrupted.subarray(0, checksumStart)).byteLength).toBe(32);
  });
});
