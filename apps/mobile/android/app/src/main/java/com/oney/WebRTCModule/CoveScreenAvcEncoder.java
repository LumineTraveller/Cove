package com.oney.WebRTCModule;

import android.os.SystemClock;
import java.nio.ByteBuffer;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.webrtc.EncodedImage;
import org.webrtc.VideoCodecInfo;
import org.webrtc.VideoCodecStatus;
import org.webrtc.VideoEncoder;
import org.webrtc.VideoFrame;

/** Software AVC for the dedicated MediaProjection sender. No camera,
 * receive or microphone capability is inferred from this encoder. */
final class CoveScreenAvcEncoder implements VideoEncoder {
    // There is at most one screen sender in CoveScreenRuntime. Do not
    // convert while paused, on MediaCodec, or after a codec hand-off.
    private static final AtomicReference<CoveScreenAvcEncoder> active = new AtomicReference<>();
    private volatile long lastInput;
    static boolean wantsPlanarInput() {
        CoveScreenAvcEncoder encoder = active.get();
        return encoder != null && SystemClock.elapsedRealtime() - encoder.lastInput < 800;
    }

    // One-frame VBR output may exceed the mean. Leave WebRTC room for
    // intra frames and retransmission, especially on a high-DPI screen.
    static int targetBitrate(int w, int h, int available) {
        int ceiling = Math.max(2_500_000, Math.min(11_500_000, w * h * 5 / 4));
        return Math.min(ceiling, available);
    }

    // WebRTC's estimate includes packet overhead. When an intra frame or
    // a scene change outruns it, drain the excess over the following frames
    // without queueing images, skipping captures or changing their dimensions.
    static final class FrameBudget {
        private long previousNs = Long.MIN_VALUE;
        private double excessBits;
        private double pressure;
        int begin(long captureNs, int available, int ceiling) {
            long elapsed = captureNs - previousNs;
            if (previousNs == Long.MIN_VALUE || elapsed < 0 || elapsed > 500_000_000L) {
                pressure = excessBits = 0;
            } else {
                excessBits = Math.max(0, excessBits - available * (elapsed / 1_000_000_000.0));
            }
            previousNs = captureNs;
            double pending = Math.min(.24, excessBits / Math.max(1, available));
            // React immediately to excess data, but do not oscillate the
            // encoder target on alternating large and small pictures.
            pressure = Math.max(pending, pressure * .86);
            return Math.min(ceiling, (int) (available * (.92 - Math.min(.32, pressure * 2))));
        }
        void sent(int bytes, int available) {
            excessBits = Math.min(available * .35, excessBits + bytes * 8.0);
        }
    }
    private FrameBudget budget = new FrameBudget();

    private static final boolean AVAILABLE = load();
    private static boolean load() {
        try {
            System.loadLibrary("cove_screen_avc");
            return true;
        } catch (UnsatisfiedLinkError | SecurityException unavailable) {
            return false;
        }
    }
    static boolean available() { return AVAILABLE; }
    static boolean acceptsSize(int w, int h) {
        return w >= 64 && h >= 64 && w <= 4096 && h <= 4096 &&
            ((w | h) & 1) == 0 && w * h <= 4096 * 2304;
    }
    static boolean compatible(VideoCodecInfo info) {
        String id = info.params.get(VideoCodecInfo.H264_FMTP_PROFILE_LEVEL_ID);
        return "H264".equalsIgnoreCase(info.name) && id != null && id.length() == 6 &&
            id.regionMatches(true, 0, "42e0", 0, 4) &&
            "1".equals(info.params.get(VideoCodecInfo.H264_FMTP_PACKETIZATION_MODE));
    }
    static VideoCodecInfo format() {
        Map<String, String> config = new LinkedHashMap<>();
        config.put(VideoCodecInfo.H264_FMTP_PROFILE_LEVEL_ID, VideoCodecInfo.H264_CONSTRAINED_BASELINE_3_1);
        config.put(VideoCodecInfo.H264_FMTP_PACKETIZATION_MODE, "1");
        config.put(VideoCodecInfo.H264_FMTP_LEVEL_ASYMMETRY_ALLOWED, "1");
        return new VideoCodecInfo("H264", config);
    }

    private static native long nativeStart(int width, int height, int bitrate, int threads);
    private static native void nativeStop(long handle);
    private static native ByteBuffer nativeEncode(long handle, ByteBuffer y, int strideY,
        ByteBuffer u, int strideU, ByteBuffer v, int strideV, long timestampNs,
        int bitrate, boolean key, int[] info);
    private static native void releasePacket(ByteBuffer data);

    private final int[] frameInfo = new int[1];
    private final CodecSpecificInfoH264 metadata = new CodecSpecificInfoH264();
    private long handle;
    private int width, height, threads;
    private volatile int bitrate;
    private Callback callback;
    private boolean needKey;

    @Override public synchronized VideoCodecStatus initEncode(Settings settings, Callback callback) {
        if (!AVAILABLE || callback == null) return VideoCodecStatus.UNINITIALIZED;
        this.callback = callback;
        this.threads = Math.max(1, Math.min(4, settings.numberOfCores - 1));
        this.bitrate = settings.startBitrate > 0 ? settings.startBitrate * 1000 : 3000000;
        return start(settings.width, settings.height);
    }

    private VideoCodecStatus start(int w, int h) {
        if (!acceptsSize(w, h)) return VideoCodecStatus.ERR_SIZE;
        if (handle != 0) nativeStop(handle);
        width = w;
        height = h;
        needKey = true;
        budget = new FrameBudget();
        int target = budget.begin(0, bitrate, targetBitrate(w, h, bitrate));
        handle = nativeStart(w, h, target, threads);
        return handle != 0 ? VideoCodecStatus.OK : VideoCodecStatus.ERROR;
    }

    @Override public synchronized VideoCodecStatus encode(VideoFrame frame, EncodeInfo info) {
        if (handle == 0 || callback == null) return VideoCodecStatus.UNINITIALIZED;
        lastInput = SystemClock.elapsedRealtime();
        if (active.get() != this) active.set(this);
        VideoFrame.Buffer input = frame.getBuffer();
        if (width != input.getWidth() || height != input.getHeight()) {
            VideoCodecStatus result = start(input.getWidth(), input.getHeight());
            if (result != VideoCodecStatus.OK) return result;
        }
        if (info != null && info.frameTypes != null) {
            for (EncodedImage.FrameType type : info.frameTypes)
                if (type == EncodedImage.FrameType.VideoFrameKey) needKey = true;
        }
        VideoFrame.I420Buffer raw = input.toI420();
        if (raw == null) return VideoCodecStatus.ERROR;
        int estimate = bitrate;
        int desired = budget.begin(frame.getTimestampNs(), estimate, targetBitrate(width, height, estimate));
        final ByteBuffer packet;
        frameInfo[0] = 0;
        try {
            packet = nativeEncode(handle, raw.getDataY(), raw.getStrideY(),
                raw.getDataU(), raw.getStrideU(), raw.getDataV(), raw.getStrideV(),
                frame.getTimestampNs(), desired, needKey, frameInfo);
        } finally {
            raw.release();
        }
        if (packet == null) return frameInfo[0] < 0 ? VideoCodecStatus.NO_OUTPUT : VideoCodecStatus.ERROR;
        budget.sent(packet.remaining(), estimate);
        EncodedImage output = null;
        try {
            output = EncodedImage.builder()
                .setBuffer(packet, () -> releasePacket(packet))
                .setEncodedWidth(width).setEncodedHeight(height)
                .setCaptureTimeNs(frame.getTimestampNs()).setRotation(frame.getRotation())
                .setFrameType(frameInfo[0] == 1 ? EncodedImage.FrameType.VideoFrameKey :
                    EncodedImage.FrameType.VideoFrameDelta)
                .createEncodedImage();
            if (frameInfo[0] == 1) needKey = false;
            callback.onEncodedFrame(output, metadata);
            return VideoCodecStatus.OK;
        } finally {
            if (output == null) releasePacket(packet);
            else output.release();
        }
    }

    @Override public synchronized VideoCodecStatus release() {
        if (handle != 0) nativeStop(handle);
        handle = 0;
        active.compareAndSet(this, null);
        callback = null;
        return VideoCodecStatus.OK;
    }
    @Override public VideoCodecStatus setRateAllocation(BitrateAllocation allocation, int framerate) {
        int updated = allocation.getSum();
        if (updated > 0) bitrate = updated;
        return VideoCodecStatus.OK;
    }
    @Override public VideoCodecStatus setRates(RateControlParameters rates) {
        return setRateAllocation(rates.bitrate, (int) rates.framerateFps);
    }
    @Override public boolean isHardwareEncoder() { return false; }
    @Override public String getImplementationName() { return "OpenH264"; }
    @Override public EncoderInfo getEncoderInfo() { return new EncoderInfo(2, false); }
    @Override public ScalingSettings getScalingSettings() { return ScalingSettings.OFF; }
}
