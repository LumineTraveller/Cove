package org.webrtc;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import com.oney.WebRTCModule.CoveScreenRenderStats;
import java.util.WeakHashMap;

/** AndroidVideoDecoder owns the codec and its input thread. Never restart a live
 * decoder to change latency, or route an unsupported device to software. */
public final class CoveScreenDecoderMode {
    private static final WeakHashMap<MediaCodecWrapper, Boolean> requested = new WeakHashMap<>();

    private CoveScreenDecoderMode() {}

    public static void update(MediaCodecWrapper codec) {
        if (codec == null) return;
        boolean interactive = CoveScreenRenderStats.controllingVisibleScreen();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (changed(codec, interactive)) {
                try {
                    MediaCodecInfo info = codec.getCodecInfo();
                    String mime = codec.getInputFormat().getString(MediaFormat.KEY_MIME);
                    if (mime != null && info.isHardwareAccelerated() &&
                        info.getCapabilitiesForType(mime).isFeatureSupported(
                            MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)) {
                        Bundle params = new Bundle();
                        params.putInt(MediaCodec.PARAMETER_KEY_LOW_LATENCY, interactive ? 1 : 0);
                        codec.setParameters(params);
                    }
                } catch (RuntimeException error) {
                    // Some vendor codecs advertise the feature but reject a runtime change.
                    Logging.w("CoveScreenDecoder", "Decoder latency option unavailable", error);
                }
            }
        }
    }

    private static synchronized boolean changed(MediaCodecWrapper codec, boolean interactive) {
        if (!interactive) return !requested.isEmpty() && requested.remove(codec) != null;
        if (requested.containsKey(codec)) return false;
        requested.put(codec, true);
        return true;
    }
}
