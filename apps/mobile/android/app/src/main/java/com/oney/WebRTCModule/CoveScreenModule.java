package com.oney.WebRTCModule;
import com.facebook.react.bridge.*;
import java.lang.reflect.Method;
import org.webrtc.CoveReceiverPlayout;
import org.webrtc.PeerConnection;
import org.webrtc.MediaStreamTrack;
import org.webrtc.RtpReceiver;
import org.webrtc.VideoTrack;

public final class CoveScreenModule extends ReactContextBaseJavaModule {
    public CoveScreenModule(ReactApplicationContext context) { super(context); }
    @Override public String getName() { return "CoveScreen"; }
    @ReactMethod public void getScreenDecoderLimits(Promise promise) {
        try { promise.resolve(CoveScreenDecoderLimits.read()); }
        catch (RuntimeException error) { promise.reject("SCREEN_DECODER", error.getMessage(), error); }
    }
    @ReactMethod public void observeScreenFrames(String trackId, boolean enabled, Promise promise) {
        CoveScreenRenderStats.observe(trackId, enabled);
        promise.resolve(null);
    }
    @ReactMethod public void readScreenFrames(String trackId, Promise promise) {
        promise.resolve(CoveScreenRenderStats.read(trackId));
    }
    @ReactMethod public void refreshControlledScreen(String trackId, boolean stalledOnly, Promise promise) {
        // Look up the live remote track on the same executor that disposes
        // receivers. No native pointer survives a rotation or a new share.
        ThreadUtils.runOnExecutor(() -> {
            try {
                int connectionId = CoveScreenRenderStats.claimRefresh(trackId, stalledOnly);
                if (connectionId < 0) {
                    promise.resolve(false);
                    return;
                }
                WebRTCModule module = getReactApplicationContext().getNativeModule(WebRTCModule.class);
                MediaStreamTrack track = module == null ? null : module.getTrack(connectionId, trackId);
                promise.resolve(track instanceof VideoTrack && CoveReceiverPlayout.requestKeyFrame((VideoTrack) track));
            } catch (RuntimeException | LinkageError error) {
                promise.reject("SCREEN_REFRESH", error.getMessage(), error);
            }
        });
    }
    @ReactMethod public void setScreenPlayoutDelay(int connectionId, String videoId, String audioId,
                                                    int targetMs, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try {
                WebRTCModule module = getReactApplicationContext().getNativeModule(WebRTCModule.class);
                if (module == null || targetMs < -1 || targetMs > 120) {
                    promise.resolve(false);
                    return;
                }
                Method find = WebRTCModule.class.getDeclaredMethod("getPeerConnection", int.class);
                find.setAccessible(true);
                PeerConnection connection = (PeerConnection) find.invoke(module, connectionId);
                if (connection == null) {
                    promise.resolve(false);
                    return;
                }
                RtpReceiver video = null;
                RtpReceiver audio = null;
                for (RtpReceiver receiver : connection.getReceivers()) {
                    if (receiver.id().equals(videoId) && "video".equals(receiver.track().kind())) video = receiver;
                    if (receiver.id().equals(audioId) && "audio".equals(receiver.track().kind())) audio = receiver;
                }
                if ((videoId != null && video == null) || (audioId != null && audio == null) ||
                    (video == null && audio == null)) {
                    promise.resolve(false);
                    return;
                }
                CoveReceiverPlayout.apply(video, audio, targetMs);
                CoveScreenRenderStats.selectPlayback(connectionId, video == null ? null : video.track().id(),
                    targetMs == 0, audio != null);
                promise.resolve(true);
            } catch (ReflectiveOperationException | RuntimeException | LinkageError error) {
                promise.reject("SCREEN_PLAYOUT", error.getMessage(), error);
            }
        });
    }
    @ReactMethod public void getScreenSendHistory(String sessionId, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { promise.resolve(CoveScreenRuntime.screenHistory(sessionId)); }
            catch (RuntimeException error) { promise.reject("SCREEN_HISTORY", error.getMessage(), error); }
        });
    }
    @ReactMethod public void getScreenEncoderCapabilities(Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { promise.resolve(CoveScreenRuntime.encoderCapabilities(getReactApplicationContext())); }
            catch (Exception error) { promise.reject("SCREEN_ENCODER", error.getMessage(), error); }
        });
    }
    @ReactMethod public void prepareScreenVideo(int width, int height, boolean preferSoftwareAvc, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { promise.resolve(CoveScreenRuntime.prepareVideo(getReactApplicationContext(), width, height, preferSoftwareAvc)); }
            catch (Exception error) { promise.reject("SCREEN_VIDEO", error.getMessage(), error); }
        });
    }
    @ReactMethod public void createPlaybackAudio(String sessionId, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { promise.resolve(CoveScreenRuntime.prepareAudio(getReactApplicationContext(), sessionId)); }
            catch (Exception error) {
                CoveScreenRuntime.releaseVideo(sessionId, () -> {});
                promise.reject("SCREEN_AUDIO", error.getMessage(), error);
            }
        });
    }
    @ReactMethod public void releasePlaybackAudio(String sessionId, Promise promise) {
        releaseScreenVideo(sessionId, promise);
    }
    @ReactMethod public void waitForScreenTransportClosed(String sessionId, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { CoveScreenRuntime.waitForTransportClosed(sessionId, () -> promise.resolve(null)); }
            catch (Exception error) { promise.reject("SCREEN_VIDEO", error.getMessage(), error); }
        });
    }
    @ReactMethod public void releaseScreenVideo(String sessionId, Promise promise) {
        ThreadUtils.runOnExecutor(() -> {
            try { CoveScreenRuntime.releaseVideo(sessionId, () -> promise.resolve(null)); }
            catch (Exception error) { promise.reject("SCREEN_VIDEO", error.getMessage(), error); }
        });
    }
}
