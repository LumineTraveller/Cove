package com.cove.instrumentation;

import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/** Keep the RTCView and platform decoder hooks tied to the pinned WebRTC ABI. */
final class ScreenPlaybackVisitor extends ClassVisitor {
    static final String VIEW = "com/oney/WebRTCModule/WebRTCView";
    static final String EGL = "org/webrtc/EglRenderer";
    static final String DECODER = "org/webrtc/AndroidVideoDecoder";
    static final String OUTPUT = "org/webrtc/audio/WebRtcAudioTrack$AudioTrackThread";
    private static final String TRACK = "org/webrtc/VideoTrack";
    private static final String STATS = "com/oney/WebRTCModule/CoveScreenRenderStats";
    private final String target;
    private int hooks;

    ScreenPlaybackVisitor(ClassVisitor next, String target) {
        super(Opcodes.ASM9, next);
        this.target = target;
    }

    @Override public MethodVisitor visitMethod(int access, String name, String desc, String sig, String[] errors) {
        return new MethodVisitor(Opcodes.ASM9, super.visitMethod(access, name, desc, sig, errors)) {
            @Override public void visitCode() {
                super.visitCode();
                if (!DECODER.equals(target) || !"decode".equals(name) ||
                    !"(Lorg/webrtc/EncodedImage;Lorg/webrtc/VideoDecoder$DecodeInfo;)Lorg/webrtc/VideoCodecStatus;".equals(desc))
                    return;
                // Before queueing input, on the codec's owner thread.
                super.visitVarInsn(Opcodes.ALOAD, 0);
                super.visitFieldInsn(Opcodes.GETFIELD, DECODER, "codec", "Lorg/webrtc/MediaCodecWrapper;");
                super.visitMethodInsn(Opcodes.INVOKESTATIC, "org/webrtc/CoveScreenDecoderMode",
                    "update", "(Lorg/webrtc/MediaCodecWrapper;)V", false);
                hooks++;
            }

            @Override public void visitMethodInsn(int opcode, String owner, String method, String descriptor, boolean itf) {
                if (OUTPUT.equals(target) && "run".equals(name) && "android/media/AudioTrack".equals(owner)
                    && "write".equals(method) && "(Ljava/nio/ByteBuffer;II)I".equals(descriptor)) {
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, "com/oney/WebRTCModule/CoveScreenAudioClock",
                        "write", "(Landroid/media/AudioTrack;Ljava/nio/ByteBuffer;II)I", false);
                    hooks++;
                    return;
                }
                if (VIEW.equals(target) && TRACK.equals(owner) &&
                    ("addSink".equals(method) || "removeSink".equals(method)) &&
                    "(Lorg/webrtc/VideoSink;)V".equals(descriptor)) {
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, STATS, "addSink".equals(method) ? "attach" : "detach",
                        "(Lorg/webrtc/VideoTrack;Lorg/webrtc/VideoSink;)V", false);
                    hooks++;
                    return;
                }
                super.visitMethodInsn(opcode, owner, method, descriptor, itf);
                if (EGL.equals(target) && name.startsWith("lambda$swapBuffersOnRenderThread$") &&
                    "(Lorg/webrtc/VideoFrame;JZ)V".equals(desc) &&
                    "org/webrtc/EglBase".equals(owner) && "swapBuffers".equals(method)) {
                    super.visitVarInsn(Opcodes.ALOAD, 0);
                    super.visitMethodInsn(Opcodes.INVOKESTATIC, STATS, "frameSwapped", "(Lorg/webrtc/EglRenderer;)V", false);
                    hooks++;
                }
            }
        };
    }

    @Override public void visitEnd() {
        int expected = DECODER.equals(target) || OUTPUT.equals(target) ? 1 : 2;
        if (hooks != expected) throw new IllegalStateException("Screen playback ABI changed: " + target + " hooks=" + hooks);
        super.visitEnd();
    }
}
