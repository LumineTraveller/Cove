package org.webrtc;

/** Applies one jitter-buffer floor to the receivers in a screen stream. */
public final class CoveReceiverPlayout {
    static { System.loadLibrary("cove_screen_playout"); }

    private CoveReceiverPlayout() {}

    public static void apply(RtpReceiver video, RtpReceiver audio, int targetMs) {
        nativeApply(video == null ? 0 : video.getNativeRtpReceiver(),
            audio == null ? 0 : audio.getNativeRtpReceiver(), targetMs);
    }

    private static native void nativeApply(long video, long audio, int targetMs);
}
