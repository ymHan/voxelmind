import {
  errFrom,
  isNonEmptyId,
  isPlainObject,
  ok,
  validateWorldCapabilities,
  type BlockId,
  type Result,
  type WorldCapabilities,
} from "@voxelmind/shared";
import { MC_BRIDGE_PROTOCOL_VERSION } from "./protocol.js";

export type BridgeServerReadinessFlags = Readonly<{
  stage06DurableLedgerReady: boolean;
  stage06ClosureEvidenceReady: boolean;
  stage06OwnershipLedgerReady: boolean;
  stage07WorldPortAdapterReady: boolean;
  stage08CliIntegrationReady: boolean;
  productWriteReady: boolean;
}>;

export type BridgeHandshakeInfo = Readonly<{
  protocolVersion: typeof MC_BRIDGE_PROTOCOL_VERSION;
  mode: string;
  pocMode: boolean;
  serverInstanceId: string;
  worldUid: string;
  dimensionKey: string;
  canonicalWorldId: string;
  worldName?: string;
  sessionEpoch: number;
  minAcceptedSessionEpoch?: number;
  exclusiveEditingStatus: string;
  ledgersHealthy: boolean;
  minY: number;
  maxY: number;
  causalSeq: number;
  serverCapabilities: WorldCapabilities;
  serverReadiness: BridgeServerReadinessFlags;
}>;

/**
 * Explicit 3-layer separation between server capabilities, adapter conformance readiness,
 * and end-user CLI product write activation (Stage 08).
 */
export type MinecraftBridgeReadiness = Readonly<{
  serverStage06Ready: boolean;
  serverExclusiveEditingIntact: boolean;
  serverLedgersHealthy: boolean;
  adapterConformanceReady: true;
  adapterWriteScopeBound: boolean;
  cliApprovalIntegrationReady: boolean;
  productWriteReady: boolean;
}>;

export function parseBridgeHandshakeValue(
  raw: Readonly<Record<string, unknown>>,
): Result<BridgeHandshakeInfo> {
  if (raw["protocolVersion"] !== MC_BRIDGE_PROTOCOL_VERSION) {
    return errFrom(
      "UNSUPPORTED",
      `Handshake protocolVersion mismatch: expected ${MC_BRIDGE_PROTOCOL_VERSION}`,
    );
  }
  const mode = typeof raw["mode"] === "string" && raw["mode"].length > 0 ? raw["mode"] : "unknown";
  const pocMode = raw["pocMode"] === true;
  if (pocMode) {
    return errFrom(
      "FORBIDDEN",
      "Production MinecraftWorldAdapter refuses to bind to Stage 03 poc-03 mode",
    );
  }

  for (const field of [
    "serverInstanceId",
    "worldUid",
    "dimensionKey",
    "canonicalWorldId",
    "exclusiveEditingStatus",
  ]) {
    if (!isNonEmptyId(raw[field])) {
      return errFrom("INVALID_INPUT", `Handshake missing valid string field: ${field}`);
    }
  }

  const sessionEpoch = raw["sessionEpoch"];
  if (typeof sessionEpoch !== "number" || !Number.isSafeInteger(sessionEpoch) || sessionEpoch < 1) {
    return errFrom("INVALID_INPUT", "Handshake sessionEpoch must be a positive safe integer");
  }

  const minY = raw["minY"];
  const maxY = raw["maxY"];
  if (
    typeof minY !== "number" ||
    !Number.isSafeInteger(minY) ||
    typeof maxY !== "number" ||
    !Number.isSafeInteger(maxY) ||
    minY >= maxY
  ) {
    return errFrom("INVALID_INPUT", "Handshake minY/maxY bounds are invalid");
  }

  const causalSeq = raw["causalSeq"];
  if (typeof causalSeq !== "number" || !Number.isSafeInteger(causalSeq) || causalSeq < 0) {
    return errFrom("INVALID_INPUT", "Handshake causalSeq must be a non-negative safe integer");
  }

  const rawCaps = raw["capabilities"];
  if (!isPlainObject(rawCaps)) {
    return errFrom("INVALID_INPUT", "Handshake missing capabilities object");
  }

  const validatedCoreCaps = validateWorldCapabilities(
    {
      conditionalWrite: rawCaps["conditionalWrite"],
      exclusiveEditing: rawCaps["exclusiveEditing"],
      placementWithoutSupport: rawCaps["placementWithoutSupport"],
      readableBlocks: rawCaps["readableBlocks"],
      writableBlocks: rawCaps["writableBlocks"],
    },
    "handshake.capabilities",
  );
  if (!validatedCoreCaps.ok) {
    return validatedCoreCaps;
  }

  const serverReadiness: BridgeServerReadinessFlags = {
    stage06DurableLedgerReady: rawCaps["stage06DurableLedgerReady"] === true,
    stage06ClosureEvidenceReady: rawCaps["stage06ClosureEvidenceReady"] === true,
    stage06OwnershipLedgerReady: rawCaps["stage06OwnershipLedgerReady"] === true,
    stage07WorldPortAdapterReady: rawCaps["stage07WorldPortAdapterReady"] === true,
    stage08CliIntegrationReady: rawCaps["stage08CliIntegrationReady"] === true,
    productWriteReady: rawCaps["productWriteReady"] === true,
  };

  const ledgersHealthy =
    typeof raw["ledgersHealthy"] === "boolean"
      ? raw["ledgersHealthy"]
      : mode === "read-only"
        ? true
        : serverReadiness.stage06DurableLedgerReady;

  const minAcceptedSessionEpoch =
    typeof raw["minAcceptedSessionEpoch"] === "number" &&
    Number.isSafeInteger(raw["minAcceptedSessionEpoch"])
      ? raw["minAcceptedSessionEpoch"]
      : undefined;

  return ok({
    protocolVersion: MC_BRIDGE_PROTOCOL_VERSION,
    mode,
    pocMode: false,
    serverInstanceId: raw["serverInstanceId"] as string,
    worldUid: raw["worldUid"] as string,
    dimensionKey: raw["dimensionKey"] as string,
    canonicalWorldId: raw["canonicalWorldId"] as string,
    ...(typeof raw["worldName"] === "string" ? { worldName: raw["worldName"] } : {}),
    sessionEpoch,
    ...(minAcceptedSessionEpoch !== undefined ? { minAcceptedSessionEpoch } : {}),
    exclusiveEditingStatus: raw["exclusiveEditingStatus"] as string,
    ledgersHealthy,
    minY,
    maxY,
    causalSeq,
    serverCapabilities: validatedCoreCaps.value,
    serverReadiness,
  });
}

export function deriveConservativeCapabilities(
  handshake: BridgeHandshakeInfo | undefined,
  hasWriteScope: boolean,
): WorldCapabilities {
  if (handshake === undefined) {
    return {
      conditionalWrite: false,
      exclusiveEditing: false,
      placementWithoutSupport: false,
      readableBlocks: [],
      writableBlocks: [],
    };
  }

  const stage06Ready =
    handshake.mode === "bridge-v1" &&
    handshake.ledgersHealthy &&
    handshake.serverReadiness.stage06DurableLedgerReady &&
    handshake.serverReadiness.stage06ClosureEvidenceReady &&
    handshake.serverReadiness.stage06OwnershipLedgerReady;

  const exclusiveEditing =
    handshake.serverCapabilities.exclusiveEditing && handshake.exclusiveEditingStatus === "INTACT";

  const conditionalWrite =
    hasWriteScope &&
    stage06Ready &&
    exclusiveEditing &&
    handshake.serverCapabilities.conditionalWrite;

  const placementWithoutSupport =
    conditionalWrite && handshake.serverCapabilities.placementWithoutSupport;

  const readableBlocks: BlockId[] = [...handshake.serverCapabilities.readableBlocks];
  const writableBlocks: BlockId[] = conditionalWrite
    ? [...handshake.serverCapabilities.writableBlocks]
    : [];

  return {
    conditionalWrite,
    exclusiveEditing,
    placementWithoutSupport,
    readableBlocks,
    writableBlocks,
  };
}

export function deriveBridgeReadiness(
  handshake: BridgeHandshakeInfo | undefined,
  hasWriteScope: boolean,
  cliApprovalIntegrated = false,
  isConnected = handshake !== undefined,
): MinecraftBridgeReadiness {
  const serverStage06Ready =
    handshake !== undefined &&
    handshake.mode === "bridge-v1" &&
    handshake.ledgersHealthy &&
    handshake.serverReadiness.stage06DurableLedgerReady &&
    handshake.serverReadiness.stage06ClosureEvidenceReady &&
    handshake.serverReadiness.stage06OwnershipLedgerReady;

  const serverExclusiveEditingIntact =
    handshake !== undefined &&
    handshake.serverCapabilities.exclusiveEditing &&
    handshake.exclusiveEditingStatus === "INTACT";

  const serverLedgersHealthy = handshake?.ledgersHealthy === true;
  const cliApprovalIntegrationReady = cliApprovalIntegrated;
  const productWriteReady =
    isConnected &&
    serverStage06Ready &&
    serverExclusiveEditingIntact &&
    serverLedgersHealthy &&
    hasWriteScope &&
    cliApprovalIntegrationReady;

  return {
    serverStage06Ready,
    serverExclusiveEditingIntact,
    serverLedgersHealthy,
    adapterConformanceReady: true,
    adapterWriteScopeBound: hasWriteScope,
    cliApprovalIntegrationReady,
    productWriteReady,
  };
}
