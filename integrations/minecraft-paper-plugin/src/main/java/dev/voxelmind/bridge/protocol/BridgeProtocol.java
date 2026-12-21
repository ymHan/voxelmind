package dev.voxelmind.bridge.protocol;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Set;

/**
 * Strict NDJSON protocol parser and closed-schema validator for ADR-0011 mc-bridge-v1 PoC.
 */
public final class BridgeProtocol {

    public static final String PROTOCOL_VERSION = "mc-bridge-v1";
    public static final int MAX_MESSAGE_BYTES = 256 * 1024; // 256 KiB

    public static final Set<String> READ_ONLY_METHODS = Set.of(
            "bridge.handshake",
            "bridge.health",
            "world.readRegion");

    public static final Set<String> CONDITIONAL_WRITE_METHODS = Set.of(
            "bridge.handshake",
            "bridge.health",
            "world.readRegion",
            "world.applyBlock");

    public static final Set<String> BRIDGE_V1_METHODS = Set.of(
            "bridge.handshake",
            "bridge.health",
            "world.readRegion",
            "world.applyBlock",
            "world.resolveWrite",
            "world.verifyOwnership");

    public static final Set<String> POC_03_METHODS = Set.of(
            "bridge.handshake",
            "bridge.health",
            "poc.readRegion",
            "poc.applyConditional",
            "poc.checkpointStatus");

    private static final Set<String> ENVELOPE_KEYS =
            Set.of("protocolVersion", "requestId", "method", "payload");
    private static final Set<String> ALLOWED_METHODS = Set.of(
            "bridge.handshake",
            "bridge.health",
            "world.readRegion",
            "world.applyBlock",
            "world.resolveWrite",
            "world.verifyOwnership",
            "poc.readRegion",
            "poc.applyConditional",
            "poc.checkpointStatus");

    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().create();

    private BridgeProtocol() {}

    public static String decodeStrictUtf8(byte[] frameBytes) throws CharacterCodingException {
        CharsetDecoder decoder = StandardCharsets.UTF_8
                .newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
        CharBuffer decoded = decoder.decode(ByteBuffer.wrap(frameBytes));
        return decoded.toString();
    }

    public static ParseResult parseRequestFrame(byte[] frameBytes) {
        return parseRequestFrame(frameBytes, ALLOWED_METHODS);
    }

    public static ParseResult parseRequestFrame(byte[] frameBytes, Set<String> allowedMethods) {
        if (frameBytes == null || frameBytes.length == 0) {
            return ParseResult.fail(null, "INVALID_INPUT", "Empty NDJSON frame is forbidden");
        }
        if (frameBytes.length > MAX_MESSAGE_BYTES) {
            return ParseResult.fail(
                    null,
                    "LIMIT_EXCEEDED",
                    "Message frame exceeds maximum size of " + MAX_MESSAGE_BYTES + " bytes");
        }

        String text;
        try {
            text = decodeStrictUtf8(frameBytes);
        } catch (CharacterCodingException ex) {
            return ParseResult.fail(null, "INVALID_INPUT", "Frame contains invalid UTF-8 byte sequence");
        }

        if (text.trim().isEmpty()) {
            return ParseResult.fail(null, "INVALID_INPUT", "Blank NDJSON frame is forbidden");
        }

        JsonElement rootElement;
        try {
            rootElement = JsonParser.parseString(text);
        } catch (JsonParseException ex) {
            return ParseResult.fail(null, "INVALID_INPUT", "Malformed JSON frame");
        }

        if (rootElement == null || !rootElement.isJsonObject()) {
            return ParseResult.fail(null, "INVALID_INPUT", "Request frame must be a JSON object");
        }

        JsonObject obj = rootElement.getAsJsonObject();
        String requestId = extractOptionalNonEmptyId(obj, "requestId");

        for (String key : obj.keySet()) {
            if (!ENVELOPE_KEYS.contains(key)) {
                return ParseResult.fail(
                        requestId, "INVALID_INPUT", "Unknown request envelope field: " + key);
            }
        }

        String protocolVersion = extractOptionalNonEmptyId(obj, "protocolVersion");
        if (protocolVersion == null) {
            return ParseResult.fail(requestId, "INVALID_INPUT", "Missing required field: protocolVersion");
        }
        if (!PROTOCOL_VERSION.equals(protocolVersion)) {
            return ParseResult.fail(
                    requestId,
                    "UNSUPPORTED",
                    "Unsupported protocolVersion '" + protocolVersion + "' (expected '" + PROTOCOL_VERSION + "')");
        }

        if (requestId == null) {
            return ParseResult.fail(null, "INVALID_INPUT", "Missing or invalid required field: requestId");
        }

        String method = extractOptionalNonEmptyId(obj, "method");
        if (method == null) {
            return ParseResult.fail(requestId, "INVALID_INPUT", "Missing or invalid required field: method");
        }
        if (allowedMethods == null || !allowedMethods.contains(method)) {
            return ParseResult.fail(
                    requestId, "UNSUPPORTED", "Method is not permitted in active bridge mode: " + method);
        }

        JsonElement payloadEl = obj.get("payload");
        if (payloadEl == null || !payloadEl.isJsonObject()) {
            return ParseResult.fail(
                    requestId, "INVALID_INPUT", "Missing or invalid required object field: payload");
        }

        return ParseResult.ok(new BridgeRequest(protocolVersion, requestId, method, payloadEl.getAsJsonObject()));
    }

    public static void validateAllowedKeys(JsonObject obj, Set<String> allowedKeys, String label) {
        for (String key : obj.keySet()) {
            if (!allowedKeys.contains(key)) {
                throw new IllegalArgumentException(label + " contains unknown field: " + key);
            }
        }
    }

    public static String requireNonEmptyString(JsonObject obj, String field) {
        String value = extractOptionalNonEmptyId(obj, field);
        if (value == null) {
            throw new IllegalArgumentException("Missing or invalid non-empty string field: " + field);
        }
        return value;
    }

    public static int requireExactInt(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive()) {
            throw new IllegalArgumentException("Missing integer field: " + field);
        }
        JsonPrimitive prim = el.getAsJsonPrimitive();
        if (!prim.isNumber()) {
            throw new IllegalArgumentException("Field must be an integer number: " + field);
        }
        double d = prim.getAsDouble();
        if (!Double.isFinite(d) || d != Math.rint(d) || d < Integer.MIN_VALUE || d > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("Field must be a finite 32-bit integer: " + field);
        }
        return (int) d;
    }

    public static long requireExactLong(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive()) {
            throw new IllegalArgumentException("Missing integer field: " + field);
        }
        JsonPrimitive prim = el.getAsJsonPrimitive();
        if (!prim.isNumber()) {
            throw new IllegalArgumentException("Field must be an integer number: " + field);
        }
        double d = prim.getAsDouble();
        if (!Double.isFinite(d) || d != Math.rint(d) || Math.abs(d) > 9_007_199_254_740_991.0d) {
            throw new IllegalArgumentException("Field must be a finite safe integer: " + field);
        }
        return (long) d;
    }

    public static boolean requireBoolean(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isBoolean()) {
            throw new IllegalArgumentException("Missing or invalid boolean field: " + field);
        }
        return el.getAsBoolean();
    }

    public static String encodeOkResponse(String requestId, JsonObject value) {
        JsonObject root = new JsonObject();
        root.addProperty("protocolVersion", PROTOCOL_VERSION);
        if (requestId != null) {
            root.addProperty("requestId", requestId);
        }
        root.addProperty("ok", true);
        root.add("value", value);
        return GSON.toJson(root) + "\n";
    }

    /**
     * Encodes an {@code ok: true} NDJSON response while strictly enforcing the {@value #MAX_MESSAGE_BYTES}
     * UTF-8 byte ceiling. Never truncates oversized responses; returns an explicit {@code LIMIT_EXCEEDED}
     * error envelope instead.
     */
    public static String encodeOkResponseOrLimitExceeded(String requestId, JsonObject value) {
        String encoded = encodeOkResponse(requestId, value);
        int utf8Bytes = encoded.getBytes(StandardCharsets.UTF_8).length;
        if (utf8Bytes > MAX_MESSAGE_BYTES) {
            return encodeErrorResponse(
                    requestId,
                    "LIMIT_EXCEEDED",
                    "Encoded response ("
                            + utf8Bytes
                            + " UTF-8 bytes) exceeds maximum message limit of "
                            + MAX_MESSAGE_BYTES
                            + " bytes; truncation is forbidden",
                    false);
        }
        return encoded;
    }

    public static String encodeErrorResponse(String requestId, String code, String message, boolean retryable) {
        JsonObject root = new JsonObject();
        root.addProperty("protocolVersion", PROTOCOL_VERSION);
        if (requestId != null) {
            root.addProperty("requestId", requestId);
        }
        root.addProperty("ok", false);
        JsonObject err = new JsonObject();
        err.addProperty("code", code);
        err.addProperty("message", message);
        err.addProperty("retryable", retryable);
        root.add("error", err);
        return GSON.toJson(root) + "\n";
    }

    public static String toJson(JsonElement el) {
        return GSON.toJson(el);
    }

    private static String extractOptionalNonEmptyId(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            return null;
        }
        String value = el.getAsString();
        if (value.isEmpty() || !value.trim().equals(value)) {
            return null;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c <= 0x1F || c == 0x7F) {
                return null;
            }
        }
        return value;
    }

    public record BridgeRequest(
            String protocolVersion,
            String requestId,
            String method,
            JsonObject payload) {}

    public record ParseResult(
            boolean ok,
            BridgeRequest request,
            String requestId,
            String errorCode,
            String errorMessage) {

        public static ParseResult ok(BridgeRequest request) {
            return new ParseResult(true, request, request.requestId(), null, null);
        }

        public static ParseResult fail(String requestId, String errorCode, String errorMessage) {
            return new ParseResult(false, null, requestId, errorCode, errorMessage);
        }
    }
}
