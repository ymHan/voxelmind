import { type DomainError, type Result, type WorldOwnershipLease } from "@voxelmind/shared";

export type { WorldOwnershipLease };

export const STORE_FORMAT_VERSION = 1 as const;
export const JOURNAL_FORMAT_VERSION = 1 as const;
export const JOURNAL_RECORD_VERSION = 1 as const;
export const MAX_RECORD_BYTES = 4 * 1024 * 1024; // 4 MiB

export const JOURNAL_HEALTH_STATUSES = [
  "CLOSED",
  "READY",
  "STORE_UNCERTAIN",
  "READ_ONLY_CORRUPTED",
] as const;

export type JournalHealthStatus = (typeof JOURNAL_HEALTH_STATUSES)[number];

export type JournalHealth = Readonly<{
  status: JournalHealthStatus;
  canonicalWorldId: string;
  worldKey: string;
  commitSeq: number;
  lastValidOffset: number;
  recoveredTailBackups: readonly string[];
  lastError?: DomainError;
}>;

export interface JournalClock {
  now(): string;
  nowMs(): number;
}

export function createSystemClock(): JournalClock {
  return {
    now(): string {
      return new Date().toISOString();
    },
    nowMs(): number {
      return Date.now();
    },
  };
}

export type StatLike = Readonly<{
  size: number;
  mode: number;
  uid?: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}>;

export type FilesystemTypeInfo = Readonly<{
  fsType: string;
  mountPoint: string;
}>;

/**
 * Low-level synchronous POSIX I/O interface used by FileJournal so tests can inject
 * deterministic short writes, EIO, ENOSPC, fsync, dir-fsync, and truncate faults
 * without exposing any production skip-fsync flag.
 */
export interface StorageIo {
  open(filePath: string, flags: number, mode?: number): number;
  close(fd: number): void;
  read(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
  write(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position?: number | null,
  ): number;
  fstat(fd: number): StatLike;
  lstat(targetPath: string): StatLike;
  mkdir(dirPath: string, mode: number): void;
  chmod(targetPath: string, mode: number): void;
  ftruncate(fd: number, len: number): void;
  fsync(fd: number): void;
  fdatasync(fd: number): void;
  rename(oldPath: string, newPath: string): void;
  unlink(targetPath: string): void;
  realpath(targetPath: string): string;
  detectFilesystemType(targetPath: string): Result<FilesystemTypeInfo>;
}

export type StorePaths = Readonly<{
  dataDir: string;
  storeMetaPath: string;
  worldsDir: string;
  worldDir: string;
  worldMetaPath: string;
  journalPath: string;
  worldKey: string;
}>;

export type StoreMetadata = Readonly<{
  storeFormatVersion: typeof STORE_FORMAT_VERSION;
  createdAt: string;
}>;

export type WorldMetadata = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  journalFormatVersion: typeof JOURNAL_FORMAT_VERSION;
  highWaterCommitSeq: number;
  createdAt: string;
  updatedAt: string;
}>;
