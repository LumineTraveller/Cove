#pragma once
#include <cmath>

// A 48 kHz render period contains 480 frames. A shared engine discontinuity
// can advance IAudioClock by an extra complete period without advancing QPC
// by that period. written - position alone would then assign two consecutive
// buffers the same playback time, or a time permanently in the past.
class RenderPeriodClock {
  double offset = 0;
  double previousAt = 0, previousNow = 0;
  unsigned coherent = 0;
public:
  double observe(double now, double rawLead, bool fresh, unsigned padding) {
    double lead = rawLead + offset;
    if (!fresh || !std::isfinite(lead)) return lead;
    const double elapsed = now - previousNow;
    const double advance = now + lead - previousAt;
    // Only reconcile an integral jump against a known, continuously
    // running clock. Preserve real device latency and queued audio. Never
    // use this to arm a device on a stale clock or during silent preroll.
    if (coherent >= 8 && !padding && elapsed > 5 && elapsed < 35) {
      const double expected = std::round(elapsed / 10.) * 10.;
      const double correction = std::round((expected - advance) / 10.) * 10.;
      if (std::abs(elapsed - expected) < 3.5 &&
          std::abs(advance + correction - expected) < 1. &&
          ((correction > 0 && (advance < 1. || lead <= 0)) ||
           (correction < 0 && -correction <= offset)) &&
          offset + correction <= 40 && lead + correction > 0) {
        offset += correction;
        lead += correction;
      }
    }
    if (lead > 0 && lead <= 400 && elapsed > 4 && elapsed < 16 &&
        std::abs(now + lead - previousAt - 10.) < 1.) {
      if (coherent < 8) ++coherent;
    } else coherent = 0;
    previousNow = now;
    previousAt = now + lead;
    return lead;
  }
};

// A driver may keep draining the shared buffer while reporting an unchanged
// device position. Wait for the position to advance normally again, and
// verify that the stall really left extra lead before requesting a reset.
class RenderClockStall {
  double previous = 0, before = 0, lastLead = 0;
  unsigned normal = 0;
  bool frozen = false;
public:
  bool observe(double positionMs, double lead, bool valid) {
    if (!valid || positionMs <= 0) {
      *this = {};
      return false;
    }
    const double step = positionMs - previous;
    previous = positionMs;
    // Driver clock quantization can put the repeated reading a fraction
    // of a millisecond behind the previous one.
    const bool stalled = step >= -1. && step < 3 && lead - lastLead >= 7;
    if (stalled && !frozen && normal >= 8) {
      frozen = true;
      before = lastLead;
      normal = 0;
    } else if (step >= 6 && step <= 14) {
      if (normal < 8) ++normal;
    } else {
      normal = 0;
      // The first advance after a frozen position can be a fraction
      // of one engine period. Wait through it for five coherent samples.
      if (step < -1. || step > 14) frozen = false;
    }
    lastLead = lead;
    if (!frozen || normal < 5) return false;
    frozen = false;
    return lead >= before + 7 && lead > 19;
  }
};

// Persist a failed clock observation across a cooldown. An isolated extra
// period is inexpensive; a second, much larger freeze must not leave a
// previously responsive endpoint hundreds of milliseconds behind forever.
class RenderClockRecovery {
  RenderClockStall stalled;
  double normal = 0, previous = 0, raised = -1, resetAt = -1e9;
  unsigned moving = 0;
  bool pending = false, high = false;
public:
  bool recovering(double now) const {
    return normal > 0 && ((raised >= 0 && now - raised < 400.) || now - resetAt < 80.);
  }
  void restarted(double now) {
    stalled = {};
    raised = -1;
    resetAt = now;
    previous = 0;
    moving = 0;
    pending = high = false;
  }
  bool observe(double now, double position, double lead, bool valid, bool empty) {
    const bool confirmed = stalled.observe(position, lead, valid);
    const double step = position - previous;
    previous = valid ? position : 0;
    if (!valid || !empty || step < 6 || step > 14) moving = 0;
    else if (moving < 8) ++moving;
    if (!valid || !empty) return false;
    if (!normal) {
      if (moving >= 8 && lead > 0 && lead <= 34) normal = lead;
      return false;
    }
    // A later large outage has its own deadline, even if an extra
    // 10 ms survived the first, smaller freeze during the cooldown.
    if (lead > 34 && !high) raised = now;
    high = lead > 34;
    if ((!high && lead < normal + 6) || lead <= 19) {
      if (moving >= 5 && lead > 0) normal += (lead - normal) * .125;
      raised = -1;
      pending = false;
      return false;
    }
    if (raised < 0) raised = now;
    // A missing clock reading can hide the first stationary position.
    // Also recognize a large, sustained increase after the device has
    // demonstrably resumed draining its buffer on every engine wake.
    if (confirmed || (high && lead >= normal + 7 && moving >= 5 && now - raised >= 50))
      pending = true;
    return pending && moving >= 5 && now - resetAt >= (lead > 34 ? 750. : 30'000.);
  }
};
