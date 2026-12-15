import fs from "node:fs";
import { errFrom, type Result } from "@voxelmind/shared";
import { detectLinuxFilesystemType, getSafeErrorCode } from "./paths.js";
import { type FilesystemTypeInfo, type StatLike, type StorageIo } from "./types.js";

/**
 * Production Node.js 24 synchronous POSIX I/O implementation backed by node:fs.
 * Always performs real fsync/fdatasync calls; exposes no skip-fsync option.
 */
export function createNodeStorageIo(): StorageIo {
  return {
    open(filePath: string, flags: number, mode?: number): number {
      return fs.openSync(filePath, flags, mode);
    },
    close(fd: number): void {
      fs.closeSync(fd);
    },
    read(
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ): number {
      return fs.readSync(fd, buffer, offset, length, position);
    },
    write(
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position?: number | null,
    ): number {
      if (position === undefined) {
        return fs.writeSync(fd, buffer, offset, length);
      }
      return fs.writeSync(fd, buffer, offset, length, position);
    },
    fstat(fd: number): StatLike {
      return fs.fstatSync(fd);
    },
    lstat(targetPath: string): StatLike {
      return fs.lstatSync(targetPath);
    },
    mkdir(dirPath: string, mode: number): void {
      fs.mkdirSync(dirPath, { mode });
    },
    chmod(targetPath: string, mode: number): void {
      fs.chmodSync(targetPath, mode);
    },
    ftruncate(fd: number, len: number): void {
      fs.ftruncateSync(fd, len);
    },
    fsync(fd: number): void {
      fs.fsyncSync(fd);
    },
    fdatasync(fd: number): void {
      fs.fdatasyncSync(fd);
    },
    rename(oldPath: string, newPath: string): void {
      fs.renameSync(oldPath, newPath);
    },
    unlink(targetPath: string): void {
      fs.unlinkSync(targetPath);
    },
    realpath(targetPath: string): string {
      return fs.realpathSync(targetPath);
    },
    detectFilesystemType(targetPath: string): Result<FilesystemTypeInfo> {
      return detectLinuxFilesystemType(targetPath);
    },
  };
}

export type AppendWriteOutcome =
  | Readonly<{ ok: true; bytesWritten: number }>
  | Readonly<{
      ok: false;
      uncertain: boolean;
      error: ReturnType<typeof errFrom>["error"];
    }>;

/**
 * Appends a complete encoded frame to an open journal FD and calls fsync.
 * Explicitly separates:
 * - Pre-write failure (0 bytes written, uncertain=false)
 * - Short/mid-write or fsync failure (uncertain=true -> caller MUST enter STORE_UNCERTAIN)
 */
export function appendFrameDurably(
  io: StorageIo,
  fd: number,
  frameBytes: Uint8Array,
  position: number,
): AppendWriteOutcome {
  let offset = 0;
  let zeroProgressCount = 0;

  while (offset < frameBytes.byteLength) {
    let written: number;
    try {
      written = io.write(fd, frameBytes, offset, frameBytes.byteLength - offset, position + offset);
    } catch (error) {
      const code = getSafeErrorCode(error);
      const uncertain = offset > 0 || code === "ENOSPC" || code === "EIO";
      return {
        ok: false,
        uncertain,
        error: errFrom(
          "JOURNAL_ERROR",
          `Journal record write failed at byte ${offset}/${frameBytes.byteLength}: ${code}`,
        ).error,
      };
    }

    if (!Number.isSafeInteger(written) || written < 0) {
      return {
        ok: false,
        uncertain: true,
        error: errFrom(
          "JOURNAL_ERROR",
          `Journal write returned invalid byte count at offset ${offset}`,
        ).error,
      };
    }

    if (written === 0) {
      zeroProgressCount += 1;
      if (zeroProgressCount >= 3) {
        return {
          ok: false,
          uncertain: offset > 0,
          error: errFrom("JOURNAL_ERROR", `Journal write stalled with 0 bytes at offset ${offset}`)
            .error,
        };
      }
      continue;
    }

    zeroProgressCount = 0;
    offset += written;
  }

  try {
    io.fsync(fd);
  } catch (error) {
    return {
      ok: false,
      uncertain: true,
      error: errFrom(
        "JOURNAL_ERROR",
        `Journal fsync failed after writing ${offset} bytes (commit outcome uncertain): ${getSafeErrorCode(error)}`,
      ).error,
    };
  }

  return { ok: true, bytesWritten: offset };
}
