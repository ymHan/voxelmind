package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.protocol.BridgeProtocol;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;

final class BridgeSecurityAndProtocolTest {

    @Test
    void enforcesSunPath107Utf8ByteBoundary() {
        // Exact 107 ASCII bytes -> allowed
        String exact107 = "/" + "a".repeat(106);
        assertEquals(107, exact107.getBytes(StandardCharsets.UTF_8).length);
        assertDoesNotThrow(() -> FilesystemSecurity.validateSocketPathUtf8Length(Path.of(exact107)));

        // 108 ASCII bytes -> rejected
        String over108 = "/" + "a".repeat(107);
        assertEquals(108, over108.getBytes(StandardCharsets.UTF_8).length);
        assertThrows(
                IllegalArgumentException.class,
                () -> FilesystemSecurity.validateSocketPathUtf8Length(Path.of(over108)));

        // Multi-byte UTF-8: 40 Korean chars = 120 UTF-8 bytes > 107 -> rejected even though char length < 107
        String koreanPath = "/" + "가".repeat(36);
        assertTrue(koreanPath.length() < 107);
        assertTrue(koreanPath.getBytes(StandardCharsets.UTF_8).length > 107);
        assertThrows(
                IllegalArgumentException.class,
                () -> FilesystemSecurity.validateSocketPathUtf8Length(Path.of(koreanPath)));
    }

    @Test
    void detectsAndRejectsDrvfsAnd9pMounts() {
        List<String> mountInfo = List.of(
                "29 1 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard",
                "45 29 0:40 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\");
        assertEquals(
                "ext4",
                FilesystemSecurity.parseFilesystemTypeFromMountInfo(
                        Path.of("/home/onyxsard/workspace/voxelmind/.local-mc-test/poc-03/runtime"), mountInfo));
        assertFalse(FilesystemSecurity.isUnsupportedFilesystemType("ext4"));

        String winFs = FilesystemSecurity.parseFilesystemTypeFromMountInfo(
                Path.of("/mnt/c/Users/onyxs/test/runtime"), mountInfo);
        assertEquals("9p", winFs);
        assertTrue(FilesystemSecurity.isUnsupportedFilesystemType(winFs));
        assertTrue(FilesystemSecurity.isUnsupportedFilesystemType("drvfs"));
    }

    @Test
    void generates32ByteCsprngHexToken() {
        String t1 = FilesystemSecurity.generateBridgeTokenHex();
        String t2 = FilesystemSecurity.generateBridgeTokenHex();
        assertEquals(64, t1.length());
        assertEquals(64, t2.length());
        assertFalse(t1.equals(t2));
        assertTrue(FilesystemSecurity.constantTimeEquals(t1, t1));
        assertFalse(FilesystemSecurity.constantTimeEquals(t1, t2));
    }

    @Test
    void validatesNdjsonFramesAndRejectsMalformedOrOversizedInputs() {
        byte[] valid = ("{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r1\","
                        + "\"method\":\"bridge.health\",\"payload\":{}}")
                .getBytes(StandardCharsets.UTF_8);
        var ok = BridgeProtocol.parseRequestFrame(valid);
        assertTrue(ok.ok());
        assertEquals("r1", ok.request().requestId());
        assertEquals("bridge.health", ok.request().method());

        // Unsupported protocolVersion
        var badVer = BridgeProtocol.parseRequestFrame(
                "{\"protocolVersion\":\"mc-bridge-v99\",\"requestId\":\"r2\",\"method\":\"bridge.health\",\"payload\":{}}"
                        .getBytes(StandardCharsets.UTF_8));
        assertFalse(badVer.ok());
        assertEquals("UNSUPPORTED", badVer.errorCode());

        // Unknown method (arbitrary command execution blocked)
        var badMethod = BridgeProtocol.parseRequestFrame(
                "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r3\",\"method\":\"server.execCommand\",\"payload\":{}}"
                        .getBytes(StandardCharsets.UTF_8));
        assertFalse(badMethod.ok());
        assertEquals("UNSUPPORTED", badMethod.errorCode());

        // Unknown envelope field
        var extraField = BridgeProtocol.parseRequestFrame(
                "{\"protocolVersion\":\"mc-bridge-v1\",\"requestId\":\"r4\",\"method\":\"bridge.health\",\"payload\":{},\"extra\":1}"
                        .getBytes(StandardCharsets.UTF_8));
        assertFalse(extraField.ok());
        assertEquals("INVALID_INPUT", extraField.errorCode());

        // Invalid UTF-8 bytes
        var badUtf8 = BridgeProtocol.parseRequestFrame(new byte[] {(byte) 0xFF, (byte) 0xFE, (byte) 0x80});
        assertFalse(badUtf8.ok());
        assertEquals("INVALID_INPUT", badUtf8.errorCode());

        // Empty frame
        var empty = BridgeProtocol.parseRequestFrame(new byte[0]);
        assertFalse(empty.ok());
        assertEquals("INVALID_INPUT", empty.errorCode());

        // Oversized (> 256 KiB)
        byte[] oversized = new byte[BridgeProtocol.MAX_MESSAGE_BYTES + 1];
        var tooBig = BridgeProtocol.parseRequestFrame(oversized);
        assertFalse(tooBig.ok());
        assertEquals("LIMIT_EXCEEDED", tooBig.errorCode());
    }
}
