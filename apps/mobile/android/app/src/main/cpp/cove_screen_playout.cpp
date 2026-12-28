#include <jni.h>
#include <cstdint>
#include <initializer_list>
#include <optional>

namespace {
// Jitsi WebRTC v124.0.0, api/rtp_receiver_interface.h. The AAR is checked
// before building. Slots 12/13/14 are SetObserver, SetJitterBufferMinimumDelay
// and GetSources. Android arm64 uses Clang's relative vtables in this AAR.
using SetJitterDelay = void (*)(void*, std::optional<double>);
constexpr size_t kSetJitterDelaySlot = 13;

// api/media_stream_interface.h, from the same pinned AAR. GetSource returns
// a borrowed VideoTrackSourceProxy. GenerateKeyFrame is dispatched on its
// worker thread, including for software decoders and mobile renditions.
using GetSource = void* (*)(const void*);
using CheckSource = bool (*)(const void*);
using GenerateKeyFrame = void (*)(void*);
constexpr size_t kGetSourceSlot = 11;
constexpr size_t kRemoteSlot = 5;
constexpr size_t kSupportsEncodedOutputSlot = 9;
constexpr size_t kGenerateKeyFrameSlot = 10;

template <typename Method>
Method Lookup(void* object, size_t slot) {
#if defined(__aarch64__)
  const auto* table = *static_cast<const int32_t**>(object);
  return reinterpret_cast<Method>(reinterpret_cast<intptr_t>(table) + table[slot]);
#else
  const auto* table = *static_cast<Method const**>(object);
  return table[slot];
#endif
}
}

extern "C" JNIEXPORT jboolean JNICALL
Java_org_webrtc_CoveReceiverPlayout_nativeRequestKeyFrame(JNIEnv*, jclass, jlong handle) {
  auto* track = reinterpret_cast<void*>(static_cast<intptr_t>(handle));
  if (!track) return JNI_FALSE;
  auto* source = Lookup<GetSource>(track, kGetSourceSlot)(track);
  if (!source || !Lookup<CheckSource>(source, kRemoteSlot)(source) ||
      !Lookup<CheckSource>(source, kSupportsEncodedOutputSlot)(source)) return JNI_FALSE;
  Lookup<GenerateKeyFrame>(source, kGenerateKeyFrameSlot)(source);
  return JNI_TRUE;
}

extern "C" JNIEXPORT void JNICALL
Java_org_webrtc_CoveReceiverPlayout_nativeApply(JNIEnv*, jclass,
                                               jlong video, jlong audio,
                                               jint delay_ms) {
  const auto delay = delay_ms < 0 ? std::nullopt
                                 : std::optional<double>(delay_ms / 1000.0);
  for (const auto handle : {video, audio}) {
    if (!handle) continue;
    auto* receiver = reinterpret_cast<void*>(static_cast<intptr_t>(handle));
    Lookup<SetJitterDelay>(receiver, kSetJitterDelaySlot)(receiver, delay);
  }
}
