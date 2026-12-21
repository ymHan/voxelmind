package dev.voxelmind.bridge.ledger;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Objects;

/**
 * Durable monotonic session epoch and fencing store ({@code session-fence.json}, {@code 0600})
 * implementing ADR-0011 §4.
 *
 * <p>Persists both {@code lastIssuedSessionEpoch} (strictly monotonic across server restarts so
 * prior boots' session epochs can never collide) and {@code minAcceptedSessionEpoch} (durable floor
 * raised whenever {@code world.resolveWrite(fencePriorSessions: true)} fences older sessions).
 */
public final class SessionFenceStore {

    public static final String SESSION_FENCE_FILE = "session-fence.json";
    public static final int FILE_VERSION = 1;

    private static final Gson PRETTY_GSON =
            new GsonBuilder().disableHtmlEscaping().setPrettyPrinting().create();

    private final Path fencePath;
    private final String serverInstanceId;
    private final Object lock = new Object();
    private long lastIssuedSessionEpoch;
    private long minAcceptedSessionEpoch;
    private boolean corrupted;
    private String corruptionReason;

    private SessionFenceStore(
            Path fencePath,
            String serverInstanceId,
            long lastIssuedSessionEpoch,
            long minAcceptedSessionEpoch,
            boolean corrupted,
            String corruptionReason) {
        this.fencePath = fencePath;
        this.serverInstanceId = serverInstanceId;
        this.lastIssuedSessionEpoch = lastIssuedSessionEpoch;
        this.minAcceptedSessionEpoch = minAcceptedSessionEpoch;
        this.corrupted = corrupted;
        this.corruptionReason = corruptionReason;
    }

    /**
     * Loads or atomically initializes {@code session-fence.json}. On restart, advances
     * {@code minAcceptedSessionEpoch} to {@code lastIssuedSessionEpoch + 1} so NO session epoch
     * issued before the restart can ever be accepted after restart.
     */
    public static SessionFenceStore loadOrCreate(Path dataDir, String serverInstanceId) throws IOException {
        Objects.requireNonNull(serverInstanceId, "serverInstanceId must not be null");
        Path secureDir = FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path fencePath = secureDir.resolve(SESSION_FENCE_FILE);

        if (Files.exists(fencePath, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(fencePath) || !Files.isRegularFile(fencePath, LinkOption.NOFOLLOW_LINKS)) {
                return new SessionFenceStore(
                        fencePath,
                        serverInstanceId,
                        0L,
                        Long.MAX_VALUE,
                        true,
                        "session-fence.json is a symlink or non-regular file");
            }
            try {
                String raw = Files.readString(fencePath, StandardCharsets.UTF_8);
                ParsedFence parsed = parseAndValidate(raw, serverInstanceId);
                // Every server boot invalidates all prior boots' session epochs immediately!
                long nextMinAccepted = Math.max(parsed.minAccepted(), parsed.lastIssued() + 1L);
                SessionFenceStore store = new SessionFenceStore(
                        fencePath,
                        serverInstanceId,
                        parsed.lastIssued(),
                        nextMinAccepted,
                        false,
                        null);
                store.persistLocked();
                return store;
            } catch (IOException ex) {
                return new SessionFenceStore(
                        fencePath,
                        serverInstanceId,
                        0L,
                        Long.MAX_VALUE,
                        true,
                        ex.getMessage());
            }
        }

        SessionFenceStore fresh = new SessionFenceStore(fencePath, serverInstanceId, 0L, 1L, false, null);
        fresh.persistLocked();
        return fresh;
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

    public long getLastIssuedSessionEpoch() {
        synchronized (lock) {
            return lastIssuedSessionEpoch;
        }
    }

    public long getMinAcceptedSessionEpoch() {
        synchronized (lock) {
            return minAcceptedSessionEpoch;
        }
    }

    public boolean isEpochAccepted(long sessionEpoch) {
        synchronized (lock) {
            return !corrupted && sessionEpoch >= minAcceptedSessionEpoch && sessionEpoch > 0L;
        }
    }

    /**
     * Allocates and durably persists the next strictly monotonic {@code sessionEpoch} for a new
     * authenticated handshake.
     */
    public long allocateNextSessionEpoch() throws IOException {
        synchronized (lock) {
            if (corrupted) {
                throw new IOException("SessionFenceStore is corrupted: " + corruptionReason);
            }
            long next = Math.max(lastIssuedSessionEpoch + 1L, minAcceptedSessionEpoch);
            if (next <= 0L) {
                throw new IOException("sessionEpoch overflow");
            }
            lastIssuedSessionEpoch = next;
            persistLocked();
            return next;
        }
    }

    /**
     * Durably raises {@code minAcceptedSessionEpoch} to at least {@code targetMinEpoch} so all
     * sessions with {@code epoch < targetMinEpoch} are permanently fenced across restarts.
     */
    public long raiseMinAcceptedSessionEpoch(long targetMinEpoch) throws IOException {
        synchronized (lock) {
            if (corrupted) {
                throw new IOException("SessionFenceStore is corrupted: " + corruptionReason);
            }
            if (targetMinEpoch <= 0L) {
                throw new IllegalArgumentException("targetMinEpoch must be positive");
            }
            if (targetMinEpoch > minAcceptedSessionEpoch) {
                minAcceptedSessionEpoch = targetMinEpoch;
                if (lastIssuedSessionEpoch < minAcceptedSessionEpoch - 1L) {
                    lastIssuedSessionEpoch = minAcceptedSessionEpoch - 1L;
                }
                persistLocked();
            }
            return minAcceptedSessionEpoch;
        }
    }

    private void persistLocked() throws IOException {
        JsonObject obj = new JsonObject();
        obj.addProperty("version", FILE_VERSION);
        obj.addProperty("serverInstanceId", serverInstanceId);
        obj.addProperty("lastIssuedSessionEpoch", lastIssuedSessionEpoch);
        obj.addProperty("minAcceptedSessionEpoch", minAcceptedSessionEpoch);
        obj.addProperty("updatedAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
        FilesystemSecurity.writeFileAtomic0600(
                fencePath, (PRETTY_GSON.toJson(obj) + "\n").getBytes(StandardCharsets.UTF_8));
    }

    private static ParsedFence parseAndValidate(String raw, String expectedServerInstanceId) throws IOException {
        if (raw == null || raw.isBlank()) {
            throw new IOException("session-fence.json is empty");
        }
        JsonElement el;
        try {
            el = JsonParser.parseString(raw);
        } catch (JsonParseException ex) {
            throw new IOException("Corrupted session-fence.json: invalid JSON", ex);
        }
        if (el == null || !el.isJsonObject()) {
            throw new IOException("Corrupted session-fence.json: root must be a JSON object");
        }
        JsonObject obj = el.getAsJsonObject();
        if (!obj.has("version") || obj.get("version").getAsDouble() != FILE_VERSION) {
            throw new IOException("Unsupported session-fence.json version");
        }
        if (!obj.has("serverInstanceId")
                || !Objects.equals(expectedServerInstanceId, obj.get("serverInstanceId").getAsString())) {
            throw new IOException("session-fence.json serverInstanceId mismatch");
        }
        long lastIssued = requireNonNegLong(obj, "lastIssuedSessionEpoch");
        long minAccepted = requireNonNegLong(obj, "minAcceptedSessionEpoch");
        if (minAccepted < 1L) {
            throw new IOException("session-fence.json minAcceptedSessionEpoch must be >= 1");
        }
        return new ParsedFence(lastIssued, minAccepted);
    }

    private static long requireNonNegLong(JsonObject obj, String field) throws IOException {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isNumber()) {
            throw new IOException("Missing numeric field in session-fence.json: " + field);
        }
        double d = el.getAsDouble();
        if (!Double.isFinite(d) || d != Math.rint(d) || d < 0) {
            throw new IOException("Invalid integer field in session-fence.json: " + field);
        }
        return el.getAsLong();
    }

    private record ParsedFence(long lastIssued, long minAccepted) {}
}
