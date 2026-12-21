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
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Durable append-only block ownership ledger ({@code ownership-ledger.log}, {@code 0600},
 * {@code fsync}) implementing ADR-0010 §4 and M3 Stage 06.
 *
 * <p>Strictly distinguishes "same block value currently present" from "valid unbroken ownership
 * proven for the exact source task &amp; operation":
 * <ul>
 *   <li>Grants ownership ONLY on confirmed {@code BUILD APPLIED} operations.
 *   <li>Durably invalidates ownership on recovery consumption ({@code RECOVERED_CONSUMED}),
 *       exclusive-editing taint ({@code EXCLUSIVE_CONTINUITY_BROKEN}), startup crash/tamper
 *       discontinuity, external block mismatch ({@code EXTERNAL_MUTATION_DETECTED}), or coordinate
 *       superseding.
 *   <li>Provides {@code O(1)} lookup by {@code sourceOperationId} and by {@link CoordKey}.
 * </ul>
 */
public final class OwnershipLedger {

    public static final String OWNERSHIP_LEDGER_FILE = "ownership-ledger.log";
    public static final int SCHEMA_VERSION = 1;

    private static final Gson COMPACT_GSON = new GsonBuilder().disableHtmlEscaping().create();

    public enum RecordKind {
        GRANTED,
        INVALIDATED,
        INVALIDATE_ALL
    }

    public record CoordKey(int x, int y, int z) {}

    private final Path ledgerPath;
    private final String serverInstanceId;
    private final String canonicalWorldId;
    private final String worldUid;
    private final Object lock = new Object();

    private final Map<String, OwnershipEntry> bySourceOperationId = new HashMap<>();
    private final Map<CoordKey, OwnershipEntry> activeByCoord = new HashMap<>();
    private long nextSeq = 1L;
    private long nextGenerationSeq = 1L;
    private long recordCount = 0L;
    private boolean corrupted = false;
    private String corruptionReason = null;
    private boolean truncatedTailRecovered = false;
    private long replayDurationNanos = 0L;

    private OwnershipLedger(
            Path ledgerPath,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid) {
        this.ledgerPath = ledgerPath;
        this.serverInstanceId = serverInstanceId;
        this.canonicalWorldId = canonicalWorldId;
        this.worldUid = worldUid;
    }

    public static OwnershipLedger open(
            Path dataDir,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid) throws IOException {
        Path secureDir = FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path path = secureDir.resolve(OWNERSHIP_LEDGER_FILE);
        OwnershipLedger ledger = new OwnershipLedger(path, serverInstanceId, canonicalWorldId, worldUid);

        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
            FilesystemSecurity.writeFileAtomic0600(path, new byte[0]);
            return ledger;
        }
        if (Files.isSymbolicLink(path) || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
            ledger.markCorrupted("ownership-ledger.log is a symlink or non-regular file");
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
            markCorrupted("Failed reading ownership-ledger.log: " + ex.getMessage());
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
                markCorrupted("Empty blank line inside ownership-ledger.log at byte " + offset);
                this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
                return;
            }

            try {
                OwnershipRecord rec = parseAndVerifyFramedLine(lineBytes, nextSeq);
                applyRecordLocked(rec);
                nextSeq++;
                recordCount++;
                lastValidOffset = nextOffset;
            } catch (IllegalArgumentException | JsonParseException ex) {
                if (!hasNewline && isFinalSegment) {
                    try {
                        truncateIncompleteTail(lastValidOffset);
                        this.truncatedTailRecovered = true;
                    } catch (IOException truncEx) {
                        markCorrupted("Failed truncating incomplete ownership tail: " + truncEx.getMessage());
                    }
                    break;
                }
                markCorrupted("Corrupted or mismatched ownership record at seq=" + nextSeq + ": " + ex.getMessage());
                this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
                return;
            }
            offset = nextOffset;
        }
        this.replayDurationNanos = Math.max(0L, System.nanoTime() - startNs);
    }

    private void truncateIncompleteTail(int validBytes) throws IOException {
        try (FileChannel ch = FileChannel.open(ledgerPath, StandardOpenOption.WRITE)) {
            ch.truncate(validBytes);
            ch.force(true);
        }
    }

    private OwnershipRecord parseAndVerifyFramedLine(byte[] lineBytes, long expectedSeq) {
        String text = new String(lineBytes, StandardCharsets.UTF_8);
        JsonElement rootEl = JsonParser.parseString(text);
        if (rootEl == null || !rootEl.isJsonObject()) {
            throw new IllegalArgumentException("Ownership frame is not a JSON object");
        }
        JsonObject env = rootEl.getAsJsonObject();
        if (!env.has("v") || env.get("v").getAsInt() != SCHEMA_VERSION) {
            throw new IllegalArgumentException("Unsupported ownership ledger version");
        }
        long seq = env.get("seq").getAsLong();
        if (seq != expectedSeq) {
            throw new IllegalArgumentException("Ownership sequence mismatch: expected " + expectedSeq + ", got " + seq);
        }
        String recordedSha = env.get("sha256").getAsString();
        JsonObject recObj = env.getAsJsonObject("record");
        if (recObj == null) {
            throw new IllegalArgumentException("Missing record object");
        }
        String recomputed = FilesystemSecurity.sha256Hex(COMPACT_GSON.toJson(recObj));
        if (!FilesystemSecurity.constantTimeEquals(recomputed, recordedSha)) {
            throw new IllegalArgumentException("Ownership SHA-256 checksum mismatch");
        }
        OwnershipRecord rec = OwnershipRecord.fromJson(recObj);
        if (!Objects.equals(serverInstanceId, rec.serverInstanceId())
                || !Objects.equals(canonicalWorldId, rec.canonicalWorldId())
                || !Objects.equals(worldUid, rec.worldUid())) {
            throw new IllegalArgumentException("Ownership record server/world identity mismatch");
        }
        return rec;
    }

    private void applyRecordLocked(OwnershipRecord rec) {
        switch (rec.kind()) {
            case GRANTED -> {
                CoordKey key = new CoordKey(rec.x(), rec.y(), rec.z());
                OwnershipEntry prevAtCoord = activeByCoord.get(key);
                if (prevAtCoord != null && prevAtCoord.valid()) {
                    OwnershipEntry superseded = prevAtCoord.invalidate("COORDINATE_SUPERSEDED", rec.recordedAt());
                    bySourceOperationId.put(superseded.sourceOperationId(), superseded);
                }
                OwnershipEntry entry = new OwnershipEntry(
                        rec.serverInstanceId(),
                        rec.canonicalWorldId(),
                        rec.worldUid(),
                        rec.sourceTaskId(),
                        rec.sourceExecutionId(),
                        rec.sourceOperationId(),
                        rec.x(),
                        rec.y(),
                        rec.z(),
                        rec.originalBefore(),
                        rec.appliedAfter(),
                        rec.causalSeq(),
                        rec.generationSeq(),
                        rec.ownershipEvidence(),
                        true,
                        null,
                        rec.recordedAt(),
                        null);
                bySourceOperationId.put(rec.sourceOperationId(), entry);
                activeByCoord.put(key, entry);
                if (rec.generationSeq() >= nextGenerationSeq) {
                    nextGenerationSeq = rec.generationSeq() + 1L;
                }
            }
            case INVALIDATED -> {
                OwnershipEntry cur = bySourceOperationId.get(rec.sourceOperationId());
                if (cur != null && cur.valid()) {
                    OwnershipEntry inv = cur.invalidate(rec.invalidationReason(), rec.recordedAt());
                    bySourceOperationId.put(inv.sourceOperationId(), inv);
                    CoordKey key = new CoordKey(inv.x(), inv.y(), inv.z());
                    OwnershipEntry active = activeByCoord.get(key);
                    if (active != null && active.sourceOperationId().equals(inv.sourceOperationId())) {
                        activeByCoord.remove(key);
                    }
                }
            }
            case INVALIDATE_ALL -> {
                List<OwnershipEntry> toInvalidate = new ArrayList<>(activeByCoord.values());
                for (OwnershipEntry cur : toInvalidate) {
                    if (cur.valid()) {
                        OwnershipEntry inv = cur.invalidate(rec.invalidationReason(), rec.recordedAt());
                        bySourceOperationId.put(inv.sourceOperationId(), inv);
                    }
                }
                activeByCoord.clear();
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

    public long getRecordCount() {
        synchronized (lock) {
            return recordCount;
        }
    }

    public int getActiveValidCount() {
        synchronized (lock) {
            return activeByCoord.size();
        }
    }

    public long getFileSizeBytes() {
        try {
            return Files.exists(ledgerPath) ? Files.size(ledgerPath) : 0L;
        } catch (IOException ex) {
            return -1L;
        }
    }

    public OwnershipEntry getBySourceOperationId(String sourceOperationId) {
        synchronized (lock) {
            return bySourceOperationId.get(sourceOperationId);
        }
    }

    public OwnershipEntry getActiveByCoordinate(int x, int y, int z) {
        synchronized (lock) {
            return activeByCoord.get(new CoordKey(x, y, z));
        }
    }

    /**
     * Allocates the next monotonic ownership {@code generationSeq} in memory (zero disk I/O).
     */
    public long allocateNextGenerationSeq() {
        synchronized (lock) {
            return nextGenerationSeq++;
        }
    }

    /**
     * Durably grants ownership for a confirmed {@code BUILD APPLIED} block placement.
     */
    public OwnershipEntry grantOwnership(
            String sourceTaskId,
            String sourceExecutionId,
            String sourceOperationId,
            int x,
            int y,
            int z,
            String originalBefore,
            String appliedAfter,
            long causalSeq,
            long generationSeq,
            String ownershipEvidence) throws IOException {
        synchronized (lock) {
            ensureHealthyLocked();
            if (bySourceOperationId.containsKey(sourceOperationId)) {
                return bySourceOperationId.get(sourceOperationId);
            }
            OwnershipRecord rec = new OwnershipRecord(
                    SCHEMA_VERSION,
                    RecordKind.GRANTED,
                    serverInstanceId,
                    canonicalWorldId,
                    worldUid,
                    sourceTaskId,
                    sourceExecutionId,
                    sourceOperationId,
                    x,
                    y,
                    z,
                    originalBefore,
                    appliedAfter,
                    causalSeq,
                    generationSeq,
                    ownershipEvidence,
                    null,
                    nowUtcMillis());
            appendFrameLocked(rec);
            applyRecordLocked(rec);
            return bySourceOperationId.get(sourceOperationId);
        }
    }

    /**
     * Immediately marks an ownership entry consumed in memory on the primary server thread (zero
     * disk I/O) so no concurrent recovery can double-consume it, followed by
     * {@link #persistInvalidation(String, String)} off the primary thread.
     */
    public void reserveConsumedInMemory(String sourceOperationId, String reason) {
        synchronized (lock) {
            OwnershipEntry cur = bySourceOperationId.get(sourceOperationId);
            if (cur != null && cur.valid()) {
                OwnershipEntry inv = cur.invalidate(reason, nowUtcMillis());
                bySourceOperationId.put(sourceOperationId, inv);
                CoordKey key = new CoordKey(inv.x(), inv.y(), inv.z());
                OwnershipEntry active = activeByCoord.get(key);
                if (active != null && active.sourceOperationId().equals(sourceOperationId)) {
                    activeByCoord.remove(key);
                }
            }
        }
    }

    /**
     * Durably invalidates a single {@code sourceOperationId} ownership entry ({@code fsync}).
     */
    public void persistInvalidation(String sourceOperationId, String reason) throws IOException {
        synchronized (lock) {
            ensureHealthyLocked();
            OwnershipRecord rec = new OwnershipRecord(
                    SCHEMA_VERSION,
                    RecordKind.INVALIDATED,
                    serverInstanceId,
                    canonicalWorldId,
                    worldUid,
                    null,
                    null,
                    sourceOperationId,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    reason,
                    nowUtcMillis());
            appendFrameLocked(rec);
            applyRecordLocked(rec);
        }
    }

    /**
     * Durably invalidates ALL currently valid ownership entries (e.g., on exclusive-editing break,
     * startup {@code SIGKILL} discontinuity, offline tamper, or unauthorized plugin).
     */
    public int invalidateAllValid(String reason) throws IOException {
        synchronized (lock) {
            if (corrupted) {
                activeByCoord.clear();
                return 0;
            }
            int count = activeByCoord.size();
            if (count == 0) {
                return 0;
            }
            OwnershipRecord rec = new OwnershipRecord(
                    SCHEMA_VERSION,
                    RecordKind.INVALIDATE_ALL,
                    serverInstanceId,
                    canonicalWorldId,
                    worldUid,
                    null,
                    null,
                    "*",
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    reason,
                    nowUtcMillis());
            appendFrameLocked(rec);
            applyRecordLocked(rec);
            return count;
        }
    }

    /**
     * Verifies ownership against the in-memory durable index and HMAC signer (zero disk I/O).
     */
    public OwnershipCheckResult verifyOwnershipRecord(
            EvidenceSigner signer,
            String requestedCanonicalWorldId,
            String sourceTaskId,
            String sourceOperationId,
            int x,
            int y,
            int z,
            String expectedAppliedBlock,
            String providedEvidence) {
        synchronized (lock) {
            if (corrupted) {
                return OwnershipCheckResult.denied("OWNERSHIP_LEDGER_CORRUPTED");
            }
            if (!Objects.equals(canonicalWorldId, requestedCanonicalWorldId)) {
                return OwnershipCheckResult.denied("WORLD_MISMATCH");
            }
            OwnershipEntry entry = bySourceOperationId.get(sourceOperationId);
            if (entry == null) {
                return OwnershipCheckResult.denied("OWNERSHIP_NOT_FOUND");
            }
            if (!entry.valid()) {
                return OwnershipCheckResult.denied(
                        entry.invalidationReason() != null
                                ? "OWNERSHIP_INVALIDATED:" + entry.invalidationReason()
                                : "OWNERSHIP_INVALIDATED");
            }
            if (!Objects.equals(entry.sourceTaskId(), sourceTaskId)) {
                return OwnershipCheckResult.denied("SOURCE_TASK_MISMATCH");
            }
            if (entry.x() != x || entry.y() != y || entry.z() != z) {
                return OwnershipCheckResult.denied("POSITION_MISMATCH");
            }
            if (!Objects.equals(entry.appliedAfter(), expectedAppliedBlock)) {
                return OwnershipCheckResult.denied("APPLIED_BLOCK_MISMATCH");
            }
            if (!"minecraft:air".equals(entry.originalBefore())) {
                return OwnershipCheckResult.denied("ORIGINAL_BEFORE_NOT_AIR");
            }
            OwnershipEntry active = activeByCoord.get(new CoordKey(x, y, z));
            if (active == null || !active.sourceOperationId().equals(sourceOperationId)) {
                return OwnershipCheckResult.denied("COORDINATE_NOT_ACTIVE_OWNER");
            }
            if (!FilesystemSecurity.constantTimeEquals(entry.ownershipEvidence(), providedEvidence)) {
                return OwnershipCheckResult.denied("EVIDENCE_MISMATCH");
            }
            boolean hmacOk = signer.verifyOwnershipEvidence(
                    new EvidenceSigner.OwnershipSigningInput(
                            entry.serverInstanceId(),
                            entry.canonicalWorldId(),
                            entry.sourceTaskId(),
                            entry.sourceOperationId(),
                            entry.x(),
                            entry.y(),
                            entry.z(),
                            entry.originalBefore(),
                            entry.appliedAfter(),
                            entry.generationSeq()),
                    providedEvidence);
            if (!hmacOk) {
                return OwnershipCheckResult.denied("EVIDENCE_HMAC_INVALID");
            }
            return OwnershipCheckResult.owned(entry);
        }
    }

    private void appendFrameLocked(OwnershipRecord rec) throws IOException {
        JsonObject recJson = rec.toJson();
        String canonical = COMPACT_GSON.toJson(recJson);
        String sha = FilesystemSecurity.sha256Hex(canonical);

        JsonObject env = new JsonObject();
        env.addProperty("v", SCHEMA_VERSION);
        env.addProperty("seq", nextSeq);
        env.addProperty("sha256", sha);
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
            throw new IOException("OwnershipLedger is corrupted: " + corruptionReason);
        }
    }

    private void markCorrupted(String reason) {
        this.corrupted = true;
        this.corruptionReason = reason;
        this.activeByCoord.clear();
    }

    private static int findNewline(byte[] bytes, int from) {
        for (int i = from; i < bytes.length; i++) {
            if (bytes[i] == '\n') {
                return i;
            }
        }
        return -1;
    }

    private static String nowUtcMillis() {
        return Instant.now().truncatedTo(ChronoUnit.MILLIS).toString();
    }

    public record OwnershipCheckResult(boolean owned, String reason, OwnershipEntry entry) {
        public static OwnershipCheckResult owned(OwnershipEntry entry) {
            return new OwnershipCheckResult(true, null, entry);
        }

        public static OwnershipCheckResult denied(String reason) {
            return new OwnershipCheckResult(false, reason, null);
        }
    }

    public record OwnershipEntry(
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String sourceTaskId,
            String sourceExecutionId,
            String sourceOperationId,
            int x,
            int y,
            int z,
            String originalBefore,
            String appliedAfter,
            long causalSeq,
            long generationSeq,
            String ownershipEvidence,
            boolean valid,
            String invalidationReason,
            String grantedAt,
            String invalidatedAt) {

        public OwnershipEntry invalidate(String reason, String at) {
            return new OwnershipEntry(
                    serverInstanceId,
                    canonicalWorldId,
                    worldUid,
                    sourceTaskId,
                    sourceExecutionId,
                    sourceOperationId,
                    x,
                    y,
                    z,
                    originalBefore,
                    appliedAfter,
                    causalSeq,
                    generationSeq,
                    ownershipEvidence,
                    false,
                    reason,
                    grantedAt,
                    at);
        }
    }

    public record OwnershipRecord(
            int schemaVersion,
            RecordKind kind,
            String serverInstanceId,
            String canonicalWorldId,
            String worldUid,
            String sourceTaskId,
            String sourceExecutionId,
            String sourceOperationId,
            Integer x,
            Integer y,
            Integer z,
            String originalBefore,
            String appliedAfter,
            Long causalSeq,
            Long generationSeq,
            String ownershipEvidence,
            String invalidationReason,
            String recordedAt) {

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("schemaVersion", schemaVersion);
            o.addProperty("kind", kind.name());
            o.addProperty("serverInstanceId", serverInstanceId);
            o.addProperty("canonicalWorldId", canonicalWorldId);
            o.addProperty("worldUid", worldUid);
            if (sourceTaskId != null) o.addProperty("sourceTaskId", sourceTaskId);
            if (sourceExecutionId != null) o.addProperty("sourceExecutionId", sourceExecutionId);
            o.addProperty("sourceOperationId", sourceOperationId);
            if (x != null) o.addProperty("x", x);
            if (y != null) o.addProperty("y", y);
            if (z != null) o.addProperty("z", z);
            if (originalBefore != null) o.addProperty("originalBefore", originalBefore);
            if (appliedAfter != null) o.addProperty("appliedAfter", appliedAfter);
            if (causalSeq != null) o.addProperty("causalSeq", causalSeq);
            if (generationSeq != null) o.addProperty("generationSeq", generationSeq);
            if (ownershipEvidence != null) o.addProperty("ownershipEvidence", ownershipEvidence);
            if (invalidationReason != null) o.addProperty("invalidationReason", invalidationReason);
            o.addProperty("recordedAt", recordedAt);
            return o;
        }

        public static OwnershipRecord fromJson(JsonObject o) {
            return new OwnershipRecord(
                    o.get("schemaVersion").getAsInt(),
                    RecordKind.valueOf(o.get("kind").getAsString()),
                    o.get("serverInstanceId").getAsString(),
                    o.get("canonicalWorldId").getAsString(),
                    o.get("worldUid").getAsString(),
                    optStr(o, "sourceTaskId"),
                    optStr(o, "sourceExecutionId"),
                    o.get("sourceOperationId").getAsString(),
                    optInt(o, "x"),
                    optInt(o, "y"),
                    optInt(o, "z"),
                    optStr(o, "originalBefore"),
                    optStr(o, "appliedAfter"),
                    optLong(o, "causalSeq"),
                    optLong(o, "generationSeq"),
                    optStr(o, "ownershipEvidence"),
                    optStr(o, "invalidationReason"),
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
