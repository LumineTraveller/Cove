#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

// One mono 48 kHz microphone. Times are in samples, including the arrival
// clock. The Web Audio implementation in voicePlayout.js uses the same rules.
class MicrophonePlayout {
  static constexpr int overlap = 96;  // 2 ms, shorter than either Opus frame
  static constexpr int capacity = 8192;
  std::array<float, capacity> ring{};
  int64_t read = 0, write = 0, start = 0;
  double lastArrival = 0;
  int packet = 0, missing = 0, lag = 0, fade = 0, cooldown = 0;
  int continuous = 0, ahead = 0, behind = 0;
  float jitter = 0, reserve = 0, previous = 0, continuity = 0;
  bool fresh = false;
  float sample(int64_t i) const { return ring[i & (capacity - 1)]; }

  // Match a short window, then crossfade the two positions. No resampling:
  // the pitch of the material on each side of the join stays unchanged.
  int match(int64_t at, int direction, int low, int high, int preferred) const {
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
    return best;
  }

  int correction(double now, int count) {
    if (!fresh || missing || fade || buffered() < overlap || count < overlap) return 0;
    // Time from the most recent arrival until this render takes the first
    // sample of its packet. Count the free device phase toward the reserve.
    const int extra = buffered() - packet;
    const float lead = extra + float(std::clamp(now - lastArrival, 0., double(count)));
    const float error = lead - std::max(reserve, std::min(624.f, 2.f * jitter));
    const bool compress = error > 144;
    const bool urgent = error > 864;
    // A single early packet is not queue growth. Require consecutive
    // arrivals on the same side of the target before changing tempo.
    ahead = compress ? std::min(ahead + 1, 3) : 0;
    behind = error < -96 ? std::min(behind + 1, 2) : 0;
    if ((ahead < 3 && behind < 2 && error < 1152) || (cooldown > 0 && !urgent)) return 0;
    const int room = compress ? std::min(extra, buffered() - count)
                              : int(std::min<int64_t>(480, read - start));
    const int high = std::min({480, room, int(std::abs(error))});
    if (high < 72) return 0;
    const int sign = compress ? 1 : -1;
    const int offset = match(read, sign, std::max(48, high / 3), high, high * 3 / 4);
    cooldown = urgent ? 1440 : std::max(4800, offset * 32);
    return sign * offset;
  }

  // Repeat only a very recent waveform period, with a short decay. The
  // extrapolated signal never re-enters the pitch search or crosses a reset.
  void beginLoss() {
    ahead = behind = 0;
    reserve = std::min(672.f, std::max(reserve + 120.f, std::min(432.f, packet * .65f)));
    lag = 0;
    const int high = std::min(600, continuous - overlap);
    if (high < 96) return;
    float energy = 0;
    for (int i = 1; i <= overlap; ++i) {
      const float x = sample(read - i);
      energy += x*x;
    }
    if (energy > 1e-6f) lag = match(read - overlap, -1, 96, high, 216);
  }

  float conceal() {
    if (!missing) beginLoss();
    const int i = missing++;
    const int limit = std::clamp(packet + 144, 768, 1104);
    if (i >= limit) return 0;
    if (!lag) return i < 48 ? previous * .9f : 0.f;
    float value = sample(read - lag + i % lag);
    if (i < 24) value += (continuity - value) * (1.f - i / 24.f);
    return value * (1.f - float(i*i) / (limit * limit));
  }

public:
  int buffered() const { return int(write - read); }
  void reset() {
    read = write = start = 0;
    packet = missing = lag = cooldown = continuous = ahead = behind = 0;
    jitter = reserve = previous = continuity = 0;
    fade = overlap;
    fresh = false;
  }

  void push(const float* samples, int count, double at) {
    if (count <= 0 || count > 960) return;
    if (packet && (at - lastArrival > 4800 || at < lastArrival - 480)) reset();
    if (packet) {
      const float deviation = float(std::abs(at - lastArrival - packet));
      jitter += (std::clamp(deviation - 48.f, 0.f, 960.f) - jitter) * .125f;
      reserve = std::max(0.f, reserve - count * .0025f);
    }
    packet = count;
    lastArrival = at;
    fresh = true;
    // Only a true backlog, e.g. after suspend, needs a hard latency bound.
    // Keep a full recent packet and the current one, never clear all speech.
    if (buffered() + count > std::max(1920, count * 3)) {
      read = write - count;
      start = read;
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
    const int shift = correction(now, count);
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
