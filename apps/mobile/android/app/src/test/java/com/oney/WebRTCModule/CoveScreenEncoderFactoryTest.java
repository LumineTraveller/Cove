package com.oney.WebRTCModule;

import java.util.*;
import org.junit.Test;
import org.webrtc.*;
import static org.junit.Assert.*;

public class CoveScreenEncoderFactoryTest {
    private static final VideoCodecInfo H264 = new VideoCodecInfo("H264", Collections.singletonMap("profile-level-id", "42e01f"));
    private static final VideoCodecInfo VP8 = new VideoCodecInfo("VP8", Collections.emptyMap());
    private static final VideoEncoder.Settings SETTINGS = new VideoEncoder.Settings(4, 1080, 2400, 2500, 30, 1, false);

    private static final class Events implements CoveScreenEncoderFactory.Listener {
        final List<String> errors = new ArrayList<>();
        final List<String> ready = new ArrayList<>();
        @Override public void onError(String codec, String stage, String reason, String code) {
            errors.add(codec + ":" + stage + ":" + reason + ":" + code);
        }
        @Override public void onReady(String codec, String implementation, boolean hardware, int width, int height, int fps) {
            ready.add(codec + ":" + implementation + ":" + hardware + ":" + width + "x" + height + ":" + fps);
        }
    }
    private static class Encoder implements VideoEncoder {
        VideoCodecStatus initStatus = VideoCodecStatus.OK;
        VideoCodecStatus encodeStatus = VideoCodecStatus.OK;
        RuntimeException initException;
        RuntimeException encodeException;
        Settings settings;
        int released;
        boolean hardware = true;
        EncoderInfo info = new EncoderInfo(2, true);
        @Override public VideoCodecStatus initEncode(Settings settings, Callback callback) {
            this.settings = settings;
            if (initException != null) throw initException;
            return initStatus;
        }
        @Override public VideoCodecStatus encode(VideoFrame frame, EncodeInfo encodeInfo) {
            if (encodeException != null) throw encodeException;
            return encodeStatus;
        }
        @Override public VideoCodecStatus release() { released++; return VideoCodecStatus.OK; }
        @Override public boolean isHardwareEncoder() { return hardware; }
        @Override public VideoCodecStatus setRateAllocation(BitrateAllocation allocation, int framerate) { return VideoCodecStatus.OK; }
        @Override public ScalingSettings getScalingSettings() { return ScalingSettings.OFF; }
        @Override public String getImplementationName() { return "c2.vendor.avc.encoder"; }
        @Override public EncoderInfo getEncoderInfo() { return info; }
    }
    private static class Factory implements VideoEncoderFactory {
        final VideoCodecInfo[] codecs;
        VideoEncoder encoder;
        RuntimeException exception;
        Factory(VideoEncoder encoder, VideoCodecInfo... codecs) { this.encoder = encoder; this.codecs = codecs; }
        @Override public VideoEncoder createEncoder(VideoCodecInfo info) {
            if (exception != null) throw exception;
            return encoder;
        }
        @Override public VideoCodecInfo[] getSupportedCodecs() { return codecs; }
    }

    @Test public void capabilityRequiresAnActuallyCreatedHardwareH264ProfileAndReleasesTheProbe() {
        Encoder encoder = new Encoder();
        CoveScreenEncoderFactory.Capabilities caps = CoveScreenEncoderFactory.inspect(new Factory(encoder, H264, VP8));
        assertArrayEquals(new String[]{"h264", "vp8"}, caps.codecs);
        assertArrayEquals(new String[]{"42e01f"}, caps.h264HardwareProfiles);
        assertEquals(1, encoder.released);
        assertNull("Availability probing must not initialize a codec", encoder.settings);
        encoder.hardware = false;
        assertEquals(0, CoveScreenEncoderFactory.inspect(new Factory(encoder, H264)).h264HardwareProfiles.length);
        assertEquals(0, CoveScreenEncoderFactory.inspect(new Factory(null, H264)).h264HardwareProfiles.length);
    }

    @Test public void failedAdvertisedCapabilityDoesNotBlockTheOtherCodecs() {
        Factory delegate = new Factory(null, H264, VP8);
        delegate.exception = new IllegalStateException("sensitive device detail");
        CoveScreenEncoderFactory.Capabilities caps = CoveScreenEncoderFactory.inspect(delegate);
        assertArrayEquals(new String[]{"h264", "vp8"}, caps.codecs);
        assertEquals(0, caps.h264HardwareProfiles.length);
    }

    @Test public void createNullOrExceptionIsReportedWithoutChangingTheNegotiatedCodec() {
        Events events = new Events();
        Factory delegate = new Factory(null, H264);
        CoveScreenEncoderFactory factory = new CoveScreenEncoderFactory(delegate, events);
        assertNull(factory.createEncoder(H264));
        assertEquals("H264:create:unavailable:NOT_CREATED", events.errors.get(0));
        delegate.exception = new IllegalStateException("must not reach JS or diagnostics");
        assertNull(factory.createEncoder(H264));
        assertEquals("H264:create:exception:IllegalStateException", events.errors.get(1));
        assertTrue(events.ready.isEmpty());
    }

    @Test public void initSuccessReportsActualImplementationAndForwardsOriginalDimensionsAndFps() {
        Encoder encoder = new Encoder();
        Events events = new Events();
        VideoEncoder observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        assertTrue(events.ready.isEmpty());
        assertEquals(VideoCodecStatus.OK, observed.initEncode(SETTINGS, null));
        assertSame(SETTINGS, encoder.settings);
        assertEquals("H264:c2.vendor.avc.encoder:true:1080x2400:30", events.ready.get(0));
        assertSame(encoder.info, observed.getEncoderInfo());
        assertSame(VideoEncoder.ScalingSettings.OFF, observed.getScalingSettings());
        assertEquals(VideoCodecStatus.OK, observed.release());
        assertEquals(1, encoder.released);
    }

    @Test public void targetRateRespectsTheTransportEstimateAndRotation() {
        assertEquals(1_500_000, CoveScreenAvcEncoder.targetBitrate(1264, 2780, 1_500_000));
        assertEquals(4_392_400, CoveScreenAvcEncoder.targetBitrate(1264, 2780, 11_500_000));
        assertEquals(4_392_400, CoveScreenAvcEncoder.targetBitrate(2780, 1264, 11_500_000));
        assertEquals(2_500_000, CoveScreenAvcEncoder.targetBitrate(640, 360, 4_000_000));
    }

    @Test public void frameBudgetDrainsExcessWithoutAccumulatingOldFramesAcrossPauses() {
        CoveScreenAvcEncoder.FrameBudget budget = new CoveScreenAvcEncoder.FrameBudget();
        int rate = 4_000_000;
        int first = budget.begin(0, rate, rate);
        assertTrue(first <= rate && first > rate * .9);
        budget.sent(150_000, rate);
        int reduced = budget.begin(33_000_000L, rate, rate);
        assertTrue(reduced < first && reduced >= rate * .59);
        // Recovery is intentionally smoothed over multiple frames.
        for (int i = 2; i <= 10; i++) budget.begin(i * 33_000_000L, rate, rate);
        int recovered = budget.begin(363_000_000L, rate, rate);
        assertTrue(recovered > reduced && recovered <= first);
        assertEquals(first, budget.begin(1_000_000_000L, rate, rate));
        assertEquals(2_000_000, budget.begin(1_033_000_000L, rate, 2_000_000));
        budget.sent(500_000, rate);
        assertEquals(first, budget.begin(0, rate, rate));
    }

    @Test public void softwareAvcOnlyAdvertisesThePacketizationProfileItImplements() {
        VideoCodecInfo baseline = CoveScreenAvcEncoder.format();
        assertTrue(CoveScreenAvcEncoder.compatible(baseline));
        assertFalse(CoveScreenAvcEncoder.compatible(H264));
        assertFalse(CoveScreenAvcEncoder.compatible(VP8));
        Map<String, String> params = new HashMap<>(baseline.params);
        params.put("profile-level-id", "640c1f");
        assertFalse(CoveScreenAvcEncoder.compatible(new VideoCodecInfo("H264", params)));
        params.put("profile-level-id", "42e033");
        params.put("packetization-mode", "0");
        assertFalse(CoveScreenAvcEncoder.compatible(new VideoCodecInfo("H264", params)));
    }

    @Test public void softwareAvcPreservesEvenPortraitAndLandscapeSizesAndRejectsOversizeInputs() {
        assertTrue(CoveScreenAvcEncoder.acceptsSize(1264, 2780));
        assertTrue(CoveScreenAvcEncoder.acceptsSize(2780, 1264));
        assertTrue(CoveScreenAvcEncoder.acceptsSize(3840, 2160));
        assertFalse(CoveScreenAvcEncoder.acceptsSize(0, 0));
        assertFalse(CoveScreenAvcEncoder.acceptsSize(4096, 4096));
        assertFalse(CoveScreenAvcEncoder.acceptsSize(1265, 2780));
        assertFalse(CoveScreenAvcEncoder.acceptsSize(1080, Integer.MAX_VALUE));
        assertFalse(new CoveScreenAvcEncoder().isHardwareEncoder());
    }

    @Test public void screenDoesNotRoundPortraitOrLandscapeDownToMacroblocks() {
        Encoder encoder = new Encoder();
        encoder.info = new VideoEncoder.EncoderInfo(16, false);
        Events events = new Events();
        VideoEncoder observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        assertEquals(2, observed.getEncoderInfo().requestedResolutionAlignment);
        for (int width : new int[]{1264, 2780}) {
            int height = width == 1264 ? 2780 : 1264;
            VideoEncoder.Settings settings = new VideoEncoder.Settings(8, width, height, 5000, 30, 1, false);
            assertEquals(VideoCodecStatus.OK, observed.initEncode(settings, null));
            assertEquals(width, encoder.settings.width);
            assertEquals(height, encoder.settings.height);
        }
        assertEquals(16, encoder.getEncoderInfo().requestedResolutionAlignment);
    }

    @Test public void refreshesAfterPausesWithoutOverridingKeyRequestsOrFloodingSparseFrames() {
        CoveScreenEncoderFactory.KeyFrameCadence cadence = new CoveScreenEncoderFactory.KeyFrameCadence();
        EncodedImage.FrameType key = EncodedImage.FrameType.VideoFrameKey;
        VideoEncoder.EncodeInfo delta = new VideoEncoder.EncodeInfo(
            new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameDelta});
        VideoEncoder.EncodeInfo forced = new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{key});
        assertEquals(key, cadence.next(0, delta).frameTypes[0]);
        assertSame(delta, cadence.next(33_000_000L, delta));
        assertSame(delta, cadence.next(900_000_000L, delta));
        assertEquals(key, cadence.next(1_700_000_000L, delta).frameTypes[0]);
        assertSame(forced, cadence.next(1_733_000_000L, forced));
        for (long ms = 1_766; ms < 4_733; ms += 33) {
            assertSame(delta, cadence.next(ms * 1_000_000L, delta));
        }
        assertSame("continuous motion does not provoke periodic IDRs", delta,
            cadence.next(4_735_000_000L, delta));
        assertEquals(key, cadence.next(5_500_000_000L, delta).frameTypes[0]);
        assertEquals(key, cadence.next(12, delta).frameTypes[0]);
    }

    @Test public void congestionIsNotACapturePause() {
        CoveScreenEncoderFactory.KeyFrameCadence cadence = new CoveScreenEncoderFactory.KeyFrameCadence();
        EncodedImage.FrameType key = EncodedImage.FrameType.VideoFrameKey;
        VideoEncoder.EncodeInfo delta = new VideoEncoder.EncodeInfo(
            new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameDelta});
        VideoEncoder.EncodeInfo forced = new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{key});
        assertEquals(key, cadence.next(0, delta, 1).frameTypes[0]);
        assertSame(delta, cadence.next(2_000_000_000L, delta, 61));
        assertSame(forced, cadence.next(3_000_000_000L, forced, 91));
        assertEquals(key, cadence.next(5_000_000_000L, delta, 92).frameTypes[0]);
    }

    @Test public void nativeSoftwareEncoderIsReturnedIntactAndIsNeverProbedThroughJavaRelease() {
        WrappedNativeVideoEncoder nativeEncoder = new WrappedNativeVideoEncoder() {
            @Override public boolean isHardwareEncoder() { return false; }
            @Override public long createNativeVideoEncoder() { return 99L; }
        };
        Events events = new Events();
        CoveScreenEncoderFactory factory = new CoveScreenEncoderFactory(new Factory(nativeEncoder, VP8), events);
        assertSame(nativeEncoder, factory.createEncoder(VP8));
        assertTrue(events.ready.isEmpty());
        assertTrue(events.errors.isEmpty());
        assertEquals(0, CoveScreenEncoderFactory.inspect(new Factory(nativeEncoder, H264)).h264HardwareProfiles.length);
    }

    @Test public void initFailureEmitsOnlyOneFailureAndNeverEmitsReady() {
        Encoder encoder = new Encoder();
        encoder.initStatus = VideoCodecStatus.ERR_SIZE;
        Events events = new Events();
        VideoEncoder observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        assertEquals(VideoCodecStatus.ERR_SIZE, observed.initEncode(SETTINGS, null));
        assertEquals(VideoCodecStatus.ERR_SIZE, observed.initEncode(SETTINGS, null));
        assertEquals(Collections.singletonList("H264:init:status:ERR_SIZE"), events.errors);
        assertTrue(events.ready.isEmpty());
    }

    @Test public void unexpectedInitStatusAndExceptionsAlsoTriggerRenegotiation() {
        Encoder encoder = new Encoder();
        encoder.initStatus = VideoCodecStatus.NO_OUTPUT;
        Events events = new Events();
        VideoEncoder observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        observed.initEncode(SETTINGS, null);
        assertEquals(Collections.singletonList("H264:init:status:NO_OUTPUT"), events.errors);
        encoder.initException = new IllegalArgumentException("private exception detail");
        events = new Events();
        observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        assertEquals(VideoCodecStatus.ERROR, observed.initEncode(SETTINGS, null));
        assertEquals(Collections.singletonList("H264:init:exception:IllegalArgumentException"), events.errors);
    }

    @Test public void ordinaryNoOutputDoesNotFallbackButFatalEncodeStatusDoesOnlyOnce() {
        Encoder encoder = new Encoder();
        Events events = new Events();
        VideoEncoder observed = new CoveScreenEncoderFactory(new Factory(encoder, H264), events).createEncoder(H264);
        observed.initEncode(SETTINGS, null);
        encoder.encodeStatus = VideoCodecStatus.NO_OUTPUT;
        assertEquals(VideoCodecStatus.NO_OUTPUT, observed.encode(null, null));
        assertTrue(events.errors.isEmpty());
        encoder.encodeStatus = VideoCodecStatus.FALLBACK_SOFTWARE;
        assertEquals(VideoCodecStatus.FALLBACK_SOFTWARE, observed.encode(null, null));
        observed.encode(null, null);
        assertEquals(Collections.singletonList("H264:encode:status:FALLBACK_SOFTWARE"), events.errors);
    }

    @Test public void oldEncoderKeepsItsAttemptListenerAfterAnotherTransportStarts() {
        Encoder encoder = new Encoder();
        Events firstAttempt = new Events();
        Events secondAttempt = new Events();
        CoveScreenEncoderFactory factory = new CoveScreenEncoderFactory(new Factory(encoder, H264), firstAttempt);
        VideoEncoder oldEncoder = factory.createEncoder(H264);
        factory.setListener(secondAttempt);
        oldEncoder.initEncode(SETTINGS, null);
        encoder.encodeStatus = VideoCodecStatus.FALLBACK_SOFTWARE;
        oldEncoder.encode(null, null);
        assertEquals(1, firstAttempt.ready.size());
        assertEquals(1, firstAttempt.errors.size());
        assertTrue(secondAttempt.ready.isEmpty());
        assertTrue(secondAttempt.errors.isEmpty());
        VideoEncoder current = factory.createEncoder(H264);
        current.initEncode(SETTINGS, null);
        assertEquals(1, secondAttempt.ready.size());
    }
}
