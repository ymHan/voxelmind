package dev.voxelmind.bridge.security;

import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.logging.Logger;

/**
 * Explicitly opt-in, server-config-only fault hook for deterministic OS {@code SIGKILL} crash
 * testing in isolated Stage 06 Paper test instances.
 *
 * <p>Disabled by default ({@link #NOOP}). NEVER controllable by any client IPC/UDS message; can
 * only be armed by local server administrator config ({@code testFaultHookEnabled=true} and
 * {@code testFaultHookPoint=...}) inside {@code 0600} {@code bridge-bootstrap.properties}.
 */
public final class TestFaultHook {

    public static final Set<String> VALID_POINTS = Set.of(
            "BEFORE_INTENT_PERSIST",
            "AFTER_INTENT_PERSIST",
            "BEFORE_MAIN_THREAD_MUTATION",
            "AFTER_BLOCK_MUTATION",
            "BEFORE_RESULT_PERSIST",
            "AFTER_RESULT_PERSIST",
            "BEFORE_RESPONSE_SEND",
            "DURING_SESSION_FENCE_PERSIST",
            "DURING_TOMBSTONE_PERSIST",
            "AFTER_CLOSED_EVIDENCE_PERSIST",
            "DURING_OWNERSHIP_PERSIST",
            "AFTER_RECOVERY_MUTATION",
            "BEFORE_RECOVERY_RESULT_PERSIST",
            "BEFORE_SHUTDOWN_CHECKPOINT");

    public static final TestFaultHook NOOP = new TestFaultHook(null, null);

    private final String armedPoint;
    private final Logger logger;
    private final AtomicBoolean triggered = new AtomicBoolean(false);

    private TestFaultHook(String armedPoint, Logger logger) {
        this.armedPoint = armedPoint;
        this.logger = logger;
    }

    public static TestFaultHook armIfConfigured(boolean enabled, String point, Logger logger) {
        if (!enabled || point == null || point.isBlank()) {
            return NOOP;
        }
        String trimmed = point.trim();
        if (!VALID_POINTS.contains(trimmed)) {
            throw new IllegalArgumentException("Unknown testFaultHookPoint: " + trimmed);
        }
        return new TestFaultHook(trimmed, logger);
    }

    public boolean isArmed() {
        return armedPoint != null;
    }

    public String getArmedPoint() {
        return armedPoint;
    }

    /**
     * If armed for {@code point}, emits a deterministic marker log and pauses briefly so the
     * external test harness can deliver a real OS {@code SIGKILL} to this Paper JVM subprocess.
     */
    public void checkpoint(String point, String operationId) {
        if (armedPoint == null || !armedPoint.equals(point)) {
            return;
        }
        if (!triggered.compareAndSet(false, true)) {
            return;
        }
        if (logger != null) {
            logger.warning(
                    "[VoxelMindBridge] TEST_FAULT_HOOK_REACHED point="
                            + point
                            + " opId="
                            + (operationId != null ? operationId : "none"));
        }
        // Flush stdout/stderr immediately so test runner observes the marker without buffering lag
        System.out.flush();
        System.err.flush();
        CountDownLatch pause = new CountDownLatch(1);
        try {
            pause.await(15, TimeUnit.SECONDS);
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        }
    }
}
