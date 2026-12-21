package dev.voxelmind.bridge.security;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * POSIX filesystem, UDS path length, drvfs/9p rejection, and 32-byte CSPRNG bridge token utilities
 * implementing ADR-0011 security boundaries on Linux/WSL2.
 */
public final class FilesystemSecurity {

    public static final int MAX_SUN_PATH_UTF8_BYTES = 107;
    public static final int BRIDGE_TOKEN_BYTES = 32;
    public static final Set<PosixFilePermission> DIR_MODE_0700 =
            PosixFilePermissions.fromString("rwx------");
    public static final Set<PosixFilePermission> FILE_MODE_0600 =
            PosixFilePermissions.fromString("rw-------");
    private static final Set<String> UNSUPPORTED_FS_TYPES = Set.of("drvfs", "9p", "v9fs");
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private FilesystemSecurity() {}

    public static void validateSocketPathUtf8Length(Path socketPath) {
        if (socketPath == null) {
            throw new IllegalArgumentException("UDS socket path must not be null");
        }
        String normalized = socketPath.toAbsolutePath().normalize().toString();
        int utf8Bytes = normalized.getBytes(StandardCharsets.UTF_8).length;
        if (utf8Bytes == 0 || utf8Bytes > MAX_SUN_PATH_UTF8_BYTES) {
            throw new IllegalArgumentException(
                    "UDS socket path UTF-8 byte length ("
                            + utf8Bytes
                            + ") exceeds Linux sun_path limit of "
                            + MAX_SUN_PATH_UTF8_BYTES
                            + " bytes");
        }
    }

    public static String parseFilesystemTypeFromMountInfo(Path targetPath, List<String> mountInfoLines) {
        if (targetPath == null || mountInfoLines == null) {
            return "unknown";
        }
        String normalizedTarget = targetPath.toAbsolutePath().normalize().toString();
        String bestMountPoint = null;
        String bestFsType = "unknown";

        for (String line : mountInfoLines) {
            if (line == null || line.isBlank()) {
                continue;
            }
            int sepIdx = line.indexOf(" - ");
            if (sepIdx < 0) {
                continue;
            }
            String left = line.substring(0, sepIdx);
            String right = line.substring(sepIdx + 3);
            String[] leftParts = left.split(" ");
            String[] rightParts = right.split(" ");
            if (leftParts.length < 5 || rightParts.length < 1) {
                continue;
            }
            String mountPoint = unescapeMountPath(leftParts[4]);
            String fsType = rightParts[0].toLowerCase(Locale.ROOT);
            boolean matches = "/".equals(mountPoint)
                    || normalizedTarget.equals(mountPoint)
                    || normalizedTarget.startsWith(mountPoint + "/");
            if (matches && (bestMountPoint == null || mountPoint.length() > bestMountPoint.length())) {
                bestMountPoint = mountPoint;
                bestFsType = fsType;
            }
        }
        return bestFsType;
    }

    public static boolean isUnsupportedFilesystemType(String fsType) {
        if (fsType == null) {
            return false;
        }
        return UNSUPPORTED_FS_TYPES.contains(fsType.toLowerCase(Locale.ROOT));
    }

    public static String detectAndValidateSupportedFilesystem(Path path) throws IOException {
        Path existingAncestor = path.toAbsolutePath().normalize();
        while (existingAncestor != null && !Files.exists(existingAncestor, LinkOption.NOFOLLOW_LINKS)) {
            existingAncestor = existingAncestor.getParent();
        }
        Path checkPath = existingAncestor != null ? existingAncestor.toRealPath() : path.toAbsolutePath().normalize();
        Path mountInfo = Path.of("/proc/self/mountinfo");
        if (!Files.isReadable(mountInfo)) {
            return "unknown";
        }
        List<String> lines = Files.readAllLines(mountInfo, StandardCharsets.UTF_8);
        String fsType = parseFilesystemTypeFromMountInfo(checkPath, lines);
        if (isUnsupportedFilesystemType(fsType)) {
            throw new IllegalArgumentException(
                    "Unsupported Windows/9p filesystem (" + fsType + ") is forbidden for bridge path: " + path);
        }
        return fsType;
    }

    public static Path ensureSecureDirectory0700(Path dir) throws IOException {
        Path normalized = dir.toAbsolutePath().normalize();
        detectAndValidateSupportedFilesystem(normalized);

        if (Files.exists(normalized, LinkOption.NOFOLLOW_LINKS)) {
            if (Files.isSymbolicLink(normalized)) {
                throw new IllegalArgumentException("Symlink directory is forbidden: " + normalized);
            }
            if (!Files.isDirectory(normalized, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("Expected directory but found non-directory: " + normalized);
            }
            Files.setPosixFilePermissions(normalized, DIR_MODE_0700);
        } else {
            Files.createDirectories(
                    normalized, PosixFilePermissions.asFileAttribute(DIR_MODE_0700));
            Files.setPosixFilePermissions(normalized, DIR_MODE_0700);
        }

        Set<PosixFilePermission> actual = Files.getPosixFilePermissions(normalized, LinkOption.NOFOLLOW_LINKS);
        if (!actual.equals(DIR_MODE_0700)) {
            throw new IOException(
                    "Failed to enforce 0700 permissions on directory "
                            + normalized
                            + " (actual="
                            + PosixFilePermissions.toString(actual)
                            + ")");
        }
        fsyncDirectory(normalized);
        return normalized;
    }

    public static String generateBridgeTokenHex() {
        byte[] bytes = new byte[BRIDGE_TOKEN_BYTES];
        SECURE_RANDOM.nextBytes(bytes);
        return HexFormat.of().formatHex(bytes);
    }

    public static boolean constantTimeEquals(String expected, String actual) {
        if (expected == null || actual == null) {
            return false;
        }
        byte[] a = expected.getBytes(StandardCharsets.UTF_8);
        byte[] b = actual.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(a, b);
    }

    public static void writeFileAtomic0600(Path target, byte[] content) throws IOException {
        Path normalized = target.toAbsolutePath().normalize();
        Path parent = normalized.getParent();
        if (parent == null) {
            throw new IllegalArgumentException("Target file must have a parent directory: " + normalized);
        }
        if (Files.exists(normalized, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(normalized)) {
            throw new IllegalArgumentException("Refusing to overwrite symlink: " + normalized);
        }

        Path tmp = parent.resolve(normalized.getFileName().toString() + ".tmp-" + generateShortNonce());
        try (FileChannel channel = FileChannel.open(
                tmp,
                StandardOpenOption.CREATE_NEW,
                StandardOpenOption.WRITE)) {
            Files.setPosixFilePermissions(tmp, FILE_MODE_0600);
            ByteBuffer buf = ByteBuffer.wrap(content);
            while (buf.hasRemaining()) {
                channel.write(buf);
            }
            channel.force(true);
        }
        Files.move(tmp, normalized, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        Files.setPosixFilePermissions(normalized, FILE_MODE_0600);
        fsyncDirectory(parent);
    }

    public static void fsyncDirectory(Path dir) throws IOException {
        try (FileChannel dirChannel = FileChannel.open(dir, StandardOpenOption.READ)) {
            dirChannel.force(true);
        }
    }

    public static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(md.digest(bytes));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 unavailable in JVM", ex);
        }
    }

    public static String sha256Hex(String utf8Text) {
        return sha256Hex(utf8Text.getBytes(StandardCharsets.UTF_8));
    }

    private static String generateShortNonce() {
        byte[] b = new byte[8];
        SECURE_RANDOM.nextBytes(b);
        return HexFormat.of().formatHex(b);
    }

    private static String unescapeMountPath(String raw) {
        return raw.replace("\\040", " ")
                .replace("\\011", "\t")
                .replace("\\012", "\n")
                .replace("\\134", "\\");
    }
}
