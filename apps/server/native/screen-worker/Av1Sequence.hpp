#pragma once
#include <bitset>
#include <cstddef>
#include <cstdint>

namespace cove {
// AV1 RTP v1.0, aggregation header and OBU elements. A simple AV1 producer can omit
// the dependency descriptor. Require a new, non-continuation sequence,
// a complete sequence header and the start of its displayed key frame.
// Do not interpret a continuation, configuration alone, or malformed
// lengths as an acknowledgement of a pending PLI.
inline bool startsAv1Key(const std::uint8_t* data, std::size_t size) noexcept {
  if (!data || size < 6 || (data[0] & 0x8f) != 0x08) return false;
  const auto count = (data[0] >> 4) & 3;
  if (count == 1) return false;
  std::size_t pos = 1;
  for (int i = 1; i <= 4 && (count == 0 || i <= count); ++i) {
    std::size_t len = 0;
    if (count == i) len = size - pos;
    else {
      // A length in one MTU takes at most three LEB128 bytes.
      for (unsigned shift = 0; ; shift += 7) {
        if (pos >= size || shift > 14) return false;
        const std::uint8_t byte = data[pos++];
        len |= std::size_t(byte & 127) << shift;
        if (!(byte & 128)) break;
      }
    }
    if (len < 2 || len > size - pos) return false;
    const auto header = data[pos];
    const auto type = (header >> 3) & 15;
    const std::size_t payload = (header & 4) ? 2 : 1;
    if ((header & 0x83) || len <= payload || (payload == 2 && data[pos+1])) return false;
    const auto first = data[pos+payload];
    if (i == 1) {
      // A reduced still-picture header is not the real-time stream we handle.
      if (type != 1 || len < payload + 4 || (first & 8)) return false;
    } else if (type == 3 || type == 6) {
      // show_existing_frame=0, frame_type=KEY_FRAME, show_frame=1.
      return (first & 0xf0) == 0x10;
    } else if (type != 5) return false;
    pos += len;
  }
  return false;
}

// Confirm only complete keys sent in answer to an outstanding request.
// Keep sequence numbers, never payloads. Unknown layouts and keys beyond
// the bitmap capacity retain the ordinary mediasoup retry policy.
class Av1Refresh {
 public:
  void requested(std::uint32_t ssrc, std::uint64_t now = 0, bool healthy = false) {
    source = ssrc;
    issued = now;
    feedback = latest = tailAt = 0;
    sawKey = false;
    markers = 0;
    eligible = healthy;
    pending = true;
    started = false;
  }
  // A late viewer still requires a new key. Retain any outstanding
  // fragment hole for loss recovery without acknowledging an older key.
  void nextKey() { superseded = started; }
  void cancel() { pending = started = false; }
  bool watching(std::uint32_t ssrc) const { return pending && source == ssrc; }

  bool canRepair(std::uint32_t stamp) const { return started && stamp == timestamp; }

  // Require repeated requests or a known hole between the first and last
  // fragments. Leave time for reordering and RTX while later pictures
  // advance. Never add a timer or request on a paused or starting stream.
  bool retry(std::uint32_t ssrc, std::uint64_t now, bool hole = false) {
    if (!watching(ssrc) || !eligible || now < issued + 12 || now > issued + 700 ||
        now < cooldown) return false;
    if (hole) {
      if (!started || !expected || highest != expected || received >= expected ||
          now < tailAt + 160) return false;
    } else {
      if (sawKey) return false;
      if (!feedback) feedback = now;
      if (now < feedback + 90) return false;
    }
    // The default libwebrtc encoder ignores requests inside 300 ms.
    // Allow a margin for return-path jitter.
    if (now < issued + (hole ? 350 : 180) || markers < 3 ||
        now < latest || now - latest > 90) return false;
    cooldown = now + 3000;
    eligible = false;
    return true;
  }

  std::uint32_t waitForEncoder(std::uint64_t now) const {
    // Reuse the pending retry if fresh negative feedback precedes the
    // codec's minimum RTCP request interval.
    return now >= issued && now < issued + 350 ? static_cast<std::uint32_t>(issued + 350 - now) : 0;
  }

  bool packet(std::uint32_t stamp, std::uint16_t seq, bool marker,
              const std::uint8_t* data, std::size_t size, std::uint64_t now = 0, bool repair = false) {
    if (!pending || !data || size < 2 || (data[0] & 7)) return false;
    // A validated RTX packet is already restored to its original sequence
    // and SSRC by RtpStreamRecv. It can fill a hole, never start a new key.
    if (repair && !canRepair(stamp)) return false;
    if (eligible && !repair && marker && (!started || stamp != timestamp) &&
        now >= issued && now <= issued + 700 &&
        (!markers || (stamp - previous > 0 && stamp - previous <= 90'000))) {
      ++markers;
      previous = stamp;
      latest = now;
    }
    if (data[0] & 8) {
      sawKey = true;
      if (!startsAv1Key(data, size)) { eligible = false; return false; }
      if (!started || stamp != timestamp) {
        timestamp = stamp;
        markers = 0;
        first = seq;
        started = true;
        superseded = false;
        received = highest = expected = 0;
        seen.reset();
      } else if (seq != first) return false;
    }
    if (!started || stamp != timestamp) return false;
    const auto index = static_cast<std::uint16_t>(seq - first);
    if (index >= seen.size() || seen[index]) return false;
    const unsigned end = index + 1u;
    if (end > highest) highest = end;
    if (marker) {
      if (expected || (data[0] & 0x40)) { cancel(); return false; }
      expected = end;
      tailAt = now;
    }
    seen.set(index);
    ++received;
    if (expected && received == expected && highest == expected) {
      if (superseded) { started = false; return false; }
      cancel();
      return true;
    }
    return false;
  }

 private:
  std::bitset<4096> seen;
  std::uint32_t source = 0, timestamp = 0;
  std::uint16_t first = 0;
  unsigned received = 0, expected = 0, highest = 0;
  std::uint64_t issued = 0, feedback = 0, latest = 0, tailAt = 0, cooldown = 0;
  std::uint32_t previous = 0, markers = 0;
  bool pending = false, started = false, eligible = false, sawKey = false, superseded = false;
};
}  // namespace cove
