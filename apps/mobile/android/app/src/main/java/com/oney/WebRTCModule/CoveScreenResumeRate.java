package com.oney.WebRTCModule;

/** WebRTC can see almost exclusively silent Opus during a static projection.
 * Retain only recent feedback from this screen transport, never from voice. */
final class CoveScreenResumeRate {
    static final int IDLE_MS = 1400;
    static final int WINDOW_MS = 1500;
    private static final int COOLDOWN_MS = 6000;
    private long lastMs = -1, healthyAt = -1, lastProbe = -COOLDOWN_MS;
    private double lastFrames, lastNacks, lastBytes;
    private int seed, consecutiveHealthy;

    private long lastMotionMs = -1, motionProbeMs = -COOLDOWN_MS;
    private double source, encoded, bytes, requests;
    private int slow;
    private long goodMotionMs = -1;
    private int recentRate;

    boolean verifyingMotion() { return slow > 0; }

    // A screen that is still moving never calls resumed(). After two
    // consecutive clean feedback intervals, restart only the bandwidth
    // estimate, with no minimum rate or changes to the actual video profile.
    int motionProbe(long now, double frames, double output, double sentBytes,
                    double target, double nacks, double rtt, double fractionLost) {
        long elapsed = now - lastMotionMs;
        double input = frames - source, completed = output - encoded;
        double sent = sentBytes - bytes;
        boolean fresh = lastMotionMs >= 0 && elapsed >= 400 && elapsed <= 1600 &&
            input * 1000 >= 18 * elapsed && completed >= 0 && sent > 0 && nacks == requests &&
            rtt > 0 && rtt < .080 && fractionLost >= 0 && fractionLost < .005;
        // Remember proven throughput, not a peak encoder target. After a lost
        // transport feedback window a single IDR must not seed the next probe.
        double delivered = elapsed > 0 ? sent * 8000.0 / elapsed : 0;
        if (fresh && completed * 1000 >= 25 * elapsed && delivered >= 1_800_000 &&
                Double.isFinite(target) && target >= 1_800_000) {
            recentRate = (int) Math.min(2_200_000, Math.min(delivered, target) * .50);
            goodMotionMs = now;
        }
        boolean recent = goodMotionMs >= 0 && now >= goodMotionMs && now - goodMotionMs <= 12_000;
        // Some Android WebRTC builds omit targetBitrate. Delivered bytes
        // alone are only actionable after a fast interval on this connection.
        if (!Double.isFinite(target) && recent) target = delivered;
        boolean starved = fresh && completed * 1000 < 14 * elapsed &&
            target >= 25_000 && target < 850_000 && delivered < 1_100_000 &&
            now - lastProbe >= COOLDOWN_MS && now - motionProbeMs >= COOLDOWN_MS;
        lastMotionMs = now;
        source = frames;
        encoded = output;
        bytes = sentBytes;
        requests = nacks;
        if (!starved) { slow = 0; return 0; }
        if (++slow < 2) return 0;
        motionProbeMs = lastProbe = now;
        slow = 0;
        int step = (int) Math.min(1_500_000, Math.max(350_000, target * 2));
        return recent ? Math.max(step, Math.min(recentRate, (int) (target * 4))) : step;
    }

    int resumed(long now) {
        if (seed == 0 || consecutiveHealthy < 2 || now - lastProbe < COOLDOWN_MS ||
                now - healthyAt > 20000 || now < lastMs || now - lastMs > 2200) return 0;
        lastProbe = now;
        return seed;
    }

    boolean update(long now, double sourceFrames, double bytes, double targetBps,
                   double nacks, double roundTripSeconds, double lossFraction) {
        long step = now - lastMs;
        double motion = sourceFrames - lastFrames;
        double sent = bytes - lastBytes;
        boolean continuous = lastMs >= 0 && step > 0 && step < 3000 &&
            motion >= 0 && sent >= 0 && nacks == lastNacks;
        lastMs = now;
        lastFrames = sourceFrames;
        lastNacks = nacks;
        lastBytes = bytes;
        if (!continuous || !(lossFraction >= 0 && lossFraction < .01)) {
            consecutiveHealthy = seed = 0;
            return false;
        }
        // A late RTCP sample stops the current boost. Only fresh low RTT
        // feedback can make a previously measured rate eligible again.
        if (!(roundTripSeconds >= 0 && roundTripSeconds < .120)) {
            consecutiveHealthy = 0;
            return false;
        }
        consecutiveHealthy = Math.min(2, consecutiveHealthy + 1);
        // Motion can end before the first RTCP report arrives. On a new
        // transport recover the estimate of its initial refresh, but only
        // after two healthy feedback samples and actual video traffic.
        if (healthyAt < 0 && now <= 10_000 && lastProbe < 0 && motion <= 1 && nacks == 0 &&
                sourceFrames >= 2 && bytes >= 48_000 && consecutiveHealthy >= 2 &&
                targetBps >= 1_500_000 && Double.isFinite(targetBps)) {
            seed = (int) Math.min(4_200_000, targetBps * .95);
            healthyAt = now;
        }
        if (motion >= 5 && step >= 450 && now - lastProbe >= WINDOW_MS + 500) {
            if (targetBps >= 1_500_000 && Double.isFinite(targetBps)) {
                double delivered = sent * 8000.0 / step;
                if (delivered >= 300_000) {
                    seed = (int) Math.min(4_200_000, targetBps * .95);
                    healthyAt = now;
                }
            } else seed = 0;
        }
        return true;
    }
}
