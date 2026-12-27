package com.oney.WebRTCModule;

import java.nio.ByteBuffer;
import org.webrtc.EncodedImage;
import org.webrtc.JavaI420Buffer;
import org.webrtc.VideoCodecInfo;
import org.webrtc.VideoCodecStatus;
import org.webrtc.VideoEncoder;
import org.webrtc.VideoEncoderFactory;
import org.webrtc.VideoFrame;

/** Runs under the isolated screenSource instrumentation suite with synthetic I420 buffers. */
final class CoveScreenAvcNativeTest {
    private static void require(boolean ok, String detail) {
        if (!ok) throw new AssertionError(detail);
    }

    static void run() {
        require(CoveScreenAvcEncoder.available(), "Native AVC library did not load");
        VideoCodecInfo avc = CoveScreenAvcEncoder.format();
        int[] attempts = {0};
        VideoEncoderFactory advertised = new VideoEncoderFactory() {
            @Override public VideoCodecInfo[] getSupportedCodecs() { return new VideoCodecInfo[]{avc}; }
            @Override public VideoEncoder createEncoder(VideoCodecInfo info) {
                attempts[0]++;
                return null;
            }
        };
        VideoEncoder fallback = CoveScreenEncoderFactory.forScreen(advertised, 1264, 2780, false).createEncoder(avc);
        require(attempts[0] == 1 && fallback != null, "Default must try platform AVC first");
        fallback.release();
        VideoEncoder encoder = CoveScreenEncoderFactory.forScreen(advertised, 1264, 2780, true).createEncoder(avc);
        require(attempts[0] == 1 && encoder != null && !encoder.isHardwareEncoder() &&
            "OpenH264".equals(encoder.getImplementationName()), "Software preference must bypass the platform encoder");
        int[] dims = {1264, 2780};
        int[] outputs = {0};
        EncodedImage[] held = {null};
        try {
            VideoEncoder.Settings settings = new VideoEncoder.Settings(6, dims[0], dims[1], 5000, 30, 1, false);
            require(encoder.initEncode(settings, (image, codec) -> {
                int index = outputs[0]++;
                require(image.encodedWidth == dims[0] && image.encodedHeight == dims[1], "Unexpected frame size");
                require(image.captureTimeNs == (index + 1L) * 33_333_333L, "Incorrect capture clock");
                ByteBuffer data = image.buffer;
                require(data.isDirect() && data.remaining() > 4, "Missing AVC output");
                if (index % 4 == 0 || index == 7) {
                    require(image.frameType == EncodedImage.FrameType.VideoFrameKey, "Missing keyframe");
                    require(data.get(0) == 0 && data.get(3) == 1 && (data.get(4) & 31) == 7, "Missing Annex B SPS");
                }
                if (index == 0) {
                    image.retain();
                    held[0] = image;
                }
            }) == VideoCodecStatus.OK, "AVC init failed");
            for (int i = 0; i < 12; ++i) {
                boolean horizontal = i >= 4 && i < 8;
                dims[0] = horizontal ? 2780 : 1264;
                dims[1] = horizontal ? 1264 : 2780;
                JavaI420Buffer buffer = JavaI420Buffer.allocate(dims[0], dims[1]);
                buffer.getDataY().put(0, (byte) (100 + i));
                VideoFrame frame = new VideoFrame(buffer, 0, (i + 1L) * 33_333_333L);
                try {
                    EncodedImage.FrameType type = i == 7 ? EncodedImage.FrameType.VideoFrameKey :
                        EncodedImage.FrameType.VideoFrameDelta;
                    require(encoder.encode(frame, new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{type}))
                        == VideoCodecStatus.OK, "AVC encode failed");
                } finally {
                    frame.release();
                }
            }
            require(outputs[0] == 12, "AVC missed frames");
            encoder.release();
            require(!CoveScreenAvcEncoder.wantsPlanarInput(), "Camera or hardware would keep converting textures");
            require(held[0].buffer.get(3) == 1, "Encoded bytes were reused before the final release");
        } finally {
            if (held[0] != null) held[0].release();
            encoder.release();
        }
    }
}
