import { randomUUID } from "node:crypto";
import {
  AIR_BLOCK_ID,
  errFrom,
  isNonEmptyId,
  ok,
  validateOperation,
  validateRecoveryGuard,
  validateRegion,
  type ClosureProofVerifier,
  type ObservationProvenanceVerifier,
  type Operation,
  type OwnershipVerificationResult,
  type RecoveryGuard,
  type Region,
  type Result,
  type Snapshot,
  type WorldCapabilities,
  type WorldPort,
  type WorldReadWithEvidenceResult,
  type WriteDispatch,
  type WriteReceipt,
  type WriteResolution,
} from "@voxelmind/shared";
import {
  deriveBridgeReadiness,
  deriveConservativeCapabilities,
  type BridgeHandshakeInfo,
  type MinecraftBridgeReadiness,
} from "./capabilities.js";
import {
  readSecureHexSecretFile0600,
  validateAdapterOptions,
  type MinecraftAdapterWriteScope,
  type MinecraftWorldAdapterOptions,
} from "./config.js";
import {
  BridgeUdsConnection,
  type BridgeConnectionState,
  type BridgeConnectionStats,
} from "./connection.js";
import { classifyDispatchedApplyOutcome } from "./dispatch.js";
import {
  createMinecraftClosureProofVerifier,
  createMinecraftObservationProvenanceVerifier,
} from "./evidence.js";
import { parseAndVerifyReadRegionResponse } from "./observation.js";
import { parseVerifyOwnershipResponse } from "./ownership.js";
import { encodeBridgeRequestFrame } from "./protocol.js";
import { parseAndVerifyWriteResolutionResponse } from "./resolution.js";

export type BridgeHealthInfo = Readonly<{
  ready: boolean;
  mode: string;
  sessionEpoch: number;
  canonicalWorldId: string;
  worldUid: string;
  dimensionKey: string;
  exclusiveEditing: boolean;
  exclusiveEditingStatus?: string;
  ledgersHealthy?: boolean;
  causalSeq: number;
  pluginCount: number;
  unexpectedPluginCount: number;
  worldLoaded: boolean;
  productWriteReady: boolean;
}>;

/**
 * Production TypeScript `WorldPort` adapter for Minecraft Java Edition (Paper `1.21.11`
 * `VoxelMindBridge` over local `AF_UNIX` NDJSON `mc-bridge-v1`).
 *
 * Implements ADR-0008, ADR-0009, ADR-0010, and ADR-0011 without modifying any core M2 contracts:
 * - Zero runtime dependency on `@voxelmind/test-support`.
 * - Synchronous `WriteDispatch` -> `socket.write()` boundary with zero `await` gap.
 * - Zero automatic reissuance on `UNKNOWN` write outcomes.
 * - Conservative capabilities & honest `productWriteReady: false` until Stage 08 CLI integration.
 */
export class MinecraftWorldAdapter implements WorldPort {
  private readonly expectedCanonicalWorldId: string;
  private readonly acceptedWorldIds: ReadonlySet<string>;
  private readonly secretFilePath?: string;
  private readonly mountInfoPath?: string;
  private readonly writeScope?: MinecraftAdapterWriteScope;
  private readonly cliApprovalIntegrated: boolean;
  private readonly resolveSourceTaskId?: (sourceOperationId: string) => string | undefined;
  private readonly fencePriorSessionsOnResolve: boolean;
  private readonly connection: BridgeUdsConnection;

  private bridgeSecret?: string;
  private observationVerifier?: ObservationProvenanceVerifier;
  private closureVerifier?: ClosureProofVerifier;
  private cachedCapabilities: WorldCapabilities;

  private constructor(
    validated: Extract<ReturnType<typeof validateAdapterOptions>, { ok: true }>["value"],
  ) {
    this.expectedCanonicalWorldId = validated.expectedCanonicalWorldId;
    this.acceptedWorldIds = validated.acceptedWorldIds;
    if (validated.secretFilePath !== undefined) {
      this.secretFilePath = validated.secretFilePath;
    }
    if (validated.mountInfoPath !== undefined) {
      this.mountInfoPath = validated.mountInfoPath;
    }
    if (validated.bridgeSecret !== undefined) {
      this.bridgeSecret = validated.bridgeSecret;
    }
    if (validated.writeScope !== undefined) {
      this.writeScope = validated.writeScope;
    }
    this.cliApprovalIntegrated = validated.cliApprovalIntegrated;
    if (validated.resolveSourceTaskId !== undefined) {
      this.resolveSourceTaskId = validated.resolveSourceTaskId;
    }
    this.fencePriorSessionsOnResolve = validated.fencePriorSessionsOnResolve;

    this.connection = new BridgeUdsConnection({
      socketPath: validated.socketPath,
      tokenFilePath: validated.tokenFilePath,
      expectedCanonicalWorldId: validated.expectedCanonicalWorldId,
      clientSessionIdPrefix: validated.clientSessionIdPrefix,
      connectTimeoutMs: validated.connectTimeoutMs,
      callTimeoutMs: validated.callTimeoutMs,
      maxInFlightRequests: validated.maxInFlightRequests,
      ...(validated.mountInfoPath !== undefined ? { mountInfoPath: validated.mountInfoPath } : {}),
    });

    this.cachedCapabilities = deriveConservativeCapabilities(
      undefined,
      this.writeScope !== undefined,
    );
  }

  public static create(options: MinecraftWorldAdapterOptions): Result<MinecraftWorldAdapter> {
    const validated = validateAdapterOptions(options);
    if (!validated.ok) {
      return validated;
    }
    return ok(new MinecraftWorldAdapter(validated.value));
  }

  public async connect(signal?: AbortSignal): Promise<Result<BridgeHandshakeInfo>> {
    const hsRes = await this.connection.ensureConnected(signal);
    if (!hsRes.ok) {
      this.cachedCapabilities = deriveConservativeCapabilities(
        undefined,
        this.writeScope !== undefined,
      );
      return hsRes;
    }
    const secretInit = this.initializeEvidenceVerifiers(hsRes.value);
    if (!secretInit.ok) {
      this.connection.disconnect();
      this.cachedCapabilities = deriveConservativeCapabilities(
        undefined,
        this.writeScope !== undefined,
      );
      return secretInit;
    }
    this.cachedCapabilities = deriveConservativeCapabilities(
      hsRes.value,
      this.writeScope !== undefined,
    );
    return hsRes;
  }

  public async reconnect(signal?: AbortSignal): Promise<Result<BridgeHandshakeInfo>> {
    const hsRes = await this.connection.reconnect(signal);
    if (!hsRes.ok) {
      this.cachedCapabilities = deriveConservativeCapabilities(
        undefined,
        this.writeScope !== undefined,
      );
      return hsRes;
    }
    const secretInit = this.initializeEvidenceVerifiers(hsRes.value);
    if (!secretInit.ok) {
      this.connection.disconnect();
      this.cachedCapabilities = deriveConservativeCapabilities(
        undefined,
        this.writeScope !== undefined,
      );
      return secretInit;
    }
    this.cachedCapabilities = deriveConservativeCapabilities(
      hsRes.value,
      this.writeScope !== undefined,
    );
    return hsRes;
  }

  public disconnect(): void {
    this.connection.disconnect();
  }

  public close(): void {
    this.connection.close();
    this.cachedCapabilities = deriveConservativeCapabilities(
      undefined,
      this.writeScope !== undefined,
    );
  }

  public getConnectionState(): BridgeConnectionState {
    return this.connection.getState();
  }

  public getConnectionStats(): BridgeConnectionStats {
    return this.connection.getStats();
  }

  public getHandshakeInfo(): BridgeHandshakeInfo | undefined {
    return this.connection.getHandshakeInfo();
  }

  public getBridgeReadiness(): MinecraftBridgeReadiness {
    return deriveBridgeReadiness(
      this.connection.getHandshakeInfo(),
      this.writeScope !== undefined,
      this.cliApprovalIntegrated,
      this.connection.getState() === "CONNECTED",
    );
  }

  public getObservationProvenanceVerifier(): ObservationProvenanceVerifier | undefined {
    return this.observationVerifier;
  }

  public getClosureProofVerifier(): ClosureProofVerifier | undefined {
    return this.closureVerifier;
  }

  public async health(
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Result<BridgeHealthInfo>> {
    const hsRes = await this.connect(signal);
    if (!hsRes.ok) {
      return hsRes;
    }
    const hs = hsRes.value;
    const envRes = await this.connection.call(
      "bridge.health",
      { sessionEpoch: hs.sessionEpoch },
      signal,
    );
    if (!envRes.ok) {
      return envRes;
    }
    if (!envRes.value.ok) {
      return { ok: false, error: envRes.value.error };
    }
    const v = envRes.value.value;
    if (
      typeof v["ready"] !== "boolean" ||
      typeof v["mode"] !== "string" ||
      typeof v["sessionEpoch"] !== "number" ||
      typeof v["canonicalWorldId"] !== "string" ||
      typeof v["worldUid"] !== "string" ||
      typeof v["dimensionKey"] !== "string" ||
      typeof v["exclusiveEditing"] !== "boolean" ||
      typeof v["causalSeq"] !== "number" ||
      typeof v["pluginCount"] !== "number" ||
      typeof v["unexpectedPluginCount"] !== "number" ||
      typeof v["worldLoaded"] !== "boolean"
    ) {
      return errFrom("VERIFICATION_FAILED", "bridge.health response failed schema validation");
    }

    // Refresh cached capabilities conservatively if exclusiveEditing or ledgersHealthy degraded
    if (!v["exclusiveEditing"] || v["ledgersHealthy"] === false) {
      this.cachedCapabilities = {
        ...this.cachedCapabilities,
        conditionalWrite: false,
        exclusiveEditing: false,
        placementWithoutSupport: false,
        writableBlocks: [],
      };
    }

    return ok({
      ready: v["ready"],
      mode: v["mode"],
      sessionEpoch: v["sessionEpoch"],
      canonicalWorldId: v["canonicalWorldId"],
      worldUid: v["worldUid"],
      dimensionKey: v["dimensionKey"],
      exclusiveEditing: v["exclusiveEditing"],
      ...(typeof v["exclusiveEditingStatus"] === "string"
        ? { exclusiveEditingStatus: v["exclusiveEditingStatus"] }
        : {}),
      ...(typeof v["ledgersHealthy"] === "boolean" ? { ledgersHealthy: v["ledgersHealthy"] } : {}),
      causalSeq: v["causalSeq"],
      pluginCount: v["pluginCount"],
      unexpectedPluginCount: v["unexpectedPluginCount"],
      worldLoaded: v["worldLoaded"],
      productWriteReady: false,
    });
  }

  // ---------------------------------------------------------------------------
  // WorldPort Implementation
  // ---------------------------------------------------------------------------

  public capabilities(): WorldCapabilities {
    return {
      conditionalWrite: this.cachedCapabilities.conditionalWrite,
      exclusiveEditing: this.cachedCapabilities.exclusiveEditing,
      placementWithoutSupport: this.cachedCapabilities.placementWithoutSupport,
      readableBlocks: [...this.cachedCapabilities.readableBlocks],
      writableBlocks: [...this.cachedCapabilities.writableBlocks],
    };
  }

  public async read(
    worldId: string,
    region: Region,
    signal: AbortSignal,
  ): Promise<Result<Snapshot>> {
    const res = await this.readWithEvidence(worldId, region, signal);
    if (!res.ok) {
      return res;
    }
    return ok(res.value.snapshot);
  }

  public async readWithEvidence(
    worldId: string,
    region: Region,
    signal: AbortSignal,
  ): Promise<Result<WorldReadWithEvidenceResult>> {
    const worldCheck = this.assertAcceptedWorldId(worldId);
    if (!worldCheck.ok) {
      return worldCheck;
    }
    const regionCheck = validateRegion(region, "region");
    if (!regionCheck.ok) {
      return regionCheck;
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "World read cancelled before transmission");
    }

    const hsRes = await this.connect(signal);
    if (!hsRes.ok) {
      return hsRes;
    }
    const hs = hsRes.value;
    const validRegion = regionCheck.value;
    if (validRegion.min.y < hs.minY || validRegion.max.y >= hs.maxY) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `Requested region Y [${validRegion.min.y},${validRegion.max.y}] exceeds world bounds [${hs.minY},${hs.maxY - 1}]`,
      );
    }

    const observationId = `obs-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const envRes = await this.connection.call(
      "world.readRegion",
      {
        worldUid: hs.worldUid,
        region: validRegion,
        observationId,
        startedAt,
        sessionEpoch: hs.sessionEpoch,
      },
      signal,
    );
    if (!envRes.ok) {
      return envRes;
    }
    if (!envRes.value.ok) {
      return { ok: false, error: envRes.value.error };
    }

    return parseAndVerifyReadRegionResponse({
      raw: envRes.value.value,
      expectedHandshake: hs,
      requestedRegion: validRegion,
      requestedObservationId: observationId,
      requestedStartedAt: startedAt,
      ...(this.observationVerifier !== undefined
        ? { provenanceVerifier: this.observationVerifier }
        : {}),
    });
  }

  public async apply(
    worldId: string,
    operation: Operation,
    dispatch: WriteDispatch,
    signal: AbortSignal,
    recovery?: RecoveryGuard,
  ): Promise<Result<WriteReceipt>> {
    // 1. Pre-dispatch synchronous & async preparation (0 bytes transmitted on failure -> NOT_ISSUED)
    const worldCheck = this.assertAcceptedWorldId(worldId);
    if (!worldCheck.ok) {
      return worldCheck;
    }
    if (this.writeScope === undefined) {
      return errFrom(
        "APPROVAL_REQUIRED",
        "MinecraftWorldAdapter has no authorized writeScope configured (read-only mode)",
      );
    }
    const opCheck = validateOperation(operation, "operation");
    if (!opCheck.ok) {
      return opCheck;
    }
    const validOp = opCheck.value;

    let validRecovery: RecoveryGuard | undefined;
    if (recovery !== undefined) {
      const recCheck = validateRecoveryGuard(recovery, "recoveryGuard");
      if (!recCheck.ok) {
        return recCheck;
      }
      validRecovery = recCheck.value;
      if (validOp.after !== AIR_BLOCK_ID) {
        return errFrom(
          "FORBIDDEN",
          "RecoveryGuard operation must restore strictly to minecraft:air",
        );
      }
      if (
        validOp.sourceOperationId !== undefined &&
        validOp.sourceOperationId !== validRecovery.sourceOperationId
      ) {
        return errFrom(
          "INVALID_INPUT",
          "operation.sourceOperationId does not match recoveryGuard.sourceOperationId",
        );
      }
    } else if (validOp.after === AIR_BLOCK_ID || validOp.before !== AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        "BUILD apply requires before=minecraft:air and non-air target block",
      );
    }

    if (signal.aborted) {
      return errFrom("CANCELLED", "Write operation cancelled before bridge connection");
    }

    // 2. Establish authenticated connection BEFORE entering WriteDispatch
    const hsRes = await this.connect(signal);
    if (!hsRes.ok) {
      return hsRes;
    }
    const hs = hsRes.value;

    if (hs.mode !== "bridge-v1") {
      return errFrom(
        "UNSUPPORTED",
        `Server bridge mode "${hs.mode}" does not support durable Stage 06/07 world.applyBlock`,
      );
    }
    if (validOp.position.y < hs.minY || validOp.position.y >= hs.maxY) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `Operation Y (${validOp.position.y}) is outside world height [${hs.minY},${hs.maxY - 1}]`,
      );
    }

    // 3. Resolve execution context & serialize frame completely BEFORE dispatch()
    const dynamicCtx = this.writeScope.getExecutionContext?.();
    if (this.writeScope.requireDynamicExecutionContext === true) {
      if (dynamicCtx === undefined) {
        return errFrom(
          "APPROVAL_REQUIRED",
          "MinecraftWorldAdapter requires an active approved execution context before issuing writes",
        );
      }
      if (
        dynamicCtx.canonicalWorldId !== undefined &&
        dynamicCtx.canonicalWorldId !== hs.canonicalWorldId
      ) {
        return errFrom(
          "FORBIDDEN",
          `Active execution context world "${dynamicCtx.canonicalWorldId}" does not match connected Minecraft world "${hs.canonicalWorldId}"`,
        );
      }
      if (
        dynamicCtx.allowedOperationIds !== undefined &&
        !dynamicCtx.allowedOperationIds.has(validOp.operationId)
      ) {
        return errFrom(
          "APPROVAL_REQUIRED",
          `Operation "${validOp.operationId}" is not included in the active approved plan`,
        );
      }
    }

    const taskId = dynamicCtx?.taskId ?? this.writeScope.defaultTaskId;
    const executionId = dynamicCtx?.executionId ?? this.writeScope.defaultExecutionId;
    if (!isNonEmptyId(taskId) || !isNonEmptyId(executionId)) {
      return errFrom(
        "APPROVAL_REQUIRED",
        "Missing dynamic taskId or executionId in active execution context",
      );
    }
    const authorizedPlanId = dynamicCtx?.authorizedPlanId ?? this.writeScope.authorizedPlanId;
    const writeApprovalToken = dynamicCtx?.writeApprovalToken ?? this.writeScope.writeApprovalToken;

    const requestId = this.connection.nextRequestId("apply");
    const payload: Record<string, unknown> = {
      serverInstanceId: hs.serverInstanceId,
      canonicalWorldId: hs.canonicalWorldId,
      worldUid: hs.worldUid,
      dimensionKey: hs.dimensionKey,
      sessionEpoch: hs.sessionEpoch,
      authorizedPlanId,
      writeApprovalToken,
      taskId,
      executionId,
      operationId: validOp.operationId,
      position: {
        x: validOp.position.x,
        y: validOp.position.y,
        z: validOp.position.z,
      },
      before: validOp.before,
      after: validOp.after,
      ...(validRecovery !== undefined
        ? {
            recoveryGuard: {
              sourceTaskId: validRecovery.sourceTaskId,
              sourceOperationId: validRecovery.sourceOperationId,
              ownershipEvidence: validRecovery.ownershipEvidence,
            },
          }
        : {}),
    };

    const frameRes = encodeBridgeRequestFrame(requestId, "world.applyBlock", payload);
    if (!frameRes.ok) {
      return frameRes;
    }

    // 4. Synchronous WriteDispatch -> socket.write() boundary (ZERO await inside dispatch, ZERO retry!)
    const transport = await this.connection.sendDispatchedFrame(
      requestId,
      frameRes.value,
      dispatch,
      signal,
    );

    return classifyDispatchedApplyOutcome({
      operationId: validOp.operationId,
      transport,
      handshake: hs,
      ...(this.closureVerifier !== undefined ? { closureVerifier: this.closureVerifier } : {}),
    });
  }

  public async resolve(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Result<WriteResolution>> {
    return this.resolveWithOptions(worldId, operationId, signal, {
      fencePriorSessions: this.fencePriorSessionsOnResolve,
    });
  }

  public async resolveWithOptions(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
    options: Readonly<{ fencePriorSessions: boolean }>,
  ): Promise<Result<WriteResolution>> {
    const worldCheck = this.assertAcceptedWorldId(worldId);
    if (!worldCheck.ok) {
      return worldCheck;
    }
    if (!isNonEmptyId(operationId)) {
      return errFrom("INVALID_INPUT", "operationId must be a non-empty ID");
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "Write resolution cancelled before transmission");
    }

    const hsRes = await this.connect(signal);
    if (!hsRes.ok) {
      return hsRes;
    }
    const hs = hsRes.value;
    if (hs.mode !== "bridge-v1") {
      return errFrom(
        "UNSUPPORTED",
        `world.resolveWrite requires bridge-v1 mode (active: ${hs.mode})`,
      );
    }

    const envRes = await this.connection.call(
      "world.resolveWrite",
      {
        worldUid: hs.worldUid,
        canonicalWorldId: hs.canonicalWorldId,
        operationId,
        fencePriorSessions: options.fencePriorSessions,
        sessionEpoch: hs.sessionEpoch,
      },
      signal,
    );
    if (!envRes.ok) {
      return envRes;
    }
    if (!envRes.value.ok) {
      return { ok: false, error: envRes.value.error };
    }

    return parseAndVerifyWriteResolutionResponse({
      raw: envRes.value.value,
      requestedOperationId: operationId,
      handshake: hs,
      ...(this.closureVerifier !== undefined ? { closureVerifier: this.closureVerifier } : {}),
    });
  }

  public async verifyOwnership(
    worldId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<OwnershipVerificationResult>> {
    const sourceOpId = operation.sourceOperationId ?? operation.operationId;
    const resolvedTaskId =
      this.resolveSourceTaskId?.(sourceOpId) ??
      this.writeScope?.getExecutionContext?.()?.taskId ??
      this.writeScope?.defaultTaskId;

    if (resolvedTaskId === undefined || !isNonEmptyId(resolvedTaskId)) {
      return errFrom(
        "INVALID_INPUT",
        "sourceTaskId could not be resolved for verifyOwnership (provide resolveSourceTaskId or call verifyOwnershipForTask)",
      );
    }

    return this.verifyOwnershipForTask(worldId, resolvedTaskId, operation, evidence, signal);
  }

  public async verifyOwnershipForTask(
    worldId: string,
    sourceTaskId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<OwnershipVerificationResult>> {
    const worldCheck = this.assertAcceptedWorldId(worldId);
    if (!worldCheck.ok) {
      return worldCheck;
    }
    if (!isNonEmptyId(sourceTaskId)) {
      return errFrom("INVALID_INPUT", "sourceTaskId must be a non-empty ID");
    }
    const opCheck = validateOperation(operation, "operation");
    if (!opCheck.ok) {
      return opCheck;
    }
    if (!isNonEmptyId(evidence)) {
      return errFrom("INVALID_INPUT", "ownershipEvidence must be a non-empty ID");
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "Ownership verification cancelled before transmission");
    }

    const hsRes = await this.connect(signal);
    if (!hsRes.ok) {
      return hsRes;
    }
    const hs = hsRes.value;
    if (hs.mode !== "bridge-v1") {
      return errFrom(
        "UNSUPPORTED",
        `world.verifyOwnership requires bridge-v1 mode (active: ${hs.mode})`,
      );
    }

    const validOp = opCheck.value;
    // Standard recovery-planner passes the source BUILD operation (before=air, after=placedBlock);
    // if a recovery operation (before=placedBlock, after=air) is passed, extract placedBlock cleanly.
    const sourceOperationId = validOp.sourceOperationId ?? validOp.operationId;
    const placedBlock = validOp.after === AIR_BLOCK_ID ? validOp.before : validOp.after;

    const envRes = await this.connection.call(
      "world.verifyOwnership",
      {
        serverInstanceId: hs.serverInstanceId,
        canonicalWorldId: hs.canonicalWorldId,
        worldUid: hs.worldUid,
        dimensionKey: hs.dimensionKey,
        sessionEpoch: hs.sessionEpoch,
        sourceTaskId,
        sourceOperationId,
        position: {
          x: validOp.position.x,
          y: validOp.position.y,
          z: validOp.position.z,
        },
        block: placedBlock,
        ownershipEvidence: evidence,
      },
      signal,
    );
    if (!envRes.ok) {
      return envRes;
    }
    if (!envRes.value.ok) {
      return { ok: false, error: envRes.value.error };
    }

    return parseVerifyOwnershipResponse({
      raw: envRes.value.value,
      expectedSourceOperationId: sourceOperationId,
      handshake: hs,
    });
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  private assertAcceptedWorldId(worldId: string): Result<true> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    if (!this.acceptedWorldIds.has(worldId)) {
      return errFrom(
        "FORBIDDEN",
        `Requested worldId "${worldId}" is not bound to this MinecraftWorldAdapter`,
      );
    }
    return ok(true);
  }

  private initializeEvidenceVerifiers(hs: BridgeHandshakeInfo): Result<true> {
    if (this.bridgeSecret === undefined && this.secretFilePath !== undefined) {
      const secretRes = readSecureHexSecretFile0600(
        this.secretFilePath,
        "secret",
        this.mountInfoPath,
      );
      if (!secretRes.ok) {
        return secretRes;
      }
      this.bridgeSecret = secretRes.value;
    }

    if (this.bridgeSecret !== undefined) {
      this.observationVerifier = createMinecraftObservationProvenanceVerifier({
        bridgeSecret: this.bridgeSecret,
        serverInstanceId: hs.serverInstanceId,
        expectedCanonicalWorldId: this.expectedCanonicalWorldId,
      });
      this.closureVerifier = createMinecraftClosureProofVerifier({
        bridgeSecret: this.bridgeSecret,
        serverInstanceId: hs.serverInstanceId,
        expectedCanonicalWorldId: this.expectedCanonicalWorldId,
      });
    }
    return ok(true);
  }
}
