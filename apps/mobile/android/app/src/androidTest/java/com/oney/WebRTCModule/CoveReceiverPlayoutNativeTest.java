package com.oney.WebRTCModule;

import android.content.Context;
import java.util.Collections;
import org.webrtc.CoveReceiverPlayout;
import org.webrtc.DataChannel;
import org.webrtc.IceCandidate;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpTransceiver;
import org.webrtc.VideoTrack;

/** Exercise the Android WebRTC receiver proxy used by each track in a screen stream. */
public final class CoveReceiverPlayoutNativeTest {
    private CoveReceiverPlayoutNativeTest() {}

    public static String run(Context context) {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
            .createInitializationOptions());
        PeerConnectionFactory factory = PeerConnectionFactory.builder().createPeerConnectionFactory();
        PeerConnection connection = factory.createPeerConnection(
            new PeerConnection.RTCConfiguration(Collections.emptyList()), new Observer());
        if (connection == null) throw new AssertionError("Could not create the WebRTC probe");
        try {
            RtpTransceiver.RtpTransceiverInit receiveOnly =
                new RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY);
            RtpTransceiver video = connection.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, receiveOnly);
            RtpTransceiver audio = connection.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, receiveOnly);
            CoveReceiverPlayout.apply(video.getReceiver(), audio.getReceiver(), 35);
            CoveReceiverPlayout.apply(video.getReceiver(), audio.getReceiver(), 0);
            if (!CoveReceiverPlayout.requestKeyFrame((VideoTrack) video.getReceiver().track()))
                throw new AssertionError("Remote video source could not request a key frame");
            CoveReceiverPlayout.apply(video.getReceiver(), audio.getReceiver(), -1);
            CoveReceiverPlayout.apply(video.getReceiver(), null, 0);
            CoveReceiverPlayout.apply(null, audio.getReceiver(), 0);
            CoveReceiverPlayout.apply(video.getReceiver(), audio.getReceiver(), 35);
            CoveReceiverPlayout.apply(video.getReceiver(), null, -1);
            CoveReceiverPlayout.apply(null, audio.getReceiver(), -1);
            return "WebRTC audio and video receivers accepted the shared delay target and reset.";
        } finally {
            connection.dispose();
            factory.dispose();
        }
    }

    private static final class Observer implements PeerConnection.Observer {
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
        @Override public void onIceCandidate(IceCandidate candidate) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onDataChannel(DataChannel channel) {}
        @Override public void onRenegotiationNeeded() {}
    }
}
