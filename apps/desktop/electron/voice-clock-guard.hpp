#pragma once

// Only for a microphone render stream whose shared-mode buffer is empty.
// Losing several callbacks can invalidate the next clock epoch as well.
// Never use these observations to confirm an endpoint or send a heartbeat.
class VoiceClockGuard {
  unsigned bad = 0, coherent = 0;
  double position = 0, previous = 0, normal = 0;
  bool armed = false;
  double resets[3] = {-1e9, -1e9, -1e9};
public:
  enum Action { keep, restart, retire };
  Action observe(double now, bool valid, bool warmup, bool confirmed) {
    if (valid || warmup) { bad = 0; return keep; }
    if (++bad < 4) return keep;
    // An opening device has no reliable presentation clock to fall back on.
    if (!confirmed && now - resets[2] < 5'000.) return retire;
    // Keep rendering on the last verified clock while a burst is settling.
    // Give a previously live endpoint up to three resets per five seconds.
    if (now - resets[2] < 150.) return keep;
    return now - resets[0] < 5'000. ? retire : restart;
  }
  // A missed clock sample can hide the transition where one 10 ms
  // period gets stuck. Require a healthy clock on both sides of the step.
  // A naturally slower device must not be reset based on latency alone.
  bool extraPeriod(double now, double device, double lead, bool healthy) {
    const double advance = device - position;
    const double change = lead - previous;
    position = healthy ? device : 0;
    previous = lead;
    if (!healthy || lead > 34 || advance < 6 || advance > 14 || change < -3 || change > 3) {
      coherent = 0;
      return false;
    }
    if (coherent < 40) ++coherent;
    if (coherent < 40) return false;
    if (!normal || lead <= normal + 4) {
      normal = !normal || lead < normal - 4 ? lead : normal + (lead - normal) * .0625;
      armed = true;
      return false;
    }
    return armed && lead > 19 && lead >= normal + 7.5 && now - resets[2] >= 5'000.;
  }
  void restarted(double now) {
    // Re-arm only after observing the lower plateau again.
    armed = false;
    coherent = 0;
    previous = position = 0;
    bad = 0;
    resets[0] = resets[1];
    resets[1] = resets[2];
    resets[2] = now;
  }
};
