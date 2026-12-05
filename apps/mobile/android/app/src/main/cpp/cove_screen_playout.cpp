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

SetJitterDelay GetSetJitterDelay(void* receiver) {
#if defined(__aarch64__)
  const auto* table = *static_cast<const int32_t**>(receiver);
  return reinterpret_cast<SetJitterDelay>(
      reinterpret_cast<intptr_t>(table) + table[kSetJitterDelaySlot]);
#else
  const auto* table = *static_cast<SetJitterDelay const**>(receiver);
  return table[kSetJitterDelaySlot];
#endif
}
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
    GetSetJitterDelay(receiver)(receiver, delay);
  }
}
