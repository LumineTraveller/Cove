package org.webrtc;

/** Controls the two receivers belonging to the currently watched screen. */
public final class CoveReceiverPlayout {
    static { System.loadLibrary("cove_screen_playout"); }

    private CoveReceiverPlayout() {}

    public static void apply(RtpReceiver video, RtpReceiver audio, int targetMs) {
        // Keep WebRTC's normal render timestamp domain. In M124 switching a live
        // stream to forced zero render timestamps makes VideoRenderFrames reject
        // every subsequent zero timestamp as out of order.
        if (targetMs == 0 && audio != null) {
            if (video != null) nativeApply(video.getNativeRtpReceiver(), 0, 0);
            // The native sync group delays video to match NetEq. Leave room
            // for one 10 ms pull, then let NetEq grow only on actual jitter.
            // Never detach the audio clock or change video render timestamps.
            nativeApply(0, audio.getNativeRtpReceiver(), 10);
        } else {
            nativeApply(video == null ? 0 : video.getNativeRtpReceiver(),
                audio == null ? 0 : audio.getNativeRtpReceiver(), targetMs);
        }
    }

    public static boolean requestKeyFrame(VideoTrack track) {
        return track != null && nativeRequestKeyFrame(track.getNativeVideoTrack());
    }

    private static native boolean nativeRequestKeyFrame(long track);
    private static native void nativeApply(long video, long audio, int targetMs);
}
