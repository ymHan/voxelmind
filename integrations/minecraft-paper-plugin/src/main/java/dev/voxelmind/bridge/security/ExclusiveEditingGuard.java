package dev.voxelmind.bridge.security;

import com.google.gson.JsonObject;
import dev.voxelmind.bridge.checkpoint.ShutdownCheckpointManager;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.logging.Logger;
import org.bukkit.World;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockBurnEvent;
import org.bukkit.event.block.BlockExplodeEvent;
import org.bukkit.event.block.BlockFadeEvent;
import org.bukkit.event.block.BlockFromToEvent;
import org.bukkit.event.block.BlockIgniteEvent;
import org.bukkit.event.block.BlockPhysicsEvent;
import org.bukkit.event.block.BlockPistonExtendEvent;
import org.bukkit.event.block.BlockPistonRetractEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.entity.EntityChangeBlockEvent;
import org.bukkit.event.entity.EntityExplodeEvent;
import org.bukkit.event.player.PlayerBucketEmptyEvent;
import org.bukkit.event.player.PlayerBucketFillEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.server.PluginEnableEvent;
import org.bukkit.event.server.ServerCommandEvent;
import org.bukkit.event.world.StructureGrowEvent;

/**
 * Exclusive-editing world guard implementing ADR-0010 Layer 2 for M3 Stage 05.
 *
 * <p>Protects the isolated Paper test world against external mutations:
 * <ul>
 *   <li>Verifies isolated server configuration (127.0.0.1 loopback, online-mode, enforced whitelist,
 *       max-players=0, RCON disabled, command blocks disabled) and single authorized plugin
 *       ({@code VoxelMindBridge} only).
 *   <li>Links with {@link ShutdownCheckpointManager.ContinuityReport} so any prior unclean shutdown,
 *       offline world tamper, or corrupted checkpoint immediately disables writes.
 *   <li>Intercepts and cancels player, environment, physics, command, and dynamic plugin events at
 *       {@link EventPriority#LOWEST}, immediately tainting {@code exclusiveEditingIntact = false}
 *       on external mutation attempts so all subsequent writes fail closed (0 additional writes).
 * </ul>
 *
 * <p>Known inherent limits (documented per ADR-0010): direct Bukkit/Paper API mutations by another
 * plugin that bypassed startup checks, or offline edits producing an identical final block state
 * outside the checkpointed region, cannot be observed by Bukkit events alone.
 */
public final class ExclusiveEditingGuard implements Listener {

    public static final Set<String> BLOCKED_MUTATING_COMMANDS = Set.of(
            "setblock",
            "fill",
            "fillbiome",
            "clone",
            "execute",
            "summon",
            "data",
            "gamerule",
            "forceload",
            "reload",
            "op",
            "deop",
            "whitelist",
            "gamemode",
            "give",
            "place",
            "tp",
            "teleport",
            "kill",
            "worldborder",
            "tick",
            "spreadplayers",
            "function",
            "schedule",
            "trigger",
            "clear",
            "effect",
            "enchant",
            "item",
            "loot",
            "setworldspawn",
            "time",
            "weather",
            "difficulty",
            "minecraft:setblock",
            "minecraft:fill",
            "minecraft:clone",
            "minecraft:execute");

    private final String selfPluginName;
    private final UUID guardedWorldUid;
    private final Logger logger;
    private final AtomicBoolean intact = new AtomicBoolean(true);
    private final AtomicReference<TaintRecord> firstTaint = new AtomicReference<>(null);
    private final CopyOnWriteArrayList<TaintRecord> taintHistory = new CopyOnWriteArrayList<>();
    private final AtomicLong blockedExternalEventsCount = new AtomicLong(0);
    private final AtomicLong blockedExternalPhysicsCount = new AtomicLong(0);
    private volatile Consumer<TaintRecord> onTaintListener;
    private boolean bridgeWriteInProgress = false;

    public ExclusiveEditingGuard(
            String selfPluginName,
            UUID guardedWorldUid,
            ServerIsolationSnapshot isolationSnapshot,
            ShutdownCheckpointManager.ContinuityReport continuityReport,
            Logger logger) {
        this.selfPluginName = Objects.requireNonNull(selfPluginName, "selfPluginName must not be null");
        this.guardedWorldUid = Objects.requireNonNull(guardedWorldUid, "guardedWorldUid must not be null");
        this.logger = Objects.requireNonNull(logger, "logger must not be null");

        evaluateInitialState(
                Objects.requireNonNull(isolationSnapshot, "isolationSnapshot must not be null"),
                Objects.requireNonNull(continuityReport, "continuityReport must not be null"));
    }

    private void evaluateInitialState(
            ServerIsolationSnapshot snapshot,
            ShutdownCheckpointManager.ContinuityReport continuity) {
        List<String> unexpectedPlugins = findUnexpectedPlugins(snapshot.loadedPlugins(), selfPluginName);
        if (!unexpectedPlugins.isEmpty()) {
            markTainted(
                    "UNEXPECTED_PLUGINS",
                    "Unauthorized non-VoxelMind plugins detected: " + String.join(", ", unexpectedPlugins));
        }

        List<String> configViolations = evaluateServerIsolationConfig(snapshot);
        if (!configViolations.isEmpty()) {
            markTainted(
                    "UNSAFE_SERVER_CONFIG",
                    "Server configuration violates isolated exclusive-editing policy: "
                            + String.join("; ", configViolations));
        }

        if (!continuity.exclusiveContinuityIntact()) {
            markTainted(
                    "CONTINUITY_BROKEN_" + continuity.code(),
                    "Startup continuity check failed: " + continuity.message());
        }
    }

    public static List<String> evaluateServerIsolationConfig(ServerIsolationSnapshot snapshot) {
        List<String> violations = new ArrayList<>();
        String ip = snapshot.serverIp() == null ? "" : snapshot.serverIp().trim();
        if (!"127.0.0.1".equals(ip) && !"::1".equals(ip)) {
            violations.add("server-ip must be loopback 127.0.0.1 (actual='" + ip + "')");
        }
        if (!snapshot.onlineMode()) {
            violations.add("online-mode must be true");
        }
        if (!snapshot.whitelistEnabled() || !snapshot.whitelistEnforced()) {
            violations.add("white-list and enforce-whitelist must both be true");
        }
        if (snapshot.maxPlayers() != 0) {
            violations.add("max-players must be 0 in isolated exclusive-editing mode (actual="
                    + snapshot.maxPlayers() + ")");
        }
        if (snapshot.rconEnabled()) {
            violations.add("enable-rcon must be false");
        }
        if (snapshot.queryEnabled()) {
            violations.add("enable-query must be false");
        }
        if (snapshot.commandBlockEnabled()) {
            violations.add("enable-command-block must be false");
        }
        return Collections.unmodifiableList(violations);
    }

    public static ServerIsolationSnapshot readServerIsolationSnapshot(
            String serverIp,
            boolean onlineMode,
            boolean whitelistEnabled,
            boolean whitelistEnforced,
            int maxPlayers,
            List<String> loadedPlugins,
            Path serverPropertiesPath) {
        boolean rconEnabled = false;
        boolean queryEnabled = false;
        boolean commandBlockEnabled = false;
        String effectiveIp = serverIp == null ? "" : serverIp.trim();

        if (serverPropertiesPath != null && Files.isRegularFile(serverPropertiesPath)) {
            Properties props = new Properties();
            try (InputStream in = Files.newInputStream(serverPropertiesPath)) {
                props.load(in);
                rconEnabled = Boolean.parseBoolean(props.getProperty("enable-rcon", "false").trim());
                queryEnabled = Boolean.parseBoolean(props.getProperty("enable-query", "false").trim());
                commandBlockEnabled =
                        Boolean.parseBoolean(props.getProperty("enable-command-block", "false").trim());
                if (effectiveIp.isEmpty()) {
                    effectiveIp = props.getProperty("server-ip", "").trim();
                }
            } catch (IOException ex) {
                // Fail closed if server.properties cannot be read
                rconEnabled = true;
                commandBlockEnabled = true;
            }
        }
        return new ServerIsolationSnapshot(
                effectiveIp,
                onlineMode,
                whitelistEnabled,
                whitelistEnforced,
                maxPlayers,
                loadedPlugins == null ? List.of() : List.copyOf(loadedPlugins),
                rconEnabled,
                queryEnabled,
                commandBlockEnabled);
    }

    public boolean isExclusiveEditingIntact() {
        return intact.get();
    }

    public String getStatusLabel() {
        return intact.get() ? "INTACT" : "BROKEN";
    }

    public TaintRecord getFirstTaint() {
        return firstTaint.get();
    }

    public List<TaintRecord> getTaintHistory() {
        return Collections.unmodifiableList(taintHistory);
    }

    public long getBlockedExternalEventsCount() {
        return blockedExternalEventsCount.get();
    }

    public long getBlockedExternalPhysicsCount() {
        return blockedExternalPhysicsCount.get();
    }

    /**
     * Synchronously verifies on the primary server thread that exclusive editing is intact and no
     * unauthorized plugin has appeared since startup.
     */
    public void assertExclusiveIntactOnMainThread(List<String> liveLoadedPlugins) {
        List<String> unexpected = findUnexpectedPlugins(liveLoadedPlugins, selfPluginName);
        if (!unexpected.isEmpty()) {
            markTainted(
                    "UNEXPECTED_PLUGINS_LIVE",
                    "Unauthorized plugin(s) detected on live server: " + String.join(", ", unexpected));
        }
        if (!intact.get()) {
            TaintRecord reason = firstTaint.get();
            String code = reason != null ? reason.code() : "EXCLUSIVE_EDITING_BROKEN";
            String detail = reason != null ? reason.detail() : "Exclusive editing protection is not intact";
            throw new PocWorldOperations.BridgeOpException(
                    "FORBIDDEN",
                    "Exclusive editing protection broken (" + code + "): " + detail);
        }
    }

    /**
     * Marks a bridge-initiated main-thread block write scope so synchronous internal physics updates
     * triggered by the bridge's own {@code Block#setType} are distinguished from external mutations.
     */
    public <T> T runScopedBridgeWrite(java.util.function.Supplier<T> action) {
        boolean previous = this.bridgeWriteInProgress;
        this.bridgeWriteInProgress = true;
        try {
            return action.get();
        } finally {
            this.bridgeWriteInProgress = previous;
        }
    }

    public void setOnTaintListener(Consumer<TaintRecord> listener) {
        this.onTaintListener = listener;
    }

    public void markTainted(String code, String detail) {
        TaintRecord record = new TaintRecord(
                code, detail, Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
        taintHistory.add(record);
        firstTaint.compareAndSet(null, record);
        boolean transitioned = intact.compareAndSet(true, false);
        if (transitioned) {
            logger.severe(
                    "[VoxelMindBridge] EXCLUSIVE_EDITING_BROKEN code=" + code + " detail=" + detail);
            Consumer<TaintRecord> listener = this.onTaintListener;
            if (listener != null) {
                try {
                    listener.accept(record);
                } catch (Exception ex) {
                    logger.severe(
                            "[VoxelMindBridge] EXCLUSIVE_TAINT_LISTENER_FAILED reason=" + ex.getMessage());
                }
            }
        } else {
            logger.warning(
                    "[VoxelMindBridge] EXCLUSIVE_EDITING_ADDITIONAL_VIOLATION code=" + code
                            + " detail=" + detail);
        }
    }

    public JsonObject toStatusJson() {
        JsonObject out = new JsonObject();
        out.addProperty("intact", intact.get());
        out.addProperty("status", getStatusLabel());
        out.addProperty("blockedExternalEventsCount", blockedExternalEventsCount.get());
        out.addProperty("blockedExternalPhysicsCount", blockedExternalPhysicsCount.get());
        TaintRecord first = firstTaint.get();
        if (first != null) {
            out.addProperty("taintCode", first.code());
            out.addProperty("taintDetail", first.detail());
            out.addProperty("taintedAt", first.occurredAt());
        }
        return out;
    }

    /**
     * Determines whether a console or player command line invokes a world- or policy-mutating command.
     */
    public static boolean isMutatingCommand(String rawCommandLine) {
        if (rawCommandLine == null || rawCommandLine.isBlank()) {
            return false;
        }
        String trimmed = rawCommandLine.trim();
        while (trimmed.startsWith("/")) {
            trimmed = trimmed.substring(1).trim();
        }
        if (trimmed.isEmpty()) {
            return false;
        }
        String firstToken = trimmed.split("\\s+", 2)[0].toLowerCase(Locale.ROOT);
        if (BLOCKED_MUTATING_COMMANDS.contains(firstToken)) {
            return true;
        }
        int colon = firstToken.indexOf(':');
        if (colon >= 0 && colon + 1 < firstToken.length()) {
            String baseVerb = firstToken.substring(colon + 1);
            return BLOCKED_MUTATING_COMMANDS.contains(baseVerb);
        }
        return false;
    }

    /**
     * Evaluates a command string; returns {@code true} if the command MUST be cancelled and taints
     * exclusive editing state.
     */
    public boolean handleCommandAttempt(String sourceLabel, String commandLine) {
        if (!isMutatingCommand(commandLine)) {
            return false;
        }
        blockedExternalEventsCount.incrementAndGet();
        String verb = extractCommandVerb(commandLine);
        markTainted(
                "BLOCKED_MUTATING_COMMAND",
                "Blocked world/policy-mutating command from " + sourceLabel + ": " + verb);
        return true;
    }

    public boolean handleDynamicPluginEnable(String enabledPluginName) {
        if (enabledPluginName == null || enabledPluginName.equals(selfPluginName)) {
            return false;
        }
        blockedExternalEventsCount.incrementAndGet();
        markTainted(
                "UNEXPECTED_PLUGIN_ENABLED",
                "Unauthorized plugin enabled at runtime: " + enabledPluginName);
        return true;
    }

    private boolean isGuardedWorld(World world) {
        return world != null && guardedWorldUid.equals(world.getUID());
    }

    private static String extractCommandVerb(String rawCommandLine) {
        String trimmed = rawCommandLine == null ? "" : rawCommandLine.trim();
        while (trimmed.startsWith("/")) {
            trimmed = trimmed.substring(1).trim();
        }
        return trimmed.isEmpty() ? "<empty>" : trimmed.split("\\s+", 2)[0];
    }

    private static List<String> findUnexpectedPlugins(List<String> loadedPlugins, String selfName) {
        if (loadedPlugins == null || loadedPlugins.isEmpty()) {
            return List.of();
        }
        List<String> unexpected = new ArrayList<>();
        for (String name : loadedPlugins) {
            if (name != null && !name.equals(selfName)) {
                unexpected.add(name);
            }
        }
        Collections.sort(unexpected);
        return unexpected;
    }

    // -------------------------------------------------------------------------
    // Paper / Bukkit Event Handlers (EventPriority.LOWEST)
    // -------------------------------------------------------------------------

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockPlace(BlockPlaceEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PLAYER_BLOCK_PLACE", "Blocked player block placement at " + event.getBlock().getLocation());
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockBreak(BlockBreakEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PLAYER_BLOCK_BREAK", "Blocked player block break at " + event.getBlock().getLocation());
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPlayerInteract(PlayerInteractEvent event) {
        World w = event.getClickedBlock() != null
                ? event.getClickedBlock().getWorld()
                : event.getPlayer().getWorld();
        if (isGuardedWorld(w)) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PLAYER_INTERACT", "Blocked player interaction in guarded exclusive world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPlayerBucketEmpty(PlayerBucketEmptyEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PLAYER_BUCKET_EMPTY", "Blocked player bucket empty in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPlayerBucketFill(PlayerBucketFillEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PLAYER_BUCKET_FILL", "Blocked player bucket fill in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onEntityExplode(EntityExplodeEvent event) {
        if (isGuardedWorld(event.getLocation().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("ENTITY_EXPLODE", "Blocked entity explosion in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockExplode(BlockExplodeEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("BLOCK_EXPLODE", "Blocked block explosion in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPistonExtend(BlockPistonExtendEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PISTON_EXTEND", "Blocked piston extend in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPistonRetract(BlockPistonRetractEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("PISTON_RETRACT", "Blocked piston retract in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockFromTo(BlockFromToEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("LIQUID_FLOW", "Blocked fluid/block flow in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockBurn(BlockBurnEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("BLOCK_BURN", "Blocked fire burn in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockIgnite(BlockIgniteEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("BLOCK_IGNITE", "Blocked block ignite in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockFade(BlockFadeEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("BLOCK_FADE", "Blocked block fade in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onEntityChangeBlock(EntityChangeBlockEvent event) {
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("ENTITY_CHANGE_BLOCK", "Blocked entity block change in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onStructureGrow(StructureGrowEvent event) {
        if (isGuardedWorld(event.getWorld())) {
            event.setCancelled(true);
            blockedExternalEventsCount.incrementAndGet();
            markTainted("STRUCTURE_GROW", "Blocked structure growth in guarded world");
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onBlockPhysics(BlockPhysicsEvent event) {
        if (bridgeWriteInProgress) {
            return;
        }
        if (isGuardedWorld(event.getBlock().getWorld())) {
            event.setCancelled(true);
            blockedExternalPhysicsCount.incrementAndGet();
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onServerCommand(ServerCommandEvent event) {
        if (handleCommandAttempt("console", event.getCommand())) {
            event.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = false)
    public void onPlayerCommand(PlayerCommandPreprocessEvent event) {
        if (handleCommandAttempt("player", event.getMessage())) {
            event.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onPluginEnable(PluginEnableEvent event) {
        handleDynamicPluginEnable(event.getPlugin().getName());
    }

    public record ServerIsolationSnapshot(
            String serverIp,
            boolean onlineMode,
            boolean whitelistEnabled,
            boolean whitelistEnforced,
            int maxPlayers,
            List<String> loadedPlugins,
            boolean rconEnabled,
            boolean queryEnabled,
            boolean commandBlockEnabled) {}

    public record TaintRecord(String code, String detail, String occurredAt) {}
}
