package com.cove.instrumentation;

import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/** Observes only completed swaps in RTCView. Keep the pinned WebRTC hook checks strict. */
final class ScreenPlaybackVisitor extends ClassVisitor {
    static final String VIEW = "com/oney/WebRTCModule/WebRTCView";
    static final String EGL = "org/webrtc/EglRenderer";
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
            @Override public void visitMethodInsn(int opcode, String owner, String method, String descriptor, boolean itf) {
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
        if (hooks != 2) throw new IllegalStateException("Screen playback ABI changed: " + target + " hooks=" + hooks);
        super.visitEnd();
    }
}
