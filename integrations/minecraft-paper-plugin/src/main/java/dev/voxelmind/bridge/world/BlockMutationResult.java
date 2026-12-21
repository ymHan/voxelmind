package dev.voxelmind.bridge.world;

import com.google.gson.JsonObject;

/**
 * Structured result and M2 four-outcome classification for M3 Stage 05 conditional block writes.
 *
 * <p>Server-side responses return {@link WriteOutcome#APPLIED} or {@link WriteOutcome#NOT_APPLIED}.
 * Pre-dispatch cancellation maps to {@link WriteOutcome#NOT_ISSUED}, and post-dispatch transport/
 * timeout/crash ambiguity maps strictly to {@link WriteOutcome#UNKNOWN} (never auto-reissued).
 */
public record BlockMutationResult(
        WriteOutcome outcome,
        String errorCode,
        String errorMessage,
        String serverInstanceId,
        String canonicalWorldId,
        String worldUid,
        String dimensionKey,
        String taskId,
        String executionId,
        String operationId,
        int x,
        int y,
        int z,
        String expectedBefore,
        String requestedAfter,
        String observedBefore,
        String observedAfter,
        long causalSeq,
        String closedAt,
        long worldTick,
        boolean executedOnPrimaryThread,
        String threadName,
        boolean deduplicatedReplay,
        TimingMetrics timings) {

    public enum WriteOutcome {
        APPLIED,
        NOT_APPLIED,
        NOT_ISSUED,
        UNKNOWN
    }

    public BlockMutationResult asDeduplicatedReplay() {
        return new BlockMutationResult(
                outcome,
                errorCode,
                errorMessage,
                serverInstanceId,
                canonicalWorldId,
                worldUid,
                dimensionKey,
                taskId,
                executionId,
                operationId,
                x,
                y,
                z,
                expectedBefore,
                requestedAfter,
                observedBefore,
                observedAfter,
                causalSeq,
                closedAt,
                worldTick,
                executedOnPrimaryThread,
                threadName,
                true,
                timings);
    }

    public JsonObject toJson() {
        JsonObject out = new JsonObject();
        out.addProperty("outcome", outcome.name());
        if (errorCode != null) {
            out.addProperty("errorCode", errorCode);
        }
        if (errorMessage != null) {
            out.addProperty("errorMessage", errorMessage);
        }
        out.addProperty("serverInstanceId", serverInstanceId);
        out.addProperty("canonicalWorldId", canonicalWorldId);
        out.addProperty("worldUid", worldUid);
        out.addProperty("dimensionKey", dimensionKey);
        out.addProperty("taskId", taskId);
        out.addProperty("executionId", executionId);
        out.addProperty("operationId", operationId);

        JsonObject pos = new JsonObject();
        pos.addProperty("x", x);
        pos.addProperty("y", y);
        pos.addProperty("z", z);
        out.add("position", pos);

        out.addProperty("expectedBefore", expectedBefore);
        out.addProperty("requestedAfter", requestedAfter);
        out.addProperty("observedBefore", observedBefore);
        out.addProperty("observedAfter", observedAfter);
        out.addProperty("causalSeq", causalSeq);
        out.addProperty("closedAt", closedAt);
        out.addProperty("worldTick", worldTick);
        out.addProperty("executedOnPrimaryThread", executedOnPrimaryThread);
        out.addProperty("threadName", threadName);
        out.addProperty("deduplicatedReplay", deduplicatedReplay);
        // Honest Stage 05 boundary: durable closure/ownership evidence belongs to Stage 06
        out.addProperty("stage06ClosureEvidencePending", true);
        out.add("timings", timings.toJson());
        return out;
    }

    public record TimingMetrics(
            long queueWaitNanos,
            long readNanos,
            long validateNanos,
            long setTypeNanos,
            long verifyNanos,
            long totalMainThreadNanos) {

        public JsonObject toJson() {
            JsonObject out = new JsonObject();
            out.addProperty("queueWaitNanos", queueWaitNanos);
            out.addProperty("readNanos", readNanos);
            out.addProperty("validateNanos", validateNanos);
            out.addProperty("setTypeNanos", setTypeNanos);
            out.addProperty("verifyNanos", verifyNanos);
            out.addProperty("totalMainThreadNanos", totalMainThreadNanos);
            return out;
        }
    }
}
