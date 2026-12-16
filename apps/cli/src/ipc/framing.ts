import {
  IPC_MAX_MESSAGE_BYTES,
  errFrom,
  ok,
  type DomainError,
  type Result,
} from "@voxelmind/shared";

export type NdjsonFrameEvent =
  | Readonly<{ kind: "message"; value: unknown }>
  | Readonly<{ kind: "error"; error: DomainError; fatal: boolean }>;

const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

/**
 * Streaming NDJSON byte-buffer decoder with strict UTF-8 validation (`fatal: true`) and
 * hard per-line byte limit to prevent unbounded buffer accumulation on local UDS sockets.
 */
export class NdjsonLineDecoder {
  private readonly maxMessageBytes: number;
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private overflowed = false;

  constructor(maxMessageBytes: number = IPC_MAX_MESSAGE_BYTES) {
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk: Buffer): NdjsonFrameEvent[] {
    const events: NdjsonFrameEvent[] = [];
    if (this.overflowed || chunk.byteLength === 0) {
      return events;
    }

    let start = 0;
    while (start < chunk.byteLength) {
      const nlIdx = chunk.indexOf(NEWLINE_BYTE, start);
      if (nlIdx === -1) {
        const remaining = chunk.subarray(start);
        if (this.bufferedBytes + remaining.byteLength > this.maxMessageBytes) {
          this.overflowed = true;
          this.chunks = [];
          this.bufferedBytes = 0;
          events.push({
            kind: "error",
            error: errFrom(
              "LIMIT_EXCEEDED",
              `IPC message exceeded maximum allowed size (${this.maxMessageBytes} bytes)`,
            ).error,
            fatal: true,
          });
          return events;
        }
        this.chunks.push(Buffer.from(remaining));
        this.bufferedBytes += remaining.byteLength;
        break;
      }

      const segment = chunk.subarray(start, nlIdx);
      const totalLineBytes = this.bufferedBytes + segment.byteLength + 1;
      if (totalLineBytes > this.maxMessageBytes) {
        this.overflowed = true;
        this.chunks = [];
        this.bufferedBytes = 0;
        events.push({
          kind: "error",
          error: errFrom(
            "LIMIT_EXCEEDED",
            `IPC message exceeded maximum allowed size (${this.maxMessageBytes} bytes)`,
          ).error,
          fatal: true,
        });
        return events;
      }

      let lineBuf: Buffer;
      if (this.chunks.length === 0) {
        lineBuf = segment;
      } else {
        this.chunks.push(segment);
        lineBuf = Buffer.concat(this.chunks, this.bufferedBytes + segment.byteLength);
        this.chunks = [];
        this.bufferedBytes = 0;
      }

      // Trim single trailing CR if CRLF was sent
      if (lineBuf.byteLength > 0 && lineBuf[lineBuf.byteLength - 1] === CR_BYTE) {
        lineBuf = lineBuf.subarray(0, lineBuf.byteLength - 1);
      }

      const parsed = this.parseLineBuffer(lineBuf);
      if (parsed.ok) {
        events.push({ kind: "message", value: parsed.value });
      } else {
        events.push({ kind: "error", error: parsed.error, fatal: false });
      }

      start = nlIdx + 1;
    }

    return events;
  }

  flushRemainder(): NdjsonFrameEvent | undefined {
    if (this.overflowed || this.bufferedBytes === 0) {
      return undefined;
    }
    const lineBuf = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [];
    this.bufferedBytes = 0;
    const parsed = this.parseLineBuffer(lineBuf);
    if (parsed.ok) {
      return { kind: "message", value: parsed.value };
    }
    return { kind: "error", error: parsed.error, fatal: false };
  }

  private parseLineBuffer(lineBuf: Buffer): Result<unknown> {
    if (lineBuf.byteLength === 0) {
      return errFrom("INVALID_INPUT", "Empty NDJSON message line is not allowed");
    }
    let text: string;
    try {
      text = this.utf8.decode(lineBuf);
    } catch {
      return errFrom("INVALID_INPUT", "IPC message contains invalid UTF-8 byte sequence");
    }
    if (text.trim().length === 0) {
      return errFrom("INVALID_INPUT", "Empty NDJSON message line is not allowed");
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return ok(parsed);
    } catch {
      return errFrom("INVALID_INPUT", "IPC message is not valid JSON");
    }
  }
}
