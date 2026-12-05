package com.oney.WebRTCModule;

import com.oney.WebRTCModule.webrtcutils.H264AndSoftwareVideoDecoderFactory;
import org.webrtc.EglBase;
import org.webrtc.HardwareVideoDecoderFactory;
import org.webrtc.Logging;
import org.webrtc.VideoCodecInfo;
import org.webrtc.VideoDecoder;
import org.webrtc.VideoDecoderFactory;
import org.webrtc.VideoDecoderFallback;

public final class CoveScreenDecoderFactory implements VideoDecoderFactory {
    private final VideoDecoderFactory defaults;
    private final VideoDecoderFactory hardware;

    CoveScreenDecoderFactory(VideoDecoderFactory defaults, VideoDecoderFactory hardware) {
        this.defaults = defaults;
        this.hardware = hardware;
    }

    public static VideoDecoderFactory preferHardwareAv1(VideoDecoderFactory defaults) {
        if (!(defaults instanceof H264AndSoftwareVideoDecoderFactory)) return defaults;
        EglBase.Context context = EglUtils.getRootEglBaseContext();
        if (context == null) return defaults;
        return new CoveScreenDecoderFactory(defaults, new HardwareVideoDecoderFactory(context));
    }

    @Override public VideoCodecInfo[] getSupportedCodecs() {
        return defaults.getSupportedCodecs();
    }

    @Override public VideoDecoder createDecoder(VideoCodecInfo codec) {
        if (!"AV1".equalsIgnoreCase(codec.name)) return defaults.createDecoder(codec);
        VideoDecoder platformDecoder;
        try {
            platformDecoder = hardware.createDecoder(codec);
        } catch (RuntimeException error) {
            Logging.w("CoveScreenDecoder", "Could not create the hardware AV1 decoder", error);
            return defaults.createDecoder(codec);
        }
        VideoDecoder softwareDecoder = defaults.createDecoder(codec);
        if (platformDecoder == null) return softwareDecoder;
        if (softwareDecoder == null) return platformDecoder;
        return new VideoDecoderFallback(softwareDecoder, platformDecoder);
    }
}
