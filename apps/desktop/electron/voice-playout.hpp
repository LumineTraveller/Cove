#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

// Learn recurring late arrivals from the audio clock. Only cover a short
// window around an independently repeated interval. A single gap, a burst
// within one talkspurt or an unchanging network never increases the target.
class VoiceArrivalPattern {
  std::array<double, 12> hits{};
  unsigned count = 0;
  double due = 0, period = 0, last = 0, spread = 0;
  static constexpr double tolerance = 48 * 60;
public:
  void observe(double at, int samples, double gap) {
    if (samples != 480 || gap < samples + 288 || gap > samples + 1536 || at - last < 48 * 120) return;
    last = at;
    if (period && std::abs(due - at) <= tolerance) {
      const double skew = at - due;
      period += skew * .25;
      spread = .8 * spread + .2 * std::abs(skew);
      due = at + period;
    } else if (!period || at > due + tolerance) {
      // Search a bounded history to ignore unrelated losses between two
      // periodic disturbances. Reject coincidental pairs.
      double error = tolerance;
      period = 0;
      for (const auto& recent : hits) {
        const double distance = at - recent;
        if (!recent || distance < 48 * 850 || distance > 48 * 10'000) continue;
        for (const auto& earlier : hits) {
          if (!earlier || earlier >= recent) continue;
          const double diff = std::abs(recent - earlier - distance);
          if (diff < error && diff * 50 < distance) {
            // A fourth observation distinguishes a cadence from two
            // unrelated gaps at a similar distance during an isolated burst.
            const auto predicted = earlier - distance;
            bool confirmed = false;
            for (const auto& hit : hits)
              if (hit > 0 && std::abs(hit - predicted) <= tolerance) confirmed = true;
            if (!confirmed) continue;
            error = diff;
            period = (at - earlier) * .5;
          }
        }
      }
      spread = error;
      due = at + period;
    }
    hits[count++ % hits.size()] = at;
  }
  bool preparing(double now) const {
    return period > 0 && now >= due - (48 * 120 + spread) && now < due + tolerance;
  }
};

// One mono 48 kHz microphone. Times are in samples, including the arrival
// clock. The Web Audio implementation in voicePlayout.js uses the same rules.
class MicrophonePlayout {
public:
  struct Counters {
    uint32_t underruns = 0, missingSamples = 0, silentSamples = 0, discardedSamples = 0, repairedSamples = 0;
  } timing;

private:
  static constexpr int overlap = 96;  // 2 ms, shorter than either Opus frame
  static constexpr int capacity = 8192;
  std::array<float, capacity> ring{};
  VoiceArrivalPattern cadence;
  int64_t read = 0, write = 0, start = 0;
  double lastArrival = 0;
  int packet = 0, missing = 0, lag = 0, fade = 0, cooldown = 0;
  int continuous = 0, ahead = 0, behind = 0, protect = 0;
  float jitter = 0, reserve = 0, spare = 0, previous = 0, continuity = 0;
  bool fresh = false, voiced = false;
  // If the next 10 ms block is late, overlap a well-matched period
  // with the remaining real samples before running dry. This operates
  // inside the current device deadline. Never wait, stretch an attack,
  // reuse a concealment or look past either end of the stream.
  int bridge(double now, int count) const {
    const int available = buffered();
    if (fresh || packet != 480 || count != 480 || missing || fade ||
        available < overlap || available >= count || continuous < 2 * count ||
        now - lastArrival > 1'824) return 0;
    const int need = count - available;
    const int high = std::min(count, need + 192);
    return -match(read, -1, std::max(need, 48), high, need, .28f);
  }
  float sample(int64_t i) const { return ring[i & (capacity - 1)]; }

  // Match a short window, then crossfade the two positions. No resampling:
  // the pitch of the material on each side of the join stays unchanged.
  int match(int64_t at, int direction, int low, int high, int preferred, float limit = 1e9f) const {
    int best = low;
    float score = 1e9f;
    for (int n = low; n <= high; n += 4) {
      float energy = 1e-8f, difference = 0;
      for (int i = 0; i < overlap; i += 3) {
        const float a = sample(at + i), b = sample(at + direction * n + i);
        difference += (a - b) * (a - b);
        energy += a*a + b*b;
      }
      const float cost = difference / energy + .0006f * std::abs(n - preferred);
      if (cost < score) { best = n; score = cost; }
    }
    return score <= limit ? best : 0;
  }

  int correction(double now, int count) {
    if (!fresh || missing || fade || buffered() < overlap || count < overlap) return 0;
    // Time from the most recent arrival until this render takes the first
    // sample of its packet. Count the free device phase toward the reserve.
    const int extra = buffered() - packet;
    const float lead = extra + float(std::clamp(now - lastArrival, 0., double(count)));
    const bool imminent = packet == 480 && cadence.preparing(now);
    const float error = imminent ? extra - 556.f : lead - std::max(reserve, std::min(624.f, 2.f * jitter));
    const bool compress = error > 144;
    // A late pair leaves a full extra packet in the ring. That packet
    // covers the next missed deadline. Only spend headroom that has
    // actually survived the low points. A burst can cover two complete
    // 10 ms periods before the emergency catch-up path is needed.
    const int safe = std::min(int(spare) - 24, extra - (protect ? 480 : 0));
    const int removable = std::max(safe, extra - 960);
    if (compress && removable < 144) { ahead = behind = 0; return 0; }
    const bool urgent = error > 864 || (imminent && error < -96 && cooldown <= 2400);
    // A single early packet is not queue growth. Require consecutive
    // arrivals on the same side of the target before changing tempo.
    ahead = compress ? std::min(ahead + 1, 3) : 0;
    behind = error < -96 ? std::min(behind + 1, 2) : 0;
    if ((ahead < 3 && behind < 2 && error < 1152) || (cooldown > 0 && !urgent)) return 0;
    const int room = compress ? std::min(removable, buffered() - count)
                              : int(std::min<int64_t>(480, read - start));
    const int high = std::min({480, room, int(std::abs(error))});
    if (high < 72) return 0;
    const int sign = compress ? 1 : -1;
    const int offset = match(read, sign, std::max(48, high / 3), high, high * 3 / 4);
    if (compress) spare = std::max(0.f, spare - offset);
    cooldown = urgent ? 1440 : std::max(4800, offset * 32);
    return sign * offset;
  }

  // Verify the last 8 ms of original voice against a preceding period.
  // Reject silence, DC, attacks and noisy boundaries. Never use a previous
  // concealment as the reference for the next one.
  bool voicedPeriod() const {
    // Keep the usual end-of-speech cutoff unless the measured arrival
    // jitter (above the normal 1 ms tolerance) has reached another 1 ms.
    if (jitter < 48 || packet != 480 || !lag || continuous < 960 || continuous < lag + 384) return false;
    float power = 0, error = 0, lo = 0, hi = 0;
    for (int i = 1; i <= 384; i += 3) {
      const float a = sample(read - i), b = sample(read - i - lag);
      power += a*a + b*b;
      error += (a-b)*(a-b);
      lo = std::min(lo, a);
      hi = std::max(hi, a);
    }
    return lo < -.005f && hi > .005f && error < power * .035f;
  }

  // Repeat only a very recent waveform period, with a short decay. The
  // extrapolated signal never re-enters the pitch search or crosses a reset.
  void beginLoss() {
    ++timing.underruns;
    // Keep up to one render period already earned by a late arrival.
    // Repeated misses extend the hold, never add another packet of delay.
    protect = std::min(5 * 48000, protect + 120000);
    ahead = behind = 0;
    spare = 0;
    reserve = std::min(672.f, std::max(reserve + 120.f, std::min(432.f, packet * .65f)));
    voiced = false;
    lag = 0;
    const int high = std::min(600, continuous - overlap);
    if (high < 96) return;
    float energy = 0;
    for (int i = 1; i <= overlap; ++i) {
      const float x = sample(read - i);
      energy += x*x;
    }
    if (energy > 1e-6f) lag = match(read - overlap, -1, 96, high, 216);
    voiced = voicedPeriod();
  }

  float conceal() {
    ++timing.missingSamples;
    if (!missing) beginLoss();
    const int i = missing++;
    const int limit = std::clamp(packet + 144, continuous >= 960 ? 960 : 768, 1104);
    if (i >= (voiced ? 1440 : limit) || (!lag && i >= 48)) {
      ++timing.silentSamples;
      return 0;
    }
    if (!lag) return previous * .9f;
    float value = sample(read - lag + i % lag);
    if (i < 24) value += (continuity - value) * (1.f - i / 24.f);
    // Keep the original first 10 ms, then decay over at most two more
    // periods. This changes no queue deadlines or missing-sample counters.
    if (voiced && i >= 480) {
      const float t = (1440 - i) / 960.f;
      return value * .75f * t * t;
    }
    return value * (1.f - float(i*i) / (limit * limit));
  }

public:
  int buffered() const { return int(write - read); }
  void reset() {
    cadence = {};
    read = write = start = 0;
    packet = missing = lag = cooldown = continuous = ahead = behind = protect = 0;
    jitter = reserve = spare = previous = continuity = 0;
    fade = overlap;
    fresh = false;
  }

  void push(const float* samples, int count, double at) {
    if (count <= 0 || count > 960) return;
    if (packet && (at - lastArrival > 4800 || at < lastArrival - 480)) reset();
    if (packet) {
      cadence.observe(at, packet, at - lastArrival);
      const float deviation = float(std::abs(at - lastArrival - packet));
      jitter += (std::clamp(deviation - 48.f, 0.f, 960.f) - jitter) * .125f;
      reserve = std::max(0.f, reserve - count * .0025f);
    }
    // Leaky minimum *before* enqueue, in 48 kHz samples. A depletion is
    // visible immediately. A steady queue earns back 7.5 ms per second.
    protect = std::max(0, protect - count);
    spare = std::min(float(buffered()), spare + count * .0075f);
    packet = count;
    lastArrival = at;
    fresh = true;
    // Drop only the obsolete part of a burst. Keep two 10 ms packets
    // (one for 20 ms Opus) before the current one. Otherwise trimming a
    // four-packet arrival would itself cause another gap on the next tick.
    if (buffered() + count > std::max(1920, count * 3)) {
      const int keep = count == 480 ? 960 : count;
      timing.discardedSamples += buffered() - keep;
      read = write - keep;
      start = read;
      spare = 0;
      continuous = ahead = behind = 0;
      missing = 0;
      fade = overlap;
      continuity = previous;
    }
    for (int i = 0; i < count; ++i) ring[write++ & (capacity - 1)] = samples[i];
  }

  void render(float* output, int count, double now) {
    if (!packet) { std::fill_n(output, count, 0.f); return; }
    if (now - lastArrival > 4800) {
      reset();
      std::fill_n(output, count, 0.f);
      return;
    }
    const int fill = bridge(now, count);
    const int shift = fill ? fill : correction(now, count);
    if (fill) {
      timing.repairedSamples -= fill;
      cooldown = std::max(cooldown, 2'400);
    }
    fresh = false;
    cooldown = std::max(0, cooldown - count);
    read += shift;
    if (shift) continuous = 0;
    for (int i = 0; i < count; ++i) {
      float value;
      if (read != write) {
        if (missing) {
          continuous = 0;
          missing = 0;
          start = read;
          continuity = previous;
          fade = overlap;
        }
        value = sample(read);
        if (shift && i < overlap)
          value += (sample(read - shift) - value) * (1.f - i / float(overlap));
        if (fade) value += (continuity - value) * (fade-- / float(overlap));
        ++read;
        continuous = std::min(continuous + 1, 1024);
      } else {
        if (!missing) continuity = previous;
        value = conceal();
      }
      output[i] = previous = value;
    }
  }
};
