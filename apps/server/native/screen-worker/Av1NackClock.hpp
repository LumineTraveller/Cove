#pragma once
#include <algorithm>
#include <cstddef>
#include <cstdint>

namespace cove {
// The XR timestamps are in 1/65536 s. Rounding a sub-millisecond RTT to
// zero makes the retransmission queue use its unknown-RTT default.
class Av1NackClock {
 public:
  void enable() { enabled = true; }

  std::uint32_t observe(std::uint32_t reported, std::uint64_t nowUs,
                        std::uint32_t reference, std::uint32_t delay) {
    if (!enabled) return reported;
    const auto now = static_cast<std::uint32_t>((nowUs / 1'000'000u << 16) +
        ((nowUs % 1'000'000u) << 16) / 1'000'000u);
    // Unsigned subtraction also handles the 16-bit seconds wrapping.
    const auto ticks = static_cast<std::uint32_t>(now - reference - delay);
    if (!reference || !delay || !ticks || ticks > 4'000u || reported > 61u) {
      last = fresh = 0;
      upper = previous = reported;
      return reported;
    }
    const auto ms = nowUs / 1'000u;
    const auto rtt = (ticks * 1'000u + 65'535u) >> 16;
    fresh = last && ms > last && ms - last < 2'500 ? ms + 2'500 : 0;
    upper = std::max(rtt, previous);
    previous = rtt;
    last = ms;
    return !reported && ticks <= 196u ? rtt : reported;
  }

  // An XR round trip can be quick even while media waits in the sender's
  // pacing queue. Require two recent, prompt RTX responses as well.
  void delivered(std::uint64_t now, std::uint64_t sent) {
    if (!sent || now < sent) return;
    const auto elapsed = now - sent;
    if (elapsed > 5) {
      penalty = now + 6'000;
      response = proven = 0;
    } else {
      proven = response && now > response && now - response < 3'000 ? now + 3'000 : 0;
      response = now;
    }
  }

  // A train ending with a hole might have no more arrivals to trigger a
  // request at the reorder deadline. Reuse the existing retransmission timer.
  bool arm(std::uint64_t now, std::uint32_t reorder, std::uint64_t period, std::size_t count, bool sent) {
    // If one network round trip already spans a timer period, preserve
    // the original schedule instead of racing an in-flight repair.
    if (!enabled || upper >= period || !count || count > 3 || sent ||
        !reorder || reorder + 2 >= period) return false;
    retryAt = now + period;
    return true;
  }

  bool pending(std::uint64_t now) const { return now < retryAt; }

  // The first NACK can be sent by an arriving packet between timer ticks.
  // Use its real send time, not the originally scheduled reorder deadline.
  std::uint64_t wait(std::uint64_t now, std::size_t count, unsigned attempts,
                     std::uint64_t sent, std::uint64_t created, std::uint32_t reorder) {
    if (!retryAt) return 0;
    auto due = retryAt;
    if (!count) due = 0;
    else if (count == 1) {
      if (!attempts && pending(now) && created + reorder > now)
        due = std::min(due, created + reorder);
      if (attempts == 1 && sent && sent <= now && now >= last && now < fresh && upper < 40) {
        if (now >= cooldown && quick(now)) {
          due = std::min(due, sent + retryDelay);
          if (now >= due && pending(now)) cooldown = now + 500;
        } else {
          // A sender will not resend the same fragment inside one RTT.
          // Allow for the pacer, especially when RTX has recently been
          // slower than the small RTCP reports on an otherwise local path.
          const auto allowance = upper <= 3 && now < penalty ? 40u : std::max(26u, upper + 9u);
          due = std::max(due, sent + allowance);
        }
      }
    }
    if (due > now) return due - now;
    retryAt = 0;
    return 0;
  }

  bool active() const { return enabled; }
  void reset() {
    fresh = last = retryAt = cooldown = response = proven = penalty = 0;
    previous = upper = 0;
  }

 private:
  bool quick(std::uint64_t now) const {
    return now >= last && now < fresh && now < proven && now >= penalty && upper <= 3;
  }
  static constexpr std::uint64_t retryDelay = 16;
  bool enabled = false;
  std::uint32_t upper = 0, previous = 0;
  std::uint64_t fresh = 0, last = 0, retryAt = 0, cooldown = 0;
  std::uint64_t response = 0, proven = 0, penalty = 0;
};
}  // namespace cove
