package com.oney.WebRTCModule;

/** Bounds waits by audio already available to the mixer, never by network delay. */
final class ScreenPullPacer {
    private static final long BLOCK_NS = 10_000_000L;
    private final int rate;
    private final int capacity;
    private long reserveNs;
    private long deadline;
    private long resumeAfter;
    private int underruns = -1;

    ScreenPullPacer(int rate, int capacity) {
        this.rate = rate;
        this.capacity = capacity;
        reserveNs = Math.max(25_000_000L, Math.min(40_000_000L, capacity * 1_000_000_000L / rate / 3));
    }

    void reset() {
        deadline = 0;
        underruns = -1;
    }

    long delayNs(long now, int queuedFrames, int newUnderruns) {
        if (underruns >= 0 && newUnderruns > underruns) {
            reserveNs += BLOCK_NS;
            resumeAfter = now + 2_000_000_000L;
        }
        underruns = newUnderruns;
        long spareNs = queuedFrames * 1_000_000_000L / rate - reserveNs;
        if (queuedFrames > capacity || spareNs <= 0 || now < resumeAfter) {
            deadline = 0;
            return 0;
        }
        // A naturally blocking write already accounted for its time. Never
        // accumulate a debt during a stall or sleep for more than one packet.
        if (deadline == 0 || now - deadline > 2 * BLOCK_NS) deadline = now;
        deadline = Math.min(now, deadline) + BLOCK_NS;
        return Math.min(Math.max(0L, deadline - now), spareNs);
    }
}
