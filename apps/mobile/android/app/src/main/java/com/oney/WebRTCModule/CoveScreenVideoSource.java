package com.oney.WebRTCModule;

import org.webrtc.PeerConnectionFactory;
import org.webrtc.VideoSource;
import org.webrtc.VideoProcessor;
import org.webrtc.VideoSink;
import org.webrtc.VideoFrame;

/** Source adaptation for screen capture; ownership stays with RN's TrackPrivate. */
public final class CoveScreenVideoSource {
    public static final int TARGET_FPS = 30;

    private CoveScreenVideoSource() {}

    // Single MediaProjection capture thread, sampled by the screen encoder.
    // Count input before network adaptation suppresses encode callbacks.
    private static volatile long captureSequence;
    static long captureSequence() { return captureSequence; }

    // SurfaceTextureHelper owns one texture at a time. For software AVC,
    // finish the readback on its GL thread before dispatching to WebRTC.
    // Releasing that texture allows the next capture to overlap encoding.
    private static final class ScreenInput implements VideoProcessor {
        private volatile VideoSink sink;
        private long lastArrival = -1;
        private void checkResume() {
            long now = android.os.SystemClock.elapsedRealtime();
            if (lastArrival >= 0 && now - lastArrival >= CoveScreenResumeRate.IDLE_MS)
                CoveScreenRuntime.projectionResumed();
            lastArrival = now;
        }
        @Override public void setSink(VideoSink target) { sink = target; }
        @Override public void onCapturerStarted(boolean success) {}
        @Override public void onCapturerStopped() {}
        @Override public void onFrameCaptured(VideoFrame frame) {
            VideoSink target = sink;
            if (target == null) return;
            ++captureSequence;
            checkResume();
            VideoFrame.Buffer buffer = frame.getBuffer();
            if (!(buffer instanceof VideoFrame.TextureBuffer) || !CoveScreenAvcEncoder.wantsPlanarInput()) {
                target.onFrame(frame);
                return;
            }
            VideoFrame.I420Buffer raw;
            try {
                raw = buffer.toI420();
            } catch (RuntimeException unavailable) {
                // A driver can reject GL readback while switching orientation.
                raw = null;
            }
            if (raw == null) {
                target.onFrame(frame);
                return;
            }
            VideoFrame planar = new VideoFrame(raw, frame.getRotation(), frame.getTimestampNs());
            try { target.onFrame(planar); }
            finally { planar.release(); }
        }
    }

    public static VideoSource createVideoSource(PeerConnectionFactory factory, boolean isScreencast) {
        VideoSource source = factory.createVideoSource(isScreencast);
        if (isScreencast) {
            try {
                // Undefined ratios and absent pixel limits preserve capture scaling and rotation.
                // ScreenCapturerAndroid ignores startCapture's fps argument in WebRTC 124.
                source.adaptOutputFormat(
                    VideoSource.AspectRatio.UNDEFINED, null,
                    VideoSource.AspectRatio.UNDEFINED, null, TARGET_FPS);
                source.setVideoProcessor(new ScreenInput());
            } catch (RuntimeException | Error failure) {
                source.dispose();
                throw failure;
            }
        }
        return source;
    }
}
