#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace cove {
// One libuv receive callback per datagram. UV_UDP_MMSG_FREE ends the
// current nonblocking read even when the last RTP marker was lost.
// Never wait for another packet, frame, timer or event-loop iteration.
class UdpReceiveBatch {
 public:
  static constexpr std::size_t slots = 16;
  static constexpr std::uint64_t budgetUs = 150;

  template<typename Flush>
  void receive(const std::uint8_t* bytes, std::size_t size, bool chunk, Flush flush) {
    const bool rtp = chunk && size >= 12 && (bytes[0] & 0xc0) == 0x80 &&
      (bytes[1] < 192 || bytes[1] >= 224);
    std::uint64_t key = 0;
    if (rtp) std::memcpy(&key, bytes + 4, sizeof(key)); // timestamp and SSRC
    if (pending && (!rtp || key != frame || (bytes[1] & 127) != pt)) finish(flush);
    frame = key;
    pt = rtp ? bytes[1] & 127 : 0;
    eligible = rtp;
    video = false;
  }

  void endCallback() { eligible = video = false; }
  void immediate() { eligible = false; }
  void videoFragment() { video = eligible; }
  bool receiving() const { return eligible; }
  bool candidate() const { return eligible && video; }
  bool queued() const { return pending; }

  // Called after deactivating the ring for this packet. Any other
  // submission (audio, TCP, retransmission, marker) also flushes video.
  bool defer(std::uint64_t nowUs, bool room) {
    const bool hold = candidate() && room && (!pending || nowUs - started < budgetUs);
    if (hold && !pending) started = nowUs;
    video = false;
    pending = hold;
    return hold;
  }

  template<typename Flush>
  void finish(Flush flush) {
    endCallback();
    if (!pending) return;
    pending = false;
    flush();
  }

 private:
  std::uint64_t frame = 0, started = 0;
  std::uint8_t pt = 0;
  bool pending = false, eligible = false, video = false;
};

inline thread_local UdpReceiveBatch udpBatch;
} // namespace cove

#ifdef MS_LIBURING_SUPPORTED
#include "DepLibUring.hpp"
#include <netinet/in.h>
#include <sys/socket.h>

namespace cove {
inline void submitPendingVideo() {
  // A libuv fallback can run while the router is still walking consumers.
  const bool active = DepLibUring::IsActive();
  DepLibUring::Submit();
  if (active) DepLibUring::SetActive();
}

// The next datagram may replace the transport tuple. Retain the address
// alongside the ring's own payload until this submission has completed.
inline const sockaddr* retainUdpAddress(const sockaddr* addr, socklen_t len, std::size_t slot) {
  if (!udpBatch.receiving()) return addr;
  struct alignas(sockaddr_storage) Address { unsigned char bytes[sizeof(sockaddr_in6)]; };
  static thread_local Address saved[DepLibUring::QueueDepth];
  if (len > sizeof(Address::bytes) || slot >= DepLibUring::QueueDepth) {
    udpBatch.immediate();
    return addr;
  }
  std::memcpy(saved[slot].bytes, addr, len);
  return reinterpret_cast<const sockaddr*>(saved[slot].bytes);
}
} // namespace cove
#endif
