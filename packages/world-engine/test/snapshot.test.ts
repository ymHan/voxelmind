import {
  SNAPSHOT_HASH_VERSION,
  computeSnapshotHash,
  serializeCanonicalSnapshot,
  sortCellsCanonical,
  type Cell,
  type Snapshot,
} from "@voxelmind/shared";
import { MOCK_AIR_BLOCK, MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import { createNormalizedSnapshot, verifySnapshotIntegrity } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

// Independently computed via system `sha256sum` over exact canonical UTF-8 JSON (not self-referential)
const EXPECTED_CANONICAL_JSON_1 =
  '{"hashVersion":"1","worldId":"creative-main","region":{"min":{"x":0,"y":0,"z":0},"max":{"x":1,"y":0,"z":0}},"cells":[{"position":{"x":0,"y":0,"z":0},"block":"minecraft:air"},{"position":{"x":1,"y":0,"z":0},"block":"minecraft:stone"}]}';
const EXPECTED_SHA256_1 = "34a734328c8c81cfa06772418585540d5f1d4115df0aa47a1869e0f5ae5fcbc0";

const EXPECTED_CANONICAL_JSON_NEG =
  '{"hashVersion":"1","worldId":"neg-world","region":{"min":{"x":-10,"y":-2,"z":-10},"max":{"x":-9,"y":-2,"z":-10}},"cells":[{"position":{"x":-10,"y":-2,"z":-10},"block":"minecraft:oak_planks"},{"position":{"x":-9,"y":-2,"z":-10},"block":"minecraft:air"}]}';
const EXPECTED_SHA256_NEG = "4f0bdadf59f601b12ccb724f3c0e22dbae18676f824ebd134b9c0998b9e6b3ba";

describe("Canonical snapshot serialization and SHA-256 determinism", () => {
  it("matches independently computed canonical JSON and SHA-256 fixed expected values", () => {
    expect(SNAPSHOT_HASH_VERSION).toBe("1");

    const input1 = {
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      cells: [
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      ],
    };
    expect(serializeCanonicalSnapshot(input1)).toBe(EXPECTED_CANONICAL_JSON_1);
    expect(computeSnapshotHash(input1)).toBe(EXPECTED_SHA256_1);

    const inputNeg = {
      worldId: "neg-world",
      region: { min: { x: -10, y: -2, z: -10 }, max: { x: -9, y: -2, z: -10 } },
      cells: [
        { position: { x: -9, y: -2, z: -10 }, block: MOCK_AIR_BLOCK },
        { position: { x: -10, y: -2, z: -10 }, block: MOCK_OAK_PLANKS_BLOCK },
      ],
    };
    expect(serializeCanonicalSnapshot(inputNeg)).toBe(EXPECTED_CANONICAL_JSON_NEG);
    expect(computeSnapshotHash(inputNeg)).toBe(EXPECTED_SHA256_NEG);
  });

  it("produces identical SHA-256 across 10 runs, shuffled cells, varied field insertion order, and different observedAt", () => {
    const cellsA: Cell[] = [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
    ];
    const originalSnapshotOrder = cellsA.map((c) => ({ ...c, position: { ...c.position } }));

    // 10 repeated computations
    const hashes = Array.from({ length: 10 }, () =>
      computeSnapshotHash({
        worldId: "creative-main",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        cells: cellsA,
      }),
    );
    expect(new Set(hashes).size).toBe(1);
    expect(hashes[0]).toBe(EXPECTED_SHA256_1);

    // Shuffled cells + reversed object key insertion order
    const shuffledDifferentKeyOrder = {
      cells: [
        { block: MOCK_STONE_BLOCK, position: { z: 0, y: 0, x: 1 } },
        { block: MOCK_AIR_BLOCK, position: { z: 0, x: 0, y: 0 } },
      ],
      region: { max: { z: 0, y: 0, x: 1 }, min: { z: 0, y: 0, x: 0 } },
      worldId: "creative-main",
    };
    expect(computeSnapshotHash(shuffledDifferentKeyOrder)).toBe(EXPECTED_SHA256_1);

    // Different observedAt and ignored hash field on Snapshot
    const s1 = createNormalizedSnapshot({
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      cells: cellsA,
      observedAt: "2026-12-15T01:00:00.000Z",
    });
    const s2 = createNormalizedSnapshot({
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      cells: [...cellsA].reverse(),
      observedAt: "2026-12-15T23:59:59.999Z",
    });
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    if (s1.ok && s2.ok) {
      expect(s1.value.hash).toBe(EXPECTED_SHA256_1);
      expect(s2.value.hash).toBe(EXPECTED_SHA256_1);
      // Even when passing a Snapshot object with a different .hash value into computeSnapshotHash, .hash is excluded
      const withDifferentHash: Snapshot = { ...s1.value, hash: "0".repeat(64) };
      expect(computeSnapshotHash(withDifferentHash)).toBe(EXPECTED_SHA256_1);
    }

    // Input array was not mutated
    expect(cellsA).toEqual(originalSnapshotOrder);
  });

  it("changes hash when worldId, region, or any cell block changes", () => {
    const base = {
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      cells: [
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      ],
    };
    const baseHash = computeSnapshotHash(base);

    const diffWorld = computeSnapshotHash({ ...base, worldId: "creative-other" });
    const diffRegion = computeSnapshotHash({
      ...base,
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } },
    });
    const diffBlock = computeSnapshotHash({
      ...base,
      cells: [
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      ],
    });

    expect(diffWorld).not.toBe(baseHash);
    expect(diffRegion).not.toBe(baseHash);
    expect(diffBlock).not.toBe(baseHash);
  });

  it("sorts negative and two-digit coordinates numerically in (y, x, z) order, never lexicographically", () => {
    // Lexicographical string sort would put "-10" before "-2" AND "10" before "2".
    // Numeric sort MUST yield: -10, -2, 2, 10!
    const input = {
      worldId: "sort-world",
      region: { min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 10 } },
      cells: [
        { position: { x: 10, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 2, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: -2, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: -10, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 10, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 2, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: -2, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: -10, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: 10 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: 2 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: -2 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: -10 }, block: MOCK_STONE_BLOCK },
      ],
    };

    const sorted = sortCellsCanonical(input.cells);
    const expectedOrder = [
      [-10, 0, 0],
      [-2, 0, 0],
      [0, -10, 0],
      [0, -2, 0],
      [0, 0, -10],
      [0, 0, -2],
      [0, 0, 2],
      [0, 0, 10],
      [0, 2, 0],
      [0, 10, 0],
      [2, 0, 0],
      [10, 0, 0],
    ];
    expect(sorted.map((c) => [c.position.y, c.position.x, c.position.z])).toEqual(expectedOrder);

    const json = serializeCanonicalSnapshot(input);
    const expectedCellsJson = expectedOrder
      .map(([y, x, z]) => `{"position":{"x":${x},"y":${y},"z":${z}},"block":"minecraft:stone"}`)
      .join(",");
    expect(json).toBe(
      `{"hashVersion":"1","worldId":"sort-world","region":{"min":{"x":-10,"y":-10,"z":-10},"max":{"x":10,"y":10,"z":10}},"cells":[${expectedCellsJson}]}`,
    );
  });

  it("distinguishes trusted snapshot creation from external snapshot integrity verification", () => {
    const created = createNormalizedSnapshot({
      worldId: "creative-main",
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      cells: [
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      ],
      observedAt: "2026-12-15T08:00:00.000Z",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(verifySnapshotIntegrity(created.value).ok).toBe(true);

    // Tampered hash MUST fail (never silently overwritten)
    const tampered = verifySnapshotIntegrity({ ...created.value, hash: "a".repeat(64) });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.error.code).toBe("INVALID_INPUT");
    }
  });
});
