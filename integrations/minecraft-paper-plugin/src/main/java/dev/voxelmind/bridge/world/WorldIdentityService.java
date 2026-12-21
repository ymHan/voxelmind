package dev.voxelmind.bridge.world;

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
import java.util.UUID;
import java.util.regex.Pattern;
import org.bukkit.Bukkit;
import org.bukkit.World;

/**
 * Persistent server identity and authoritative Minecraft world identification service (M3 Stage 04).
 *
 * <p>Manages {@code server-identity.json} ({@code 0600}) and constructs/verifies the canonical
 * world identifier {@code mc-paper:<serverInstanceId>:<worldUid>:<dimensionKey>} from
 * {@link World#getUID()} and {@link World#getKey()}, never trusting mutable folder/world names.
 */
public final class WorldIdentityService {

    public static final int IDENTITY_FILE_VERSION = 1;
    public static final String SERVER_IDENTITY_FILE = "server-identity.json";
    public static final String CANONICAL_WORLD_PREFIX = "mc-paper:";

    private static final Pattern NAMESPACED_KEY_PATTERN =
            Pattern.compile("^[a-z0-9_.-]+:[a-z0-9_./-]+$");
    private static final Gson GSON =
            new GsonBuilder().disableHtmlEscaping().setPrettyPrinting().create();

    private final Path dataDir;
    private final String serverInstanceId;
    private volatile BoundWorld boundWorld;

    private WorldIdentityService(Path dataDir, String serverInstanceId) {
        this.dataDir = dataDir;
        this.serverInstanceId = serverInstanceId;
    }

    /**
     * Loads an existing {@code server-identity.json} or atomically creates a new one in {@code dataDir}.
     * Fails closed on symlinks, unsupported filesystems ({@code drvfs}/{@code 9p}), or corrupted JSON.
     */
    public static WorldIdentityService loadOrCreate(Path dataDir) throws IOException {
        Path secureDir = FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path identityPath = secureDir.resolve(SERVER_IDENTITY_FILE);

        if (Files.exists(identityPath, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(identityPath) || !Files.isRegularFile(identityPath, LinkOption.NOFOLLOW_LINKS)) {
                throw new IOException("server-identity.json must be a regular non-symlink file: " + identityPath);
            }
            String raw = Files.readString(identityPath, StandardCharsets.UTF_8);
            String existingId = parseAndValidateServerInstanceId(raw);
            return new WorldIdentityService(secureDir, existingId);
        }

        String newId = UUID.randomUUID().toString();
        JsonObject obj = new JsonObject();
        obj.addProperty("version", IDENTITY_FILE_VERSION);
        obj.addProperty("serverInstanceId", newId);
        obj.addProperty("createdAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
        FilesystemSecurity.writeFileAtomic0600(
                identityPath, (GSON.toJson(obj) + "\n").getBytes(StandardCharsets.UTF_8));
        return new WorldIdentityService(secureDir, newId);
    }

    public static String parseAndValidateServerInstanceId(String rawJson) throws IOException {
        if (rawJson == null || rawJson.isBlank()) {
            throw new IOException("server-identity.json is empty");
        }
        JsonElement parsed;
        try {
            parsed = JsonParser.parseString(rawJson);
        } catch (JsonParseException ex) {
            throw new IOException("Corrupted server-identity.json: invalid JSON", ex);
        }
        if (parsed == null || !parsed.isJsonObject()) {
            throw new IOException("Corrupted server-identity.json: root must be a JSON object");
        }
        JsonObject obj = parsed.getAsJsonObject();
        JsonElement verEl = obj.get("version");
        if (verEl == null || !verEl.isJsonPrimitive() || !verEl.getAsJsonPrimitive().isNumber()) {
            throw new IOException("Corrupted server-identity.json: missing numeric version");
        }
        double verNum = verEl.getAsDouble();
        if (!Double.isFinite(verNum) || verNum != IDENTITY_FILE_VERSION) {
            throw new IOException("Unsupported server-identity.json version: " + verEl);
        }
        JsonElement idEl = obj.get("serverInstanceId");
        if (idEl == null || !idEl.isJsonPrimitive() || !idEl.getAsJsonPrimitive().isString()) {
            throw new IOException("Corrupted server-identity.json: missing string serverInstanceId");
        }
        String id = idEl.getAsString();
        return validateUuidString(id, "serverInstanceId");
    }

    public static String formatCanonicalWorldId(
            String serverInstanceId, String worldUid, String dimensionKey) {
        String validServerId = validateUuidStringUnchecked(serverInstanceId, "serverInstanceId");
        String validWorldUid = validateUuidStringUnchecked(worldUid, "worldUid");
        String validDim = validateDimensionKey(dimensionKey);
        return CANONICAL_WORLD_PREFIX + validServerId + ":" + validWorldUid + ":" + validDim;
    }

    public static void verifyExpectedCanonicalWorldId(
            String expectedCanonicalWorldId, String actualCanonicalWorldId) {
        if (expectedCanonicalWorldId == null
                || expectedCanonicalWorldId.isEmpty()
                || !expectedCanonicalWorldId.trim().equals(expectedCanonicalWorldId)) {
            throw new IllegalArgumentException("expectedCanonicalWorldId must be a non-empty trimmed string");
        }
        if (!expectedCanonicalWorldId.startsWith(CANONICAL_WORLD_PREFIX)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "expectedCanonicalWorldId does not match mc-paper canonical world format");
        }
        if (!FilesystemSecurity.constantTimeEquals(actualCanonicalWorldId, expectedCanonicalWorldId)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN",
                    "Connected server world does not match expectedCanonicalWorldId");
        }
    }

    public static void verifyRequestedWorldUid(String requestedWorldUid, String actualWorldUid) {
        if (requestedWorldUid == null
                || requestedWorldUid.isEmpty()
                || !requestedWorldUid.trim().equals(requestedWorldUid)) {
            throw new IllegalArgumentException("worldUid must be a non-empty trimmed string");
        }
        if (!FilesystemSecurity.constantTimeEquals(actualWorldUid, requestedWorldUid)) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Requested worldUid does not match bound server world");
        }
    }

    public Path getDataDir() {
        return this.dataDir;
    }

    public String getServerInstanceId() {
        return this.serverInstanceId;
    }

    /**
     * Binds this service to a loaded Paper world on the primary server thread.
     * If {@code expectedCanonicalWorldId} is non-empty, fails closed if the loaded world does not match.
     */
    public WorldIdentity bindWorldOnMainThread(String worldName, String expectedCanonicalWorldId) {
        assertMainThread();
        if (worldName == null || worldName.isBlank()) {
            throw new IllegalArgumentException("Configured worldName must be non-empty");
        }
        World world = Bukkit.getWorld(worldName);
        if (world == null) {
            throw new PocWorldOperations.BridgeOpException(
                    "WORLD_UNAVAILABLE", "Configured world is not loaded: " + worldName);
        }
        UUID uid = world.getUID();
        String worldUid = uid.toString();
        String dimensionKey = validateDimensionKey(world.getKey().toString());
        String canonical = formatCanonicalWorldId(this.serverInstanceId, worldUid, dimensionKey);

        if (expectedCanonicalWorldId != null && !expectedCanonicalWorldId.isEmpty()) {
            verifyExpectedCanonicalWorldId(expectedCanonicalWorldId, canonical);
        }

        this.boundWorld = new BoundWorld(uid, worldUid, dimensionKey, canonical);
        return new WorldIdentity(
                this.serverInstanceId,
                world.getName(),
                worldUid,
                dimensionKey,
                canonical,
                world.getMinHeight(),
                world.getMaxHeight());
    }

    /**
     * Resolves and re-verifies the bound Paper world by its authoritative {@link UUID} on the primary thread.
     * Survives world folder/name renames when {@code uid.dat} is preserved, and rejects world unload/replacement.
     */
    public World requireBoundWorldOnMainThread() {
        assertMainThread();
        BoundWorld bound = this.boundWorld;
        if (bound == null) {
            throw new PocWorldOperations.BridgeOpException(
                    "WORLD_UNAVAILABLE", "WorldIdentityService has no bound world");
        }
        World world = Bukkit.getWorld(bound.worldUuid());
        if (world == null) {
            throw new PocWorldOperations.BridgeOpException(
                    "WORLD_UNAVAILABLE", "Bound world is no longer loaded");
        }
        if (!Objects.equals(world.getUID(), bound.worldUuid())) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Loaded world UID does not match bound world UID");
        }
        String actualDim = world.getKey().toString();
        if (!Objects.equals(actualDim, bound.dimensionKey())) {
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN", "Loaded world dimensionKey does not match bound dimensionKey");
        }
        return world;
    }

    public WorldIdentity readLiveIdentityOnMainThread() {
        World world = requireBoundWorldOnMainThread();
        BoundWorld bound = this.boundWorld;
        return new WorldIdentity(
                this.serverInstanceId,
                world.getName(),
                bound.worldUid(),
                bound.dimensionKey(),
                bound.canonicalWorldId(),
                world.getMinHeight(),
                world.getMaxHeight());
    }

    public String getBoundCanonicalWorldId() {
        BoundWorld bound = this.boundWorld;
        if (bound == null) {
            throw new IllegalStateException("WorldIdentityService has no bound world");
        }
        return bound.canonicalWorldId();
    }

    public String getBoundWorldUid() {
        BoundWorld bound = this.boundWorld;
        if (bound == null) {
            throw new IllegalStateException("WorldIdentityService has no bound world");
        }
        return bound.worldUid();
    }

    public String getBoundDimensionKey() {
        BoundWorld bound = this.boundWorld;
        if (bound == null) {
            throw new IllegalStateException("WorldIdentityService has no bound world");
        }
        return bound.dimensionKey();
    }

    private static String validateUuidString(String raw, String fieldName) throws IOException {
        try {
            return validateUuidStringUnchecked(raw, fieldName);
        } catch (IllegalArgumentException ex) {
            throw new IOException(ex.getMessage(), ex);
        }
    }

    private static String validateUuidStringUnchecked(String raw, String fieldName) {
        if (raw == null || raw.isEmpty() || !raw.trim().equals(raw)) {
            throw new IllegalArgumentException(fieldName + " must be a non-empty UUID string");
        }
        try {
            UUID parsed = UUID.fromString(raw);
            if (!parsed.toString().equals(raw)) {
                throw new IllegalArgumentException(fieldName + " must be in canonical lowercase UUID format");
            }
            return raw;
        } catch (IllegalArgumentException ex) {
            throw new IllegalArgumentException(fieldName + " is not a valid canonical UUID", ex);
        }
    }

    private static String validateDimensionKey(String raw) {
        if (raw == null || !NAMESPACED_KEY_PATTERN.matcher(raw).matches()) {
            throw new IllegalArgumentException("dimensionKey must be a valid namespaced key");
        }
        return raw;
    }

    private static void assertMainThread() {
        if (!Bukkit.isPrimaryThread()) {
            throw new IllegalStateException("WorldIdentityService Bukkit access attempted off primary server thread");
        }
    }

    private record BoundWorld(
            UUID worldUuid,
            String worldUid,
            String dimensionKey,
            String canonicalWorldId) {}

    public record WorldIdentity(
            String serverInstanceId,
            String worldName,
            String worldUid,
            String dimensionKey,
            String canonicalWorldId,
            int minY,
            int maxY) {}
}
