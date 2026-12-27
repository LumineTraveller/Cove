#include "../electron/voice-playout.hpp"
#include <array>
#include <cassert>
#include <cmath>

using Frame = std::array<float, 480>;

int main() {
  MicrophonePlayout mic;
  Frame samples{}, output{};
  for (int i = 0; i < 480; ++i)
    samples[i] = .4f * std::sin(i * 3.14159265f / 80);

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
}
