import { WORLD_KEY_PATTERN, computeWorldKey } from "@voxelmind/shared";
import { WorldRegistry } from "@voxelmind/agent-core";
import { describe, expect, it } from "vitest";

describe("@voxelmind/agent-core WorldRegistry", () => {
  it("normalizes registered worlds and aliases (case & whitespace) and preserves worldKey convention", () => {
    const regRes = WorldRegistry.create([
      {
        canonicalWorldId: "mc:local-25565",
        aliases: ["localhost:25565", "127.0.0.1:25565", "  LocalHost:25565  "],
        metadata: { label: "Primary Local World" },
      },
      {
        canonicalWorldId: "mc:sandbox-25566",
        aliases: ["localhost:25566"],
      },
    ]);
    expect(regRes.ok).toBe(true);
    if (!regRes.ok) return;
    const registry = regRes.value;

    const expectedKey = computeWorldKey("mc:local-25565");
    expect(expectedKey.ok).toBe(true);
    if (!expectedKey.ok) return;

    const r1 = registry.resolve("mc:local-25565");
    const r2 = registry.resolve("LOCALHOST:25565");
    const r3 = registry.resolve("   127.0.0.1:25565  ");
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    if (r1.ok && r2.ok && r3.ok) {
      expect(r1.value.canonicalWorldId).toBe("mc:local-25565");
      expect(r2.value.canonicalWorldId).toBe("mc:local-25565");
      expect(r3.value.canonicalWorldId).toBe("mc:local-25565");
      expect(r1.value.worldKey).toBe(expectedKey.value);
      expect(WORLD_KEY_PATTERN.test(r1.value.worldKey)).toBe(true);
    }

    // Separate world resolves independently
    const rOther = registry.resolve("LOCALHOST:25566");
    expect(rOther.ok).toBe(true);
    if (rOther.ok) {
      expect(rOther.value.canonicalWorldId).toBe("mc:sandbox-25566");
    }
  });

  it("rejects unregistered aliases, empty IDs, control characters, duplicate aliases across worlds, and normalization collisions", () => {
    // Empty registry rejected
    expect(WorldRegistry.create([]).ok).toBe(false);

    // Duplicate aliases across different worlds rejected
    const dupAlias = WorldRegistry.create([
      { canonicalWorldId: "world-a", aliases: ["shared-alias"] },
      { canonicalWorldId: "world-b", aliases: ["SHARED-ALIAS"] },
    ]);
    expect(dupAlias.ok).toBe(false);

    // Case-insensitive canonical collision rejected
    const caseCollision = WorldRegistry.create([
      { canonicalWorldId: "World-Alpha" },
      { canonicalWorldId: "world-alpha" },
    ]);
    expect(caseCollision.ok).toBe(false);

    // Control characters rejected
    const ctrlRes = WorldRegistry.create([{ canonicalWorldId: "bad\nworld" }]);
    expect(ctrlRes.ok).toBe(false);

    const regRes = WorldRegistry.create([
      { canonicalWorldId: "../tricky/path/world", aliases: ["tricky"] },
    ]);
    expect(regRes.ok).toBe(true);
    if (!regRes.ok) return;
    const registry = regRes.value;

    // Path traversal ID is safely hashed to worldKey (never raw path)
    const tricky = registry.resolve("tricky");
    expect(tricky.ok).toBe(true);
    if (tricky.ok) {
      expect(WORLD_KEY_PATTERN.test(tricky.value.worldKey)).toBe(true);
      expect(tricky.value.worldKey.includes("..")).toBe(false);
    }

    // Unregistered alias -> FORBIDDEN (never auto-promoted!)
    const unknown = registry.resolve("unregistered-world");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe("FORBIDDEN");
    }

    // Empty / whitespace -> INVALID_INPUT
    const empty = registry.resolve("   ");
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe("INVALID_INPUT");
    }

    // worldKey metadata mismatch -> JOURNAL_ERROR
    const mismatch = registry.verifyWorldKeyConsistency(
      "../tricky/path/world",
      "w-00000000000000000000000000000000",
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe("JOURNAL_ERROR");
    }
  });
});
