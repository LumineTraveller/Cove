#pragma once
#include <array>
#include <cstdint>

namespace cove {
// An AV1 frame may be spread over many packets. A layer decision that
// changes between them can leave a contiguous but undecodable RTP stream.
// Remember only the decision, never buffer payloads or wait for a marker.
class EnhancementFrames {
 public:
  enum Decision : std::uint8_t { UseLayer, Omit, Forward };
  void reset() { recent = {}; }
  Decision packet(std::uint16_t frame, std::uint32_t stamp, bool chosen) {
    // Both identifiers must match. The 16-bit frame number wraps in
    // minutes and retransmissions of a previous frame can arrive late.
    auto& entry = recent[frame % recent.size()];
    if (entry.frame == frame && entry.stamp == stamp && entry.action != UseLayer)
      return entry.action;
    entry = {stamp, frame, chosen ? Forward : Omit};
    return UseLayer;
  }

 private:
  struct Entry {
    std::uint32_t stamp;
    std::uint16_t frame;
    Decision action;
  };
  std::array<Entry, 64> recent{};
};

} // namespace cove
