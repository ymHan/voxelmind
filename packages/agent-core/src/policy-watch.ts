import { errFrom, ok, validatePolicy, type Policy, type Result } from "@voxelmind/shared";
import { type PolicyResolver } from "./service-bootstrap.js";
import { type WorldRegistry } from "./world-registry.js";

export type PolicyUpdateEvent = Readonly<{
  canonicalWorldId: string;
  previousVersion?: string;
  nextVersion: string;
  nextPolicy: Policy;
  updatedAt: string;
}>;

export type PolicyUpdateListener = (event: PolicyUpdateEvent) => void;

/**
 * Production trusted policy store & synchronous watcher for AgentCoreService.
 *
 * Responsibilities:
 * - Validates every runtime Policy update against @voxelmind/shared validatePolicy() and
 *   registered canonicalWorldId in WorldRegistry (never accepts untrusted client overrides)
 * - Synchronously notifies active ExecutionRuntimeContexts and audit observers inside the
 *   same event-loop turn as policy mutation so WriteDispatch sees POLICY_CHANGED immediately
 * - Preserves backward compatibility with injected `PolicyResolver` callbacks when no explicit
 *   runtime override has been registered via `updatePolicy()`
 */
export class WorldPolicyCoordinator {
  private readonly registry: WorldRegistry;
  private readonly fallbackProvider: PolicyResolver | undefined;
  private readonly nowIso: () => string;
  private readonly overrides = new Map<string, Policy>();
  private readonly listeners = new Set<PolicyUpdateListener>();

  constructor(
    params: Readonly<{
      registry: WorldRegistry;
      fallbackProvider?: PolicyResolver;
      nowIso: () => string;
    }>,
  ) {
    this.registry = params.registry;
    this.fallbackProvider = params.fallbackProvider;
    this.nowIso = params.nowIso;
  }

  resolvePolicy(canonicalWorldId: string): Result<Policy> {
    if (this.registry.getByCanonicalId(canonicalWorldId) === undefined) {
      return errFrom("FORBIDDEN", `World "${canonicalWorldId}" is not registered in WorldRegistry`);
    }
    const override = this.overrides.get(canonicalWorldId);
    if (override !== undefined) {
      return ok(structuredClone(override));
    }
    if (this.fallbackProvider !== undefined) {
      return this.fallbackProvider(canonicalWorldId);
    }
    return errFrom(
      "UNSUPPORTED",
      "No trusted Policy provider configured on AgentCoreService for task preparation",
    );
  }

  /**
   * Synchronously installs a validated trusted Policy update for a registered world and
   * notifies all active listeners (including active ExecutionRuntimeContexts) before returning.
   */
  updatePolicy(rawWorldId: string, rawPolicy: Policy): Result<PolicyUpdateEvent> {
    const resolved = this.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }
    const canonicalWorldId = resolved.value.canonicalWorldId;

    const validRes = validatePolicy(rawPolicy, "policy");
    if (!validRes.ok) {
      return validRes;
    }
    const validatedPolicy = structuredClone(validRes.value);
    if (validatedPolicy.worldId !== canonicalWorldId) {
      return errFrom(
        "FORBIDDEN",
        `Policy worldId "${validatedPolicy.worldId}" does not match target canonicalWorldId "${canonicalWorldId}"`,
      );
    }

    const previousRes = this.resolvePolicy(canonicalWorldId);
    const previousVersion = previousRes.ok ? previousRes.value.version : undefined;

    this.overrides.set(canonicalWorldId, validatedPolicy);

    const event: PolicyUpdateEvent = {
      canonicalWorldId,
      ...(previousVersion !== undefined ? { previousVersion } : {}),
      nextVersion: validatedPolicy.version,
      nextPolicy: structuredClone(validatedPolicy),
      updatedAt: this.nowIso(),
    };

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate observer errors so policy update never fails or leaves stale state
      }
    }

    return ok(event);
  }

  subscribe(listener: PolicyUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearListeners(): void {
    this.listeners.clear();
  }
}
