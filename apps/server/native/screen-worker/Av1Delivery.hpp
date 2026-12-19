#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <utility>

namespace cove {
// A short burst of AV1 frames can run ahead of the outgoing estimate.
// Record only original media already sent on this subscription. RTX, audio
// and probing traffic must never be used to justify retaining a layer.
class Av1Delivery {
 public:
  void sent(std::uint16_t seq, std::size_t bytes, std::uint64_t now) {
    auto& entry = history[seq % history.size()];
    entry = {static_cast<std::uint32_t>(now), seq,
             static_cast<std::uint16_t>(bytes <= 1500 ? bytes : 0)};
  }

  void reset() {
    invalidate();
    history.fill({});
    temporary = congested = false;
  }

  void feedback(std::uint16_t seq, bool received, std::int64_t ticks, std::uint64_t now) {
    auto& entry = history[seq % history.size()];
    if (entry.seq != seq || !entry.bytes) return;
    const auto bytes = std::exchange(entry.bytes, std::uint16_t{});
    if (!received || static_cast<std::uint32_t>(now - entry.at) > 225) {
      if (temporary) congested = true;
      invalidate();
      return;
    }
    if (spike && now != lastAck) invalidate();
    if (!packets || now < lastAck || now - lastAck > 160 ||
        ticks < lastReceive - 20 || ticks > lastReceive + 540 ||
        static_cast<std::uint32_t>(entry.at - lastSent) > 135) {
      invalidate();
      origin = ticks;
      firstBytes = bytes;
      firstSent = entry.at;
      packets = 1;
    } else {
      confirmed += bytes;
      ++packets;
      if (now != lastAck) ++batches;
    }

    lastAck = now;
    lastSent = entry.at;
    lastReceive = std::max(lastReceive, ticks);
    // Transport-CC deltas use 250us ticks. Do not mistake coalesced
    // feedback or a short frame burst for sustained throughput.
    const auto outbound = 4ll * static_cast<std::uint32_t>(lastSent - firstSent);
    const auto inbound = lastReceive - origin;
    // One wake-up may give a batch of packets the same receive time.
    // Their first delta can indicate a queue that is already empty by
    // the end of this feedback. Only forgive a small spike that drains
    // within this very report. Never defer a loss or wait for another.
    if (inbound > outbound + 128) {
      if (temporary) congested = true;
      invalidate();
      return;
    }
    if (inbound > outbound + (spike ? 24 : 64)) {
      spike = true;
      return;
    }
    spike = false;
    if (outbound < 800 || inbound < 800) return;
    if (batches >= 2 && packets >= 40 && outbound < 1560 && inbound < 1560) {
      const auto duration = std::max<std::int64_t>(outbound, inbound);
      // The receive interval excludes the first packet. The send interval
      // excludes the last one. Use the smaller numerator and longer interval.
      const auto useful = std::min(confirmed, confirmed + firstBytes - bytes);
      const auto rate = std::min<std::uint64_t>(300000000u, 32000ull * useful / duration);
      samples[next] = {now, lastReceive, lastSent, static_cast<std::uint32_t>(rate)};
      next = (next + 1) % samples.size();
    }
    firstSent = lastSent;
    origin = lastReceive;
    firstBytes = bytes;
    confirmed = batches = 0;
    packets = 1;
  }

  // Allocation normally runs about once a second. If the measured rate
  // ceases to hold, hand control back in the feedback callback itself.
  void applied(bool active) {
    temporary = active;
    congested = false;
  }

  bool withdraw(std::uint64_t now) {
    if (spike) invalidate();
    if (!temporary || (!congested && !backlogged(now))) return false;
    invalidate();
    applied(false);
    return true;
  }

  // No new capacity is advertised. This subscription can pay for its
  // current layer, or just its base, at a rate it was already delivering.
  std::uint32_t retained(std::uint64_t now, std::uint32_t available, std::uint32_t maximum,
                         std::uint32_t base, std::uint32_t activeExtra) const {
    if (!available || !base || std::uint64_t(base) + activeExtra <= available) return available;
    const auto confirmedRate = measured(now);
    const auto limit = maximum ? std::min(maximum, confirmedRate) : confirmedRate;
    if (limit < base) return available;
    if (limit - base >= activeExtra) return base + activeExtra;
    return std::max(base, available);
  }

  std::uint32_t measured(std::uint64_t now) const {
    if (spike || !packets || now - lastAck > 135 || backlogged(now)) return 0;
    std::uint32_t result = 0;
    bool fresh = false;
    for (const auto& sample : samples) {
      if (now - sample.at <= 380 && sample.rate) fresh = true;
      if (!sample.rate || now - sample.at > 1900) continue;
      result = std::max(result, sample.rate);
    }
    return fresh ? result : 0;
  }

 private:
  bool backlogged(std::uint64_t now) const {
    for (const auto& sample : samples) {
      if (!sample.rate || now - sample.at > 1900) continue;
      const auto elapsed = static_cast<std::uint32_t>(lastSent - sample.sent);
      if (lastReceive - sample.received > 4ll * elapsed + 88) return true;
    }
    return false;
  }
  void invalidate() {
    if (spike && temporary) congested = true;
    spike = false;
    samples.fill({});
    packets = batches = confirmed = 0;
    lastReceive = 0;
  }
  struct Entry {
    std::uint32_t at;
    std::uint16_t seq, bytes;
  };
  struct Sample {
    std::uint64_t at;
    std::int64_t received;
    std::uint32_t sent, rate;
  };
  std::array<Entry, 4096> history{};
  std::array<Sample, 10> samples{};
  bool temporary = false, congested = false, spike = false;
  std::size_t next = 0;
  std::uint64_t lastAck = 0;
  std::int64_t origin = 0, lastReceive = 0;
  std::uint32_t firstSent = 0, lastSent = 0;
  std::uint32_t packets = 0, confirmed = 0, batches = 0, firstBytes = 0;
};
}  // namespace cove
