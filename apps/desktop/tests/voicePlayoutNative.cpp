#include "../electron/voice-playout.hpp"
#include "../electron/voice-clock-guard.hpp"
#include <array>
#include <cassert>
#include <cmath>

using Frame = std::array<float, 480>;

int main() {
  // A scheduling burst can leave two consecutive empty epochs with bad
  // device positions. Keep the selected voice route, but bound retries.
  VoiceClockGuard clock;
  for (int i = 0; i < 3; ++i)
    assert(clock.observe(10. * i, false, false, true) == VoiceClockGuard::keep);
  assert(clock.observe(30, true, false, true) == VoiceClockGuard::keep);
  for (double t : {51., 73., 121.})
    assert(clock.observe(t, false, false, true) == VoiceClockGuard::keep);
  assert(clock.observe(169, false, false, true) == VoiceClockGuard::restart);
  clock.restarted(169);
  for (int i = 1; i < 15; ++i)
    assert(clock.observe(169. + i * 10, false, i < 8, true) == VoiceClockGuard::keep);
  assert(clock.observe(319, false, false, true) == VoiceClockGuard::restart);
  clock.restarted(319);
  assert(clock.observe(390, true, false, true) == VoiceClockGuard::keep);
  clock.restarted(600);
  for (int i = 1; i < 4; ++i)
    assert(clock.observe(780. + i * 10, false, false, true) == VoiceClockGuard::keep);
  assert(clock.observe(820, false, false, true) == VoiceClockGuard::retire);
  assert(clock.observe(5'180, false, false, true) == VoiceClockGuard::restart);
  VoiceClockGuard cold;
  cold.restarted(0);
  for (int i = 1; i < 4; ++i)
    assert(cold.observe(i * 50., false, false, false) == VoiceClockGuard::keep);
  assert(cold.observe(200, false, false, false) == VoiceClockGuard::retire);

  // Empty renders with a coherent, high lead following a clock dropout:
  // recover a lost period only after the same speaker proved a lower lead.
  VoiceClockGuard plateau;
  for (int i = 1; i <= 80; ++i)
    assert(!plateau.extraPeriod(i * 10., i * 10., 12., true));
  assert(!plateau.extraPeriod(810., 810., 0., false));
  for (int i = 82; i < 122; ++i)
    assert(!plateau.extraPeriod(i * 10., i * 10., 22., true));
  assert(plateau.extraPeriod(1220., 1220., 22., true));
  plateau.restarted(1220.);
  // If a restart does not restore the old clock, further retries are futile.
  for (int i = 1; i <= 800; ++i)
    assert(!plateau.extraPeriod(1220. + i*10., i*10., 22., true));
  VoiceClockGuard slowSpeaker;
  for (int i = 1; i <= 800; ++i)
    assert(!slowSpeaker.extraPeriod(i*10., i*10., 32., true));

  VoiceArrivalPattern cadence;
  constexpr double span = 48 * 2800;
  for (int i = 1; i <= 4; ++i) {
    cadence.observe(span * i, 480, 928);
    assert(cadence.preparing(span * (i + 1) - 960.) == (i == 4));
    assert(!cadence.preparing(span * (i + 1) - 9600.));
  }
  // A skipped recurrence ends the estimate. A 20 ms packet cannot re-arm it.
  assert(!cadence.preparing(span * 5 + 3000));
  cadence.observe(span * 6, 960, 1440);
  assert(!cadence.preparing(span * 7 - 960));
  assert(!VoiceArrivalPattern{}.preparing(1.));

  MicrophonePlayout mic;
  Frame samples{}, output{};
  for (int i = 0; i < 480; ++i)
    samples[i] = .4f * std::sin(i * 3.14159265f / 80);

  // A packet crosses the output deadline with half a period of real
  // voice still available. Match real history, never cross a talkspurt.
  for (int i=0; i<3; ++i) {
    mic.push(samples.data(), 480, 480. * i);
    mic.render(output.data(), i==2 ? 240 : 480, 480. * i + 30.);
  }
  mic.render(output.data(), 480, 1240.);
  assert(mic.timing.repairedSamples >= 240 && mic.timing.underruns == 0);
  assert(mic.buffered() >= 0 && mic.buffered() <= 192);
  const auto repaired = mic.timing.repairedSamples;
  for (float x: output) assert(std::isfinite(x) && std::abs(x) <= .401f);
  for (int i=0; i<6; ++i) mic.render(output.data(), 480, 1720. + i*480.);
  assert(mic.timing.repairedSamples == repaired && mic.timing.silentSamples);
  for (float x: output) assert(x == 0);
  mic.reset();
  mic.timing = {};
  for (int i=0; i<5; ++i) mic.push(samples.data(), 480, 10. * i);
  assert(mic.buffered() == 1440 && mic.timing.discardedSamples == 960);
  mic.reset();
  mic.timing = {};

  // Periodic speech alone may use a quieter third quantum. DC cannot
  // qualify. Both are still one underrun with identical missing samples.
  for (int pitched = 0; pitched < 2; ++pitched) {
    Frame frame = samples;
    if (!pitched) frame.fill(.25f);
    mic.reset();
    mic.timing = {};
    for (int i = 0; i < 3; ++i) {
      mic.push(frame.data(), 480, i * 480. + (i == 1 ? 265. : 0.));
      mic.render(output.data(), 480, i * 480. + 280.);
    }
    for (int i = 3; i < 6; ++i) mic.render(output.data(), 480, i * 480. + 20.);
    float peak = 0;
    for (float x : output) peak = std::max(peak, std::abs(x));
    assert((pitched ? peak > .02f : peak == 0) && peak <= .08f);
    assert(mic.timing.missingSamples == 1440 && mic.timing.underruns == 1);
    assert(mic.timing.silentSamples == (pitched ? 0u : 480u));
    mic.render(output.data(), 480, 2900.);
    for (float x : output) assert(x == 0);
    assert(!mic.timing.repairedSamples);
  }

  mic.reset();
  mic.timing = {};
  // Stable 10 ms input stays on the first available render period.
  mic.reset();
  for (int i = 0; i < 200; ++i) {
    mic.push(samples.data(), 480, i * 480.);
    mic.render(output.data(), 480, i * 480. + 240.);
    assert(mic.buffered() == 0);
    assert(output[110] == samples[110]);
  }
  // Cover one missed callback without replaying a word during a long mute.
  mic.render(output.data(), 480, 200 * 480. + 240.);
  float energy = 0;
  for (float s : output) energy += s*s;
  assert(energy > 1.f);
  mic.render(output.data(), 480, 201 * 480. + 240.);
  mic.render(output.data(), 480, 202 * 480. + 240.);
  for (float s : output) assert(s == 0);

  // A 20 ms Android frame is one arrival and fills two hardware callbacks.
  mic.reset();
  std::array<float, 960> android{};
  std::fill_n(android.begin(), 480, .125f);
  std::fill_n(android.begin()+480, 480, .25f);
  for (int i = 0; i < 100; ++i) {
    mic.push(android.data(), 960, i * 960.);
    mic.render(output.data(), 480, i * 960. + 160.);
    assert(output[479] == .125f && mic.buffered() == 480);
    mic.render(output.data(), 480, i * 960. + 640.);
    assert(output[479] == .25f && mic.buffered() == 0);
  }
  // Silence after a reset cannot contain audio from the previous slot owner.
  mic.push(android.data(), 960, 96000.);
  mic.reset();
  mic.render(output.data(), 480, 96100.);
  for (float s : output) assert(s == 0);

  // A packet sometimes crosses a render boundary. Cover the hole, then
  // release the reserve on the same stream, without unbounded queue growth.
  for (int i=0; i<1400; ++i) {
    if (i < 600 && i % 13 == 6) {
      mic.push(samples.data(), 480, i * 480. - 2.);
      mic.push(samples.data(), 480, i * 480.);
    } else if (i >= 600 || i % 13 != 5) {
      mic.push(samples.data(), 480, i * 480.);
    }
    mic.render(output.data(), 480, i * 480. + 80.);
    assert(mic.buffered() >= 0 && mic.buffered() <= 1920);
    float power = 0;
    for (float s : output) {
      assert(std::isfinite(s) && std::abs(s) <= .401f);
      power += s*s;
    }
    assert(power > 1);
  }
  assert(mic.buffered() <= 192);
  for (int i=0; i<500; ++i) mic.push(android.data(),960,700000.+i);
  assert(mic.buffered() <= 2880);
  mic.render(output.data(),480,800000.);
  assert(mic.buffered() == 0);
  for(float s:output) assert(s == 0);

  // A delayed packet train straddles two callbacks every 50 ms.
  mic.reset();
  mic.timing = {};
  for (int i = 0; i < 1000; ++i) {
    if (i % 5 < 2) mic.push(samples.data(), 480, i * 480.);
    if (i % 5 == 4)
      for (int j = 0; j < 3; ++j) mic.push(samples.data(), 480, i * 480. + j);
    mic.render(output.data(), 480, i * 480. + 48.);
    assert(mic.buffered() <= 960);
  }
  assert(mic.timing.underruns <= 2);
  assert(mic.timing.discardedSamples == 0 && mic.timing.silentSamples == 0);
  for (int i = 1000; i < 1800; ++i) {
    mic.push(samples.data(), 480, i * 480.);
    mic.render(output.data(), 480, i * 480. + 48.);
  }
  assert(mic.buffered() <= 192);
}
