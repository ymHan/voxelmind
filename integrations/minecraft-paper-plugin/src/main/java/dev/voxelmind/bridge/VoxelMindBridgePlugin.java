package dev.voxelmind.bridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.ipc.BridgeUdsServer;
import dev.voxelmind.bridge.ledger.BridgeLedger;
import dev.voxelmind.bridge.ledger.DurableWriteCoordinator;
import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.ledger.OwnershipLedger;
import dev.voxelmind.bridge.ledger.SessionFenceStore;
import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.ExclusiveEditingGuard;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.security.TestFaultHook;
import dev.voxelmind.bridge.world.BlockMutationResult;
import dev.voxelmind.bridge.world.ConditionalBlockWriter;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.RegionReader;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.logging.Level;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.event.HandlerList;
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

    private static final Set<String> ALLOWED_MODES =
            Set.of("bootstrap-only", "poc-03", "read-only", "conditional-write", "bridge-v1");
    private static final Set<String> ALLOWED_ISOLATION_POLICIES = Set.of("warn", "fail");
    private static final Set<String> ALLOWED_CONFIG_KEYS = Set.of(
            "mode",
            "expectedMinecraftVersion",
            "unexpectedPluginPolicy",
            "runtimeDir",
            "dataDir",
            "worldName",
            "expectedCanonicalWorldId",
            "pocPlanId",
            "pocApprovalToken",
            "authorizedPlanId",
            "writeApprovalToken",
            "allowedWriteBounds",
            "checkpointRegion",
            "testFaultHookEnabled",
            "testFaultHookPoint");

    private volatile boolean initializedSuccessfully = false;
    private volatile BootstrapConfig activeConfig;
    private volatile PocWorldOperations worldOps;
    private volatile ShutdownCheckpointManager checkpointManager;
    private volatile WorldIdentityService worldIdentityService;
    private volatile EvidenceSigner evidenceSigner;
    private volatile RegionReader regionReader;
    private volatile ExclusiveEditingGuard exclusiveGuard;
    private volatile ConditionalBlockWriter conditionalWriter;
    private volatile DurableWriteCoordinator durableCoordinator;
    private volatile TestFaultHook activeFaultHook = TestFaultHook.NOOP;
    private volatile BridgeUdsServer udsServer;
    private volatile String canonicalWorldId;

    @Override
    public void onEnable() {
        this.initializedSuccessfully = false;
        this.activeConfig = null;
        this.worldOps = null;
        this.checkpointManager = null;
        this.worldIdentityService = null;
        this.evidenceSigner = null;
        this.regionReader = null;
        this.exclusiveGuard = null;
        this.conditionalWriter = null;
        this.durableCoordinator = null;
        this.activeFaultHook = TestFaultHook.NOOP;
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
        } else if ("read-only".equals(config.mode())) {
            try {
                startReadOnlyServices(config);
            } catch (Exception ex) {
                if (this.udsServer != null) {
                    this.udsServer.stop();
                    this.udsServer = null;
                }
                failSafely(
                        "READ_ONLY_INIT_FAILED",
                        "Failed to initialize Stage 04 read-only observation bridge: " + ex.getMessage(),
                        ex);
                return;
            }
        } else if ("conditional-write".equals(config.mode())) {
            try {
                startConditionalWriteServices(config, loadedPluginNames, unexpectedPlugins.size());
            } catch (Exception ex) {
                if (this.udsServer != null) {
                    this.udsServer.stop();
                    this.udsServer = null;
                }
                if (this.exclusiveGuard != null) {
                    HandlerList.unregisterAll(this.exclusiveGuard);
                    this.exclusiveGuard = null;
                }
                failSafely(
                        "CONDITIONAL_WRITE_INIT_FAILED",
                        "Failed to initialize Stage 05 conditional-write bridge: " + ex.getMessage(),
                        ex);
                return;
            }
        } else if ("bridge-v1".equals(config.mode())) {
            try {
                startBridgeV1Services(config, loadedPluginNames, unexpectedPlugins.size());
            } catch (Exception ex) {
                if (this.udsServer != null) {
                    this.udsServer.stop();
                    this.udsServer = null;
                }
                if (this.exclusiveGuard != null) {
                    HandlerList.unregisterAll(this.exclusiveGuard);
                    this.exclusiveGuard = null;
                }
                failSafely(
                        "BRIDGE_V1_INIT_FAILED",
                        "Failed to initialize Stage 06 bridge-v1 durable ledger services: " + ex.getMessage(),
                        ex);
                return;
            }
        }

        this.initializedSuccessfully = true;
        String ipcMode = switch (config.mode()) {
            case "poc-03" -> "uds-poc-03";
            case "read-only" -> "uds-read-only";
            case "conditional-write" -> "uds-conditional-write";
            case "bridge-v1" -> "uds-bridge-v1";
            default -> "disabled";
        };
        getLogger().info(
                "[VoxelMindBridge] ENABLED name=" + pluginName
                        + " version=" + pluginVersion
                        + " mode=" + config.mode()
                        + " minecraftVersion=" + minecraftVersion
                        + " javaMajor=" + javaMajor
                        + " unexpectedPlugins=" + unexpectedPlugins.size()
                        + " worldMutations=0"
                        + " ipc=" + ipcMode);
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

        ExclusiveEditingGuard guard = this.exclusiveGuard;
        this.exclusiveGuard = null;
        if (guard != null) {
            HandlerList.unregisterAll(guard);
        }

        if (wasInitialized
                && this.activeConfig != null
                && ("conditional-write".equals(this.activeConfig.mode())
                        || "bridge-v1".equals(this.activeConfig.mode()))
                && this.checkpointManager != null
                && this.worldIdentityService != null) {
            try {
                if ("bridge-v1".equals(this.activeConfig.mode()) && this.activeFaultHook != null) {
                    this.activeFaultHook.checkpoint("BEFORE_SHUTDOWN_CHECKPOINT", "shutdown");
                }
                World world = this.worldIdentityService.requireBoundWorldOnMainThread();
                WorldIdentityService.WorldIdentity liveId =
                        this.worldIdentityService.readLiveIdentityOnMainThread();
                PocWorldOperations.RegionBounds cpRegion = this.activeConfig.checkpointRegion();
                RegionReader.RawScanResult finalScan =
                        RegionReader.scanSingleTick(createBukkitReadSource(world), cpRegion);
                String stateHash = RegionReader.computeSnapshotHash(
                        liveId.canonicalWorldId(), cpRegion, finalScan.cells());
                world.save();
                Map<String, String> mcaHashes = ShutdownCheckpointManager.hashRegionMcaFiles(
                        world.getWorldFolder().toPath(), cpRegion);
                long mutations = this.durableCoordinator != null
                        ? this.durableCoordinator.getAppliedMutationCount()
                        : (this.conditionalWriter != null ? this.conditionalWriter.getAppliedMutationCount() : 0L);
                this.checkpointManager.writeCleanShutdownCheckpoint(
                        liveId.worldUid(),
                        liveId.dimensionKey(),
                        liveId.canonicalWorldId(),
                        cpRegion,
                        stateHash,
                        mcaHashes,
                        mutations);
                getLogger().info(
                        "[VoxelMindBridge] CHECKPOINT_SAVED bootSeq="
                                + this.checkpointManager.getCurrentBootSeq()
                                + " regionStateHash="
                                + stateHash
                                + " mcaCount="
                                + mcaHashes.size()
                                + " mutations="
                                + mutations);
            } catch (Exception ex) {
                getLogger().log(
                        Level.SEVERE,
                        "[VoxelMindBridge] CHECKPOINT_SAVE_FAILED reason=" + ex.getMessage(),
                        ex);
            }
        } else if (wasInitialized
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

    private void startBridgeV1Services(
            BootstrapConfig config, List<String> loadedPluginNames, int unexpectedPluginCount)
            throws IOException {
        Path runtimeDir = Path.of(config.runtimeDir());
        Path dataDir = Path.of(config.dataDir());

        WorldIdentityService identity = WorldIdentityService.loadOrCreate(dataDir);
        WorldIdentityService.WorldIdentity bound = identity.bindWorldOnMainThread(
                config.worldName(), config.expectedCanonicalWorldId());
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dataDir, identity.getServerInstanceId());
        RegionReader reader = new RegionReader(this, identity, signer);

        World boundWorld = identity.requireBoundWorldOnMainThread();
        PocWorldOperations.RegionBounds cpRegion = config.checkpointRegion();
        RegionReader.RawScanResult initialScan =
                RegionReader.scanSingleTick(createBukkitReadSource(boundWorld), cpRegion);
        String initialHash = RegionReader.computeSnapshotHash(
                bound.canonicalWorldId(), cpRegion, initialScan.cells());
        Map<String, String> observedMca = ShutdownCheckpointManager.hashRegionMcaFiles(
                boundWorld.getWorldFolder().toPath(), cpRegion);

        ShutdownCheckpointManager cpManager = new ShutdownCheckpointManager(dataDir);
        cpManager.ensureServerInstanceId();
        ShutdownCheckpointManager.ContinuityReport continuity = cpManager.evaluateAndBeginSession(
                bound.worldUid(),
                bound.dimensionKey(),
                bound.canonicalWorldId(),
                cpRegion,
                initialHash,
                observedMca,
                unexpectedPluginCount);

        SessionFenceStore fenceStore = SessionFenceStore.loadOrCreate(dataDir, bound.serverInstanceId());
        Path ledgerInitMarker = dataDir.resolve("bridge-ledger.initialized");
        boolean expectExistingLedger = Files.exists(ledgerInitMarker);
        BridgeLedger bridgeLedger = BridgeLedger.open(
                dataDir,
                bound.serverInstanceId(),
                bound.canonicalWorldId(),
                bound.worldUid(),
                expectExistingLedger);
        if (!expectExistingLedger && !bridgeLedger.isCorrupted()) {
            FilesystemSecurity.writeFileAtomic0600(
                    ledgerInitMarker, ("1\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }

        OwnershipLedger ownershipLedger = OwnershipLedger.open(
                dataDir, bound.serverInstanceId(), bound.canonicalWorldId(), bound.worldUid());

        ExclusiveEditingGuard.ServerIsolationSnapshot isolation =
                ExclusiveEditingGuard.readServerIsolationSnapshot(
                        getServer().getIp(),
                        getServer().getOnlineMode(),
                        getServer().hasWhitelist(),
                        getServer().isWhitelistEnforced(),
                        getServer().getMaxPlayers(),
                        loadedPluginNames,
                        Path.of("server.properties"));

        ExclusiveEditingGuard guard = new ExclusiveEditingGuard(
                getPluginMeta().getName(),
                UUID.fromString(bound.worldUid()),
                isolation,
                continuity,
                getLogger());
        getServer().getPluginManager().registerEvents(guard, this);

        // If startup continuity or exclusive guard is broken, durably invalidate ALL prior ownership immediately!
        if (!guard.isExclusiveEditingIntact() || !continuity.exclusiveContinuityIntact()) {
            String reason = !continuity.exclusiveContinuityIntact()
                    ? "STARTUP_CONTINUITY_BROKEN:" + continuity.code()
                    : "STARTUP_EXCLUSIVE_BROKEN:"
                            + (guard.getFirstTaint() != null ? guard.getFirstTaint().code() : "UNKNOWN");
            int invalidated = ownershipLedger.invalidateAllValid(reason);
            getLogger().warning(
                    "[VoxelMindBridge] STARTUP_OWNERSHIP_INVALIDATED reason="
                            + reason
                            + " invalidatedCount="
                            + invalidated);
        }

        TestFaultHook faultHook = TestFaultHook.armIfConfigured(
                config.testFaultHookEnabled(), config.testFaultHookPoint(), getLogger());

        DurableWriteCoordinator coordinator = new DurableWriteCoordinator(
                this,
                identity,
                signer,
                guard,
                cpManager,
                bridgeLedger,
                fenceStore,
                ownershipLedger,
                config.authorizedPlanId(),
                config.writeApprovalToken(),
                config.allowedWriteBounds(),
                faultHook,
                getLogger());

        this.worldIdentityService = identity;
        this.evidenceSigner = signer;
        this.regionReader = reader;
        this.checkpointManager = cpManager;
        this.exclusiveGuard = guard;
        this.durableCoordinator = coordinator;
        this.activeFaultHook = faultHook;
        this.canonicalWorldId = bound.canonicalWorldId();

        getLogger().info(
                "[VoxelMindBridge] WORLD_IDENTITY"
                        + " canonicalWorldId=" + bound.canonicalWorldId()
                        + " serverInstanceId=" + bound.serverInstanceId()
                        + " worldUid=" + bound.worldUid()
                        + " dimensionKey=" + bound.dimensionKey()
                        + " worldName=" + bound.worldName()
                        + " minY=" + bound.minY()
                        + " maxY=" + bound.maxY()
                        + " causalSeq=" + signer.getLastIssuedCausalSeq());

        getLogger().info(
                "[VoxelMindBridge] BRIDGE_V1_READY"
                        + " intact=" + guard.isExclusiveEditingIntact()
                        + " continuityCode=" + continuity.code()
                        + " bootSeq=" + continuity.currentBootSeq()
                        + " ledgersHealthy=" + coordinator.areLedgersHealthy()
                        + " ledgerRecords=" + bridgeLedger.getRecordCount()
                        + " priorCrashInProgress=" + bridgeLedger.getPriorCrashInProgressCount()
                        + " activeOwnership=" + ownershipLedger.getActiveValidCount()
                        + " minAcceptedSessionEpoch=" + fenceStore.getMinAcceptedSessionEpoch()
                        + " faultHookArmed=" + faultHook.isArmed());

        BridgeUdsServer server = new BridgeUdsServer(
                runtimeDir,
                getLogger(),
                BridgeUdsServer.BridgeMode.BRIDGE_V1,
                createBridgeV1Dispatcher(identity, signer, reader, cpManager, guard, coordinator),
                fenceStore);
        server.start();
        this.udsServer = server;
    }

    private BridgeUdsServer.BridgeRequestDispatcher createBridgeV1Dispatcher(
            WorldIdentityService identity,
            EvidenceSigner signer,
            RegionReader reader,
            ShutdownCheckpointManager cpManager,
            ExclusiveEditingGuard guard,
            DurableWriteCoordinator coordinator) {
        return new BridgeUdsServer.BridgeRequestDispatcher() {
            @Override
            public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                String expectedCanonical = BridgeProtocol.requireNonEmptyString(payload, "expectedCanonicalWorldId");
                WorldIdentityService.WorldIdentity live = callMainThread(identity::readLiveIdentityOnMainThread);
                WorldIdentityService.verifyExpectedCanonicalWorldId(expectedCanonical, live.canonicalWorldId());
                return BridgeUdsServer.buildBridgeV1HandshakeValue(
                        live,
                        sessionEpoch,
                        coordinator.getSessionFenceStore().getMinAcceptedSessionEpoch(),
                        signer.getLastIssuedCausalSeq(),
                        guard,
                        cpManager.getStartupReport(),
                        coordinator.areLedgersHealthy());
            }

            @Override
            public JsonObject handleHealth(long sessionEpoch) {
                HealthSnapshot snap = callMainThread(() -> {
                    WorldIdentityService.WorldIdentity live = identity.readLiveIdentityOnMainThread();
                    Plugin[] plugins = getServer().getPluginManager().getPlugins();
                    List<String> names = new ArrayList<>(plugins.length);
                    for (Plugin p : plugins) {
                        names.add(p.getName());
                    }
                    int unexpected = findUnexpectedPlugins(names, getPluginMeta().getName()).size();
                    return new HealthSnapshot(live, plugins.length, unexpected);
                });

                JsonObject out = new JsonObject();
                out.addProperty("ready", initializedSuccessfully);
                out.addProperty("mode", "bridge-v1");
                out.addProperty("sessionEpoch", sessionEpoch);
                out.addProperty(
                        "minAcceptedSessionEpoch",
                        coordinator.getSessionFenceStore().getMinAcceptedSessionEpoch());
                out.addProperty("canonicalWorldId", snap.identity().canonicalWorldId());
                out.addProperty("worldUid", snap.identity().worldUid());
                out.addProperty("dimensionKey", snap.identity().dimensionKey());
                out.addProperty("worldName", snap.identity().worldName());
                out.addProperty("exclusiveEditing", guard.isExclusiveEditingIntact());
                out.addProperty("exclusiveEditingStatus", guard.getStatusLabel());
                out.add("exclusiveGuardStatus", guard.toStatusJson());
                out.add("checkpointStatus", cpManager.getStartupReport().toJson());
                out.addProperty("ledgersHealthy", coordinator.areLedgersHealthy());
                out.addProperty("bridgeLedgerCorrupted", coordinator.getBridgeLedger().isCorrupted());
                out.addProperty("ownershipLedgerCorrupted", coordinator.getOwnershipLedger().isCorrupted());
                out.addProperty("ledgerRecordCount", coordinator.getBridgeLedger().getRecordCount());
                out.addProperty("activeOwnershipCount", coordinator.getOwnershipLedger().getActiveValidCount());
                out.addProperty("causalSeq", signer.getLastIssuedCausalSeq());
                out.addProperty("appliedMutationCount", coordinator.getAppliedMutationCount());
                out.addProperty("pluginCount", snap.pluginCount());
                out.addProperty("unexpectedPluginCount", snap.unexpectedPluginCount());
                out.addProperty("worldLoaded", true);
                out.addProperty("productWriteReady", false);
                return out;
            }

            @Override
            public JsonObject handleWorldReadRegion(JsonObject payload, long sessionEpoch) {
                String requestedWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String observationId = BridgeProtocol.requireNonEmptyString(payload, "observationId");
                String startedAt = BridgeProtocol.requireNonEmptyString(payload, "startedAt");
                JsonObject regionObj = payload.getAsJsonObject("region");
                if (regionObj == null) {
                    throw new IllegalArgumentException("Missing region object");
                }
                PocWorldOperations.RegionBounds region = PocWorldOperations.parseRegionFromJson(regionObj);
                RegionReader.ReadRegionResult result = reader.readRegionFromWorker(
                        new RegionReader.ReadRegionRequest(requestedWorldUid, region, observationId, startedAt));
                return result.toJson();
            }

            @Override
            public JsonObject handleWorldApplyBlock(
                    JsonObject payload,
                    long sessionEpoch,
                    ConditionalBlockWriter.SessionLivenessCheck sessionLiveness) {
                String reqServerId = BridgeProtocol.requireNonEmptyString(payload, "serverInstanceId");
                String reqCanonical = BridgeProtocol.requireNonEmptyString(payload, "canonicalWorldId");
                String reqWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String reqDimension = BridgeProtocol.requireNonEmptyString(payload, "dimensionKey");
                long reqEpoch = BridgeProtocol.requireExactLong(payload, "sessionEpoch");
                String reqPlanId = BridgeProtocol.requireNonEmptyString(payload, "authorizedPlanId");
                String reqApprovalToken = BridgeProtocol.requireNonEmptyString(payload, "writeApprovalToken");
                String taskId = BridgeProtocol.requireNonEmptyString(payload, "taskId");
                String executionId = BridgeProtocol.requireNonEmptyString(payload, "executionId");
                String operationId = BridgeProtocol.requireNonEmptyString(payload, "operationId");

                JsonElement posEl = payload.get("position");
                if (posEl == null || !posEl.isJsonObject()) {
                    throw new IllegalArgumentException("Missing position object");
                }
                JsonObject pos = posEl.getAsJsonObject();
                BridgeProtocol.validateAllowedKeys(pos, Set.of("x", "y", "z"), "position");
                int x = BridgeProtocol.requireExactInt(pos, "x");
                int y = BridgeProtocol.requireExactInt(pos, "y");
                int z = BridgeProtocol.requireExactInt(pos, "z");

                String before = BridgeProtocol.requireNonEmptyString(payload, "before");
                String after = BridgeProtocol.requireNonEmptyString(payload, "after");

                Map<String, String> blockStateProps = Map.of();
                if (payload.has("blockState") && !payload.get("blockState").isJsonNull()) {
                    JsonElement bsEl = payload.get("blockState");
                    if (!bsEl.isJsonObject()) {
                        throw new IllegalArgumentException("blockState must be a JSON object when provided");
                    }
                    Map<String, String> parsedProps = new LinkedHashMap<>();
                    for (Map.Entry<String, JsonElement> entry : bsEl.getAsJsonObject().entrySet()) {
                        if (!entry.getValue().isJsonPrimitive()
                                || !entry.getValue().getAsJsonPrimitive().isString()) {
                            throw new IllegalArgumentException(
                                    "blockState property values must be strings: " + entry.getKey());
                        }
                        parsedProps.put(entry.getKey(), entry.getValue().getAsString());
                    }
                    blockStateProps = Collections.unmodifiableMap(parsedProps);
                }

                DurableWriteCoordinator.RecoveryGuardInput recoveryGuard = null;
                if (payload.has("recoveryGuard") && !payload.get("recoveryGuard").isJsonNull()) {
                    JsonElement rgEl = payload.get("recoveryGuard");
                    if (!rgEl.isJsonObject()) {
                        throw new IllegalArgumentException("recoveryGuard must be a JSON object");
                    }
                    JsonObject rgObj = rgEl.getAsJsonObject();
                    BridgeProtocol.validateAllowedKeys(
                            rgObj,
                            Set.of("sourceTaskId", "sourceOperationId", "ownershipEvidence"),
                            "recoveryGuard");
                    recoveryGuard = new DurableWriteCoordinator.RecoveryGuardInput(
                            BridgeProtocol.requireNonEmptyString(rgObj, "sourceTaskId"),
                            BridgeProtocol.requireNonEmptyString(rgObj, "sourceOperationId"),
                            BridgeProtocol.requireNonEmptyString(rgObj, "ownershipEvidence"));
                }

                return coordinator.applyBlockFromWorker(
                        new DurableWriteCoordinator.ApplyBlockRequest(
                                reqServerId,
                                reqCanonical,
                                reqWorldUid,
                                reqDimension,
                                reqEpoch,
                                reqPlanId,
                                reqApprovalToken,
                                taskId,
                                executionId,
                                operationId,
                                x,
                                y,
                                z,
                                before,
                                after,
                                blockStateProps,
                                recoveryGuard),
                        sessionLiveness);
            }

            @Override
            public JsonObject handleWorldResolveWrite(
                    JsonObject payload, long sessionEpoch, Runnable closeOtherActiveSessions) {
                String reqWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String reqCanonical = payload.has("canonicalWorldId") && !payload.get("canonicalWorldId").isJsonNull()
                        ? BridgeProtocol.requireNonEmptyString(payload, "canonicalWorldId")
                        : null;
                String opId = BridgeProtocol.requireNonEmptyString(payload, "operationId");
                boolean fencePrior = BridgeProtocol.requireBoolean(payload, "fencePriorSessions");
                return coordinator.resolveWriteFromWorker(
                        new DurableWriteCoordinator.ResolveWriteRequest(
                                reqWorldUid, reqCanonical, opId, fencePrior),
                        sessionEpoch,
                        closeOtherActiveSessions);
            }

            @Override
            public JsonObject handleWorldVerifyOwnership(JsonObject payload, long sessionEpoch) {
                String reqServerId = BridgeProtocol.requireNonEmptyString(payload, "serverInstanceId");
                String reqCanonical = BridgeProtocol.requireNonEmptyString(payload, "canonicalWorldId");
                String reqWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String reqDimension = BridgeProtocol.requireNonEmptyString(payload, "dimensionKey");
                String sourceTaskId = BridgeProtocol.requireNonEmptyString(payload, "sourceTaskId");
                String sourceOpId = BridgeProtocol.requireNonEmptyString(payload, "sourceOperationId");
                String block = BridgeProtocol.requireNonEmptyString(payload, "block");
                String evidence = BridgeProtocol.requireNonEmptyString(payload, "ownershipEvidence");

                JsonElement posEl = payload.get("position");
                if (posEl == null || !posEl.isJsonObject()) {
                    throw new IllegalArgumentException("Missing position object");
                }
                JsonObject pos = posEl.getAsJsonObject();
                BridgeProtocol.validateAllowedKeys(pos, Set.of("x", "y", "z"), "position");
                int x = BridgeProtocol.requireExactInt(pos, "x");
                int y = BridgeProtocol.requireExactInt(pos, "y");
                int z = BridgeProtocol.requireExactInt(pos, "z");

                return coordinator.verifyOwnershipFromWorker(
                        new DurableWriteCoordinator.VerifyOwnershipRequest(
                                reqServerId,
                                reqCanonical,
                                reqWorldUid,
                                reqDimension,
                                sourceTaskId,
                                sourceOpId,
                                x,
                                y,
                                z,
                                block,
                                evidence));
            }
        };
    }

    private void startConditionalWriteServices(
            BootstrapConfig config, List<String> loadedPluginNames, int unexpectedPluginCount)
            throws IOException {
        Path runtimeDir = Path.of(config.runtimeDir());
        Path dataDir = Path.of(config.dataDir());

        WorldIdentityService identity = WorldIdentityService.loadOrCreate(dataDir);
        WorldIdentityService.WorldIdentity bound = identity.bindWorldOnMainThread(
                config.worldName(), config.expectedCanonicalWorldId());
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dataDir, identity.getServerInstanceId());
        RegionReader reader = new RegionReader(this, identity, signer);

        World boundWorld = identity.requireBoundWorldOnMainThread();
        PocWorldOperations.RegionBounds cpRegion = config.checkpointRegion();
        RegionReader.RawScanResult initialScan =
                RegionReader.scanSingleTick(createBukkitReadSource(boundWorld), cpRegion);
        String initialHash = RegionReader.computeSnapshotHash(
                bound.canonicalWorldId(), cpRegion, initialScan.cells());
        Map<String, String> observedMca = ShutdownCheckpointManager.hashRegionMcaFiles(
                boundWorld.getWorldFolder().toPath(), cpRegion);

        ShutdownCheckpointManager cpManager = new ShutdownCheckpointManager(dataDir);
        cpManager.ensureServerInstanceId();
        ShutdownCheckpointManager.ContinuityReport continuity = cpManager.evaluateAndBeginSession(
                bound.worldUid(),
                bound.dimensionKey(),
                bound.canonicalWorldId(),
                cpRegion,
                initialHash,
                observedMca,
                unexpectedPluginCount);

        ExclusiveEditingGuard.ServerIsolationSnapshot isolation =
                ExclusiveEditingGuard.readServerIsolationSnapshot(
                        getServer().getIp(),
                        getServer().getOnlineMode(),
                        getServer().hasWhitelist(),
                        getServer().isWhitelistEnforced(),
                        getServer().getMaxPlayers(),
                        loadedPluginNames,
                        Path.of("server.properties"));

        ExclusiveEditingGuard guard = new ExclusiveEditingGuard(
                getPluginMeta().getName(),
                UUID.fromString(bound.worldUid()),
                isolation,
                continuity,
                getLogger());
        getServer().getPluginManager().registerEvents(guard, this);

        ConditionalBlockWriter writer = new ConditionalBlockWriter(
                this,
                identity,
                signer,
                guard,
                config.authorizedPlanId(),
                config.writeApprovalToken(),
                config.allowedWriteBounds());

        this.worldIdentityService = identity;
        this.evidenceSigner = signer;
        this.regionReader = reader;
        this.checkpointManager = cpManager;
        this.exclusiveGuard = guard;
        this.conditionalWriter = writer;
        this.canonicalWorldId = bound.canonicalWorldId();

        getLogger().info(
                "[VoxelMindBridge] WORLD_IDENTITY"
                        + " canonicalWorldId=" + bound.canonicalWorldId()
                        + " serverInstanceId=" + bound.serverInstanceId()
                        + " worldUid=" + bound.worldUid()
                        + " dimensionKey=" + bound.dimensionKey()
                        + " worldName=" + bound.worldName()
                        + " minY=" + bound.minY()
                        + " maxY=" + bound.maxY()
                        + " causalSeq=" + signer.getLastIssuedCausalSeq());

        getLogger().info(
                "[VoxelMindBridge] EXCLUSIVE_GUARD"
                        + " intact=" + guard.isExclusiveEditingIntact()
                        + " status=" + guard.getStatusLabel()
                        + " continuityCode=" + continuity.code()
                        + " bootSeq=" + continuity.currentBootSeq()
                        + " authorizedZones=" + config.allowedWriteBounds().size());

        BridgeUdsServer server = new BridgeUdsServer(
                runtimeDir,
                getLogger(),
                BridgeUdsServer.BridgeMode.CONDITIONAL_WRITE,
                createConditionalWriteDispatcher(identity, signer, reader, cpManager, guard, writer));
        server.start();
        this.udsServer = server;
    }

    private BridgeUdsServer.BridgeRequestDispatcher createConditionalWriteDispatcher(
            WorldIdentityService identity,
            EvidenceSigner signer,
            RegionReader reader,
            ShutdownCheckpointManager cpManager,
            ExclusiveEditingGuard guard,
            ConditionalBlockWriter writer) {
        return new BridgeUdsServer.BridgeRequestDispatcher() {
            @Override
            public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                String expectedCanonical = BridgeProtocol.requireNonEmptyString(payload, "expectedCanonicalWorldId");
                WorldIdentityService.WorldIdentity live = callMainThread(identity::readLiveIdentityOnMainThread);
                WorldIdentityService.verifyExpectedCanonicalWorldId(expectedCanonical, live.canonicalWorldId());
                return BridgeUdsServer.buildConditionalWriteHandshakeValue(
                        live, sessionEpoch, signer.getLastIssuedCausalSeq(), guard, cpManager.getStartupReport());
            }

            @Override
            public JsonObject handleHealth(long sessionEpoch) {
                HealthSnapshot snap = callMainThread(() -> {
                    WorldIdentityService.WorldIdentity live = identity.readLiveIdentityOnMainThread();
                    Plugin[] plugins = getServer().getPluginManager().getPlugins();
                    List<String> names = new ArrayList<>(plugins.length);
                    for (Plugin p : plugins) {
                        names.add(p.getName());
                    }
                    int unexpected = findUnexpectedPlugins(names, getPluginMeta().getName()).size();
                    return new HealthSnapshot(live, plugins.length, unexpected);
                });

                JsonObject out = new JsonObject();
                out.addProperty("ready", initializedSuccessfully);
                out.addProperty("mode", "conditional-write");
                out.addProperty("sessionEpoch", sessionEpoch);
                out.addProperty("canonicalWorldId", snap.identity().canonicalWorldId());
                out.addProperty("worldUid", snap.identity().worldUid());
                out.addProperty("dimensionKey", snap.identity().dimensionKey());
                out.addProperty("worldName", snap.identity().worldName());
                out.addProperty("exclusiveEditing", guard.isExclusiveEditingIntact());
                out.addProperty("exclusiveEditingStatus", guard.getStatusLabel());
                out.add("exclusiveGuardStatus", guard.toStatusJson());
                out.add("checkpointStatus", cpManager.getStartupReport().toJson());
                out.addProperty("causalSeq", signer.getLastIssuedCausalSeq());
                out.addProperty("appliedMutationCount", writer.getAppliedMutationCount());
                out.addProperty("pluginCount", snap.pluginCount());
                out.addProperty("unexpectedPluginCount", snap.unexpectedPluginCount());
                out.addProperty("worldLoaded", true);
                out.addProperty("productWriteReady", false);
                return out;
            }

            @Override
            public JsonObject handleWorldReadRegion(JsonObject payload, long sessionEpoch) {
                String requestedWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String observationId = BridgeProtocol.requireNonEmptyString(payload, "observationId");
                String startedAt = BridgeProtocol.requireNonEmptyString(payload, "startedAt");
                JsonObject regionObj = payload.getAsJsonObject("region");
                if (regionObj == null) {
                    throw new IllegalArgumentException("Missing region object");
                }
                PocWorldOperations.RegionBounds region = PocWorldOperations.parseRegionFromJson(regionObj);
                RegionReader.ReadRegionResult result = reader.readRegionFromWorker(
                        new RegionReader.ReadRegionRequest(requestedWorldUid, region, observationId, startedAt));
                return result.toJson();
            }

            @Override
            public JsonObject handleWorldApplyBlock(
                    JsonObject payload,
                    long sessionEpoch,
                    ConditionalBlockWriter.SessionLivenessCheck sessionLiveness) {
                String reqServerId = BridgeProtocol.requireNonEmptyString(payload, "serverInstanceId");
                String reqCanonical = BridgeProtocol.requireNonEmptyString(payload, "canonicalWorldId");
                String reqWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String reqDimension = BridgeProtocol.requireNonEmptyString(payload, "dimensionKey");
                long reqEpoch = BridgeProtocol.requireExactLong(payload, "sessionEpoch");
                String reqPlanId = BridgeProtocol.requireNonEmptyString(payload, "authorizedPlanId");
                String reqApprovalToken = BridgeProtocol.requireNonEmptyString(payload, "writeApprovalToken");
                String taskId = BridgeProtocol.requireNonEmptyString(payload, "taskId");
                String executionId = BridgeProtocol.requireNonEmptyString(payload, "executionId");
                String operationId = BridgeProtocol.requireNonEmptyString(payload, "operationId");

                JsonElement posEl = payload.get("position");
                if (posEl == null || !posEl.isJsonObject()) {
                    throw new IllegalArgumentException("Missing position object");
                }
                JsonObject pos = posEl.getAsJsonObject();
                BridgeProtocol.validateAllowedKeys(pos, Set.of("x", "y", "z"), "position");
                int x = BridgeProtocol.requireExactInt(pos, "x");
                int y = BridgeProtocol.requireExactInt(pos, "y");
                int z = BridgeProtocol.requireExactInt(pos, "z");

                String before = BridgeProtocol.requireNonEmptyString(payload, "before");
                String after = BridgeProtocol.requireNonEmptyString(payload, "after");

                Map<String, String> blockStateProps = Map.of();
                if (payload.has("blockState") && !payload.get("blockState").isJsonNull()) {
                    JsonElement bsEl = payload.get("blockState");
                    if (!bsEl.isJsonObject()) {
                        throw new IllegalArgumentException("blockState must be a JSON object when provided");
                    }
                    Map<String, String> parsedProps = new LinkedHashMap<>();
                    for (Map.Entry<String, JsonElement> entry : bsEl.getAsJsonObject().entrySet()) {
                        if (!entry.getValue().isJsonPrimitive()
                                || !entry.getValue().getAsJsonPrimitive().isString()) {
                            throw new IllegalArgumentException(
                                    "blockState property values must be strings: " + entry.getKey());
                        }
                        parsedProps.put(entry.getKey(), entry.getValue().getAsString());
                    }
                    blockStateProps = Collections.unmodifiableMap(parsedProps);
                }

                BlockMutationResult result = writer.applyBlockFromWorker(
                        new ConditionalBlockWriter.ApplyBlockRequest(
                                reqServerId,
                                reqCanonical,
                                reqWorldUid,
                                reqDimension,
                                reqEpoch,
                                reqPlanId,
                                reqApprovalToken,
                                taskId,
                                executionId,
                                operationId,
                                x,
                                y,
                                z,
                                before,
                                after,
                                blockStateProps),
                        sessionLiveness);
                return result.toJson();
            }
        };
    }

    private static RegionReader.WorldBlockSource createBukkitReadSource(World world) {
        return new RegionReader.WorldBlockSource() {
            @Override
            public int getMinHeight() {
                return world.getMinHeight();
            }

            @Override
            public int getMaxHeight() {
                return world.getMaxHeight();
            }

            @Override
            public long getFullTime() {
                return world.getFullTime();
            }

            @Override
            public boolean isChunkLoaded(int chunkX, int chunkZ) {
                return world.isChunkLoaded(chunkX, chunkZ);
            }

            @Override
            public boolean loadChunkWithoutGenerating(int chunkX, int chunkZ) {
                return world.loadChunk(chunkX, chunkZ, false);
            }

            @Override
            public String getNamespacedBlockId(int x, int y, int z) {
                return world.getBlockAt(x, y, z).getType().getKey().toString();
            }
        };
    }

    private void startReadOnlyServices(BootstrapConfig config) throws IOException {
        Path runtimeDir = Path.of(config.runtimeDir());
        Path dataDir = Path.of(config.dataDir());

        WorldIdentityService identity = WorldIdentityService.loadOrCreate(dataDir);
        WorldIdentityService.WorldIdentity bound = identity.bindWorldOnMainThread(
                config.worldName(), config.expectedCanonicalWorldId());
        EvidenceSigner signer = EvidenceSigner.loadOrCreate(dataDir, identity.getServerInstanceId());
        RegionReader reader = new RegionReader(this, identity, signer);

        this.worldIdentityService = identity;
        this.evidenceSigner = signer;
        this.regionReader = reader;
        this.canonicalWorldId = bound.canonicalWorldId();

        getLogger().info(
                "[VoxelMindBridge] WORLD_IDENTITY"
                        + " canonicalWorldId=" + bound.canonicalWorldId()
                        + " serverInstanceId=" + bound.serverInstanceId()
                        + " worldUid=" + bound.worldUid()
                        + " dimensionKey=" + bound.dimensionKey()
                        + " worldName=" + bound.worldName()
                        + " minY=" + bound.minY()
                        + " maxY=" + bound.maxY()
                        + " causalSeq=" + signer.getLastIssuedCausalSeq());

        BridgeUdsServer server = new BridgeUdsServer(
                runtimeDir,
                getLogger(),
                BridgeUdsServer.BridgeMode.READ_ONLY,
                createReadOnlyDispatcher(identity, signer, reader));
        server.start();
        this.udsServer = server;
    }

    private BridgeUdsServer.BridgeRequestDispatcher createReadOnlyDispatcher(
            WorldIdentityService identity,
            EvidenceSigner signer,
            RegionReader reader) {
        return new BridgeUdsServer.BridgeRequestDispatcher() {
            @Override
            public JsonObject handleHandshake(JsonObject payload, long sessionEpoch) {
                String expectedCanonical = BridgeProtocol.requireNonEmptyString(payload, "expectedCanonicalWorldId");
                WorldIdentityService.WorldIdentity live = callMainThread(identity::readLiveIdentityOnMainThread);
                WorldIdentityService.verifyExpectedCanonicalWorldId(expectedCanonical, live.canonicalWorldId());
                return BridgeUdsServer.buildReadOnlyHandshakeValue(
                        live, sessionEpoch, signer.getLastIssuedCausalSeq());
            }

            @Override
            public JsonObject handleHealth(long sessionEpoch) {
                HealthSnapshot snap = callMainThread(() -> {
                    WorldIdentityService.WorldIdentity live = identity.readLiveIdentityOnMainThread();
                    Plugin[] plugins = getServer().getPluginManager().getPlugins();
                    List<String> names = new ArrayList<>(plugins.length);
                    for (Plugin p : plugins) {
                        names.add(p.getName());
                    }
                    int unexpected = findUnexpectedPlugins(names, getPluginMeta().getName()).size();
                    return new HealthSnapshot(live, plugins.length, unexpected);
                });

                JsonObject out = new JsonObject();
                out.addProperty("ready", initializedSuccessfully);
                out.addProperty("mode", "read-only");
                out.addProperty("sessionEpoch", sessionEpoch);
                out.addProperty("canonicalWorldId", snap.identity().canonicalWorldId());
                out.addProperty("worldUid", snap.identity().worldUid());
                out.addProperty("dimensionKey", snap.identity().dimensionKey());
                out.addProperty("worldName", snap.identity().worldName());
                out.addProperty("exclusiveEditing", false);
                out.addProperty("causalSeq", signer.getLastIssuedCausalSeq());
                out.addProperty("pluginCount", snap.pluginCount());
                out.addProperty("unexpectedPluginCount", snap.unexpectedPluginCount());
                out.addProperty("worldLoaded", true);
                return out;
            }

            @Override
            public JsonObject handleWorldReadRegion(JsonObject payload, long sessionEpoch) {
                String requestedWorldUid = BridgeProtocol.requireNonEmptyString(payload, "worldUid");
                String observationId = BridgeProtocol.requireNonEmptyString(payload, "observationId");
                String startedAt = BridgeProtocol.requireNonEmptyString(payload, "startedAt");
                JsonObject regionObj = payload.getAsJsonObject("region");
                if (regionObj == null) {
                    throw new IllegalArgumentException("Missing region object");
                }
                PocWorldOperations.RegionBounds region = PocWorldOperations.parseRegionFromJson(regionObj);
                RegionReader.ReadRegionResult result = reader.readRegionFromWorker(
                        new RegionReader.ReadRegionRequest(requestedWorldUid, region, observationId, startedAt));
                return result.toJson();
            }
        };
    }

    private <T> T callMainThread(Callable<T> task) {
        if (Bukkit.isPrimaryThread()) {
            throw new IllegalStateException("Refusing to block primary Minecraft server thread on Future.get()");
        }
        Future<T> future = Bukkit.getScheduler().callSyncMethod(this, task);
        try {
            return future.get(8_000L, TimeUnit.MILLISECONDS);
        } catch (TimeoutException ex) {
            throw new PocWorldOperations.BridgeOpException("TIMEOUT", "Paper main-thread request timed out");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new PocWorldOperations.BridgeOpException(
                    "CANCELLED", "Interrupted while awaiting Paper main-thread request");
        } catch (ExecutionException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof PocWorldOperations.BridgeOpException boe) {
                throw boe;
            }
            if (cause instanceof IllegalArgumentException iae) {
                throw iae;
            }
            throw new PocWorldOperations.BridgeOpException(
                    "INTERNAL_ERROR",
                    "Main-thread request failed: " + (cause != null ? cause.getMessage() : ex.getMessage()));
        }
    }

    private record HealthSnapshot(
            WorldIdentityService.WorldIdentity identity,
            int pluginCount,
            int unexpectedPluginCount) {}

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
        String isolationPolicyDefault =
                ("conditional-write".equals(mode) || "bridge-v1".equals(mode)) ? "fail" : "warn";
        String isolationPolicy = props.getProperty("unexpectedPluginPolicy", isolationPolicyDefault).trim();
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
        String expectedCanonicalWorldId = props.getProperty("expectedCanonicalWorldId", "").trim();
        String pocPlanId = props.getProperty("pocPlanId", DEFAULT_POC_PLAN_ID).trim();
        String pocApprovalToken = props.getProperty("pocApprovalToken", "").trim();
        String authorizedPlanId = props.getProperty("authorizedPlanId", "").trim();
        String writeApprovalToken = props.getProperty("writeApprovalToken", "").trim();
        String allowedWriteBoundsRaw = props.getProperty("allowedWriteBounds", "").trim();
        String checkpointRegionRaw = props.getProperty("checkpointRegion", "").trim();
        boolean testFaultHookEnabled = Boolean.parseBoolean(props.getProperty("testFaultHookEnabled", "false").trim());
        String testFaultHookPoint = props.getProperty("testFaultHookPoint", "").trim();

        if (!"bridge-v1".equals(mode)
                && (props.containsKey("testFaultHookEnabled") || props.containsKey("testFaultHookPoint"))) {
            throw new IllegalArgumentException(
                    "testFaultHook* config keys are only permitted in isolated bridge-v1 test mode");
        }

        List<PocWorldOperations.RegionBounds> allowedWriteBounds = List.of();
        PocWorldOperations.RegionBounds checkpointRegion = DEFAULT_POC_REGION;

        if ("poc-03".equals(mode)) {
            if (runtimeDir.isEmpty() || dataDir.isEmpty()) {
                throw new IllegalArgumentException("mode=poc-03 requires runtimeDir and dataDir");
            }
            if (worldName.isEmpty() || pocPlanId.isEmpty() || pocApprovalToken.isEmpty()) {
                throw new IllegalArgumentException(
                        "mode=poc-03 requires non-empty worldName, pocPlanId, and pocApprovalToken");
            }
        } else if ("read-only".equals(mode)) {
            if (runtimeDir.isEmpty() || dataDir.isEmpty() || worldName.isEmpty()) {
                throw new IllegalArgumentException(
                        "mode=read-only requires non-empty runtimeDir, dataDir, and worldName");
            }
            if (props.containsKey("pocPlanId")
                    || props.containsKey("pocApprovalToken")
                    || props.containsKey("authorizedPlanId")
                    || props.containsKey("writeApprovalToken")
                    || props.containsKey("allowedWriteBounds")
                    || props.containsKey("checkpointRegion")) {
                throw new IllegalArgumentException(
                        "mode=read-only forbids write config keys");
            }
        } else if ("conditional-write".equals(mode) || "bridge-v1".equals(mode)) {
            if (runtimeDir.isEmpty() || dataDir.isEmpty() || worldName.isEmpty()) {
                throw new IllegalArgumentException(
                        "mode=" + mode + " requires non-empty runtimeDir, dataDir, and worldName");
            }
            if (props.containsKey("pocPlanId") || props.containsKey("pocApprovalToken")) {
                throw new IllegalArgumentException(
                        "mode=" + mode + " forbids Stage 03 PoC config keys (pocPlanId, pocApprovalToken)");
            }
            if (authorizedPlanId.isEmpty() || writeApprovalToken.isEmpty() || allowedWriteBoundsRaw.isEmpty()) {
                throw new IllegalArgumentException(
                        "mode=" + mode
                                + " requires non-empty authorizedPlanId, writeApprovalToken, and allowedWriteBounds");
            }
            allowedWriteBounds = parseBoundsList(allowedWriteBoundsRaw);
            if (!checkpointRegionRaw.isEmpty()) {
                checkpointRegion = parseSingleBounds(checkpointRegionRaw);
                RegionReader.validateRegionLimits(checkpointRegion);
            }
            if (testFaultHookEnabled && !testFaultHookPoint.isEmpty()
                    && !TestFaultHook.VALID_POINTS.contains(testFaultHookPoint)) {
                throw new IllegalArgumentException("Unknown testFaultHookPoint: " + testFaultHookPoint);
            }
        }

        return new BootstrapConfig(
                mode,
                expectedMc,
                isolationPolicy,
                runtimeDir,
                dataDir,
                worldName,
                expectedCanonicalWorldId,
                pocPlanId,
                pocApprovalToken,
                authorizedPlanId,
                writeApprovalToken,
                allowedWriteBounds,
                checkpointRegion,
                testFaultHookEnabled,
                testFaultHookPoint);
    }

    public static List<PocWorldOperations.RegionBounds> parseBoundsList(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new IllegalArgumentException("allowedWriteBounds must be non-empty");
        }
        String[] parts = raw.split(";");
        List<PocWorldOperations.RegionBounds> result = new ArrayList<>(parts.length);
        for (String part : parts) {
            String trimmed = part.trim();
            if (trimmed.isEmpty()) {
                throw new IllegalArgumentException("allowedWriteBounds contains empty zone entry");
            }
            result.add(parseSingleBounds(trimmed));
        }
        return List.copyOf(result);
    }

    public static PocWorldOperations.RegionBounds parseSingleBounds(String raw) {
        String[] halves = raw.split(":");
        if (halves.length != 2) {
            throw new IllegalArgumentException(
                    "Region bounds must follow 'minX,minY,minZ:maxX,maxY,maxZ' format: " + raw);
        }
        int[] min = parseIntTriple(halves[0]);
        int[] max = parseIntTriple(halves[1]);
        if (min[0] > max[0] || min[1] > max[1] || min[2] > max[2]) {
            throw new IllegalArgumentException("Region bounds min must be <= max on every axis: " + raw);
        }
        return new PocWorldOperations.RegionBounds(min[0], min[1], min[2], max[0], max[1], max[2]);
    }

    private static int[] parseIntTriple(String raw) {
        String[] nums = raw.trim().split(",");
        if (nums.length != 3) {
            throw new IllegalArgumentException("Expected 3 comma-separated integers: " + raw);
        }
        try {
            return new int[] {
                Integer.parseInt(nums[0].trim()),
                Integer.parseInt(nums[1].trim()),
                Integer.parseInt(nums[2].trim())
            };
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("Invalid integer in bounds triple: " + raw, ex);
        }
    }

    public record BootstrapConfig(
            String mode,
            String expectedMinecraftVersion,
            String unexpectedPluginPolicy,
            String runtimeDir,
            String dataDir,
            String worldName,
            String expectedCanonicalWorldId,
            String pocPlanId,
            String pocApprovalToken,
            String authorizedPlanId,
            String writeApprovalToken,
            List<PocWorldOperations.RegionBounds> allowedWriteBounds,
            PocWorldOperations.RegionBounds checkpointRegion,
            boolean testFaultHookEnabled,
            String testFaultHookPoint) {
        public static BootstrapConfig defaults() {
            return new BootstrapConfig(
                    "bootstrap-only",
                    SUPPORTED_MINECRAFT_VERSION,
                    "warn",
                    "",
                    "",
                    "world",
                    "",
                    DEFAULT_POC_PLAN_ID,
                    "",
                    "",
                    "",
                    List.of(),
                    DEFAULT_POC_REGION,
                    false,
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
