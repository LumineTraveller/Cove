package com.cove.instrumentation;

import org.objectweb.asm.*;

/** Narrow, build-time ABI checked integration; never patches node_modules. */
public final class ScreenSharingVisitor extends ClassVisitor {
    public static final String RUNTIME = "com/oney/WebRTCModule/CoveScreenRuntime";
    public static final String VIDEO_SOURCE_RUNTIME = "com/oney/WebRTCModule/CoveScreenVideoSource";
    public static final String DECODER_FACTORY = "com/oney/WebRTCModule/CoveScreenDecoderFactory";
    public static final String MODULE = "com/oney/WebRTCModule/WebRTCModule";
    public static final String GET_USER_MEDIA = "com/oney/WebRTCModule/GetUserMediaImpl";
    public static final String CREATE_VIDEO_TRACK_DESCRIPTOR = "(Lcom/oney/WebRTCModule/AbstractVideoCaptureController;)Lorg/webrtc/VideoTrack;";
    public static final String CREATE_VIDEO_SOURCE_DESCRIPTOR = "(Lorg/webrtc/PeerConnectionFactory;Z)Lorg/webrtc/VideoSource;";
    public static final String OBSERVER = "com/oney/WebRTCModule/PeerConnectionObserver";
    public static final String CAPTURER = "org/webrtc/ScreenCapturerAndroid";
    public static final String RECORD = "org/webrtc/audio/WebRtcAudioRecord";
    private final String target;
    private int hooks;
    private boolean duplicate;
    public ScreenSharingVisitor(ClassVisitor next, String target) {
        super(Opcodes.ASM9, next); this.target = target;
    }
    @Override public MethodVisitor visitMethod(int access, String name, String desc, String sig, String[] errors) {
        MethodVisitor next = super.visitMethod(access, name, desc, sig, errors);
        return new MethodVisitor(Opcodes.ASM9, next) {
            @Override public void visitInsn(int opcode) {
                if (target.equals(CAPTURER) && name.equals("startCapture") && desc.equals("(III)V") && opcode == Opcodes.RETURN) {
                    super.visitVarInsn(Opcodes.ALOAD, 0);
                    super.visitMethodInsn(Opcodes.INVOKEVIRTUAL, CAPTURER, "getMediaProjection", "()Landroid/media/projection/MediaProjection;", false);
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "projectionStarted", "(Landroid/media/projection/MediaProjection;)V", false);
                    hooks++;
                }
                if (target.equals(MODULE) && name.equals("getLocalTrack") && desc.equals("(Ljava/lang/String;)Lorg/webrtc/MediaStreamTrack;") && opcode == Opcodes.ARETURN) {
                    super.visitVarInsn(Opcodes.ALOAD, 1);
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "localTrack", "(Lorg/webrtc/MediaStreamTrack;Ljava/lang/String;)Lorg/webrtc/MediaStreamTrack;", false);
                    hooks++;
                }
                if (target.equals(MODULE) && name.equals("parseRTCConfiguration") && opcode == Opcodes.ARETURN) {
                    super.visitInsn(Opcodes.DUP);
                    super.visitVarInsn(Opcodes.ALOAD, 1);
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "markConfiguration", "(Lorg/webrtc/PeerConnection$RTCConfiguration;Lcom/facebook/react/bridge/ReadableMap;)V", false);
                    hooks++;
                }
                super.visitInsn(opcode);
            }
            @Override public void visitMethodInsn(int opcode, String owner, String method, String descriptor, boolean iface) {
                if (owner.equals(RUNTIME) || owner.equals(VIDEO_SOURCE_RUNTIME) || owner.equals(DECODER_FACTORY)) duplicate = true;
                if (target.equals(MODULE) && name.equals("<init>")
                    && owner.equals("org/webrtc/PeerConnectionFactory$Builder") && method.equals("setVideoDecoderFactory")) {
                    if (opcode != Opcodes.INVOKEVIRTUAL || iface ||
                        !descriptor.equals("(Lorg/webrtc/VideoDecoderFactory;)Lorg/webrtc/PeerConnectionFactory$Builder;")) {
                        throw new IllegalStateException("WebRTC video decoder factory ABI changed");
                    }
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, DECODER_FACTORY, "preferHardwareAv1",
                        "(Lorg/webrtc/VideoDecoderFactory;)Lorg/webrtc/VideoDecoderFactory;", false);
                    hooks++;
                }
                if (target.equals(GET_USER_MEDIA) && name.equals("createVideoTrack") && desc.equals(CREATE_VIDEO_TRACK_DESCRIPTOR)
                    && owner.equals("org/webrtc/PeerConnectionFactory") && method.equals("createVideoSource")) {
                    if (opcode != Opcodes.INVOKEVIRTUAL || iface || !descriptor.equals("(Z)Lorg/webrtc/VideoSource;")) {
                        throw new IllegalStateException("Screen video source factory ABI changed");
                    }
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, VIDEO_SOURCE_RUNTIME, "createVideoSource", CREATE_VIDEO_SOURCE_DESCRIPTOR, false);
                    hooks++; return;
                }
                if (target.equals(OBSERVER) && name.equals("dispose") && owner.equals("org/webrtc/PeerConnection") && method.equals("dispose") && descriptor.equals("()V")) {
                    super.visitInsn(Opcodes.DUP);
                    super.visitMethodInsn(opcode, owner, method, descriptor, iface);
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "peerConnectionDisposed", "(Lorg/webrtc/PeerConnection;)V", false);
                    hooks++; return;
                }
                if (target.equals(MODULE) && name.startsWith("lambda$peerConnectionInit$") && owner.equals("org/webrtc/PeerConnectionFactory") && method.equals("createPeerConnection")) {
                    if (!descriptor.equals("(Lorg/webrtc/PeerConnection$RTCConfiguration;Lorg/webrtc/PeerConnection$Observer;)Lorg/webrtc/PeerConnection;")) throw new IllegalStateException("Screen PC factory ABI changed");
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "createPeerConnection", "(Lorg/webrtc/PeerConnectionFactory;Lorg/webrtc/PeerConnection$RTCConfiguration;Lorg/webrtc/PeerConnection$Observer;)Lorg/webrtc/PeerConnection;", false);
                    hooks++; return;
                }
                if (target.equals(RECORD) && name.equals("initRecording") && owner.equals(RECORD) && method.equals("createAudioRecordOnMOrHigher")) {
                    if (!descriptor.equals("(IIIII)Landroid/media/AudioRecord;")) throw new IllegalStateException("Playback AudioRecord ABI changed");
                    // Replace the constructor, rather than briefly opening a second microphone.
                    super.visitVarInsn(Opcodes.ALOAD, 0);
                    super.visitFieldInsn(Opcodes.GETFIELD, RECORD, "context", "Landroid/content/Context;");
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, RUNTIME, "createAudioRecord", "(IIIIILandroid/content/Context;)Landroid/media/AudioRecord;", false);
                    hooks++; return;
                }
                super.visitMethodInsn(opcode, owner, method, descriptor, iface);
            }
        };
    }
    @Override public void visitEnd() {
        int expected = target.equals(MODULE) ? 5 : 1;
        if (duplicate || hooks != expected) throw new IllegalStateException("Screen sharing ABI integration requires review: " + target + " hooks=" + hooks);
        super.visitEnd();
    }
}
