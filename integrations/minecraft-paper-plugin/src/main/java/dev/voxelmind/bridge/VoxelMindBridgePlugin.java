package dev.voxelmind.bridge;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;
import java.util.Properties;
import java.util.Set;
import java.util.logging.Level;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Minimal bootstrap plugin for VoxelMind M3 Stage 02 (isolated Minecraft Paper test environment).
 *
 * <p>Intentionally performs NO world reads, NO block mutations, NO IPC/socket creation, NO command
 * execution, and NO external network I/O. It only verifies runtime/version compatibility, checks
 * optional bootstrap configuration and plugin isolation, and records structured lifecycle logs.
 */
public final class VoxelMindBridgePlugin extends JavaPlugin {

    public static final String PLUGIN_NAME = "VoxelMindBridge";
    public static final String SUPPORTED_MINECRAFT_VERSION = "1.21.11";
    public static final int REQUIRED_JAVA_MAJOR_VERSION = 21;
    public static final String CONFIG_FILE_NAME = "bridge-bootstrap.properties";

    private static final Set<String> ALLOWED_MODES = Set.of("bootstrap-only");
    private static final Set<String> ALLOWED_ISOLATION_POLICIES = Set.of("warn", "fail");
    private static final Set<String> ALLOWED_CONFIG_KEYS =
            Set.of("mode", "expectedMinecraftVersion", "unexpectedPluginPolicy");

    private volatile boolean initializedSuccessfully = false;

    @Override
    public void onEnable() {
        this.initializedSuccessfully = false;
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

        this.initializedSuccessfully = true;
        getLogger().info(
                "[VoxelMindBridge] ENABLED name=" + pluginName
                        + " version=" + pluginVersion
                        + " mode=" + config.mode()
                        + " minecraftVersion=" + minecraftVersion
                        + " javaMajor=" + javaMajor
                        + " unexpectedPlugins=" + unexpectedPlugins.size()
                        + " worldMutations=0 ipc=disabled");
    }

    @Override
    public void onDisable() {
        String pluginName = getPluginMeta().getName();
        String pluginVersion = getPluginMeta().getVersion();
        String state = this.initializedSuccessfully ? "CLEAN_SHUTDOWN" : "AFTER_INIT_FAILURE";
        this.initializedSuccessfully = false;
        getLogger().info(
                "[VoxelMindBridge] DISABLED name=" + pluginName
                        + " version=" + pluginVersion
                        + " state=" + state);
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
                    "VoxelMindBridge M3 Stage 02 requires Java "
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
        return new BootstrapConfig(mode, expectedMc, isolationPolicy);
    }

    public record BootstrapConfig(
            String mode,
            String expectedMinecraftVersion,
            String unexpectedPluginPolicy) {
        public static BootstrapConfig defaults() {
            return new BootstrapConfig("bootstrap-only", SUPPORTED_MINECRAFT_VERSION, "warn");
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
