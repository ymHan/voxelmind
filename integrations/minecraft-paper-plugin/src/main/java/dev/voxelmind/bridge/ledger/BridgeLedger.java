package dev.voxelmind.bridge.ledger;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Durable append-only server write ledger ({@code bridge-ledger.log}, {@code 0600}, {@code fsync})
 * implementing ADR-0010 §2 and M3 Stage 06.
 *
 * <p>Guarantees:
 * <ul>
 *   <li>Every record is framed as {@code {"v":1,"seq":N,"sha256":"...","record":{...}}\n} and
 *       persisted via {@link FileChannel#force(boolean)} ({@code fsync}) before returning.
 *   <li>Persists {@code IN_PROGRESS} WAL intent BEFORE any Paper main-thread block mutation.
 *   <li>Persists {@code COMMITTED} ({@code APPLIED} / {@code NOT_APPLIED}), {@code TOMBSTONED}
 *       (non-executed closure), and {@code CRASH_CLOSED_UNKNOWN} (prior-JVM {@code IN_PROGRESS}
 *       closure with zero ownership grant).
 *   <li>Safely truncates an incomplete trailing line caused by mid-append {@code SIGKILL}, while
 *       failing closed ({@code corrupted = true}) on any mid-file corruption, sequence gap, or
 *       server/world identity mismatch.
 * </ul>
 */
public final class BridgeLedger {

    public static final String LEDGER_FILE_NAME = "bridge-ledger.log";
    public static final int SCHEMA_VERSION = 1;

    private static final Gson COMPACT_GSON = new GsonBuilder().disableHtmlEscaping().create();

    public enum RecordKind {
        IN_PROGRESS,
        COMMITTED,
        TOMBSTONED,
        CRASH_CLOSED_UNKNOWN
    }

    public enum OperationState {
        IN_PROGRESS_CURRENT_JVM,
        IN_PROGRESS_PRIOR_CRASH,
        COMMITTED,
        TOMBSTONED,
        CRASH_CLOSED_UNKNOWN
    }

    private final Path ledgerPath;
    private final String serverInstanceId;
    private final String canonicalWorldId;
    private final String worldUid;
    private final Object lock = new Object();

    private final Map<String, OperationLedgerEntry> entriesByOperationId = new HashMap<>();
    private long nextSeq = 1L;
    private long recordCount = 0L;
    private boolean corrupted = false;
    private String corruptionReason = null;
    private boolean truncatedTailRecovered = false;
    private long replayDurationNanos = 0L;
    private int priorCrashInProgressCount = 0;

    private BridgeLedger(
            Path ledgerPath,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid) {
        this.ledgerPath = ledgerPath;
        this.serverInstanceId = serverInstanceId;
        this.canonicalWorldId = canonicalWorldId;
        this.worldUid = worldUid;
    }

    /**
     * Opens and replays {@code bridge-ledger.log} in {@code dataDir}.
     *
     * @param requireExistingWhenCausalSeqPositive if {@code true} and {@code priorCausalSeq > 0}
     *        while the ledger file was deleted/missing on disk, marks ledger corrupted (fail-closed)
     *        if prior writes may have existed.
     */
    public static BridgeLedger open(
            Path dataDir,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            boolean expectExistingLedger) throws IOException {
        Path secureDir = FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path ledgerPath = secureDir.resolve(LEDGER_FILE_NAME);
        BridgeLedger ledger = new BridgeLedger(ledgerPath, serverInstanceId, canonicalWorldId, worldUid);

        if (!Files.exists(ledgerPath, LinkOption.NOFOLLOW_LINKS)) {
            if (expectExistingLedger) {
                ledger.markCorrupted("Expected existing bridge-ledger.log is missing (possible tampering/deletion)");
                return ledger;
            }
            FilesystemSecurity.writeFileAtomic0600(ledgerPath, new byte[0]);
            return ledger;
        }

        if (Files.isSymbolicLink(ledgerPath) || !Files.isRegularFile(ledgerPath, LinkOption.NOFOLLOW_LINKS)) {
            ledger.markCorrupted("bridge-ledger.log is a symlink or non-regular file");
            return ledger;
        }

        ledger.replayFromDisk();
        return ledger;
    }

    private void replayFromDisk() {
        long startNs = System.nanoTime();
        byte[] allBytes;
        try {
            allBytes = Files.readAllBytes(ledgerPath);
        } catch (IOException ex) {
            markCorrupted("Failed reading bridge-ledger.log: " + ex.getMessage());
            this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
            return;
        }

        int offset = 0;
        int lastValidOffset = 0;
        while (offset < allBytes.length) {
            int nl = findNewline(allBytes, offset);
            boolean hasNewline = nl >= 0;
            int lineEnd = hasNewline ? nl : allBytes.length;
            boolean isFinalSegment = !hasNewline || (nl + 1 == allBytes.length);

            byte[] lineBytes = new byte[lineEnd - offset];
            System.arraycopy(allBytes, offset, lineBytes, 0, lineBytes.length);
            int nextOffset = hasNewline ? nl + 1 : allBytes.length;

            if (lineBytes.length == 0) {
                if (isFinalSegment) {
                    lastValidOffset = nextOffset;
                    break;
                }
                markCorrupted("Empty blank line encountered inside bridge-ledger.log at byte " + offset);
                this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
                return;
            }

            try {
                LedgerRecord record = parseAndVerifyFramedLine(lineBytes, nextSeq);
                applyReplayedRecord(record);
                nextSeq++;
                recordCount++;
                lastValidOffset = nextOffset;
            } catch (IllegalArgumentException | JsonParseException ex) {
                if (!hasNewline && isFinalSegment) {
                    // Safe crash recovery ONLY for an unterminated trailing line (SIGKILL mid-append before '\n')
                    try {
                        truncateIncompleteTail(lastValidOffset);
                        this.truncatedTailRecovered = true;
                    } catch (IOException truncEx) {
                        markCorrupted("Failed truncating incomplete tail record: " + truncEx.getMessage());
                    }
                    break;
                }
                markCorrupted("Corrupted or mismatched record at seq=" + nextSeq + ": " + ex.getMessage());
                this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
                return;
            }
            offset = nextOffset;
        }

        // Count any IN_PROGRESS records left over from a prior crashed JVM
        int crashed = 0;
        for (OperationLedgerEntry entry : entriesByOperationId.values()) {
            if (entry.state() == OperationState.IN_PROGRESS_PRIOR_CRASH) {
                crashed++;
            }
        }
        this.priorCrashInProgressCount = crashed;
        this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
    }

    private void truncateIncompleteTail(int validBytes) throws IOException {
        try (FileChannel ch = FileChannel.open(ledgerPath, StandardOpenOption.WRITE)) {
            ch.truncate(validBytes);
            ch.force(true);
        }
    }

    private LedgerRecord parseAndVerifyFramedLine(byte[] lineBytes, long expectedSeq) {
        String text = new String(lineBytes, StandardCharsets.UTF_8);
        JsonElement rootEl = JsonParser.parseString(text);
        if (rootEl == null || !rootEl.isJsonObject()) {
            throw new IllegalArgumentException("Frame is not a JSON object");
        }
        JsonObject env = rootEl.getAsJsonObject();
        if (!env.has("v") || env.get("v").getAsInt() != SCHEMA_VERSION) {
            throw new IllegalArgumentException("Unsupported ledger envelope version");
        }
        long seq = env.get("seq").getAsLong();
        if (seq != expectedSeq) {
            throw new IllegalArgumentException("Sequence mismatch: expected " + expectedSeq + ", got " + seq);
        }
        String recordedSha = env.get("sha256").getAsString();
        JsonObject recObj = env.getAsJsonObject("record");
        if (recObj == null) {
            throw new IllegalArgumentException("Missing record object");
        }
        String recomputedSha = FilesystemSecurity.sha256Hex(COMPACT_GSON.toJson(recObj));
        if (!FilesystemSecurity.constantTimeEquals(recomputedSha, recordedSha)) {
            throw new IllegalArgumentException("SHA-256 checksum mismatch");
        }

        LedgerRecord rec = LedgerRecord.fromJson(recObj);
        if (!Objects.equals(serverInstanceId, rec.serverInstanceId())
                || !Objects.equals(canonicalWorldId, rec.canonicalWorldId())
                || !Objects.equals(worldUid, rec.worldUid())) {
            throw new IllegalArgumentException("Ledger record server/world identity mismatch");
        }
        return rec;
    }

    private void applyReplayedRecord(LedgerRecord rec) {
        OperationLedgerEntry existing = entriesByOperationId.get(rec.operationId());
        switch (rec.kind()) {
            case IN_PROGRESS -> {
                if (existing != null) {
                    throw new IllegalArgumentException("Duplicate IN_PROGRESS for operationId " + rec.operationId());
                }
                entriesByOperationId.put(
                        rec.operationId(),
                        new OperationLedgerEntry(OperationState.IN_PROGRESS_PRIOR_CRASH, rec, null));
            }
            case COMMITTED -> {
                LedgerRecord intent = existing != null ? existing.intentRecord() : null;
                entriesByOperationId.put(
                        rec.operationId(),
                        new OperationLedgerEntry(OperationState.COMMITTED, intent, rec));
            }
            case TOMBSTONED -> {
                entriesByOperationId.put(
                        rec.operationId(),
                        new OperationLedgerEntry(OperationState.TOMBSTONED, null, rec));
            }
            case CRASH_CLOSED_UNKNOWN -> {
                LedgerRecord intent = existing != null ? existing.intentRecord() : null;
                entriesByOperationId.put(
                        rec.operationId(),
                        new OperationLedgerEntry(OperationState.CRASH_CLOSED_UNKNOWN, intent, rec));
            }
        }
    }

    public boolean isCorrupted() {
        synchronized (lock) {
            return corrupted;
        }
    }

    public String getCorruptionReason() {
        synchronized (lock) {
            return corruptionReason;
        }
    }

    public boolean wasTruncatedTailRecovered() {
        synchronized (lock) {
            return truncatedTailRecovered;
        }
    }

    public long getReplayDurationNanos() {
        synchronized (lock) {
            return replayDurationNanos;
        }
    }

    public int getPriorCrashInProgressCount() {
        synchronized (lock) {
            return priorCrashInProgressCount;
        }
    }

    public long getRecordCount() {
        synchronized (lock) {
            return recordCount;
        }
    }

    public int getIndexedOperationCount() {
        synchronized (lock) {
            return entriesByOperationId.size();
        }
    }

    public long getFileSizeBytes() {
        try {
            return Files.exists(ledgerPath) ? Files.size(ledgerPath) : 0L;
        } catch (IOException ex) {
            return -1L;
        }
    }

    public OperationLedgerEntry getEntry(String operationId) {
        synchronized (lock) {
            return entriesByOperationId.get(operationId);
        }
    }

    public Map<String, OperationLedgerEntry> snapshotEntries() {
        synchronized (lock) {
            return Collections.unmodifiableMap(new HashMap<>(entriesByOperationId));
        }
    }

    /**
     * Durably appends an {@code IN_PROGRESS} write intent WAL record BEFORE any Paper main-thread
     * mutation begins. Rejects duplicate/conflicting {@code operationId}s cleanly.
     */
    public AppendIntentOutcome appendInProgressIntent(LedgerRecord intentRecord) throws IOException {
        Objects.requireNonNull(intentRecord, "intentRecord must not be null");
        if (intentRecord.kind() != RecordKind.IN_PROGRESS) {
            throw new IllegalArgumentException("Expected IN_PROGRESS record");
        }
        synchronized (lock) {
            ensureHealthyLocked();
            OperationLedgerEntry existing = entriesByOperationId.get(intentRecord.operationId());
            if (existing != null) {
                return classifyExistingForIntent(existing, intentRecord.payloadDigest());
            }
            appendFrameLocked(intentRecord);
            OperationLedgerEntry entry = new OperationLedgerEntry(
                    OperationState.IN_PROGRESS_CURRENT_JVM, intentRecord, null);
            entriesByOperationId.put(intentRecord.operationId(), entry);
            return new AppendIntentOutcome(AppendIntentStatus.CREATED, entry);
        }
    }

    /**
     * Durably appends a {@code COMMITTED} ({@code APPLIED} or {@code NOT_APPLIED}) result record.
     */
    public OperationLedgerEntry appendCommittedResult(LedgerRecord resultRecord) throws IOException {
        Objects.requireNonNull(resultRecord, "resultRecord must not be null");
        if (resultRecord.kind() != RecordKind.COMMITTED) {
            throw new IllegalArgumentException("Expected COMMITTED record");
        }
        synchronized (lock) {
            ensureHealthyLocked();
            OperationLedgerEntry existing = entriesByOperationId.get(resultRecord.operationId());
            LedgerRecord intent = existing != null ? existing.intentRecord() : null;
            appendFrameLocked(resultRecord);
            OperationLedgerEntry updated = new OperationLedgerEntry(
                    OperationState.COMMITTED, intent, resultRecord);
            entriesByOperationId.put(resultRecord.operationId(), updated);
            return updated;
        }
    }

    /**
     * Durably appends a {@code TOMBSTONED} ({@code NOT_APPLIED}) closure record for a proven
     * unexecuted {@code operationId}. Refuses to overwrite any existing started/committed entry.
     */
    public OperationLedgerEntry appendTombstone(LedgerRecord tombstoneRecord) throws IOException {
        Objects.requireNonNull(tombstoneRecord, "tombstoneRecord must not be null");
        if (tombstoneRecord.kind() != RecordKind.TOMBSTONED) {
            throw new IllegalArgumentException("Expected TOMBSTONED record");
        }
        synchronized (lock) {
            ensureHealthyLocked();
            OperationLedgerEntry existing = entriesByOperationId.get(tombstoneRecord.operationId());
            if (existing != null) {
                if (existing.state() == OperationState.TOMBSTONED) {
                    return existing;
                }
                throw new IllegalStateException(
                        "Refusing to tombstone operationId '" + tombstoneRecord.operationId()
                                + "' that already has ledger state " + existing.state());
            }
            appendFrameLocked(tombstoneRecord);
            OperationLedgerEntry created = new OperationLedgerEntry(
                    OperationState.TOMBSTONED, null, tombstoneRecord);
            entriesByOperationId.put(tombstoneRecord.operationId(), created);
            return created;
        }
    }

    /**
     * Durably closes a prior-JVM {@code IN_PROGRESS_PRIOR_CRASH} WAL entry as
     * {@code CRASH_CLOSED_UNKNOWN} ({@code processing=CLOSED, outcome=UNKNOWN, ownership=null}).
     */
    public OperationLedgerEntry appendCrashClosedUnknown(LedgerRecord crashClosedRecord) throws IOException {
        Objects.requireNonNull(crashClosedRecord, "crashClosedRecord must not be null");
        if (crashClosedRecord.kind() != RecordKind.CRASH_CLOSED_UNKNOWN) {
            throw new IllegalArgumentException("Expected CRASH_CLOSED_UNKNOWN record");
        }
        synchronized (lock) {
            ensureHealthyLocked();
            OperationLedgerEntry existing = entriesByOperationId.get(crashClosedRecord.operationId());
            if (existing == null || existing.state() != OperationState.IN_PROGRESS_PRIOR_CRASH) {
                throw new IllegalStateException(
                        "Cannot crash-close operationId '" + crashClosedRecord.operationId()
                                + "' in state " + (existing == null ? "ABSENT" : existing.state()));
            }
            appendFrameLocked(crashClosedRecord);
            OperationLedgerEntry updated = new OperationLedgerEntry(
                    OperationState.CRASH_CLOSED_UNKNOWN, existing.intentRecord(), crashClosedRecord);
            entriesByOperationId.put(crashClosedRecord.operationId(), updated);
            return updated;
        }
    }

    private AppendIntentOutcome classifyExistingForIntent(
            OperationLedgerEntry existing, String requestedPayloadDigest) {
        String storedDigest = existing.payloadDigest();
        if (existing.state() == OperationState.TOMBSTONED) {
            return new AppendIntentOutcome(AppendIntentStatus.ALREADY_TOMBSTONED, existing);
        }
        if (storedDigest != null && !FilesystemSecurity.constantTimeEquals(storedDigest, requestedPayloadDigest)) {
            return new AppendIntentOutcome(AppendIntentStatus.PAYLOAD_CONFLICT, existing);
        }
        return switch (existing.state()) {
            case COMMITTED -> new AppendIntentOutcome(AppendIntentStatus.ALREADY_COMMITTED_SAME_PAYLOAD, existing);
            case CRASH_CLOSED_UNKNOWN -> new AppendIntentOutcome(AppendIntentStatus.ALREADY_CRASH_CLOSED, existing);
            case IN_PROGRESS_CURRENT_JVM, IN_PROGRESS_PRIOR_CRASH ->
                    new AppendIntentOutcome(AppendIntentStatus.ALREADY_IN_PROGRESS, existing);
            case TOMBSTONED -> new AppendIntentOutcome(AppendIntentStatus.ALREADY_TOMBSTONED, existing);
        };
    }

    private void appendFrameLocked(LedgerRecord rec) throws IOException {
        JsonObject recJson = rec.toJson();
        String canonicalRec = COMPACT_GSON.toJson(recJson);
        String sha256 = FilesystemSecurity.sha256Hex(canonicalRec);

        JsonObject env = new JsonObject();
        env.addProperty("v", SCHEMA_VERSION);
        env.addProperty("seq", nextSeq);
        env.addProperty("sha256", sha256);
        env.add("record", recJson);
        byte[] line = (COMPACT_GSON.toJson(env) + "\n").getBytes(StandardCharsets.UTF_8);

        try (FileChannel ch = FileChannel.open(
                ledgerPath,
                StandardOpenOption.CREATE,
                StandardOpenOption.WRITE,
                StandardOpenOption.APPEND)) {
            ByteBuffer buf = ByteBuffer.wrap(line);
            while (buf.hasRemaining()) {
                ch.write(buf);
            }
            ch.force(true);
        }
        nextSeq++;
        recordCount++;
    }

    private void ensureHealthyLocked() throws IOException {
        if (corrupted) {
            throw new IOException("BridgeLedger is corrupted and read-only: " + corruptionReason);
        }
    }

    private void markCorrupted(String reason) {
        this.corrupted = true;
        this.corruptionReason = reason;
    }

    private static int findNewline(byte[] bytes, int from) {
        for (int i = from; i < bytes.length; i++) {
            if (bytes[i] == '\n') {
                return i;
            }
        }
        return -1;
    }

    public static String nowUtcMillis() {
        return Instant.now().truncatedTo(ChronoUnit.MILLIS).toString();
    }

    public enum AppendIntentStatus {
        CREATED,
        ALREADY_COMMITTED_SAME_PAYLOAD,
        ALREADY_IN_PROGRESS,
        ALREADY_TOMBSTONED,
        ALREADY_CRASH_CLOSED,
        PAYLOAD_CONFLICT
    }

    public record AppendIntentOutcome(AppendIntentStatus status, OperationLedgerEntry entry) {}

    public record OperationLedgerEntry(
            OperationState state,
            LedgerRecord intentRecord,
            LedgerRecord finalRecord) {

        public String payloadDigest() {
            if (intentRecord != null && intentRecord.payloadDigest() != null) {
                return intentRecord.payloadDigest();
            }
            return finalRecord != null ? finalRecord.payloadDigest() : null;
        }
    }

    public record LedgerRecord(
            int schemaVersion,
            RecordKind kind,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String dimensionKey,
            long sessionEpoch,
            String taskId,
            String executionId,
            String operationId,
            String planKind,
            String authorizedPlanId,
            String sourceTaskId,
            String sourceOperationId,
            Integer x,
            Integer y,
            Integer z,
            String before,
            String after,
            String payloadDigest,
            String outcome,
            String errorCode,
            String errorMessage,
            String observedBefore,
            String observedAfter,
            Long causalSeq,
            String closedAt,
            String closureEvidence,
            String ownershipEvidence,
            Long worldTick,
            Long fencedMinSessionEpoch,
            String recordedAt) {

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("schemaVersion", schemaVersion);
            o.addProperty("kind", kind.name());
            o.addProperty("serverInstanceId", serverInstanceId);
            o.addProperty("canonicalWorldId", canonicalWorldId);
            o.addProperty("worldUid", worldUid);
            if (dimensionKey != null) o.addProperty("dimensionKey", dimensionKey);
            o.addProperty("sessionEpoch", sessionEpoch);
            if (taskId != null) o.addProperty("taskId", taskId);
            if (executionId != null) o.addProperty("executionId", executionId);
            o.addProperty("operationId", operationId);
            if (planKind != null) o.addProperty("planKind", planKind);
            if (authorizedPlanId != null) o.addProperty("authorizedPlanId", authorizedPlanId);
            if (sourceTaskId != null) o.addProperty("sourceTaskId", sourceTaskId);
            if (sourceOperationId != null) o.addProperty("sourceOperationId", sourceOperationId);
            if (x != null) o.addProperty("x", x);
            if (y != null) o.addProperty("y", y);
            if (z != null) o.addProperty("z", z);
            if (before != null) o.addProperty("before", before);
            if (after != null) o.addProperty("after", after);
            if (payloadDigest != null) o.addProperty("payloadDigest", payloadDigest);
            if (outcome != null) o.addProperty("outcome", outcome);
            if (errorCode != null) o.addProperty("errorCode", errorCode);
            if (errorMessage != null) o.addProperty("errorMessage", errorMessage);
            if (observedBefore != null) o.addProperty("observedBefore", observedBefore);
            if (observedAfter != null) o.addProperty("observedAfter", observedAfter);
            if (causalSeq != null) o.addProperty("causalSeq", causalSeq);
            if (closedAt != null) o.addProperty("closedAt", closedAt);
            if (closureEvidence != null) o.addProperty("closureEvidence", closureEvidence);
            if (ownershipEvidence != null) o.addProperty("ownershipEvidence", ownershipEvidence);
            if (worldTick != null) o.addProperty("worldTick", worldTick);
            if (fencedMinSessionEpoch != null) o.addProperty("fencedMinSessionEpoch", fencedMinSessionEpoch);
            o.addProperty("recordedAt", recordedAt);
            return o;
        }

        public static LedgerRecord fromJson(JsonObject o) {
            return new LedgerRecord(
                    o.get("schemaVersion").getAsInt(),
                    RecordKind.valueOf(o.get("kind").getAsString()),
                    o.get("serverInstanceId").getAsString(),
                    o.get("canonicalWorldId").getAsString(),
                    o.get("worldUid").getAsString(),
                    optStr(o, "dimensionKey"),
                    o.get("sessionEpoch").getAsLong(),
                    optStr(o, "taskId"),
                    optStr(o, "executionId"),
                    o.get("operationId").getAsString(),
                    optStr(o, "planKind"),
                    optStr(o, "authorizedPlanId"),
                    optStr(o, "sourceTaskId"),
                    optStr(o, "sourceOperationId"),
                    optInt(o, "x"),
                    optInt(o, "y"),
                    optInt(o, "z"),
                    optStr(o, "before"),
                    optStr(o, "after"),
                    optStr(o, "payloadDigest"),
                    optStr(o, "outcome"),
                    optStr(o, "errorCode"),
                    optStr(o, "errorMessage"),
                    optStr(o, "observedBefore"),
                    optStr(o, "observedAfter"),
                    optLong(o, "causalSeq"),
                    optStr(o, "closedAt"),
                    optStr(o, "closureEvidence"),
                    optStr(o, "ownershipEvidence"),
                    optLong(o, "worldTick"),
                    optLong(o, "fencedMinSessionEpoch"),
                    o.get("recordedAt").getAsString());
        }

        private static String optStr(JsonObject o, String key) {
            return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsString() : null;
        }

        private static Integer optInt(JsonObject o, String key) {
            return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsInt() : null;
        }

        private static Long optLong(JsonObject o, String key) {
            return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsLong() : null;
        }
    }
}
