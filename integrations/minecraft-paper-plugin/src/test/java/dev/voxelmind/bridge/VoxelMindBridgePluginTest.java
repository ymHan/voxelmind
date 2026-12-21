package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Properties;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class VoxelMindBridgePluginTest {

    @Test
    void acceptsJava21AndPinnedMinecraft12111() {
        var result = VoxelMindBridgePlugin.validateRuntimeEnvironment(21, "1.21.11", "1.21.11");
        assertTrue(result.ok());
        assertEquals("OK", result.code());
    }

    @Test
    void rejectsUnsupportedJavaVersion() {
        var tooOld = VoxelMindBridgePlugin.validateRuntimeEnvironment(17, "1.21.11", "1.21.11");
        assertFalse(tooOld.ok());
        assertEquals("UNSUPPORTED_JAVA_VERSION", tooOld.code());

        var tooNew = VoxelMindBridgePlugin.validateRuntimeEnvironment(25, "1.21.11", "1.21.11");
        assertFalse(tooNew.ok());
        assertEquals("UNSUPPORTED_JAVA_VERSION", tooNew.code());
    }

    @Test
    void rejectsUnsupportedMinecraftVersion() {
        var mismatch = VoxelMindBridgePlugin.validateRuntimeEnvironment(21, "1.21.8", "1.21.11");
        assertFalse(mismatch.ok());
        assertEquals("UNSUPPORTED_MINECRAFT_VERSION", mismatch.code());

        var blank = VoxelMindBridgePlugin.validateRuntimeEnvironment(21, "   ", "1.21.11");
        assertFalse(blank.ok());
        assertEquals("UNSUPPORTED_MINECRAFT_VERSION", blank.code());
    }

    @Test
    void detectsUnexpectedPluginsInSortedOrder() {
        var clean = VoxelMindBridgePlugin.findUnexpectedPlugins(List.of("VoxelMindBridge"), "VoxelMindBridge");
        assertTrue(clean.isEmpty());

        var unexpected = VoxelMindBridgePlugin.findUnexpectedPlugins(
                List.of("ZetaPlugin", "VoxelMindBridge", "AlphaPlugin"),
                "VoxelMindBridge");
        assertEquals(List.of("AlphaPlugin", "ZetaPlugin"), unexpected);
    }

    @Test
    void loadsDefaultConfigWhenFileDoesNotExist(@TempDir Path tempDir) throws IOException {
        var config = VoxelMindBridgePlugin.loadBootstrapConfig(tempDir.resolve("missing.properties"));
        assertEquals("bootstrap-only", config.mode());
        assertEquals("1.21.11", config.expectedMinecraftVersion());
        assertEquals("warn", config.unexpectedPluginPolicy());
    }

    @Test
    void rejectsInvalidConfigKeysOrValues(@TempDir Path tempDir) throws IOException {
        Path badKeyFile = tempDir.resolve("bad-key.properties");
        Files.writeString(badKeyFile, "unknownOption=true\n");
        assertThrows(IllegalArgumentException.class, () -> VoxelMindBridgePlugin.loadBootstrapConfig(badKeyFile));

        Properties badMode = new Properties();
        badMode.setProperty("mode", "ipc-enabled");
        assertThrows(IllegalArgumentException.class, () -> VoxelMindBridgePlugin.parseBootstrapConfig(badMode));

        Properties badPolicy = new Properties();
        badPolicy.setProperty("unexpectedPluginPolicy", "ignore");
        assertThrows(IllegalArgumentException.class, () -> VoxelMindBridgePlugin.parseBootstrapConfig(badPolicy));
    }
}
