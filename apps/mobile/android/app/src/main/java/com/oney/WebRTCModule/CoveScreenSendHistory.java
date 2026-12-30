package com.oney.WebRTCModule;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import java.util.ArrayDeque;
import java.util.Map;
import org.webrtc.PeerConnection;
import org.webrtc.RTCStats;
import org.webrtc.RTCStatsReport;

/** JS timers can stop when the user switches to the app being shared.
 * Keep only the last few seconds of video counters in the active screen PC. */
final class CoveScreenSendHistory {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ArrayDeque<double[]> rows = new ArrayDeque<>(20);
    private final String[] names = { "elapsedMs", "sourceFrames", "framesEncoded", "framesSent",
        "frameWidth", "frameHeight", "totalEncodeTime", "bytesSent", "packetsSent",
        "totalPacketSendDelay", "keyFramesEncoded", "nackCount", "pliCount", "targetBitrate",
        "captureFrames", "rttSeconds", "lossFraction", "recoveryBitrate" };
    private final long started = SystemClock.elapsedRealtime();
    private PeerConnection peer;
    private boolean reading;
    private long checkUntil;
    private boolean bootstrapping;
    private final CoveScreenResumeRate resume = new CoveScreenResumeRate();
    private final Runnable tick = () -> ThreadUtils.runOnExecutor(this::read);
    private final Runnable expire = () -> ThreadUtils.runOnExecutor(this::stopBootstrap);

    private void stopBootstrap() {
        handler.removeCallbacks(expire);
        if (!bootstrapping || peer == null) return;
        // Keep the guard set if WebRTC rejected the reset. The next stats
        // sample will retry, and no further boost can start in the meantime.
        try { if (peer.setBitrate(0, null, null)) bootstrapping = false; }
        catch (RuntimeException ignored) { }
    }

    void onResume() {
        long now = SystemClock.elapsedRealtime() - started;
        if (peer == null || bootstrapping) return;
        int seed = resume.resumed(now);
        if (seed == 0) return;
        try { bootstrapping = peer.setBitrate(seed, seed, null); }
        catch (RuntimeException unavailable) { return; }
        if (!bootstrapping) return;
        handler.postDelayed(expire, CoveScreenResumeRate.WINDOW_MS);
        checkUntil = now + CoveScreenResumeRate.WINDOW_MS;
        if (!reading) {
            handler.removeCallbacks(tick);
            handler.postDelayed(tick, 160);
        }
    }

    CoveScreenSendHistory(PeerConnection peer) {
        this.peer = peer;
        handler.postDelayed(tick, 1000);
    }

    void close() {
        handler.removeCallbacks(expire);
        peer = null;
        handler.removeCallbacks(tick);
        rows.clear();
    }

    // All access to the PeerConnection and history runs on the RN WebRTC
    // executor. Never poll an already-disposed peer or queue concurrent reads.
    private void read() {
        if (peer == null || reading) return;
        if (bootstrapping && SystemClock.elapsedRealtime() - started >= checkUntil) stopBootstrap();
        reading = true;
        try {
            peer.getStats(report -> {
                double[] row = sample(report);
                double rtt = Double.NaN, loss = Double.NaN;
                for (RTCStats stat : report.getStatsMap().values()) {
                    if (!"remote-inbound-rtp".equals(stat.getType())) continue;
                    Map<String, Object> fields = stat.getMembers();
                    if (!"video".equals(fields.get("kind"))) continue;
                    Object age = fields.get("roundTripTime"), fraction = fields.get("fractionLost");
                    if (age instanceof Number) rtt = ((Number) age).doubleValue();
                    if (fraction instanceof Number) loss = ((Number) fraction).doubleValue();
                }
                double sampleRtt = rtt, sampleLoss = loss;
                ThreadUtils.runOnExecutor(() -> {
                    reading = false;
                    if (peer == null) return;
                    if (row != null) {
                        row[14] = CoveScreenVideoSource.captureSequence();
                        row[15] = sampleRtt;
                        row[16] = sampleLoss;
                        if (rows.size() == 20) rows.removeFirst();
                        rows.addLast(row);
                        boolean healthy = resume.update((long) row[0], row[1], row[7], row[13], row[11], sampleRtt, sampleLoss);
                        if (bootstrapping && !healthy) stopBootstrap();
                        if (!bootstrapping) {
                            // Keep the input clock independent of WebRTC's rate-limited
                            // media-source counter when estimating capture demand.
                            int probe = resume.motionProbe((long) row[0], row[14], row[2], row[7],
                                row[13], row[11], sampleRtt, sampleLoss);
                            if (probe > 0) {
                                try { if (peer.setBitrate(null, probe, null)) row[17] = probe; }
                                catch (RuntimeException ignored) { /* normal BWE remains active */ }
                            }
                        }
                    } else if (bootstrapping) stopBootstrap();
                    handler.removeCallbacks(tick);
                    handler.postDelayed(tick, SystemClock.elapsedRealtime() - started < checkUntil ? 270 :
                        resume.verifyingMotion() ? 500 : 1000);
                });
            });
        } catch (RuntimeException ignored) {
            reading = false;
            if (bootstrapping) stopBootstrap();
            if (peer != null) handler.postDelayed(tick, 2000);
        }
    }

    private double[] sample(RTCStatsReport report) {
        Map<String, Object> video = null;
        double source = Double.NaN;
        for (RTCStats stat : report.getStatsMap().values()) {
            Map<String, Object> m = stat.getMembers();
            if (!"video".equals(m.get("kind"))) continue;
            if ("media-source".equals(stat.getType()) && m.get("frames") instanceof Number)
                source = ((Number) m.get("frames")).doubleValue();
            if ("outbound-rtp".equals(stat.getType()) && m.get("framesEncoded") instanceof Number)
                video = m;
        }
        if (video == null) return null;
        double[] row = new double[names.length];
        row[0] = SystemClock.elapsedRealtime() - started;
        row[1] = source;
        for (int i = 2; i < names.length; i++) {
            Object field = video.get(names[i]);
            row[i] = field instanceof Number ? ((Number) field).doubleValue() : Double.NaN;
        }
        return row;
    }

    WritableArray snapshot() {
        WritableArray result = Arguments.createArray();
        for (double[] row : rows) {
            WritableMap item = Arguments.createMap();
            for (int i = 0; i < row.length; i++)
                if (Double.isFinite(row[i])) item.putDouble(names[i], row[i]);
            result.pushMap(item);
        }
        return result;
    }
}
