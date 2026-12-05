package com.oney.WebRTCModule;

import java.util.Collections;
import java.util.function.Function;
import org.junit.Test;
import org.webrtc.VideoCodecInfo;
import org.webrtc.VideoDecoder;
import org.webrtc.VideoDecoderFactory;
import org.webrtc.VideoDecoderFallback;
import org.webrtc.WrappedNativeVideoDecoder;

import static org.junit.Assert.*;

public class CoveScreenDecoderFactoryTest {
    private static final VideoCodecInfo AV1 = new VideoCodecInfo("AV1", Collections.emptyMap());
    private static final VideoCodecInfo VP9 = new VideoCodecInfo("VP9", Collections.emptyMap());
    private final VideoCodecInfo[] negotiated = { AV1, VP9 };

    private static final class FakeDecoder extends WrappedNativeVideoDecoder {
        @Override public long createNative(long env) { return 0; }
    }

    private VideoDecoderFactory factory(Function<VideoCodecInfo, VideoDecoder> create) {
        return new VideoDecoderFactory() {
            @Override public VideoDecoder createDecoder(VideoCodecInfo codec) { return create.apply(codec); }
            @Override public VideoCodecInfo[] getSupportedCodecs() { return negotiated; }
        };
    }

    @Test public void selectsTheHardwareAv1DecoderWithTheWebRtcSoftwareFallback() {
        VideoDecoder software = new FakeDecoder();
        VideoDecoder hardware = new FakeDecoder();
        CoveScreenDecoderFactory factory = new CoveScreenDecoderFactory(factory(codec -> software), factory(codec -> {
            assertSame(AV1, codec);
            return hardware;
        }));
        assertTrue(factory.createDecoder(AV1) instanceof VideoDecoderFallback);
        assertSame(software, factory.createDecoder(VP9));
        assertSame(negotiated, factory.getSupportedCodecs());
    }

    @Test public void absentOrBrokenHardwareKeepsTheDefaultAv1Decoder() {
        VideoDecoder software = new FakeDecoder();
        VideoDecoderFactory defaults = factory(codec -> software);
        assertSame(software, new CoveScreenDecoderFactory(defaults, factory(codec -> null)).createDecoder(AV1));
        assertSame(software, new CoveScreenDecoderFactory(defaults, factory(codec -> {
            throw new IllegalArgumentException("invalid platform codec");
        })).createDecoder(AV1));
    }
}
