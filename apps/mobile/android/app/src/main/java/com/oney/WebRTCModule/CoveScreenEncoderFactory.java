package com.oney.WebRTCModule;

import android.media.MediaCodecInfo;
import android.os.Build;
import com.oney.WebRTCModule.webrtcutils.H264AndSoftwareVideoEncoderFactory;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import org.webrtc.EglBase;
import org.webrtc.EncodedImage;
import org.webrtc.HardwareVideoEncoderFactory;
import org.webrtc.VideoEncoderFallback;
import org.webrtc.VideoCodecInfo;
import org.webrtc.VideoCodecStatus;
import org.webrtc.VideoEncoder;
import org.webrtc.VideoEncoderFactory;
import org.webrtc.VideoFrame;
import org.webrtc.WrappedNativeVideoEncoder;

/** Observes the screen factory only. A different codec always requires renegotiation in JS. */
public final class CoveScreenEncoderFactory implements VideoEncoderFactory {
    public interface Listener {
        void onReady(String codec, String implementation, boolean hardwareAccelerated,
                     int width, int height, int encoderMaxFramerate);
        void onError(String codec, String stage, String reason, String code);
    }

    public static final class Capabilities {
        public final String[] codecs;
        public final String[] h264HardwareProfiles;
        Capabilities(Set<String> codecs, Set<String> profiles) {
            this.codecs = codecs.toArray(new String[0]);
            this.h264HardwareProfiles = profiles.toArray(new String[0]);
        }
    }

    private final Map<String, VideoEncoderFactory> surfaceEncoders = new LinkedHashMap<>();
    private final VideoEncoderFactory delegate;
    private boolean softwareAvc;
    private boolean preferSoftwareAvc;
    private volatile Listener listener;

    public CoveScreenEncoderFactory(VideoEncoderFactory delegate, Listener listener) {
        this.delegate = delegate;
        this.listener = listener;
    }
    // RN normally only exposes H.264 hardware. Keep its advertised SDP and
    // choose a surface encoder only if that exact screen fits at the target rate.
    static CoveScreenEncoderFactory forScreen(VideoEncoderFactory defaults, int width, int height,
                                              boolean preferSoftwareAvc) {
        CoveScreenEncoderFactory screen = new CoveScreenEncoderFactory(defaults, null);
        screen.softwareAvc = CoveScreenAvcEncoder.acceptsSize(width, height) && CoveScreenAvcEncoder.available();
        screen.preferSoftwareAvc = preferSoftwareAvc && screen.softwareAvc;
        if (!(defaults instanceof H264AndSoftwareVideoEncoderFactory) ||
                width <= 0 || height <= 0 || Build.VERSION.SDK_INT < 29) return screen;
        EglBase.Context context = EglUtils.getRootEglBaseContext();
        if (context == null) return screen;
        for (VideoCodecInfo codec : defaults.getSupportedCodecs()) {
            String name = codec.name.toLowerCase(Locale.ROOT);
            String mime;
            switch (name) {
                case "av1": mime = "video/av01"; break;
                case "vp8": mime = "video/x-vnd.on2.vp8"; break;
                case "vp9": mime = "video/x-vnd.on2.vp9"; break;
                default: continue;
            }
            if (screen.surfaceEncoders.containsKey(name) || !baselineProfile(codec)) continue;
            VideoEncoder probe = null;
            try {
                VideoEncoderFactory factory = new HardwareVideoEncoderFactory(context, false, true,
                    info -> canEncodeSurface(info, mime, width, height));
                probe = factory.createEncoder(codec);
                if (probe != null && probe.isHardwareEncoder()) screen.surfaceEncoders.put(name, factory);
            } catch (RuntimeException ignored) {
                // The advertised software implementation remains usable.
            } finally {
                if (probe != null && !(probe instanceof WrappedNativeVideoEncoder)) {
                    try { probe.release(); } catch (RuntimeException ignored) { }
                }
            }
        }
        return screen;
    }

    private static boolean baselineProfile(VideoCodecInfo codec) {
        return "0".equals(codec.params.getOrDefault("profile-id", "0")) &&
            "0".equals(codec.params.getOrDefault("profile", "0"));
    }

    private static boolean canEncodeSurface(MediaCodecInfo info, String mime, int width, int height) {
        try {
            MediaCodecInfo.CodecCapabilities caps = info.getCapabilitiesForType(mime);
            if (!caps.getVideoCapabilities().areSizeAndRateSupported(width, height, CoveScreenVideoSource.TARGET_FPS))
                return false;
            for (int format : caps.colorFormats)
                if (format == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface) return true;
        } catch (RuntimeException ignored) { }
        return false;
    }

    Set<String> surfaceCodecs() { return surfaceEncoders.keySet(); }
    boolean hasSoftwareAvc() { return softwareAvc; }

    // Called only after the previous screen PC's native dispose completes.
    void setListener(Listener listener) { this.listener = listener; }

    /** Creating an encoder proves availability, not that MediaCodec.initEncode will succeed. */
    public static Capabilities inspect(VideoEncoderFactory factory) {
        Set<String> codecs = new LinkedHashSet<>();
        Set<String> profiles = new LinkedHashSet<>();
        for (VideoCodecInfo info : factory.getSupportedCodecs()) {
            codecs.add(info.name.toLowerCase(Locale.ROOT));
            if (!info.name.equalsIgnoreCase("H264")) continue;
            VideoEncoder probe = null;
            try {
                probe = factory.createEncoder(info);
                String profile = info.params.get(VideoCodecInfo.H264_FMTP_PROFILE_LEVEL_ID);
                if (probe != null && !(probe instanceof WrappedNativeVideoEncoder)
                        && probe.isHardwareEncoder() && profile != null) {
                    profiles.add(profile.toLowerCase(Locale.ROOT));
                }
            } catch (RuntimeException ignored) {
                // A broken advertised encoder must not prevent choosing another codec.
            } finally {
                // WrappedNativeVideoEncoder allocates on createNative; its Java release throws.
                if (probe != null && !(probe instanceof WrappedNativeVideoEncoder)) {
                    try { probe.release(); } catch (RuntimeException ignored) { }
                }
            }
        }
        return new Capabilities(codecs, profiles);
    }

    private VideoCodecInfo[] addScreenAvc(VideoCodecInfo[] defaults) {
        if (!softwareAvc) return defaults;
        for (VideoCodecInfo codec : defaults) {
            if (CoveScreenAvcEncoder.compatible(codec)) return defaults;
        }
        VideoCodecInfo[] codecs = Arrays.copyOf(defaults, defaults.length + 1);
        codecs[defaults.length] = CoveScreenAvcEncoder.format();
        return codecs;
    }

    @Override public VideoCodecInfo[] getSupportedCodecs() { return addScreenAvc(delegate.getSupportedCodecs()); }
    @Override public VideoCodecInfo[] getImplementations() { return addScreenAvc(delegate.getImplementations()); }
    @Override public VideoEncoderSelector getEncoderSelector() { return delegate.getEncoderSelector(); }

    @Override public VideoEncoder createEncoder(VideoCodecInfo info) {
        final Listener attemptListener = listener;
        boolean canUseAvc = softwareAvc && CoveScreenAvcEncoder.compatible(info);
        if (canUseAvc && preferSoftwareAvc)
            return new ObservedEncoder(info.name, new CoveScreenAvcEncoder(), attemptListener);
        VideoEncoder encoder = null;
        try { encoder = delegate.createEncoder(info); }
        catch (RuntimeException error) {
            if (!canUseAvc) {
                error(attemptListener, info.name, "create", "exception", error.getClass().getSimpleName());
                return null;
            }
        }
        if (canUseAvc) {
            VideoEncoder software = new ObservedEncoder(info.name, new CoveScreenAvcEncoder(), attemptListener);
            if (encoder == null) return software;
            if (!(encoder instanceof WrappedNativeVideoEncoder)) {
                Listener primary = attemptListener == null ? null : new Listener() {
                    @Override public void onReady(String name, String implementation, boolean accelerated,
                                                  int width, int height, int fps) {
                        attemptListener.onReady(name, implementation, accelerated, width, height, fps);
                    }
                    @Override public void onError(String name, String stage, String reason, String code) {
                        // WebRTC can recover with the same AVC profile and transport.
                    }
                };
                return new VideoEncoderFallback(software, new ObservedEncoder(info.name, encoder, primary));
            }
        }
        if (encoder == null) {
            error(attemptListener, info.name, "create", "unavailable", "NOT_CREATED");
            return null;
        }
        VideoEncoderFactory surface = surfaceEncoders.get(info.name.toLowerCase(Locale.ROOT));
        if (surface != null && baselineProfile(info)) {
            try {
                VideoEncoder hardware = surface.createEncoder(info);
                if (hardware != null) {
                    // Keep the original SSRC and codec if the driver rejects a configuration.
                    return new VideoEncoderFallback(encoder, new ObservedEncoder(info.name, hardware, null));
                }
            } catch (RuntimeException ignored) { }
        }
        if (!info.name.equalsIgnoreCase("H264") || encoder instanceof WrappedNativeVideoEncoder) return encoder;
        return new ObservedEncoder(info.name, encoder, attemptListener);
    }

    private static void error(Listener listener, String codec, String stage, String reason, String code) {
        if (listener == null) return;
        try { listener.onError(codec, stage, reason, code); } catch (RuntimeException ignored) { }
    }

    // Android's stock AVC encoder can leave a very long chain of delta frames.
    // Refresh on the first moving frame after a pause, without timers or a burst
    // of IDRs on a screen that changes only once a second.
    static final class KeyFrameCadence {
        private static final long GAP_NS = 650_000_000L;
        private static final long COOLDOWN_NS = 1_500_000_000L;
        private long lastFrame = Long.MIN_VALUE;
        private long lastKey = Long.MIN_VALUE;

        private long sequence;

        VideoEncoder.EncodeInfo next(long time, VideoEncoder.EncodeInfo requested) {
            return next(time, requested, CoveScreenVideoSource.captureSequence());
        }

        VideoEncoder.EncodeInfo next(long time, VideoEncoder.EncodeInfo requested, long captured) {
            boolean reset = lastFrame == Long.MIN_VALUE || time < lastFrame;
            // A long gap in encoder callbacks while the source kept moving
            // is congestion, not an idle desktop. A large unsolicited IDR
            // then consumes the entire recovery budget. Honor every real PLI.
            boolean wake = !reset && time - lastFrame >= GAP_NS &&
                captured >= sequence && captured - sequence <= 2;
            sequence = captured;
            lastFrame = time;
            if (requested != null && requested.frameTypes != null) {
                for (EncodedImage.FrameType type : requested.frameTypes) {
                    if (type == EncodedImage.FrameType.VideoFrameKey) {
                        lastKey = time;
                        return requested;
                    }
                }
            }
            if (reset || (wake && time - lastKey >= COOLDOWN_NS)) {
                lastKey = time;
                return new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameKey});
            }
            return requested;
        }
    }

    private final class ObservedEncoder implements VideoEncoder {
        private final String codec;
        private final VideoEncoder encoder;
        private final Listener attemptListener;
        private boolean failureReported;
        private KeyFrameCadence cadence;
        ObservedEncoder(String codec, VideoEncoder encoder, Listener attemptListener) {
            this.codec = codec; this.encoder = encoder; this.attemptListener = attemptListener;
        }
        private void failure(String stage, String reason, String code) {
            if (failureReported) return;
            failureReported = true;
            error(attemptListener, codec, stage, reason, code);
        }
        private VideoCodecStatus status(String stage, VideoCodecStatus status) {
            if (status == null) {
                failure(stage, "status", "NULL_STATUS");
                return VideoCodecStatus.ERROR;
            }
            if (status != VideoCodecStatus.NO_OUTPUT && status.getNumber() < 0)
                failure(stage, "status", status.name());
            return status;
        }
        @Override public VideoCodecStatus initEncode(Settings settings, Callback callback) {
            try {
                cadence = codec.equalsIgnoreCase("H264") ? new KeyFrameCadence() : null;
                VideoCodecStatus result = status("init", encoder.initEncode(settings, callback));
                if (result != VideoCodecStatus.OK) failure("init", "status", result.name());
                if (result == VideoCodecStatus.OK) {
                    try {
                        if (attemptListener != null) attemptListener.onReady(codec, encoder.getImplementationName(), encoder.isHardwareEncoder(),
                            settings.width, settings.height, settings.maxFramerate);
                    } catch (RuntimeException ignored) { }
                }
                return result;
            } catch (RuntimeException error) {
                failure("init", "exception", error.getClass().getSimpleName());
                return VideoCodecStatus.ERROR;
            }
        }
        @Override public VideoCodecStatus encode(VideoFrame frame, EncodeInfo info) {
            try {
                if (frame != null && cadence != null) info = cadence.next(frame.getTimestampNs(), info);
                return status("encode", encoder.encode(frame, info));
            }
            catch (RuntimeException error) {
                failure("encode", "exception", error.getClass().getSimpleName());
                return VideoCodecStatus.ERROR;
            }
        }
        @Override public VideoCodecStatus release() { return encoder.release(); }
        @Override public boolean isHardwareEncoder() { return encoder.isHardwareEncoder(); }
        @Override public VideoCodecStatus setRateAllocation(BitrateAllocation allocation, int framerate) {
            return encoder.setRateAllocation(allocation, framerate);
        }
        @Override public VideoCodecStatus setRates(RateControlParameters parameters) { return encoder.setRates(parameters); }
        @Override public ScalingSettings getScalingSettings() { return ScalingSettings.OFF; }
        @Override public ResolutionBitrateLimits[] getResolutionBitrateLimits() { return encoder.getResolutionBitrateLimits(); }
        @Override public String getImplementationName() { return encoder.getImplementationName(); }
        @Override public EncoderInfo getEncoderInfo() {
            EncoderInfo info = encoder.getEncoderInfo();
            // The Java WebRTC adapter requests 16 for every device. A 2780px
            // display must reach MediaCodec at 2780; let initEncode reject an
            // unsupported size and try the next encoder at the same resolution.
            return info.requestedResolutionAlignment > 2 ? new EncoderInfo(2, false) : info;
        }
    }
}
