import { computeWorldKey, errFrom, isNonEmptyId, ok, type Result } from "@voxelmind/shared";

export type TrustedWorldConfig = Readonly<{
  canonicalWorldId: string;
  aliases?: readonly string[];
  metadata?: Readonly<Record<string, unknown>>;
}>;

export type RegisteredWorldEntry = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  aliases: readonly string[];
  metadata?: Readonly<Record<string, unknown>>;
}>;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function normalizeLookupKey(raw: string): Result<string> {
  if (typeof raw !== "string") {
    return errFrom("INVALID_INPUT", "World identifier must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return errFrom("INVALID_INPUT", "World identifier must be non-empty");
  }
  if (hasControlCharacters(trimmed)) {
    return errFrom("INVALID_INPUT", "World identifier must not contain control characters");
  }
  return ok(trimmed.toLowerCase());
}

/**
 * Trusted world configuration registry per ADR-0007 §1.
 * Maps pre-registered aliases (case-insensitive, trimmed) to a single canonicalWorldId
 * and deterministic worldKey. Never auto-registers user-supplied strings and performs
 * no DNS or Minecraft network calls.
 */
export class WorldRegistry {
  private readonly byCanonical: ReadonlyMap<string, RegisteredWorldEntry>;
  private readonly byLookupKey: ReadonlyMap<string, RegisteredWorldEntry>;
  private readonly byWorldKey: ReadonlyMap<string, RegisteredWorldEntry>;
  private readonly orderedEntries: readonly RegisteredWorldEntry[];

  private constructor(
    byCanonical: Map<string, RegisteredWorldEntry>,
    byLookupKey: Map<string, RegisteredWorldEntry>,
    byWorldKey: Map<string, RegisteredWorldEntry>,
    orderedEntries: RegisteredWorldEntry[],
  ) {
    this.byCanonical = byCanonical;
    this.byLookupKey = byLookupKey;
    this.byWorldKey = byWorldKey;
    this.orderedEntries = Object.freeze(orderedEntries);
  }

  static create(configs: readonly TrustedWorldConfig[]): Result<WorldRegistry> {
    if (!Array.isArray(configs) || configs.length === 0) {
      return errFrom(
        "INVALID_INPUT",
        "WorldRegistry requires at least one trusted world configuration",
      );
    }

    const byCanonical = new Map<string, RegisteredWorldEntry>();
    const byLookupKey = new Map<string, RegisteredWorldEntry>();
    const byWorldKey = new Map<string, RegisteredWorldEntry>();
    const orderedEntries: RegisteredWorldEntry[] = [];

    for (const cfg of configs) {
      if (!isNonEmptyId(cfg.canonicalWorldId) || hasControlCharacters(cfg.canonicalWorldId)) {
        return errFrom(
          "INVALID_INPUT",
          "Trusted world canonicalWorldId must be a non-empty trimmed ID without control characters",
        );
      }

      const keyRes = computeWorldKey(cfg.canonicalWorldId);
      if (!keyRes.ok) {
        return keyRes;
      }
      const worldKey = keyRes.value;

      const canonicalLookupRes = normalizeLookupKey(cfg.canonicalWorldId);
      if (!canonicalLookupRes.ok) {
        return canonicalLookupRes;
      }
      const canonicalLookup = canonicalLookupRes.value;

      if (byCanonical.has(cfg.canonicalWorldId) || byLookupKey.has(canonicalLookup)) {
        return errFrom(
          "INVALID_INPUT",
          `Duplicate or colliding canonicalWorldId "${cfg.canonicalWorldId}" in WorldRegistry`,
        );
      }

      if (byWorldKey.has(worldKey)) {
        return errFrom(
          "INVALID_INPUT",
          `worldKey collision detected for "${cfg.canonicalWorldId}" (${worldKey})`,
        );
      }

      const normalizedAliases: string[] = [];
      const seenAliasKeys = new Set<string>([canonicalLookup]);
      if (cfg.aliases !== undefined) {
        for (const rawAlias of cfg.aliases) {
          const aliasKeyRes = normalizeLookupKey(rawAlias);
          if (!aliasKeyRes.ok) {
            return errFrom(
              "INVALID_INPUT",
              `Invalid alias for world "${cfg.canonicalWorldId}": ${aliasKeyRes.error.message}`,
            );
          }
          const aliasKey = aliasKeyRes.value;
          const existingOwner = byLookupKey.get(aliasKey);
          if (existingOwner !== undefined) {
            return errFrom(
              "INVALID_INPUT",
              `Alias "${rawAlias.trim()}" collides with already registered world "${existingOwner.canonicalWorldId}"`,
            );
          }
          if (!seenAliasKeys.has(aliasKey)) {
            seenAliasKeys.add(aliasKey);
            normalizedAliases.push(rawAlias.trim());
          }
        }
      }

      const entry: RegisteredWorldEntry = Object.freeze({
        canonicalWorldId: cfg.canonicalWorldId,
        worldKey,
        aliases: Object.freeze(normalizedAliases),
        ...(cfg.metadata !== undefined ? { metadata: Object.freeze({ ...cfg.metadata }) } : {}),
      });

      byCanonical.set(entry.canonicalWorldId, entry);
      byWorldKey.set(entry.worldKey, entry);
      byLookupKey.set(canonicalLookup, entry);
      for (const alias of normalizedAliases) {
        byLookupKey.set(alias.toLowerCase(), entry);
      }
      orderedEntries.push(entry);
    }

    return ok(new WorldRegistry(byCanonical, byLookupKey, byWorldKey, orderedEntries));
  }

  resolve(rawWorldId: string): Result<RegisteredWorldEntry> {
    const lookupRes = normalizeLookupKey(rawWorldId);
    if (!lookupRes.ok) {
      return lookupRes;
    }
    const found = this.byLookupKey.get(lookupRes.value);
    if (found === undefined) {
      return errFrom(
        "FORBIDDEN",
        "World identifier is not registered in the trusted world registry",
      );
    }
    return ok(found);
  }

  getByCanonicalId(canonicalWorldId: string): RegisteredWorldEntry | undefined {
    return this.byCanonical.get(canonicalWorldId);
  }

  getByWorldKey(worldKey: string): RegisteredWorldEntry | undefined {
    return this.byWorldKey.get(worldKey);
  }

  verifyWorldKeyConsistency(
    canonicalWorldId: string,
    expectedWorldKey: string,
  ): Result<RegisteredWorldEntry> {
    const entry = this.byCanonical.get(canonicalWorldId);
    if (entry === undefined) {
      return errFrom(
        "FORBIDDEN",
        "World identifier is not registered in the trusted world registry",
      );
    }
    if (entry.worldKey !== expectedWorldKey) {
      return errFrom(
        "JOURNAL_ERROR",
        `worldKey mismatch for canonical world "${canonicalWorldId}"`,
      );
    }
    return ok(entry);
  }

  list(): readonly RegisteredWorldEntry[] {
    return this.orderedEntries;
  }
}
