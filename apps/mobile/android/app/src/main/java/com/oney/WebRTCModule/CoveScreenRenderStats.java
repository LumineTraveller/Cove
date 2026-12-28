package com.oney.WebRTCModule;

import android.os.SystemClock;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableMap;
import java.lang.reflect.Field;
import java.util.concurrent.ConcurrentHashMap;
import org.webrtc.EglRenderer;
import org.webrtc.SurfaceViewRenderer;
import org.webrtc.VideoSink;
import org.webrtc.VideoTrack;

/** Counts frames after the renderer submits a buffer to the Android surface. */
public final class CoveScreenRenderStats {
    private static final ConcurrentHashMap<String, Counter> tracks = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<EglRenderer, String> renderers = new ConcurrentHashMap<>();
    private static String selectedTrack;
    private static int selectedConnection = -1;
    private static boolean controlling;
    private static boolean paired;
    private static volatile boolean visibleControl;
    private static volatile boolean visibleAudio;
    private static final Field EGL_RENDERER = rendererField();

    private CoveScreenRenderStats() {}

    static synchronized void selectPlayback(int connectionId, String trackId, boolean control, boolean withAudio) {
        selectedConnection = connectionId;
        selectedTrack = trackId;
        controlling = control;
        paired = withAudio;
        updateVisibility();
    }

    // RTCView can be replaced on rotation or fullscreen entry. Keep the hot
    // decoder and audio paths to a single read, independent of diagnostics.
    private static synchronized void updateVisibility() {
        boolean visible = selectedTrack != null && renderers.containsValue(selectedTrack);
        visibleControl = visible && controlling;
        visibleAudio = visible && paired;
    }

    public static boolean controllingVisibleScreen() {
        return visibleControl;
    }

    static boolean hasVisibleScreenAudio() {
        return visibleAudio;
    }

    static synchronized int claimRefresh(String trackId, boolean stalledOnly) {
        if (!visibleControl || !selectedTrack.equals(trackId)) return -1;
        Counter counter = tracks.get(trackId);
        return counter != null && counter.claimRefresh(SystemClock.elapsedRealtimeNanos(), stalledOnly)
            ? selectedConnection : -1;
    }

    static synchronized void observe(String trackId, boolean enabled) {
        if (enabled) tracks.computeIfAbsent(trackId, ignored -> new Counter());
        else tracks.remove(trackId);
    }

    static WritableMap read(String trackId) {
        Counter counter = tracks.get(trackId);
        return counter == null ? null : counter.snapshot();
    }

    public static void attach(VideoTrack track, VideoSink sink) {
        track.addSink(sink);
        EglRenderer renderer = renderer(sink);
        if (renderer != null) {
            renderers.put(renderer, track.id());
            updateVisibility();
        }
    }

    public static void detach(VideoTrack track, VideoSink sink) {
        EglRenderer renderer = renderer(sink);
        if (renderer != null) {
            // The peer connection may already have disposed the track.
            renderers.remove(renderer);
            updateVisibility();
        }
        track.removeSink(sink);
    }

    public static void frameSwapped(EglRenderer renderer) {
        String trackId = renderers.get(renderer);
        Counter counter = trackId == null ? null : tracks.get(trackId);
        if (counter != null) counter.presented(SystemClock.elapsedRealtimeNanos());
    }

    private static Field rendererField() {
        try {
            Field field = SurfaceViewRenderer.class.getDeclaredField("eglRenderer");
            field.setAccessible(true);
            return field;
        } catch (ReflectiveOperationException error) {
            throw new ExceptionInInitializerError(error);
        }
    }

    private static EglRenderer renderer(VideoSink sink) {
        try {
            return sink instanceof SurfaceViewRenderer ? (EglRenderer) EGL_RENDERER.get(sink) : null;
        } catch (IllegalAccessException error) {
            return null;
        }
    }

    static final class Counter {
        private long frames;
        private long lastPresentNs;
        private long longestGapNs;
        private long lastRefreshNs;
        private long refreshedAtFrame;

        synchronized boolean claimRefresh(long now, boolean stalledOnly) {
            if (frames == 0 || (stalledOnly && now - lastPresentNs < 160_000_000L)) return false;
            // Back off on a continuous outage, but let a recovered picture
            // followed by a second loss request its own reference promptly.
            long cooldown = frames - refreshedAtFrame >= 4 ? 600_000_000L : 2_000_000_000L;
            if (lastRefreshNs != 0 && now - lastRefreshNs < cooldown) return false;
            lastRefreshNs = now;
            refreshedAtFrame = frames;
            return true;
        }

        synchronized void presented(long now) {
            if (lastPresentNs != 0) longestGapNs = Math.max(longestGapNs, now - lastPresentNs);
            lastPresentNs = now;
            frames++;
        }

        synchronized WritableMap snapshot() {
            WritableMap result = Arguments.createMap();
            result.putDouble("framesPresented", frames);
            result.putDouble("sampledAtMs", SystemClock.elapsedRealtimeNanos() / 1_000_000.0);
            result.putDouble("longestPresentGapMs", longestGapNs / 1_000_000.0);
            return result;
        }
    }
}
