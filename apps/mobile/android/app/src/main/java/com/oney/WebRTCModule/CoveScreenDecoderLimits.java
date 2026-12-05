package com.oney.WebRTCModule;

import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.os.Build;
import android.util.Range;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import java.util.List;
import java.util.Locale;

final class CoveScreenDecoderLimits {
    private static final int[][] FRAME_SIZES = {{2560, 1440}, {1920, 1080}, {1280, 720}, {960, 540}, {640, 360}};
    private static final int[] FRAME_RATES = {120, 60, 30};

    private CoveScreenDecoderLimits() {}

    static WritableArray read() {
        WritableArray result = Arguments.createArray();
        MediaCodecInfo[] codecs = new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos();
        // This WebRTC version uses software VP8. Report the compatibility tier even
        // on devices that do not publish performance data for their HW decoders.
        add(result, "vp8", 960, 540, 30, false);
        for (String codec : new String[]{"av1", "h264"}) {
            String mime = codec.equals("av1") ? "video/av01" : "video/avc";
            for (MediaCodecInfo info : codecs) {
                if (info.isEncoder() || !hardware(info)) continue;
                MediaCodecInfo.VideoCapabilities video;
                try {
                    video = info.getCapabilitiesForType(mime).getVideoCapabilities();
                } catch (IllegalArgumentException error) {
                    continue;
                }
                if (video == null) continue;
                for (int[] size : FRAME_SIZES) {
                    for (int fps : FRAME_RATES) {
                        if (supports(video, size[0], size[1], fps) && supports(video, size[1], size[0], fps)) {
                            add(result, codec, size[0], size[1], fps, true);
                            break;
                        }
                    }
                }
                // WebRTC selects the first suitable platform decoder for this MIME.
                break;
            }
        }
        return result;
    }

    private static boolean hardware(MediaCodecInfo info) {
        if (Build.VERSION.SDK_INT >= 29) return info.isHardwareAccelerated();
        String name = info.getName().toLowerCase(Locale.ROOT);
        return name.startsWith("omx.") && !name.startsWith("omx.google.") && !name.startsWith("omx.ffmpeg.");
    }

    private static boolean supports(MediaCodecInfo.VideoCapabilities video, int width, int height, int fps) {
        try {
            if (!video.areSizeAndRateSupported(width, height, fps)) return false;
            if (Build.VERSION.SDK_INT >= 29) {
                List<MediaCodecInfo.VideoCapabilities.PerformancePoint> points = video.getSupportedPerformancePoints();
                if (points != null && !points.isEmpty()) {
                    MediaCodecInfo.VideoCapabilities.PerformancePoint target =
                        new MediaCodecInfo.VideoCapabilities.PerformancePoint(width, height, fps);
                    for (MediaCodecInfo.VideoCapabilities.PerformancePoint point : points) {
                        if (point.covers(target)) return true;
                    }
                    return false;
                }
            }
            Range<Double> rates = video.getAchievableFrameRatesFor(width, height);
            if (rates != null) return rates.getUpper() >= fps;
            // An advertised format alone gives no real-time performance guarantee.
            return fps <= 30 && (long) width * height <= 1280L * 720;
        } catch (IllegalArgumentException error) {
            return false;
        }
    }

    private static void add(WritableArray result, String codec, int width, int height, int fps, boolean hardware) {
        WritableMap limit = Arguments.createMap();
        limit.putString("codec", codec);
        limit.putInt("shortSide", height);
        limit.putInt("longSide", width);
        limit.putInt("fps", fps);
        limit.putBoolean("hardware", hardware);
        result.pushMap(limit);
    }
}
