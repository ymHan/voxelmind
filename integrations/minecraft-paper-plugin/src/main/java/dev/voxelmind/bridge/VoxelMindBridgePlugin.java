package dev.voxelmind.bridge;

import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.ipc.BridgeUdsServer;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Properties;
import java.util.Set;
import java.util.logging.Level;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * VoxelMindBridge Paper plugin (Stage 02 bootstrap + opt-in Stage 03 PoC mode).
 *
 * <p>Default {@code mode=bootstrap-only} performs NO world reads/writes and NO IPC.
 * Opt-in {@code mode=poc-03} (configured via {@code bridge-bootstrap.properties}) enables
 * the Stage 03 UDS NDJSON bridge, bounded pre-approved PoC conditional writes, and
 * clean-shutdown continuity checkpointing for technical PoC verification.
 */
public final class VoxelMindBridgePlugin extends JavaPlugin {

    public static final String PLUGIN_NAME = "VoxelMindBridge";
    public static final String SUPPORTED_MINECRAFT_VERSION = "1.21.11";
    public static final int REQUIRED_JAVA_MAJOR_VERSION = 21;
    public static final String CONFIG_FILE_NAME = "bridge-bootstrap.properties";

    public static final PocWorldOperations.RegionBounds DEFAULT_POC_REGION =
            new PocWorldOperations.RegionBounds(0, 0, 0, 4, 4, 4);
    public static final PocWorldOperations.RegionBounds DEFAULT_GROUND_PROBE_REGION =
            new PocWorldOperations.RegionBounds(0, -64, 0, 0, -58, 0);
    public static final String DEFAULT_POC_PLAN_ID = "m3-poc-03-fixed-plan-v1";

    private static final Set<String> ALLOWED_MODES = Set.of("bootstrap-only", "poc-03");
    private static final Set<String> ALLOWED_ISOLATION_POLICIES = Set.of("warn", "fail");
    private static final Set<String> ALLOWED_CONFIG_KEYS = Set.of(
            "mode",
            "expectedMinecraftVersion",
            "unexpectedPluginPolicy",
            "runtimeDir",
            "dataDir",
            "worldName",
            "pocPlanId",
            "pocApprovalToken");

    private volatile boolean initializedSuccessfully = false;
    private volatile BootstrapConfig activeConfig;
    private volatile PocWorldOperations worldOps;
    private volatile ShutdownCheckpointManager checkpointManager;
    private volatile BridgeUdsServer udsServer;
    private volatile String canonicalWorldId;

    @Override
    public void onEnable() {
        this.initializedSuccessfully = false;
        this.activeConfig = null;
        this.worldOps = null;
        this.checkpointManager = null;
        this.udsServer = null;
        this.canonicalWorldId = null;

        String pluginName = getPluginMeta().getName();
        String pluginVersion = getPluginMeta().getVersion();
        String minecraftVersion = getServer().getMinecraftVersion();
        String serverVersion = getServer().getVersion();
        String serverName = getServer().getName();
        int javaMajor = Runtime.version().feature();

        getLogger().info(
                "[VoxelMindBridge] STARTING name=" + pluginName
                        + " version=" + pluginVersion
                        + " server=" + serverName
                        + " serverVersion=" + serverVersion
                        + " minecraftVersion=" + minecraftVersion
                        + " java=" + Runtime.version());

        BootstrapConfig config;
        try {
            Path configPath = getDataFolder().toPath().resolve(CONFIG_FILE_NAME);
            config = loadBootstrapConfig(configPath);
        } catch (IllegalArgumentException | IOException ex) {
            failSafely("INVALID_CONFIG", "Failed to load bootstrap configuration: " + ex.getMessage(), ex);
            return;
        }

        ValidationResult runtimeCheck = validateRuntimeEnvironment(
                javaMajor, minecraftVersion, config.expectedMinecraftVersion());
        if (!runtimeCheck.ok()) {
            failSafely(runtimeCheck.code(), runtimeCheck.message(), null);
            return;
        }

        List<String> loadedPluginNames = new ArrayList<>();
        for (Plugin plugin : getServer().getPluginManager().getPlugins()) {
            loadedPluginNames.add(plugin.getName());
        }
        List<String> unexpectedPlugins = findUnexpectedPlugins(loadedPluginNames, pluginName);
        if (!unexpectedPlugins.isEmpty()) {
            String detail = "Unexpected non-VoxelMind plugins detected in isolated test server: "
                    + String.join(", ", unexpectedPlugins);
            if ("fail".equals(config.unexpectedPluginPolicy())) {
                failSafely("UNEXPECTED_PLUGINS", detail, null);
                return;
            }
            getLogger().warning("[VoxelMindBridge] ISOLATION_WARNING " + detail);
        }

        this.activeConfig = config;

        if ("poc-03".equals(config.mode())) {
            try {
                startPoc03Services(config, unexpectedPlugins.size());
            } catch (Exception ex) {
                if (this.udsServer != null) {
                    this.udsServer.stop();
                    this.udsServer = null;
                }
                failSafely("POC_INIT_FAILED", "Failed to initialize Stage 03 PoC services: " + ex.getMessage(), ex);
                return;
            }
        }

        this.initializedSuccessfully = true;
        getLogger().info(
                "[VoxelMindBridge] ENABLED name=" + pluginName
                        + " version=" + pluginVersion
                        + " mode=" + config.mode()
                        + " minecraftVersion=" + minecraftVersion
                        + " javaMajor=" + javaMajor
                        + " unexpectedPlugins=" + unexpectedPlugins.size()
                        + " worldMutations=0"
                        + " ipc=" + ("poc-03".equals(config.mode()) ? "uds-poc-03" : "disabled"));
    }

    @Override
    public void onDisable() {
        String pluginName = getPluginMeta().getName();
        String pluginVersion = getPluginMeta().getVersion();
        boolean wasInitialized = this.initializedSuccessfully;
        this.initializedSuccessfully = false;

        // Stop UDS server FIRST so no new requests arrive while saving clean-shutdown checkpoint
        BridgeUdsServer server = this.udsServer;
        this.udsServer = null;
        if (server != null) {
            server.stop();
        }

        if (wasInitialized
                && this.activeConfig != null
                && "poc-03".equals(this.activeConfig.mode())
                && this.checkpointManager != null
                && this.worldOps != null) {
            try {
                World world = Bukkit.getWorld(this.activeConfig.worldName());
                if (world != null) {
                    PocWorldOperations.WorldIdentitySnapshot worldId =
                            this.worldOps.readWorldIdentityOnMainThread();
                    PocWorldOperations.RegionSnapshot finalSnapshot =
                            this.worldOps.readRegionOnMainThread(this.worldOps.getAllowedPocRegion());
                    // Flush chunks on main thread before recording diagnostic .mca hashes
                    world.save();
                    Map<String, String> mcaHashes = ShutdownCheckpointManager.hashRegionMcaFiles(
                            world.getWorldFolder().toPath(), this.worldOps.getAllowedPocRegion());
                    this.checkpointManager.writeCleanShutdownCheckpoint(
                            worldId.worldUid(),
                            worldId.dimensionKey(),
                            this.canonicalWorldId,
                            this.worldOps.getAllowedPocRegion(),
                            finalSnapshot.stateHash(),
                            mcaHashes,
                            this.worldOps.getMutationCount());
                    getLogger().info(
                            "[VoxelMindBridge] CHECKPOINT_SAVED bootSeq="
                                    + this.checkpointManager.getCurrentBootSeq()
                                    + " regionStateHash="
                                    + finalSnapshot.stateHash()
                                    + " mcaCount="
                                    + mcaHashes.size()
                                    + " mutations="
                                    + this.worldOps.getMutationCount());
                }
            } catch (Exception ex) {
                getLogger().log(
                        Level.SEVERE,
                        "[VoxelMindBridge] CHECKPOINT_SAVE_FAILED reason=" + ex.getMessage(),
                        ex);
            }
        }

        String state = wasInitialized ? "CLEAN_SHUTDOWN" : "AFTER_INIT_FAILURE";
        getLogger().info(
                "[VoxelMindBridge] DISABLED name=" + pluginName
                        + " version=" + pluginVersion
                        + " state=" + state);
    }

    private void startPoc03Services(BootstrapConfig config, int unexpectedPluginCount) throws IOException {
        Path runtimeDir = Path.of(config.runtimeDir());
        Path dataDir = Path.of(config.dataDir());

        ShutdownCheckpointManager cpManager = new ShutdownCheckpointManager(dataDir);
        String serverInstanceId = cpManager.ensureServerInstanceId();

        PocWorldOperations ops = new PocWorldOperations(
                this,
                config.worldName(),
                DEFAULT_POC_REGION,
                DEFAULT_GROUND_PROBE_REGION,
                config.pocPlanId(),
                config.pocApprovalToken());

        PocWorldOperations.WorldIdentitySnapshot worldId = ops.readWorldIdentityOnMainThread();
        String canonical = "mc-paper:" + serverInstanceId + ":" + worldId.worldUid() + ":" + worldId.dimensionKey();

        World world = Bukkit.getWorld(config.worldName());
        if (world == null) {
            throw new IllegalStateException("Configured PoC world is not loaded: " + config.worldName());
        }

        PocWorldOperations.RegionSnapshot initialSnapshot = ops.readRegionOnMainThread(DEFAULT_POC_REGION);
        Map<String, String> observedMca =
                ShutdownCheckpointManager.hashRegionMcaFiles(world.getWorldFolder().toPath(), DEFAULT_POC_REGION);

        ShutdownCheckpointManager.ContinuityReport continuity = cpManager.evaluateAndBeginSession(
                worldId.worldUid(),
                worldId.dimensionKey(),
                canonical,
                DEFAULT_POC_REGION,
                initialSnapshot.stateHash(),
                observedMca,
                unexpectedPluginCount);

        getLogger().info(
                "[VoxelMindBridge] CONTINUITY_CHECK bootSeq="
                        + continuity.currentBootSeq()
                        + " intact="
                        + continuity.exclusiveContinuityIntact()
                        + " priorOwnershipTrusted="
                        + continuity.priorOwnershipTrusted()
                        + " code="
                        + continuity.code()
                        + " mcaMatched="
                        + continuity.mcaFileHashesMatched());

        this.checkpointManager = cpManager;
        this.worldOps = ops;
        this.canonicalWorldId = canonical;

        BridgeUdsServer server = new BridgeUdsServer(
                runtimeDir,
                getLogger(),
                createDispatcher(cpManager, ops, canonical));
        server.start();
        this.udsServer = server;
    }

    private BridgeUdsServer.BridgeRequestDispatcher createDispatcher(
            ShutdownCheckpointManager cpManager,
            PocWorldOperations ops,
            String canonicalId) {
        return new BridgeUdsServer.BridgeRequestDispatcher() {
            @Override
            public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                PocWorldOperations.WorldIdentitySnapshot worldId = ops.readWorldIdentityFromWorker();
                return BridgeUdsServer.buildHandshakeValue(
                        cpManager.getServerInstanceId(),
                        worldId,
                        canonicalId,
                        sessionEpoch,
                        cpManager.getStartupReport());
            }

            @Override
            public JsonObject handleHealth(long sessionEpoch) {
                PocWorldOperations.WorldIdentitySnapshot worldId = ops.readWorldIdentityFromWorker();
                ShutdownCheckpointManager.ContinuityReport continuity = cpManager.getStartupReport();
                JsonObject out = new JsonObject();
                out.addProperty("ready", initializedSuccessfully);
                out.addProperty("pocMode", true);
                out.addProperty("sessionEpoch", sessionEpoch);
                out.addProperty("canonicalWorldId", canonicalId);
                out.addProperty("worldLoaded", worldId.worldName());
                out.addProperty("pluginCount", getServer().getPluginManager().getPlugins().length);
                out.addProperty("mutationCount", ops.getMutationCount());
                out.addProperty(
                        "exclusiveEditingStatus",
                        continuity.exclusiveContinuityIntact() ? "INTACT" : "BROKEN");
                out.add("checkpointStatus", continuity.toJson());
                return out;
            }

            @Override
            public JsonObject handleReadRegion(JsonObject payload) {
                JsonObject regionObj = payload.getAsJsonObject("region");
                if (regionObj == null) {
                    throw new IllegalArgumentException("Missing region object");
                }
                PocWorldOperations.RegionBounds region = PocWorldOperations.parseRegionFromJson(regionObj);
                PocWorldOperations.RegionSnapshot snap = ops.readRegionFromWorker(region);
                JsonObject out = new JsonObject();
                out.addProperty("canonicalWorldId", canonicalId);
                out.addProperty("worldUid", snap.worldUid());
                out.add("region", snap.region().toJson());
                out.add("cells", snap.cells());
                out.addProperty("stateHash", snap.stateHash());
                out.addProperty("worldTick", snap.worldTick());
                return out;
            }

            @Override
            public JsonObject handleApplyConditional(JsonObject payload) {
                String opId = BridgeProtocol.requireNonEmptyString(payload, "operationId");
                String planId = BridgeProtocol.requireNonEmptyString(payload, "pocPlanId");
                String approvalToken = BridgeProtocol.requireNonEmptyString(payload, "pocApprovalToken");
                JsonObject pos = payload.getAsJsonObject("position");
                if (pos == null) {
                    throw new IllegalArgumentException("Missing position object");
                }
                BridgeProtocol.validateAllowedKeys(pos, Set.of("x", "y", "z"), "position");
                int x = BridgeProtocol.requireExactInt(pos, "x");
                int y = BridgeProtocol.requireExactInt(pos, "y");
                int z = BridgeProtocol.requireExactInt(pos, "z");
                String before = BridgeProtocol.requireNonEmptyString(payload, "before");
                String after = BridgeProtocol.requireNonEmptyString(payload, "after");
                boolean applyPhysics = BridgeProtocol.requireBoolean(payload, "applyPhysics");

                PocWorldOperations.ConditionalApplyOutcome result = ops.applyConditionalFromWorker(
                        new PocWorldOperations.ConditionalApplyRequest(
                                opId, planId, approvalToken, x, y, z, before, after, applyPhysics));

                JsonObject out = new JsonObject();
                out.addProperty("operationId", result.operationId());
                out.addProperty("applied", result.applied());
                out.addProperty("outcome", result.outcome());
                out.addProperty("observedBefore", result.observedBefore());
                out.addProperty("observedAfter", result.observedAfter());
                out.addProperty("applyPhysics", result.applyPhysics());
                out.addProperty("worldTick", result.worldTick());
                out.addProperty("executedOnPrimaryThread", result.executedOnPrimaryThread());
                out.addProperty("threadName", result.threadName());
                out.addProperty("mutationSeq", result.mutationSeq());
                return out;
            }

            @Override
            public JsonObject handleCheckpointStatus() {
                JsonObject out = cpManager.getStartupReport().toJson();
                out.addProperty("serverInstanceId", cpManager.getServerInstanceId());
                out.addProperty("canonicalWorldId", canonicalId);
                out.addProperty("mutationCount", ops.getMutationCount());
                return out;
            }
        };
    }

    private void failSafely(String code, String message, Throwable cause) {
        this.initializedSuccessfully = false;
        if (cause != null) {
            getLogger().log(
                    Level.SEVERE,
                    "[VoxelMindBridge] INIT_FAILED code=" + code + " reason=" + message,
                    cause);
        } else {
            getLogger().severe(
                    "[VoxelMindBridge] INIT_FAILED code=" + code + " reason=" + message);
        }
        getServer().getPluginManager().disablePlugin(this);
    }

    public static ValidationResult validateRuntimeEnvironment(
            int javaMajorVersion,
            String actualMinecraftVersion,
            String expectedMinecraftVersion) {
        if (javaMajorVersion != REQUIRED_JAVA_MAJOR_VERSION) {
            return ValidationResult.fail(
                    "UNSUPPORTED_JAVA_VERSION",
                    "VoxelMindBridge M3 requires Java "
                            + REQUIRED_JAVA_MAJOR_VERSION
                            + ", but detected Java "
                            + javaMajorVersion);
        }
        if (actualMinecraftVersion == null || actualMinecraftVersion.isBlank()) {
            return ValidationResult.fail(
                    "UNSUPPORTED_MINECRAFT_VERSION",
                    "Server reported an empty Minecraft version");
        }
        String targetVersion = (expectedMinecraftVersion == null || expectedMinecraftVersion.isBlank())
                ? SUPPORTED_MINECRAFT_VERSION
                : expectedMinecraftVersion;
        if (!Objects.equals(actualMinecraftVersion.trim(), targetVersion.trim())) {
            return ValidationResult.fail(
                    "UNSUPPORTED_MINECRAFT_VERSION",
                    "Expected Minecraft " + targetVersion + ", but server is running " + actualMinecraftVersion);
        }
        return ValidationResult.success();
    }

    public static List<String> findUnexpectedPlugins(List<String> loadedPluginNames, String selfName) {
        if (loadedPluginNames == null || loadedPluginNames.isEmpty()) {
            return Collections.emptyList();
        }
        List<String> unexpected = new ArrayList<>();
        for (String name : loadedPluginNames) {
            if (name != null && !name.equals(selfName)) {
                unexpected.add(name);
            }
        }
        Collections.sort(unexpected);
        return Collections.unmodifiableList(unexpected);
    }

    public static BootstrapConfig loadBootstrapConfig(Path configPath) throws IOException {
        if (configPath == null || !Files.exists(configPath)) {
            return BootstrapConfig.defaults();
        }
        if (!Files.isRegularFile(configPath)) {
            throw new IllegalArgumentException("Config path is not a regular file: " + configPath);
        }
        Properties props = new Properties();
        try (InputStream in = Files.newInputStream(configPath)) {
            props.load(in);
        }
        return parseBootstrapConfig(props);
    }

    public static BootstrapConfig parseBootstrapConfig(Properties props) {
        if (props == null) {
            return BootstrapConfig.defaults();
        }
        for (String key : props.stringPropertyNames()) {
            if (!ALLOWED_CONFIG_KEYS.contains(key)) {
                throw new IllegalArgumentException("Unknown bootstrap config key: " + key);
            }
        }
        String mode = props.getProperty("mode", "bootstrap-only").trim();
        if (!ALLOWED_MODES.contains(mode)) {
            throw new IllegalArgumentException(
                    "Unsupported mode '" + mode + "' (allowed: " + ALLOWED_MODES + ")");
        }
        String expectedMc = props.getProperty("expectedMinecraftVersion", SUPPORTED_MINECRAFT_VERSION).trim();
        if (!SUPPORTED_MINECRAFT_VERSION.equals(expectedMc)) {
            throw new IllegalArgumentException(
                    "Unsupported expectedMinecraftVersion '"
                            + expectedMc
                            + "' (pinned: "
                            + SUPPORTED_MINECRAFT_VERSION
                            + ")");
        }
        String isolationPolicy = props.getProperty("unexpectedPluginPolicy", "warn").trim();
        if (!ALLOWED_ISOLATION_POLICIES.contains(isolationPolicy)) {
            throw new IllegalArgumentException(
                    "Unsupported unexpectedPluginPolicy '"
                            + isolationPolicy
                            + "' (allowed: "
                            + ALLOWED_ISOLATION_POLICIES
                            + ")");
        }

        String runtimeDir = props.getProperty("runtimeDir", "").trim();
        String dataDir = props.getProperty("dataDir", "").trim();
        String worldName = props.getProperty("worldName", "world").trim();
        String pocPlanId = props.getProperty("pocPlanId", DEFAULT_POC_PLAN_ID).trim();
        String pocApprovalToken = props.getProperty("pocApprovalToken", "").trim();

        if ("poc-03".equals(mode)) {
            if (runtimeDir.isEmpty() || dataDir.isEmpty()) {
                throw new IllegalArgumentException("mode=poc-03 requires runtimeDir and dataDir");
            }
            if (worldName.isEmpty() || pocPlanId.isEmpty() || pocApprovalToken.isEmpty()) {
                throw new IllegalArgumentException(
                        "mode=poc-03 requires non-empty worldName, pocPlanId, and pocApprovalToken");
            }
        }

        return new BootstrapConfig(
                mode, expectedMc, isolationPolicy, runtimeDir, dataDir, worldName, pocPlanId, pocApprovalToken);
    }

    public record BootstrapConfig(
            String mode,
            String expectedMinecraftVersion,
            String unexpectedPluginPolicy,
            String runtimeDir,
            String dataDir,
            String worldName,
            String pocPlanId,
            String pocApprovalToken) {
        public static BootstrapConfig defaults() {
            return new BootstrapConfig(
                    "bootstrap-only",
                    SUPPORTED_MINECRAFT_VERSION,
                    "warn",
                    "",
                    "",
                    "world",
                    DEFAULT_POC_PLAN_ID,
                    "");
        }
    }

    public record ValidationResult(boolean ok, String code, String message) {
        public static ValidationResult success() {
            return new ValidationResult(true, "OK", "OK");
        }

        public static ValidationResult fail(String code, String message) {
            return new ValidationResult(false, code, message);
        }
    }
}
