package com.oney.WebRTCModule;

import android.media.AudioTrack;
import java.nio.ByteBuffer;
import java.util.concurrent.locks.LockSupport;

/** The WebRTC output thread pulls 10ms of PCM at a time. On devices with long
 * mixer periods, several immediate pulls followed by one blocking write cause
 * NetEq's delivery clock to advance in bursts. Only spread pulls when the device
 * already has audio to play. Never hold or modify the PCM passed to AudioTrack. */
public final class CoveScreenAudioClock {
    private static final ThreadLocal<CoveScreenAudioClock> clocks = new ThreadLocal<>();
    private final AudioTrack output;
    private final int rate;
    private final int bytesPerFrame;
    private final ScreenPullPacer pacer;
    private int submitted;
    private boolean disabled;

    private CoveScreenAudioClock(AudioTrack output) {
        this.output = output;
        int sampleRate = 0, frameBytes = 0;
        ScreenPullPacer timing = null;
        try {
            sampleRate = output.getSampleRate();
            frameBytes = 2 * output.getChannelCount();
            if (sampleRate > 0 && frameBytes > 0) {
                timing = new ScreenPullPacer(sampleRate, output.getBufferSizeInFrames());
            }
        } catch (RuntimeException ignored) {
            // A route change can invalidate an AudioTrack immediately after write.
        }
        rate = sampleRate;
        bytesPerFrame = frameBytes;
        pacer = timing;
    }

    public static int write(AudioTrack output, ByteBuffer buffer, int size, int mode) {
        int written = output.write(buffer, size, mode);
        if (written <= 0) return written;
        CoveScreenAudioClock clock = clocks.get();
        if (clock == null || clock.output != output) {
            clock = new CoveScreenAudioClock(output);
            clocks.set(clock);
        }
        if (clock.disabled || clock.pacer == null) return written;
        clock.submitted += written / clock.bytesPerFrame;
        if (written != size || written / clock.bytesPerFrame != clock.rate / 100 ||
            !CoveScreenRenderStats.hasVisibleScreenAudio()) {
            clock.pacer.reset();
            return written;
        }
        try {
            clock.pace();
        } catch (RuntimeException error) {
            clock.disabled = true;
        }
        return written;
    }

    private void pace() {
        // The head is an unsigned 32-bit counter. Subtract in the same domain.
        int queued = submitted - output.getPlaybackHeadPosition();
        long wait = pacer.delayNs(System.nanoTime(), queued, output.getUnderrunCount());
        if (wait > 200_000L) LockSupport.parkNanos(wait);
    }
}
