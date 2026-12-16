import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { decodeCommitFrame } from "./codec.js";
import { FILE_HEADER_SIZE, decodeFileHeader, inspectFrameAtOffset } from "./framing.js";
import {
  applyCommitRecordToIndex,
  createEmptyWorldIndex,
  type WorldJournalIndex,
} from "./indexes.js";
import { syncDirectory, writeAllBytes } from "./metadata.js";
import { FILE_MODE, getSafeErrorCode } from "./paths.js";
import {
  type JournalClock,
  type StorageIo,
  type WorldMetadata,
  type WorldOwnershipLease,
} from "./types.js";

export type ReplayOutcome =
  | Readonly<{
      ok: true;
      index: WorldJournalIndex;
      lastValidOffset: number;
      recoveredTailBackups: readonly string[];
    }>
  | Readonly<{
      ok: false;
      corrupted: true;
      corruptionKind:
        | "TYPE_A_RECOVERY_FAILED"
        | "TYPE_B_EOF_CHECKSUM"
        | "TYPE_C_MID_FILE"
        | "TYPE_D_LENGTH"
        | "TYPE_E_MARKER"
        | "TYPE_F_LOGICAL"
        | "TYPE_G_VERSION_OR_TYPE"
        | "TYPE_H_ROLLBACK";
      error: ReturnType<typeof errFrom>["error"];
    }>;

function backupAndTruncateTail(
  params: Readonly<{
    io: StorageIo;
    journalFd: number;
    worldDir: string;
    tailBytes: Uint8Array;
    lastValidOffset: number;
    ownership: WorldOwnershipLease;
    clock: JournalClock;
  }>,
): Result<string> {
  // Step 1: Verify exclusive ownership (including path/inode consistency) before modifying journal file
  const lockCheck = params.ownership.assertHeld({ verifyPathInode: true });
  if (!lockCheck.ok) {
    return lockCheck;
  }

  // Step 2-4: Persist original truncated tail bytes to forensic backup + fsync + dir fsync
  const safeTs = params.clock.now().replace(/[:.]/g, "-");
  const backupName = `world.journal.tail-${safeTs}-${randomBytes(4).toString("hex")}.bak`;
  const backupPath = path.join(params.worldDir, backupName);

  let backupFd: number | undefined;
  try {
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    backupFd = params.io.open(backupPath, flags, FILE_MODE);
    const writeRes = writeAllBytes(params.io, backupFd, params.tailBytes);
    if (!writeRes.ok) {
      return writeRes;
    }
    params.io.chmod(backupPath, FILE_MODE);
    params.io.fsync(backupFd);
    params.io.close(backupFd);
    backupFd = undefined;
  } catch (error) {
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to preserve truncated tail backup before recovery: ${getSafeErrorCode(error)}`,
    );
  } finally {
    if (backupFd !== undefined) {
      try {
        params.io.close(backupFd);
      } catch {
        // Ignore cleanup close error
      }
    }
  }

  const backupDirSync = syncDirectory(params.io, params.worldDir);
  if (!backupDirSync.ok) {
    return backupDirSync;
  }

  // Step 5-7: ftruncate journal to lastValidOffset + fsync + dir fsync
  try {
    params.io.ftruncate(params.journalFd, params.lastValidOffset);
    params.io.fsync(params.journalFd);
  } catch (error) {
    return errFrom(
      "JOURNAL_ERROR",
      `Failed to truncate/sync journal during tail recovery: ${getSafeErrorCode(error)}`,
    );
  }

  const truncateDirSync = syncDirectory(params.io, params.worldDir);
  if (!truncateDirSync.ok) {
    return truncateDirSync;
  }

  return ok(backupPath);
}

/**
 * Replays an entire world.journal byte buffer, verifying header, binary framing,
 * SHA-256 checksums, domain/transition invariants, and highWaterCommitSeq regression.
 * Implements ADR-0006 corruption rules A~H strictly:
 * - Only unambiguously truncated Type A tail (when highWaterCommitSeq does not show data loss)
 *   is eligible for forensic backup + truncate recovery.
 * - Complete-length EOF checksum mismatch (Type B) is NEVER truncated.
 */
export function replayJournalBytes(
  params: Readonly<{
    io: StorageIo;
    journalFd: number;
    fileBytes: Uint8Array;
    worldDir: string;
    canonicalWorldId: string;
    worldMeta: WorldMetadata | undefined;
    ownership: WorldOwnershipLease;
    clock: JournalClock;
  }>,
): ReplayOutcome {
  const headerRes = decodeFileHeader(params.fileBytes);
  if (!headerRes.ok) {
    const kind =
      headerRes.kind === "UNSUPPORTED_VERSION" ? "TYPE_G_VERSION_OR_TYPE" : "TYPE_E_MARKER";
    return {
      ok: false,
      corrupted: true,
      corruptionKind: kind,
      error: errFrom("JOURNAL_ERROR", headerRes.message).error,
    };
  }

  const index = createEmptyWorldIndex(params.canonicalWorldId);
  const recoveredTailBackups: string[] = [];
  let offset = FILE_HEADER_SIZE;

  while (offset < params.fileBytes.byteLength) {
    const inspected = inspectFrameAtOffset(params.fileBytes, offset);

    if (inspected.status === "TRUNCATED_TAIL") {
      // Type H guard: if metadata highWaterCommitSeq says committed records are missing,
      // do NOT auto-truncate (a corrupted length field or silent rollback may be hiding data loss)
      if (params.worldMeta !== undefined && params.worldMeta.highWaterCommitSeq > index.commitSeq) {
        return {
          ok: false,
          corrupted: true,
          corruptionKind: "TYPE_H_ROLLBACK",
          error: errFrom(
            "JOURNAL_ERROR",
            `Truncated tail at commitSeq ${index.commitSeq} contradicts world.meta.json highWaterCommitSeq=${params.worldMeta.highWaterCommitSeq}; refusing auto-truncate`,
          ).error,
        };
      }

      const tailBytes = params.fileBytes.subarray(offset);
      const recovery = backupAndTruncateTail({
        io: params.io,
        journalFd: params.journalFd,
        worldDir: params.worldDir,
        tailBytes,
        lastValidOffset: offset,
        ownership: params.ownership,
        clock: params.clock,
      });
      if (!recovery.ok) {
        return {
          ok: false,
          corrupted: true,
          corruptionKind: "TYPE_A_RECOVERY_FAILED",
          error: recovery.error,
        };
      }
      recoveredTailBackups.push(recovery.value);
      return {
        ok: true,
        index,
        lastValidOffset: offset,
        recoveredTailBackups,
      };
    }

    if (inspected.status === "CORRUPT_CHECKSUM") {
      return {
        ok: false,
        corrupted: true,
        corruptionKind: inspected.atEof ? "TYPE_B_EOF_CHECKSUM" : "TYPE_C_MID_FILE",
        error: errFrom("JOURNAL_ERROR", inspected.reason).error,
      };
    }

    if (inspected.status === "CORRUPT_LENGTH") {
      return {
        ok: false,
        corrupted: true,
        corruptionKind: "TYPE_D_LENGTH",
        error: errFrom("JOURNAL_ERROR", inspected.reason).error,
      };
    }

    if (inspected.status === "CORRUPT_MARKER") {
      return {
        ok: false,
        corrupted: true,
        corruptionKind: "TYPE_E_MARKER",
        error: errFrom("JOURNAL_ERROR", inspected.reason).error,
      };
    }

    if (inspected.status === "UNSUPPORTED_VERSION_OR_TYPE") {
      return {
        ok: false,
        corrupted: true,
        corruptionKind: "TYPE_G_VERSION_OR_TYPE",
        error: errFrom("JOURNAL_ERROR", inspected.reason).error,
      };
    }

    // Valid binary frame -> decode JSON & verify domain invariants
    const decoded = decodeCommitFrame(inspected.frame);
    if (!decoded.ok) {
      const isUnsupported =
        decoded.error.code === "UNSUPPORTED" ||
        decoded.error.message.includes("Unsupported journalRecord.eventSchemaVersion");
      return {
        ok: false,
        corrupted: true,
        corruptionKind: isUnsupported ? "TYPE_G_VERSION_OR_TYPE" : "TYPE_F_LOGICAL",
        error: errFrom("JOURNAL_ERROR", decoded.error.message).error,
      };
    }

    const applied = applyCommitRecordToIndex(index, decoded.value, true);
    if (!applied.ok) {
      return {
        ok: false,
        corrupted: true,
        corruptionKind: "TYPE_F_LOGICAL",
        error: applied.error,
      };
    }

    offset = inspected.frame.nextOffset;
  }

  // Type H check at clean EOF: metadata highWaterCommitSeq must never exceed replayed commitSeq
  if (params.worldMeta !== undefined && params.worldMeta.highWaterCommitSeq > index.commitSeq) {
    return {
      ok: false,
      corrupted: true,
      corruptionKind: "TYPE_H_ROLLBACK",
      error: errFrom(
        "JOURNAL_ERROR",
        `Journal regression detected: world.meta.json highWaterCommitSeq=${params.worldMeta.highWaterCommitSeq} exceeds replayed commitSeq=${index.commitSeq}`,
      ).error,
    };
  }

  return {
    ok: true,
    index,
    lastValidOffset: offset,
    recoveredTailBackups,
  };
}
