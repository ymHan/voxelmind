package dev.voxelmind.bridge.ledger;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.security.GeneralSecurityException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.HexFormat;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Durable HMAC-SHA256 evidence signer and persistent monotonic {@code causalSeq} store (M3 Stage 04).
 *
 * <p>Implements ADR-0008 and ADR-0011 observation provenance signing:
 * {@code mcobs-v2-<hex(HMAC-SHA256(bridgeSecret, ["mc-obs-v2", serverInstanceId, canonicalWorldId,
 * observationId, region, snapshotHash, startedAt, observedAt, causalSeq]))>}.
 *
 * <p>Guarantees:
 * <ul>
 *   <li>{@code bridge.secret} is persisted once per server instance with strict {@code 0600} permissions
 *       and never logged or printed.
 *   <li>{@code causalSeq} increases strictly monotonically across calls and server restarts; every
 *       issued {@code causalSeq} is durably {@code fsync}ed to {@code causal-seq.json} BEFORE the
 *       signed receipt is returned to any client.
 * </ul>
 */
public final class EvidenceSigner {

    public static final String BRIDGE_SECRET_FILE = "bridge.secret";
    public static final String CAUSAL_SEQ_FILE = "causal-seq.json";
    public static final int CAUSAL_SEQ_FILE_VERSION = 1;
    public static final String OBSERVATION_PROVENANCE_PREFIX = "mcobs-v2-";
    public static final String OBSERVATION_SIGNING_TAG = "mc-obs-v2";
    public static final String CLOSURE_EVIDENCE_PREFIX = "mccls-v2-";
    public static final String CLOSURE_SIGNING_TAG = "mc-closure-v2";
    public static final String OWNERSHIP_EVIDENCE_PREFIX = "mcown-v2-";
    public static final String OWNERSHIP_SIGNING_TAG = "mc-own-v2";

    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final Pattern HEX_64_PATTERN = Pattern.compile("^[0-9a-f]{64}$");
    private static final Gson COMPACT_GSON = new GsonBuilder().disableHtmlEscaping().create();
    private static final Gson PRETTY_GSON =
            new GsonBuilder().disableHtmlEscaping().setPrettyPrinting().create();

    private final Path dataDir;
    private final Path secretPath;
    private final Path causalSeqPath;
    private final String serverInstanceId;
    private final byte[] secretUtf8Bytes;
    private final AtomicLong allocatedCausalSeq;
    private final Object persistLock = new Object();
    private long persistedCausalSeq;

    private EvidenceSigner(
            Path dataDir,
            Path secretPath,
            Path causalSeqPath,
            String serverInstanceId,
            String secretHex,
            long initialPersistedCausalSeq) {
        this.dataDir = dataDir;
        this.secretPath = secretPath;
        this.causalSeqPath = causalSeqPath;
        this.serverInstanceId = serverInstanceId;
        this.secretUtf8Bytes = secretHex.getBytes(StandardCharsets.UTF_8);
        this.allocatedCausalSeq = new AtomicLong(initialPersistedCausalSeq);
        this.persistedCausalSeq = initialPersistedCausalSeq;
    }

    /**
     * Loads or atomically initializes {@code bridge.secret} ({@code 0600}) and {@code causal-seq.json} ({@code 0600}).
     * Fails closed if existing files are symlinks, have overly permissive permissions, are corrupted,
     * or belong to a different {@code serverInstanceId}.
     */
    public static EvidenceSigner loadOrCreate(Path dataDir, String serverInstanceId) throws IOException {
        if (serverInstanceId == null || serverInstanceId.isBlank()) {
            throw new IllegalArgumentException("serverInstanceId must not be empty");
        }
        Path secureDir = FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path secretPath = secureDir.resolve(BRIDGE_SECRET_FILE);
        Path causalSeqPath = secureDir.resolve(CAUSAL_SEQ_FILE);

        String secretHex = loadOrCreateBridgeSecret(secretPath);
        long initialSeq = loadOrCreateCausalSeq(causalSeqPath, serverInstanceId);

        return new EvidenceSigner(
                secureDir, secretPath, causalSeqPath, serverInstanceId, secretHex, initialSeq);
    }

    /**
     * Pure in-memory signer helper for deterministic unit tests (no disk state).
     */
    public static EvidenceSigner inMemoryForTests(
            String serverInstanceId, String secretHex, long initialCausalSeq) {
        if (serverInstanceId == null || serverInstanceId.isBlank()) {
            throw new IllegalArgumentException("serverInstanceId must not be empty");
        }
        if (secretHex == null || !HEX_64_PATTERN.matcher(secretHex).matches()) {
            throw new IllegalArgumentException("bridge secret must be 64 lowercase hex characters");
        }
        if (initialCausalSeq < 0) {
            throw new IllegalArgumentException("initialCausalSeq must be >= 0");
        }
        return new EvidenceSigner(null, null, null, serverInstanceId, secretHex, initialCausalSeq);
    }

    public Path getSecretPath() {
        return this.secretPath;
    }

    public Path getCausalSeqPath() {
        return this.causalSeqPath;
    }

    public String getServerInstanceId() {
        return this.serverInstanceId;
    }

    public long getLastIssuedCausalSeq() {
        return this.allocatedCausalSeq.get();
    }

    public long getPersistedCausalSeq() {
        synchronized (persistLock) {
            return this.persistedCausalSeq;
        }
    }

    /**
     * Allocates the next strictly monotonic positive {@code causalSeq} in memory.
     * Safe to invoke on the Paper primary thread at the exact observation linearization point
     * with zero disk I/O; caller MUST subsequently invoke {@link #ensureCausalSeqDurable(long)}
     * before returning any signed evidence to a client.
     */
    public long allocateLinearizedCausalSeq() {
        long next = this.allocatedCausalSeq.incrementAndGet();
        if (next <= 0) {
            throw new IllegalStateException("causalSeq overflow");
        }
        return next;
    }

    /**
     * Durably persists {@code causal-seq.json} ({@code fsync} + atomic rename + dir {@code fsync})
     * so that {@code persistedCausalSeq >= requiredSeq} before any signed receipt leaves the server.
     */
    public void ensureCausalSeqDurable(long requiredSeq) throws IOException {
        if (requiredSeq <= 0) {
            throw new IllegalArgumentException("requiredSeq must be a positive integer");
        }
        if (this.causalSeqPath == null) {
            synchronized (persistLock) {
                if (requiredSeq > this.persistedCausalSeq) {
                    this.persistedCausalSeq = requiredSeq;
                }
            }
            return;
        }
        synchronized (persistLock) {
            if (this.persistedCausalSeq >= requiredSeq) {
                return;
            }
            long targetSeq = Math.max(this.allocatedCausalSeq.get(), requiredSeq);
            writeCausalSeqAtomic(this.causalSeqPath, this.serverInstanceId, targetSeq);
            this.persistedCausalSeq = targetSeq;
        }
    }

    /**
     * Serializes the canonical ADR-0011 §5 observation HMAC input JSON array:
     * {@code ["mc-obs-v2", serverInstanceId, canonicalWorldId, observationId,
     * {"min":{"x":...,"y":...,"z":...},"max":{"x":...,"y":...,"z":...}},
     * snapshotHash, startedAt, observedAt, causalSeq]}
     */
    public static String serializeObservationSigningPayload(ObservationSigningInput input) {
        Objects.requireNonNull(input, "ObservationSigningInput must not be null");
        validateSigningInput(input);
        PocWorldOperations.RegionBounds r = input.region();
        StringBuilder sb = new StringBuilder(320);
        sb.append('[');
        sb.append(COMPACT_GSON.toJson(OBSERVATION_SIGNING_TAG)).append(',');
        sb.append(COMPACT_GSON.toJson(input.serverInstanceId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.canonicalWorldId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.observationId())).append(',');
        sb.append("{\"min\":{\"x\":").append(r.minX())
                .append(",\"y\":").append(r.minY())
                .append(",\"z\":").append(r.minZ())
                .append("},\"max\":{\"x\":").append(r.maxX())
                .append(",\"y\":").append(r.maxY())
                .append(",\"z\":").append(r.maxZ())
                .append("}},");
        sb.append(COMPACT_GSON.toJson(input.snapshotHash())).append(',');
        sb.append(COMPACT_GSON.toJson(input.startedAt())).append(',');
        sb.append(COMPACT_GSON.toJson(input.observedAt())).append(',');
        sb.append(input.causalSeq());
        sb.append(']');
        return sb.toString();
    }

    public String signObservationProvenance(ObservationSigningInput input) {
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            throw new IllegalArgumentException("serverInstanceId mismatch in signing input");
        }
        String canonicalPayload = serializeObservationSigningPayload(input);
        String macHex = computeHmacSha256Hex(this.secretUtf8Bytes, canonicalPayload);
        return OBSERVATION_PROVENANCE_PREFIX + macHex;
    }

    public boolean verifyObservationProvenance(ObservationSigningInput input, String adapterProvenance) {
        if (input == null || adapterProvenance == null) {
            return false;
        }
        if (!adapterProvenance.startsWith(OBSERVATION_PROVENANCE_PREFIX)) {
            return false;
        }
        String hexPart = adapterProvenance.substring(OBSERVATION_PROVENANCE_PREFIX.length());
        if (!HEX_64_PATTERN.matcher(hexPart).matches()) {
            return false;
        }
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            return false;
        }
        try {
            String expected = signObservationProvenance(input);
            return FilesystemSecurity.constantTimeEquals(expected, adapterProvenance);
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    /**
     * Serializes the canonical ADR-0011 §5 closure HMAC input JSON array:
     * {@code ["mc-closure-v2", serverInstanceId, canonicalWorldId, operationId,
     * outcome, closedAt, causalSeq, ownershipEvidence ?? null]}
     */
    public static String serializeClosureSigningPayload(ClosureSigningInput input) {
        Objects.requireNonNull(input, "ClosureSigningInput must not be null");
        validateClosureSigningInput(input);
        StringBuilder sb = new StringBuilder(256);
        sb.append('[');
        sb.append(COMPACT_GSON.toJson(CLOSURE_SIGNING_TAG)).append(',');
        sb.append(COMPACT_GSON.toJson(input.serverInstanceId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.canonicalWorldId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.operationId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.outcome())).append(',');
        sb.append(COMPACT_GSON.toJson(input.closedAt())).append(',');
        sb.append(input.causalSeq()).append(',');
        if (input.ownershipEvidence() == null) {
            sb.append("null");
        } else {
            sb.append(COMPACT_GSON.toJson(input.ownershipEvidence()));
        }
        sb.append(']');
        return sb.toString();
    }

    public String signClosureEvidence(ClosureSigningInput input) {
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            throw new IllegalArgumentException("serverInstanceId mismatch in closure signing input");
        }
        String canonicalPayload = serializeClosureSigningPayload(input);
        String macHex = computeHmacSha256Hex(this.secretUtf8Bytes, canonicalPayload);
        return CLOSURE_EVIDENCE_PREFIX + macHex;
    }

    public boolean verifyClosureEvidence(ClosureSigningInput input, String closureEvidence) {
        if (input == null || closureEvidence == null) {
            return false;
        }
        if (!closureEvidence.startsWith(CLOSURE_EVIDENCE_PREFIX)) {
            return false;
        }
        String hexPart = closureEvidence.substring(CLOSURE_EVIDENCE_PREFIX.length());
        if (!HEX_64_PATTERN.matcher(hexPart).matches()) {
            return false;
        }
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            return false;
        }
        try {
            String expected = signClosureEvidence(input);
            return FilesystemSecurity.constantTimeEquals(expected, closureEvidence);
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    /**
     * Serializes the canonical ownership HMAC input JSON array:
     * {@code ["mc-own-v2", serverInstanceId, canonicalWorldId, sourceTaskId, sourceOperationId,
     * {"x":...,"y":...,"z":...}, originalBefore, appliedAfter, generationSeq]}
     */
    public static String serializeOwnershipSigningPayload(OwnershipSigningInput input) {
        Objects.requireNonNull(input, "OwnershipSigningInput must not be null");
        validateOwnershipSigningInput(input);
        StringBuilder sb = new StringBuilder(256);
        sb.append('[');
        sb.append(COMPACT_GSON.toJson(OWNERSHIP_SIGNING_TAG)).append(',');
        sb.append(COMPACT_GSON.toJson(input.serverInstanceId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.canonicalWorldId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.sourceTaskId())).append(',');
        sb.append(COMPACT_GSON.toJson(input.sourceOperationId())).append(',');
        sb.append("{\"x\":").append(input.x())
                .append(",\"y\":").append(input.y())
                .append(",\"z\":").append(input.z()).append("},");
        sb.append(COMPACT_GSON.toJson(input.originalBefore())).append(',');
        sb.append(COMPACT_GSON.toJson(input.appliedAfter())).append(',');
        sb.append(input.generationSeq());
        sb.append(']');
        return sb.toString();
    }

    public String signOwnershipEvidence(OwnershipSigningInput input) {
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            throw new IllegalArgumentException("serverInstanceId mismatch in ownership signing input");
        }
        String canonicalPayload = serializeOwnershipSigningPayload(input);
        String macHex = computeHmacSha256Hex(this.secretUtf8Bytes, canonicalPayload);
        return OWNERSHIP_EVIDENCE_PREFIX + macHex;
    }

    public boolean verifyOwnershipEvidence(OwnershipSigningInput input, String ownershipEvidence) {
        if (input == null || ownershipEvidence == null) {
            return false;
        }
        if (!ownershipEvidence.startsWith(OWNERSHIP_EVIDENCE_PREFIX)) {
            return false;
        }
        String hexPart = ownershipEvidence.substring(OWNERSHIP_EVIDENCE_PREFIX.length());
        if (!HEX_64_PATTERN.matcher(hexPart).matches()) {
            return false;
        }
        if (!Objects.equals(this.serverInstanceId, input.serverInstanceId())) {
            return false;
        }
        try {
            String expected = signOwnershipEvidence(input);
            return FilesystemSecurity.constantTimeEquals(expected, ownershipEvidence);
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    @Override
    public String toString() {
        return "EvidenceSigner{serverInstanceId="
                + serverInstanceId
                + ", dataDir="
                + dataDir
                + ", secret=<REDACTED>}";
    }

    private static String computeHmacSha256Hex(byte[] keyBytes, String utf8Payload) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(new SecretKeySpec(keyBytes, HMAC_ALGORITHM));
            byte[] digest = mac.doFinal(utf8Payload.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException("HMAC-SHA256 unavailable in JVM", ex);
        }
    }

    private static void validateSigningInput(ObservationSigningInput input) {
        if (input.serverInstanceId() == null || input.serverInstanceId().isBlank()) {
            throw new IllegalArgumentException("serverInstanceId must be non-empty");
        }
        if (input.canonicalWorldId() == null || input.canonicalWorldId().isBlank()) {
            throw new IllegalArgumentException("canonicalWorldId must be non-empty");
        }
        if (input.observationId() == null || input.observationId().isBlank()) {
            throw new IllegalArgumentException("observationId must be non-empty");
        }
        if (input.region() == null) {
            throw new IllegalArgumentException("region must not be null");
        }
        if (input.snapshotHash() == null || !HEX_64_PATTERN.matcher(input.snapshotHash()).matches()) {
            throw new IllegalArgumentException("snapshotHash must be 64 lowercase hex characters");
        }
        if (input.startedAt() == null || input.startedAt().isBlank()) {
            throw new IllegalArgumentException("startedAt must be non-empty");
        }
        if (input.observedAt() == null || input.observedAt().isBlank()) {
            throw new IllegalArgumentException("observedAt must be non-empty");
        }
        if (input.causalSeq() < 1) {
            throw new IllegalArgumentException("causalSeq must be >= 1");
        }
    }

    private static void validateClosureSigningInput(ClosureSigningInput input) {
        if (input.serverInstanceId() == null || input.serverInstanceId().isBlank()) {
            throw new IllegalArgumentException("serverInstanceId must be non-empty");
        }
        if (input.canonicalWorldId() == null || input.canonicalWorldId().isBlank()) {
            throw new IllegalArgumentException("canonicalWorldId must be non-empty");
        }
        if (input.operationId() == null || input.operationId().isBlank()) {
            throw new IllegalArgumentException("operationId must be non-empty");
        }
        if (!"APPLIED".equals(input.outcome())
                && !"NOT_APPLIED".equals(input.outcome())
                && !"UNKNOWN".equals(input.outcome())) {
            throw new IllegalArgumentException("Invalid closure outcome: " + input.outcome());
        }
        if ("NOT_APPLIED".equals(input.outcome()) && input.ownershipEvidence() != null) {
            throw new IllegalArgumentException("ownershipEvidence must be null when outcome is NOT_APPLIED");
        }
        if (input.closedAt() == null || input.closedAt().isBlank()) {
            throw new IllegalArgumentException("closedAt must be non-empty");
        }
        if (input.causalSeq() < 1) {
            throw new IllegalArgumentException("causalSeq must be >= 1");
        }
    }

    private static void validateOwnershipSigningInput(OwnershipSigningInput input) {
        if (input.serverInstanceId() == null || input.serverInstanceId().isBlank()) {
            throw new IllegalArgumentException("serverInstanceId must be non-empty");
        }
        if (input.canonicalWorldId() == null || input.canonicalWorldId().isBlank()) {
            throw new IllegalArgumentException("canonicalWorldId must be non-empty");
        }
        if (input.sourceTaskId() == null || input.sourceTaskId().isBlank()) {
            throw new IllegalArgumentException("sourceTaskId must be non-empty");
        }
        if (input.sourceOperationId() == null || input.sourceOperationId().isBlank()) {
            throw new IllegalArgumentException("sourceOperationId must be non-empty");
        }
        if (input.originalBefore() == null || input.originalBefore().isBlank()) {
            throw new IllegalArgumentException("originalBefore must be non-empty");
        }
        if (input.appliedAfter() == null || input.appliedAfter().isBlank()) {
            throw new IllegalArgumentException("appliedAfter must be non-empty");
        }
        if (input.generationSeq() < 1) {
            throw new IllegalArgumentException("generationSeq must be >= 1");
        }
    }

    private static String loadOrCreateBridgeSecret(Path secretPath) throws IOException {
        if (Files.exists(secretPath, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(secretPath) || !Files.isRegularFile(secretPath, LinkOption.NOFOLLOW_LINKS)) {
                throw new IOException("bridge.secret must be a regular non-symlink file: " + secretPath);
            }
            Set<PosixFilePermission> perms = Files.getPosixFilePermissions(secretPath, LinkOption.NOFOLLOW_LINKS);
            if (!perms.equals(FilesystemSecurity.FILE_MODE_0600)) {
                throw new IOException(
                        "bridge.secret must have strict 0600 permissions (actual="
                                + java.nio.file.attribute.PosixFilePermissions.toString(perms)
                                + ")");
            }
            String existing = Files.readString(secretPath, StandardCharsets.UTF_8).trim();
            if (!HEX_64_PATTERN.matcher(existing).matches()) {
                throw new IOException("Corrupted bridge.secret: expected 64 lowercase hex characters");
            }
            return existing;
        }

        String generated = FilesystemSecurity.generateBridgeTokenHex();
        FilesystemSecurity.writeFileAtomic0600(
                secretPath, (generated + "\n").getBytes(StandardCharsets.UTF_8));
        return generated;
    }

    private static long loadOrCreateCausalSeq(Path causalSeqPath, String expectedServerInstanceId)
            throws IOException {
        if (Files.exists(causalSeqPath, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(causalSeqPath)
                    || !Files.isRegularFile(causalSeqPath, LinkOption.NOFOLLOW_LINKS)) {
                throw new IOException("causal-seq.json must be a regular non-symlink file: " + causalSeqPath);
            }
            String raw = Files.readString(causalSeqPath, StandardCharsets.UTF_8);
            return parseAndValidateCausalSeq(raw, expectedServerInstanceId);
        }

        writeCausalSeqAtomic(causalSeqPath, expectedServerInstanceId, 0L);
        return 0L;
    }

    public static long parseAndValidateCausalSeq(String rawJson, String expectedServerInstanceId)
            throws IOException {
        if (rawJson == null || rawJson.isBlank()) {
            throw new IOException("causal-seq.json is empty");
        }
        JsonElement parsed;
        try {
            parsed = JsonParser.parseString(rawJson);
        } catch (JsonParseException ex) {
            throw new IOException("Corrupted causal-seq.json: invalid JSON", ex);
        }
        if (parsed == null || !parsed.isJsonObject()) {
            throw new IOException("Corrupted causal-seq.json: root must be a JSON object");
        }
        JsonObject obj = parsed.getAsJsonObject();

        JsonElement verEl = obj.get("version");
        if (verEl == null || !verEl.isJsonPrimitive() || !verEl.getAsJsonPrimitive().isNumber()
                || verEl.getAsDouble() != CAUSAL_SEQ_FILE_VERSION) {
            throw new IOException("Unsupported or missing causal-seq.json version");
        }

        JsonElement serverIdEl = obj.get("serverInstanceId");
        if (serverIdEl == null || !serverIdEl.isJsonPrimitive() || !serverIdEl.getAsJsonPrimitive().isString()) {
            throw new IOException("Corrupted causal-seq.json: missing serverInstanceId");
        }
        if (!Objects.equals(expectedServerInstanceId, serverIdEl.getAsString())) {
            throw new IOException("causal-seq.json serverInstanceId does not match server-identity.json");
        }

        JsonElement seqEl = obj.get("lastIssuedCausalSeq");
        if (seqEl == null || !seqEl.isJsonPrimitive() || !seqEl.getAsJsonPrimitive().isNumber()) {
            throw new IOException("Corrupted causal-seq.json: missing numeric lastIssuedCausalSeq");
        }
        long seq;
        try {
            double d = seqEl.getAsDouble();
            if (!Double.isFinite(d) || d != Math.rint(d)) {
                throw new IOException("Corrupted causal-seq.json: non-integer lastIssuedCausalSeq");
            }
            seq = seqEl.getAsLong();
        } catch (NumberFormatException ex) {
            throw new IOException("Corrupted causal-seq.json: invalid lastIssuedCausalSeq", ex);
        }
        if (seq < 0) {
            throw new IOException("Corrupted causal-seq.json: negative lastIssuedCausalSeq");
        }
        return seq;
    }

    private static void writeCausalSeqAtomic(Path causalSeqPath, String serverInstanceId, long seq)
            throws IOException {
        JsonObject obj = new JsonObject();
        obj.addProperty("version", CAUSAL_SEQ_FILE_VERSION);
        obj.addProperty("serverInstanceId", serverInstanceId);
        obj.addProperty("lastIssuedCausalSeq", seq);
        obj.addProperty("updatedAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
        FilesystemSecurity.writeFileAtomic0600(
                causalSeqPath, (PRETTY_GSON.toJson(obj) + "\n").getBytes(StandardCharsets.UTF_8));
    }

    public record ObservationSigningInput(
            String serverInstanceId,
            String canonicalWorldId,
            String observationId,
            PocWorldOperations.RegionBounds region,
            String snapshotHash,
            String startedAt,
            String observedAt,
            long causalSeq) {}

    public record ClosureSigningInput(
            String serverInstanceId,
            String canonicalWorldId,
            String operationId,
            String outcome,
            String closedAt,
            long causalSeq,
            String ownershipEvidence) {}

    public record OwnershipSigningInput(
            String serverInstanceId,
            String canonicalWorldId,
            String sourceTaskId,
            String sourceOperationId,
            int x,
            int y,
            int z,
            String originalBefore,
            String appliedAfter,
            long generationSeq) {}
}
