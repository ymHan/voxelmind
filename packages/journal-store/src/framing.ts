import { createHash, timingSafeEqual } from "node:crypto";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { JOURNAL_FORMAT_VERSION, JOURNAL_RECORD_VERSION, MAX_RECORD_BYTES } from "./types.js";

export const FILE_HEADER_SIZE = 16;
export const RECORD_HEADER_SIZE = 12;
export const RECORD_CHECKSUM_SIZE = 32;
export const RECORD_TRAILER_SIZE = 4;
export const RECORD_OVERHEAD_SIZE = RECORD_HEADER_SIZE + RECORD_CHECKSUM_SIZE + RECORD_TRAILER_SIZE; // 48

export const FILE_MAGIC = Buffer.from("VMJ1", "ascii"); // 0x56 0x4D 0x4A 0x31
export const RECORD_MAGIC = Buffer.from("REC1", "ascii"); // 0x52 0x45 0x43 0x31
export const RECORD_TRAILER = Buffer.from("END1", "ascii"); // 0x45 0x4E 0x44 0x31

export const RECORD_TYPE_CODES = {
  REGISTER: 1,
  APPEND: 2,
  START_EXECUTION: 3,
  RELEASE_QUARANTINE: 4,
  CLOSURE_VERIFIED: 5,
} as const;

export type RecordTypeName = keyof typeof RECORD_TYPE_CODES;
export type RecordTypeCode = (typeof RECORD_TYPE_CODES)[RecordTypeName];

const CODE_TO_RECORD_TYPE: ReadonlyMap<number, RecordTypeName> = new Map([
  [1, "REGISTER"],
  [2, "APPEND"],
  [3, "START_EXECUTION"],
  [4, "RELEASE_QUARANTINE"],
  [5, "CLOSURE_VERIFIED"],
]);

export function recordTypeCodeToName(code: number): RecordTypeName | undefined {
  return CODE_TO_RECORD_TYPE.get(code);
}

export function isKnownRecordTypeCode(code: number): code is RecordTypeCode {
  return CODE_TO_RECORD_TYPE.has(code);
}

export type DecodedFileHeader = Readonly<{
  formatVersion: typeof JOURNAL_FORMAT_VERSION;
  flags: number;
}>;

export function encodeFileHeader(): Buffer {
  const buf = Buffer.alloc(FILE_HEADER_SIZE, 0);
  FILE_MAGIC.copy(buf, 0);
  buf.writeUInt16BE(JOURNAL_FORMAT_VERSION, 4);
  buf.writeUInt16BE(0, 6);
  // bytes 8..15 remain 0x00 reserved
  return buf;
}

export type FileHeaderFailureKind = "CORRUPT_MARKER" | "UNSUPPORTED_VERSION" | "TRUNCATED_HEADER";

export type FileHeaderDecodeResult =
  | Readonly<{ ok: true; value: DecodedFileHeader }>
  | Readonly<{ ok: false; kind: FileHeaderFailureKind; message: string }>;

export function decodeFileHeader(bytes: Uint8Array): FileHeaderDecodeResult {
  if (bytes.length < FILE_HEADER_SIZE) {
    return {
      ok: false,
      kind: "TRUNCATED_HEADER",
      message: `Journal file header is truncated (${bytes.length} bytes, expected ${FILE_HEADER_SIZE})`,
    };
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, FILE_HEADER_SIZE);
  if (!buf.subarray(0, 4).equals(FILE_MAGIC)) {
    return {
      ok: false,
      kind: "CORRUPT_MARKER",
      message: "Journal file header magic does not match VMJ1",
    };
  }
  const formatVersion = buf.readUInt16BE(4);
  if (formatVersion !== JOURNAL_FORMAT_VERSION) {
    return {
      ok: false,
      kind: "UNSUPPORTED_VERSION",
      message: `Unsupported journal formatVersion ${formatVersion} (expected ${JOURNAL_FORMAT_VERSION})`,
    };
  }
  const flags = buf.readUInt16BE(6);
  if (flags !== 0) {
    return {
      ok: false,
      kind: "UNSUPPORTED_VERSION",
      message: `Unsupported journal header flags ${flags} (expected 0)`,
    };
  }
  for (let i = 8; i < FILE_HEADER_SIZE; i += 1) {
    if (buf[i] !== 0) {
      return {
        ok: false,
        kind: "CORRUPT_MARKER",
        message: `Journal file header reserved byte at offset ${i} must be 0`,
      };
    }
  }
  return {
    ok: true,
    value: { formatVersion: JOURNAL_FORMAT_VERSION, flags: 0 },
  };
}

/**
 * Computes SHA-256 over exact binary frame header + UTF-8 payload bytes:
 * recordMagic(4) || recordVersion(2) || recordType(2) || payloadLength(4) || payload(N)
 */
export function computeRecordChecksum(headerAndPayload: Uint8Array): Buffer {
  return createHash("sha256").update(headerAndPayload).digest();
}

/**
 * Encodes a single binary journal record frame per ADR-0006.
 * Validates payloadLength before allocating the output Buffer.
 */
export function encodeRecordFrame(
  recordType: RecordTypeCode,
  payloadBytes: Uint8Array,
): Result<Buffer> {
  if (!isKnownRecordTypeCode(recordType)) {
    return errFrom("JOURNAL_ERROR", `Unknown recordType code ${String(recordType)}`);
  }
  const payloadLength = payloadBytes.byteLength;
  if (!Number.isSafeInteger(payloadLength) || payloadLength < 1) {
    return errFrom("JOURNAL_ERROR", "Journal record payload must be at least 1 byte");
  }
  if (payloadLength > MAX_RECORD_BYTES) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Journal record payload length ${payloadLength} exceeds maximum ${MAX_RECORD_BYTES} bytes`,
    );
  }

  const totalLength = RECORD_OVERHEAD_SIZE + payloadLength;
  const frame = Buffer.allocUnsafe(totalLength);

  RECORD_MAGIC.copy(frame, 0);
  frame.writeUInt16BE(JOURNAL_RECORD_VERSION, 4);
  frame.writeUInt16BE(recordType, 6);
  frame.writeUInt32BE(payloadLength, 8);
  Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadLength).copy(
    frame,
    RECORD_HEADER_SIZE,
  );

  const checksumInput = frame.subarray(0, RECORD_HEADER_SIZE + payloadLength);
  const checksum = computeRecordChecksum(checksumInput);
  checksum.copy(frame, RECORD_HEADER_SIZE + payloadLength);
  RECORD_TRAILER.copy(frame, RECORD_HEADER_SIZE + payloadLength + RECORD_CHECKSUM_SIZE);

  return ok(frame);
}

export type DecodedFrame = Readonly<{
  offset: number;
  nextOffset: number;
  recordVersion: typeof JOURNAL_RECORD_VERSION;
  recordType: RecordTypeCode;
  recordTypeName: RecordTypeName;
  payloadLength: number;
  payloadBytes: Uint8Array;
  checksumHex: string;
}>;

export type FrameInspectionResult =
  | Readonly<{ status: "VALID"; frame: DecodedFrame }>
  | Readonly<{
      status: "TRUNCATED_TAIL";
      offset: number;
      remainingBytes: number;
      reason: string;
    }>
  | Readonly<{
      status: "CORRUPT_CHECKSUM";
      offset: number;
      atEof: boolean;
      reason: string;
    }>
  | Readonly<{
      status: "CORRUPT_LENGTH";
      offset: number;
      reason: string;
    }>
  | Readonly<{
      status: "CORRUPT_MARKER";
      offset: number;
      reason: string;
    }>
  | Readonly<{
      status: "UNSUPPORTED_VERSION_OR_TYPE";
      offset: number;
      reason: string;
    }>;

/**
 * Inspects a single frame starting at `offset` in `fileBytes`.
 * Strictly separates unambiguously physically truncated tails (Type A) from
 * complete-length checksum mismatches (Type B/C), invalid lengths (Type D),
 * invalid markers (Type E), and unsupported versions/types (Type G).
 * Never allocates a Buffer based on an untrusted length field.
 */
export function inspectFrameAtOffset(fileBytes: Uint8Array, offset: number): FrameInspectionResult {
  const remaining = fileBytes.byteLength - offset;
  const buf = Buffer.from(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);

  // 1. Check magic prefix (bytes 0..3)
  if (remaining < 4) {
    const expectedPrefix = RECORD_MAGIC.subarray(0, remaining);
    if (buf.subarray(offset, offset + remaining).equals(expectedPrefix)) {
      return {
        status: "TRUNCATED_TAIL",
        offset,
        remainingBytes: remaining,
        reason: `Truncated record magic prefix at EOF (${remaining} bytes)`,
      };
    }
    return {
      status: "CORRUPT_MARKER",
      offset,
      reason: `Invalid trailing bytes at offset ${offset} do not match REC1 prefix`,
    };
  }

  if (!buf.subarray(offset, offset + 4).equals(RECORD_MAGIC)) {
    return {
      status: "CORRUPT_MARKER",
      offset,
      reason: `Invalid record magic at offset ${offset} (expected REC1)`,
    };
  }

  // 2. Check recordVersion (bytes 4..5)
  if (remaining < 6) {
    // 4 or 5 bytes present: only byte 4 (high byte of uint16 BE version 1 = 0x00) may be checked
    if (remaining === 5 && buf[offset + 4] !== 0) {
      return {
        status: "UNSUPPORTED_VERSION_OR_TYPE",
        offset,
        reason: `Invalid high byte of recordVersion at offset ${offset}`,
      };
    }
    return {
      status: "TRUNCATED_TAIL",
      offset,
      remainingBytes: remaining,
      reason: `Truncated record header before recordVersion at EOF (${remaining} bytes)`,
    };
  }

  const recordVersion = buf.readUInt16BE(offset + 4);
  if (recordVersion !== JOURNAL_RECORD_VERSION) {
    return {
      status: "UNSUPPORTED_VERSION_OR_TYPE",
      offset,
      reason: `Unsupported recordVersion ${recordVersion} at offset ${offset} (expected ${JOURNAL_RECORD_VERSION})`,
    };
  }

  // 3. Check recordType (bytes 6..7)
  if (remaining < 8) {
    if (remaining === 7 && buf[offset + 6] !== 0) {
      return {
        status: "UNSUPPORTED_VERSION_OR_TYPE",
        offset,
        reason: `Invalid high byte of recordType at offset ${offset}`,
      };
    }
    return {
      status: "TRUNCATED_TAIL",
      offset,
      remainingBytes: remaining,
      reason: `Truncated record header before recordType at EOF (${remaining} bytes)`,
    };
  }

  const recordType = buf.readUInt16BE(offset + 6);
  const recordTypeName = recordTypeCodeToName(recordType);
  if (recordTypeName === undefined || !isKnownRecordTypeCode(recordType)) {
    return {
      status: "UNSUPPORTED_VERSION_OR_TYPE",
      offset,
      reason: `Unknown recordType ${recordType} at offset ${offset}`,
    };
  }

  // 4. Check payloadLength (bytes 8..11)
  if (remaining < RECORD_HEADER_SIZE) {
    return {
      status: "TRUNCATED_TAIL",
      offset,
      remainingBytes: remaining,
      reason: `Truncated record header before payloadLength at EOF (${remaining} bytes)`,
    };
  }

  const payloadLength = buf.readUInt32BE(offset + 8);
  if (payloadLength < 1 || payloadLength > MAX_RECORD_BYTES) {
    return {
      status: "CORRUPT_LENGTH",
      offset,
      reason: `Invalid payloadLength ${payloadLength} at offset ${offset} (allowed: 1..${MAX_RECORD_BYTES})`,
    };
  }

  const fullFrameLength = RECORD_OVERHEAD_SIZE + payloadLength;

  // 5. Physically shorter than full frame -> Type A candidate (validate partial trailer if present)
  if (remaining < fullFrameLength) {
    const trailerOffsetInFrame = RECORD_HEADER_SIZE + payloadLength + RECORD_CHECKSUM_SIZE;
    if (remaining > trailerOffsetInFrame) {
      const trailerPresent = remaining - trailerOffsetInFrame;
      const actualTrailerPrefix = buf.subarray(
        offset + trailerOffsetInFrame,
        offset + trailerOffsetInFrame + trailerPresent,
      );
      if (!actualTrailerPrefix.equals(RECORD_TRAILER.subarray(0, trailerPresent))) {
        return {
          status: "CORRUPT_MARKER",
          offset,
          reason: `Corrupted partial trailer marker at offset ${offset}`,
        };
      }
    }
    return {
      status: "TRUNCATED_TAIL",
      offset,
      remainingBytes: remaining,
      reason: `Physically truncated tail record at offset ${offset} (${remaining} of ${fullFrameLength} bytes)`,
    };
  }

  // 6. Full frame length is present -> check END1 marker first, then SHA-256 checksum
  const checksumOffset = offset + RECORD_HEADER_SIZE + payloadLength;
  const trailerOffset = checksumOffset + RECORD_CHECKSUM_SIZE;
  const atEof = offset + fullFrameLength === fileBytes.byteLength;

  if (!buf.subarray(trailerOffset, trailerOffset + RECORD_TRAILER_SIZE).equals(RECORD_TRAILER)) {
    return {
      status: "CORRUPT_MARKER",
      offset,
      reason: `Invalid record trailer at offset ${offset} (expected END1)`,
    };
  }

  const storedChecksum = buf.subarray(checksumOffset, checksumOffset + RECORD_CHECKSUM_SIZE);
  const computedChecksum = computeRecordChecksum(
    buf.subarray(offset, offset + RECORD_HEADER_SIZE + payloadLength),
  );
  if (!timingSafeEqual(storedChecksum, computedChecksum)) {
    return {
      status: "CORRUPT_CHECKSUM",
      offset,
      atEof,
      reason: `Record SHA-256 checksum mismatch at offset ${offset} (atEof=${String(atEof)})`,
    };
  }

  const payloadSlice = fileBytes.subarray(
    offset + RECORD_HEADER_SIZE,
    offset + RECORD_HEADER_SIZE + payloadLength,
  );

  return {
    status: "VALID",
    frame: {
      offset,
      nextOffset: offset + fullFrameLength,
      recordVersion: JOURNAL_RECORD_VERSION,
      recordType,
      recordTypeName,
      payloadLength,
      payloadBytes: payloadSlice,
      checksumHex: computedChecksum.toString("hex"),
    },
  };
}
