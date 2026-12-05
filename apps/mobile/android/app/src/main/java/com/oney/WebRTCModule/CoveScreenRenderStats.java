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
    private static final Field EGL_RENDERER = rendererField();

    private CoveScreenRenderStats() {}

    static void observe(String trackId, boolean enabled) {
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
        if (renderer != null) renderers.put(renderer, track.id());
    }

    public static void detach(VideoTrack track, VideoSink sink) {
        EglRenderer renderer = renderer(sink);
        if (renderer != null) renderers.remove(renderer);
        track.removeSink(sink);
    }

    public static void frameSwapped(EglRenderer renderer) {
        String trackId = renderers.get(renderer);
        Counter counter = trackId == null ? null : tracks.get(trackId);
        if (counter != null) counter.presented();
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

    private static final class Counter {
        private long frames;
        private long lastPresentNs;
        private long longestGapNs;

        synchronized void presented() {
            long now = SystemClock.elapsedRealtimeNanos();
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
