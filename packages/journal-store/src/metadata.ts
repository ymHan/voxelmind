import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  errFrom,
  isNonEmptyId,
  isNonNegativeSafeInteger,
  isUtcIsoTimestamp,
  ok,
  type Result,
} from "@voxelmind/shared";
import { validateExactObjectKeys } from "./codec.js";
import { FILE_MODE, getSafeErrorCode, WORLD_KEY_PATTERN } from "./paths.js";
import {
  JOURNAL_FORMAT_VERSION,
  STORE_FORMAT_VERSION,
  type StorageIo,
  type StoreMetadata,
  type WorldMetadata,
} from "./types.js";

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function validateStoreMetadata(value: unknown): Result<StoreMetadata> {
  const obj = validateExactObjectKeys(value, "storeMetadata", ["storeFormatVersion", "createdAt"]);
  if (!obj.ok) {
    return errFrom("JOURNAL_ERROR", `Invalid store.meta.json: ${obj.error.message}`);
  }
  const rec = obj.value;
  if (rec["storeFormatVersion"] !== STORE_FORMAT_VERSION) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unsupported storeFormatVersion "${String(rec["storeFormatVersion"])}" (expected ${STORE_FORMAT_VERSION})`,
    );
  }
  if (!isUtcIsoTimestamp(rec["createdAt"])) {
    return errFrom("JOURNAL_ERROR", "store.meta.json createdAt must be a valid UTC ISO timestamp");
  }
  return ok({
    storeFormatVersion: STORE_FORMAT_VERSION,
    createdAt: rec["createdAt"],
  });
}

export function validateWorldMetadata(
  value: unknown,
  expectedCanonicalWorldId: string,
  expectedWorldKey: string,
): Result<WorldMetadata> {
  const obj = validateExactObjectKeys(value, "worldMetadata", [
    "canonicalWorldId",
    "worldKey",
    "journalFormatVersion",
    "highWaterCommitSeq",
    "createdAt",
    "updatedAt",
  ]);
  if (!obj.ok) {
    return errFrom("JOURNAL_ERROR", `Invalid world.meta.json: ${obj.error.message}`);
  }
  const rec = obj.value;
  if (!isNonEmptyId(rec["canonicalWorldId"])) {
    return errFrom("JOURNAL_ERROR", "world.meta.json canonicalWorldId must be a non-empty ID");
  }
  if (rec["canonicalWorldId"] !== expectedCanonicalWorldId) {
    return errFrom(
      "JOURNAL_ERROR",
      "world.meta.json canonicalWorldId does not match requested canonicalWorldId",
    );
  }
  if (typeof rec["worldKey"] !== "string" || !WORLD_KEY_PATTERN.test(rec["worldKey"])) {
    return errFrom("JOURNAL_ERROR", "world.meta.json worldKey is malformed");
  }
  if (rec["worldKey"] !== expectedWorldKey) {
    return errFrom("JOURNAL_ERROR", "world.meta.json worldKey does not match directory key");
  }
  if (rec["journalFormatVersion"] !== JOURNAL_FORMAT_VERSION) {
    return errFrom(
      "JOURNAL_ERROR",
      `Unsupported journalFormatVersion "${String(rec["journalFormatVersion"])}" (expected ${JOURNAL_FORMAT_VERSION})`,
    );
  }
  if (!isNonNegativeSafeInteger(rec["highWaterCommitSeq"])) {
    return errFrom(
      "JOURNAL_ERROR",
      "world.meta.json highWaterCommitSeq must be a non-negative integer",
    );
  }
  if (!isUtcIsoTimestamp(rec["createdAt"]) || !isUtcIsoTimestamp(rec["updatedAt"])) {
    return errFrom("JOURNAL_ERROR", "world.meta.json timestamps must be valid UTC ISO timestamps");
  }

  return ok({
    canonicalWorldId: rec["canonicalWorldId"],
    worldKey: rec["worldKey"],
    journalFormatVersion: JOURNAL_FORMAT_VERSION,
    highWaterCommitSeq: rec["highWaterCommitSeq"],
    createdAt: rec["createdAt"],
    updatedAt: rec["updatedAt"],
  });
}

export function readEntireFile(io: StorageIo, filePath: string): Result<Uint8Array> {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
    fd = io.open(filePath, flags);
    const st = io.fstat(fd);
    if (!st.isFile()) {
      return errFrom("JOURNAL_ERROR", "Target metadata path is not a regular file");
    }
    const buf = new Uint8Array(st.size);
    let offset = 0;
    while (offset < st.size) {
      const bytesRead = io.read(fd, buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) {
        return errFrom("JOURNAL_ERROR", "Unexpected EOF while reading file");
      }
      offset += bytesRead;
    }
    return ok(buf);
  } catch (error) {
    return errFrom("JOURNAL_ERROR", `Failed to read file: ${getSafeErrorCode(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        io.close(fd);
      } catch {
        // Ignore close error on read handle cleanup
      }
    }
  }
}

export function parseStrictJsonBytes(bytes: Uint8Array, label: string): Result<unknown> {
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return errFrom("JOURNAL_ERROR", `${label} contains invalid UTF-8 bytes`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return ok(parsed);
  } catch {
    return errFrom("JOURNAL_ERROR", `${label} contains malformed JSON`);
  }
}

export function syncDirectory(io: StorageIo, dirPath: string): Result<true> {
  let dirFd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY;
    dirFd = io.open(dirPath, flags);
    io.fsync(dirFd);
    return ok(true);
  } catch (error) {
    return errFrom("JOURNAL_ERROR", `Directory fsync failed: ${getSafeErrorCode(error)}`);
  } finally {
    if (dirFd !== undefined) {
      try {
        io.close(dirFd);
      } catch {
        // Ignore close error on dir handle cleanup
      }
    }
  }
}

export function writeAllBytes(io: StorageIo, fd: number, data: Uint8Array): Result<number> {
  let offset = 0;
  let zeroProgressCount = 0;
  while (offset < data.length) {
    let written: number;
    try {
      written = io.write(fd, data, offset, data.length - offset);
    } catch (error) {
      return errFrom(
        "JOURNAL_ERROR",
        `Write failed after ${offset} bytes: ${getSafeErrorCode(error)}`,
      );
    }
    if (!Number.isSafeInteger(written) || written < 0) {
      return errFrom("JOURNAL_ERROR", `Invalid write byte count after ${offset} bytes`);
    }
    if (written === 0) {
      zeroProgressCount += 1;
      if (zeroProgressCount >= 3) {
        return errFrom(
          "JOURNAL_ERROR",
          `Short write stalled with 0 bytes written at offset ${offset}`,
        );
      }
      continue;
    }
    zeroProgressCount = 0;
    offset += written;
  }
  return ok(offset);
}

/**
 * Atomically writes a small JSON metadata file using temp-file + fsync + rename + dir-fsync.
 */
export function writeJsonMetadataAtomic(
  io: StorageIo,
  targetPath: string,
  payload: StoreMetadata | WorldMetadata,
): Result<true> {
  const dirPath = path.dirname(targetPath);
  const tmpName = `.${path.basename(targetPath)}.tmp.${randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dirPath, tmpName);
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");

  let fd: number | undefined;
  try {
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    fd = io.open(tmpPath, flags, FILE_MODE);
    const writeRes = writeAllBytes(io, fd, bytes);
    if (!writeRes.ok) {
      return writeRes;
    }
    io.chmod(tmpPath, FILE_MODE);
    io.fsync(fd);
    io.close(fd);
    fd = undefined;

    io.rename(tmpPath, targetPath);
    const dirSync = syncDirectory(io, dirPath);
    if (!dirSync.ok) {
      return dirSync;
    }
    return ok(true);
  } catch (error) {
    return errFrom("JOURNAL_ERROR", `Atomic metadata write failed: ${getSafeErrorCode(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        io.close(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
    // Best-effort cleanup of orphaned temp file if rename did not happen
    try {
      io.unlink(tmpPath);
    } catch {
      // Ignore ENOENT if rename succeeded
    }
  }
}

export function readStoreMetadata(io: StorageIo, storeMetaPath: string): Result<StoreMetadata> {
  const bytesRes = readEntireFile(io, storeMetaPath);
  if (!bytesRes.ok) {
    return bytesRes;
  }
  const jsonRes = parseStrictJsonBytes(bytesRes.value, "store.meta.json");
  if (!jsonRes.ok) {
    return jsonRes;
  }
  return validateStoreMetadata(jsonRes.value);
}

export function readWorldMetadata(
  io: StorageIo,
  worldMetaPath: string,
  expectedCanonicalWorldId: string,
  expectedWorldKey: string,
): Result<WorldMetadata> {
  const bytesRes = readEntireFile(io, worldMetaPath);
  if (!bytesRes.ok) {
    return bytesRes;
  }
  const jsonRes = parseStrictJsonBytes(bytesRes.value, "world.meta.json");
  if (!jsonRes.ok) {
    return jsonRes;
  }
  return validateWorldMetadata(jsonRes.value, expectedCanonicalWorldId, expectedWorldKey);
}
