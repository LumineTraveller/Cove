#pragma once
#include <cstdint>

namespace cove {
// T0 is already playing. A previous estimate can remain in force for a
// second even after the available rate once again covers T0 + T1. This
// only permits re-running the allocator. It never raises its budget.
class Av1LayerOpportunity {
 public:
  void clear() { start = 0; }

  bool ready(std::uint64_t now, std::uint16_t sequence, std::uint32_t available,
             std::uint32_t base, std::uint32_t extra) {
    const auto total = static_cast<std::uint64_t>(base) + extra;
    if (!base || !extra || total * 6 / 5 + 150000u > available || now < next) {
      clear();
      return false;
    }
    if (!start || now < start || now - start > 350) {
      start = now;
      first = sequence;
      return false;
    }
    const auto delta = static_cast<std::uint16_t>(sequence - first);
    if (now - start < 65 || !delta || delta >= 0x8000u) return false;
    start = 0;
    // A layer can be briefly ineligible even after its rate recovers.
    // Allow one more pair of reports in the first second. This trigger
    // must not move the periodic bandwidth assessment into the future.
    if (now >= windowEnd) {
      windowEnd = now + 1000;
      next = now + 130;
    } else {
      next = windowEnd;
    }
    return true;
  }
 private:
  std::uint64_t start = 0, next = 0, windowEnd = 0;
  std::uint16_t first = 0;
};
}  // namespace cove
