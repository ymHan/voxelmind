package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.PocWorldOperations;
import dev.voxelmind.bridge.world.WorldIdentityService;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class WorldIdentityServiceTest {

    @Test
    void persistsServerIdentityWith0600AndReloadsSameUuid(@TempDir Path tempDir) throws IOException {
        Path dataDir = tempDir.resolve("data");
        WorldIdentityService first = WorldIdentityService.loadOrCreate(dataDir);
        Path identityFile = dataDir.resolve(WorldIdentityService.SERVER_IDENTITY_FILE);

        assertTrue(Files.isRegularFile(identityFile));
        assertEquals(FilesystemSecurity.DIR_MODE_0700, Files.getPosixFilePermissions(dataDir));
        assertEquals(FilesystemSecurity.FILE_MODE_0600, Files.getPosixFilePermissions(identityFile));

        // Verify valid canonical lowercase UUID
        UUID parsed = UUID.fromString(first.getServerInstanceId());
        assertEquals(parsed.toString(), first.getServerInstanceId());

        // Reload must preserve exact same serverInstanceId
        WorldIdentityService second = WorldIdentityService.loadOrCreate(dataDir);
        assertEquals(first.getServerInstanceId(), second.getServerInstanceId());
    }

    @Test
    void failsClosedOnCorruptedOrSymlinkServerIdentity(@TempDir Path tempDir) throws IOException {
        Path dataDir = tempDir.resolve("data-corrupt");
        FilesystemSecurity.ensureSecureDirectory0700(dataDir);
        Path identityFile = dataDir.resolve(WorldIdentityService.SERVER_IDENTITY_FILE);

        Files.writeString(identityFile, "{broken-json", StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> WorldIdentityService.loadOrCreate(dataDir));

        Files.writeString(
                identityFile,
                "{\"version\":1,\"serverInstanceId\":\"not-a-uuid\"}",
                StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> WorldIdentityService.loadOrCreate(dataDir));

        Files.writeString(
                identityFile,
                "{\"version\":99,\"serverInstanceId\":\"11111111-2222-3333-4444-555555555555\"}",
                StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> WorldIdentityService.loadOrCreate(dataDir));

        Path symlinkDir = tempDir.resolve("data-symlink");
        FilesystemSecurity.ensureSecureDirectory0700(symlinkDir);
        Path target = tempDir.resolve("outside.json");
        Files.writeString(
                target,
                "{\"version\":1,\"serverInstanceId\":\"11111111-2222-3333-4444-555555555555\"}",
                StandardCharsets.UTF_8);
        Files.createSymbolicLink(symlinkDir.resolve(WorldIdentityService.SERVER_IDENTITY_FILE), target);
        assertThrows(IOException.class, () -> WorldIdentityService.loadOrCreate(symlinkDir));
    }

    @Test
    void formatsAndVerifiesCanonicalWorldIdAcrossRenameAndReplacement() {
        String serverId = "11111111-2222-3333-4444-555555555555";
        String worldUidA = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        String worldUidB = "99999999-8888-7777-6666-555555555555";
        String dim = "minecraft:overworld";

        String canonicalA = WorldIdentityService.formatCanonicalWorldId(serverId, worldUidA, dim);
        assertEquals("mc-paper:" + serverId + ":" + worldUidA + ":" + dim, canonicalA);

        // Same worldUid (even if world folder was renamed) -> passes
        WorldIdentityService.verifyExpectedCanonicalWorldId(canonicalA, canonicalA);
        WorldIdentityService.verifyRequestedWorldUid(worldUidA, worldUidA);

        // Replaced world with new worldUid -> FORBIDDEN
        String canonicalB = WorldIdentityService.formatCanonicalWorldId(serverId, worldUidB, dim);
        var mismatchEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> WorldIdentityService.verifyExpectedCanonicalWorldId(canonicalA, canonicalB));
        assertEquals("FORBIDDEN", mismatchEx.getErrorCode());

        // Different serverInstanceId -> FORBIDDEN
        String otherServer = WorldIdentityService.formatCanonicalWorldId(
                "22222222-2222-3333-4444-555555555555", worldUidA, dim);
        var serverEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> WorldIdentityService.verifyExpectedCanonicalWorldId(canonicalA, otherServer));
        assertEquals("FORBIDDEN", serverEx.getErrorCode());

        // Wrong worldUid in readRegion -> FORBIDDEN
        var uidEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> WorldIdentityService.verifyRequestedWorldUid(worldUidB, worldUidA));
        assertEquals("FORBIDDEN", uidEx.getErrorCode());

        // Wrong prefix -> FORBIDDEN
        var prefixEx = assertThrows(
                PocWorldOperations.BridgeOpException.class,
                () -> WorldIdentityService.verifyExpectedCanonicalWorldId("creative-main", canonicalA));
        assertEquals("FORBIDDEN", prefixEx.getErrorCode());

        // Blank expected -> INVALID_INPUT (IllegalArgumentException)
        assertThrows(
                IllegalArgumentException.class,
                () -> WorldIdentityService.verifyExpectedCanonicalWorldId("   ", canonicalA));
    }
}
