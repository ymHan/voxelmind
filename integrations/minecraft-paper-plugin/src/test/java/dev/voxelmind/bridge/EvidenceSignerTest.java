package dev.voxelmind.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.voxelmind.bridge.ledger.EvidenceSigner;
import dev.voxelmind.bridge.security.FilesystemSecurity;
import dev.voxelmind.bridge.world.PocWorldOperations;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class EvidenceSignerTest {

    private static final String SERVER_ID = "11111111-2222-3333-4444-555555555555";
    private static final String CANONICAL_WORLD =
            "mc-paper:11111111-2222-3333-4444-555555555555:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:minecraft:overworld";
    private static final String SNAPSHOT_HASH =
            "34a734328c8c81cfa06772418585540d5f1d4115df0aa47a1869e0f5ae5fcbc0";

    @Test
    void persistsBridgeSecret0600AndMonotonicCausalSeqAcrossRestarts(@TempDir Path tempDir)
            throws IOException {
        Path dataDir = tempDir.resolve("data");
        EvidenceSigner s1 = EvidenceSigner.loadOrCreate(dataDir, SERVER_ID);

        Path secretFile = dataDir.resolve(EvidenceSigner.BRIDGE_SECRET_FILE);
        Path seqFile = dataDir.resolve(EvidenceSigner.CAUSAL_SEQ_FILE);
        assertEquals(FilesystemSecurity.FILE_MODE_0600, Files.getPosixFilePermissions(secretFile));
        assertEquals(FilesystemSecurity.FILE_MODE_0600, Files.getPosixFilePermissions(seqFile));
        assertEquals(0L, s1.getLastIssuedCausalSeq());

        String secretHex = Files.readString(secretFile, StandardCharsets.UTF_8).trim();
        assertEquals(64, secretHex.length());
        assertFalse(s1.toString().contains(secretHex));

        long seq1 = s1.allocateLinearizedCausalSeq();
        long seq2 = s1.allocateLinearizedCausalSeq();
        assertEquals(1L, seq1);
        assertEquals(2L, seq2);
        s1.ensureCausalSeqDurable(seq2);
        assertEquals(2L, s1.getPersistedCausalSeq());

        var input = new EvidenceSigner.ObservationSigningInput(
                SERVER_ID,
                CANONICAL_WORLD,
                "obs-1",
                new PocWorldOperations.RegionBounds(0, 0, 0, 4, 3, 4),
                SNAPSHOT_HASH,
                "2026-12-21T01:00:00.000Z",
                "2026-12-21T01:00:00.005Z",
                seq2);
        String provenance = s1.signObservationProvenance(input);
        assertTrue(provenance.startsWith("mcobs-v2-"));
        assertEquals("mcobs-v2-".length() + 64, provenance.length());

        // Simulate restart: reload signer from disk
        EvidenceSigner s2 = EvidenceSigner.loadOrCreate(dataDir, SERVER_ID);
        assertEquals(2L, s2.getLastIssuedCausalSeq());
        assertEquals(2L, s2.getPersistedCausalSeq());

        // Next seq after restart MUST be strictly greater (3, never reusing 1 or 2)
        long seq3 = s2.allocateLinearizedCausalSeq();
        assertEquals(3L, seq3);
        s2.ensureCausalSeqDurable(seq3);

        // Pre-restart receipt MUST still verify after restart using persisted bridge.secret
        assertTrue(s2.verifyObservationProvenance(input, provenance));
    }

    @Test
    void rejectsTamperedProvenanceFieldsAndWrongSecret() {
        String secretA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        String secretB = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
        EvidenceSigner signerA = EvidenceSigner.inMemoryForTests(SERVER_ID, secretA, 0);
        EvidenceSigner signerB = EvidenceSigner.inMemoryForTests(SERVER_ID, secretB, 0);

        var region = new PocWorldOperations.RegionBounds(-8, -64, -8, 7, -49, 7);
        var base = new EvidenceSigner.ObservationSigningInput(
                SERVER_ID,
                CANONICAL_WORLD,
                "obs-42",
                region,
                SNAPSHOT_HASH,
                "2026-12-21T01:00:00.000Z",
                "2026-12-21T01:00:00.010Z",
                7L);
        String sig = signerA.signObservationProvenance(base);
        assertTrue(signerA.verifyObservationProvenance(base, sig));

        // Wrong secret
        assertFalse(signerB.verifyObservationProvenance(base, sig));

        // Tampered causalSeq
        assertFalse(signerA.verifyObservationProvenance(
                new EvidenceSigner.ObservationSigningInput(
                        SERVER_ID, CANONICAL_WORLD, "obs-42", region, SNAPSHOT_HASH,
                        "2026-12-21T01:00:00.000Z", "2026-12-21T01:00:00.010Z", 8L),
                sig));

        // Tampered observationId
        assertFalse(signerA.verifyObservationProvenance(
                new EvidenceSigner.ObservationSigningInput(
                        SERVER_ID, CANONICAL_WORLD, "obs-43", region, SNAPSHOT_HASH,
                        "2026-12-21T01:00:00.000Z", "2026-12-21T01:00:00.010Z", 7L),
                sig));

        // Tampered canonicalWorldId
        assertFalse(signerA.verifyObservationProvenance(
                new EvidenceSigner.ObservationSigningInput(
                        SERVER_ID,
                        "mc-paper:11111111-2222-3333-4444-555555555555:99999999-9999-9999-9999-999999999999:minecraft:overworld",
                        "obs-42", region, SNAPSHOT_HASH,
                        "2026-12-21T01:00:00.000Z", "2026-12-21T01:00:00.010Z", 7L),
                sig));

        // Tampered region
        assertFalse(signerA.verifyObservationProvenance(
                new EvidenceSigner.ObservationSigningInput(
                        SERVER_ID, CANONICAL_WORLD, "obs-42",
                        new PocWorldOperations.RegionBounds(-8, -64, -8, 7, -48, 7),
                        SNAPSHOT_HASH, "2026-12-21T01:00:00.000Z", "2026-12-21T01:00:00.010Z", 7L),
                sig));

        // Tampered signature byte
        String flipped = sig.substring(0, sig.length() - 1) + (sig.endsWith("0") ? "1" : "0");
        assertFalse(signerA.verifyObservationProvenance(base, flipped));

        // Wrong prefix
        assertFalse(signerA.verifyObservationProvenance(base, "mccls-v2-" + sig.substring("mcobs-v2-".length())));
    }

    @Test
    void failsClosedOnWeakPermissionsOrCorruptedSecretOrCausalSeq(@TempDir Path tempDir)
            throws IOException {
        Path dataDir = tempDir.resolve("bad-perms");
        EvidenceSigner.loadOrCreate(dataDir, SERVER_ID);

        // Relax bridge.secret to 0644 -> MUST fail closed
        Path secretFile = dataDir.resolve(EvidenceSigner.BRIDGE_SECRET_FILE);
        Files.setPosixFilePermissions(secretFile, PosixFilePermissions.fromString("rw-r--r--"));
        assertThrows(IOException.class, () -> EvidenceSigner.loadOrCreate(dataDir, SERVER_ID));

        // Restore 0600, corrupt secret content -> MUST fail closed
        Files.setPosixFilePermissions(secretFile, FilesystemSecurity.FILE_MODE_0600);
        Files.writeString(secretFile, "short-invalid-secret\n", StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> EvidenceSigner.loadOrCreate(dataDir, SERVER_ID));

        // Valid secret, corrupted causal-seq.json -> MUST fail closed
        Path seqDir = tempDir.resolve("bad-seq");
        EvidenceSigner.loadOrCreate(seqDir, SERVER_ID);
        Path seqFile = seqDir.resolve(EvidenceSigner.CAUSAL_SEQ_FILE);
        Files.writeString(seqFile, "{\"version\":1,\"serverInstanceId\":\"" + SERVER_ID + "\",\"lastIssuedCausalSeq\":-5}", StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> EvidenceSigner.loadOrCreate(seqDir, SERVER_ID));

        // Mismatched serverInstanceId in causal-seq.json -> MUST fail closed
        Files.writeString(seqFile, "{\"version\":1,\"serverInstanceId\":\"99999999-9999-9999-9999-999999999999\",\"lastIssuedCausalSeq\":5}", StandardCharsets.UTF_8);
        assertThrows(IOException.class, () -> EvidenceSigner.loadOrCreate(seqDir, SERVER_ID));
    }
}
