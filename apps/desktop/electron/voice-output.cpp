// Render-only, 48 kHz mono voice packets. The browser retains the ordinary
// audio graph for other formats, endpoint changes and mixer adjustments.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <avrt.h>
#include "render-period-clock.hpp"
#include "voice-playout.hpp"
#include "voice-clock-guard.hpp"
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <fcntl.h>
#include <io.h>

namespace {
using Microsoft::WRL::ComPtr;
constexpr unsigned period = 480;
constexpr unsigned maxVoices = 16;
struct Header { uint32_t op, index; double value; };
static_assert(sizeof(Header) == 16);
struct Packet { std::array<float, 960> samples; int count; double at; };
struct Slot {
  std::array<Packet, 6> queue{};
  unsigned read = 0, write = 0;
  double activate = 0, received = 0;
  float gain = 0;
  bool flush = true;
};
std::array<Slot, maxVoices> voices;
// Only the WASAPI thread accesses playout state. The pipe reader never
// waits for a waveform search or edits a buffer while it is being played.
std::array<MicrophonePlayout, maxVoices> streams;
std::mutex lock;
std::atomic<bool> stopped{false};
HANDLE arrival = nullptr;

double wallMs() {
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER ticks;
  ticks.LowPart = ft.dwLowDateTime;
  ticks.HighPart = ft.dwHighDateTime;
  return (ticks.QuadPart - 116444736000000000ULL) / 10000.;
}
bool readExact(void* data, size_t size) {
  return std::fread(data, 1, size, stdin) == size;
}

void receive() {
  Header cmd;
  while (readExact(&cmd, sizeof(cmd))) {
    if (cmd.index >= maxVoices || !std::isfinite(cmd.value)) break;
    Packet next{};
    const bool pcm = cmd.op == 4 || cmd.op == 5;
    if (pcm) {
      next.count = cmd.op == 4 ? 480 : 960;
      if (!readExact(next.samples.data(), next.count * sizeof(float))) break;
      next.at = wallMs() - std::clamp(cmd.value, 0., 30.);
      for (int i = 0; i < next.count; ++i) {
        float& s = next.samples[i];
        s = std::isfinite(s) ? std::clamp(s, -1.f, 1.f) : 0.f;
      }
    }
    {
      std::lock_guard<std::mutex> guard(lock);
      auto& v = voices[cmd.index];
      if (cmd.op == 1) {
        v.activate = cmd.value;
        v.read = v.write;
        v.flush = true;
      } else if (cmd.op == 2 && cmd.value >= 0 && cmd.value <= 4) {
        v.gain = float(cmd.value);
        if (!v.gain) { v.read = v.write; v.flush = true; }
      } else if (cmd.op == 3) {
        v.activate = v.received = v.gain = 0;
        v.read = v.write;
        v.flush = true;
      } else if (pcm) {
        v.received = next.at;
        if (!v.activate || !v.gain) continue;
        if (v.write - v.read >= v.queue.size()) ++v.read;
        v.queue[v.write++ % v.queue.size()] = next;
      } else break;
    }
    if (pcm) SetEvent(arrival);
  }
  stopped.store(true);
}

// If a member is very close to the boundary, wait for the packet itself
// instead of quantizing the miss to another whole device period.
bool dueSoon(double now) {
  std::unique_lock<std::mutex> guard(lock, std::try_to_lock);
  if (!guard) return false;
  for (unsigned i = 0; i < maxVoices; ++i) {
    const auto& v = voices[i];
    if (v.activate && v.gain && v.read == v.write && streams[i].buffered() < int(period) &&
        now - v.received < 24) return true;
  }
  return false;
}

void mix(float* stereo, double now, double first) {
  std::array<float, maxVoices> levels{};
  {
    // A collision with the reader used to silence every member for 10 ms.
    // Only exchange controls and bounded PCM here, never do DSP or I/O.
    std::lock_guard<std::mutex> guard(lock);
    for (unsigned i = 0; i < maxVoices; ++i) {
      auto& v = voices[i];
      if (v.flush) {
        streams[i].reset();
        streams[i].timing = {};
      }
      if (!v.gain || !v.activate) { v.flush = false; v.read = v.write; continue; }
      // Keep the latest complete packet for handoff. A 20 ms sender may
      // have nothing new for the first 10 ms hardware callback.
      if (v.flush && v.read != v.write) v.read = v.write - 1;
      if (first < v.activate) continue;
      v.flush = false;
      levels[i] = v.gain;
      while (v.read != v.write) {
        const auto& packet = v.queue[v.read++ % v.queue.size()];
        if (packet.at > now + 5 || now - packet.at > 50) {
          streams[i].timing.discardedSamples += packet.count;
          continue;
        }
        streams[i].push(packet.samples.data(), packet.count, packet.at * 48.);
      }
    }
  }
  std::fill_n(stereo, period * 2, 0.f);
  std::array<float, period> mono;
  for (unsigned i = 0; i < maxVoices; ++i) {
    if (!levels[i]) continue;
    streams[i].render(mono.data(), period, now * 48.);
    for (unsigned k = 0; k < period; ++k) stereo[2*k] += mono[k] * levels[i];
  }
  for (unsigned i = 0; i < period; ++i)
    stereo[2*i] = stereo[2*i+1] = std::clamp(stereo[2*i], -1.f, 1.f);
}

void check(HRESULT hr) { if (FAILED(hr)) throw hr; }

ComPtr<IMMDevice> selectedEndpoint(IMMDeviceEnumerator* devices, const std::wstring& name) {
  ComPtr<IMMDevice> result;
  if (name.empty()) {
    check(devices->GetDefaultAudioEndpoint(eRender, eConsole, &result));
    return result;
  }
  // Explicit device: a default-device substitution can leak a private call
  // to the speakers. Only accept one exact match and verify its active PID.
  constexpr PROPERTYKEY friendlyName = {{0xa45c254e,0xdf1c,0x4efd,
    {0x80,0x20,0x67,0xd1,0x46,0xa8,0x50,0xe0}},14};
  ComPtr<IMMDeviceCollection> active;
  check(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &active));
  UINT count;
  check(active->GetCount(&count));
  for (UINT i=0; i<count; ++i) {
    ComPtr<IMMDevice> item;
    ComPtr<IPropertyStore> store;
    check(active->Item(i, &item));
    check(item->OpenPropertyStore(STGM_READ, &store));
    PROPVARIANT property{};
    check(store->GetValue(friendlyName, &property));
    const bool match = property.vt == VT_LPWSTR && property.pwszVal && name == property.pwszVal;
    PropVariantClear(&property);
    if (!match) continue;
    if (result) throw E_FAIL;
    result = item;
  }
  if (!result) throw E_FAIL;
  return result;
}

ComPtr<IAudioSessionControl> findBrowser(IMMDevice* device, DWORD pid) {
  ComPtr<IAudioSessionManager2> mixer;
  check(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_INPROC_SERVER, nullptr,
    reinterpret_cast<void**>(mixer.GetAddressOf())));
  // Opening the AudioService and registering its active session are
  // asynchronous. Keep the existing Web Audio graph audible while waiting
  // for this PID on the *same* endpoint. Ambiguity is never retried here.
  for (int attempt = 0; attempt < 40 && !stopped.load(); ++attempt) {
    ComPtr<IAudioSessionEnumerator> sessions;
    check(mixer->GetSessionEnumerator(&sessions));
    int count;
    check(sessions->GetCount(&count));
    ComPtr<IAudioSessionControl> result;
    for (int i=0; i<count; ++i) {
      ComPtr<IAudioSessionControl> session;
      ComPtr<IAudioSessionControl2> detail;
      DWORD owner = 0;
      AudioSessionState state;
      if (FAILED(sessions->GetSession(i,&session)) || FAILED(session.As(&detail)) ||
          detail->GetProcessId(&owner) != S_OK || owner != pid ||
          FAILED(session->GetState(&state)) || state != AudioSessionStateActive) continue;
      if (result) throw E_FAIL;
      result = session;
    }
    if (result) return result;
    Sleep(20);
  }
  throw E_FAIL;
}

struct Mixer {
  ComPtr<IAudioSessionControl> session;
  ComPtr<ISimpleAudioVolume> volume;
  bool verify(bool starting) {
    if (!volume) check(session.As(&volume));
    AudioSessionState state;
    BOOL muted;
    float level;
    check(session->GetState(&state));
    check(volume->GetMute(&muted));
    check(volume->GetMasterVolume(&level));
    if (muted || level != 1) throw E_FAIL;
    if (starting && state == AudioSessionStateInactive) return false;
    if (state != AudioSessionStateActive) throw E_FAIL;
    return true;
  }
};

struct Sink {
  ComPtr<IMMDeviceEnumerator> devices;
  ComPtr<IMMDevice> device;
  ComPtr<IAudioClient3> client;
  ComPtr<IAudioRenderClient> render;
  ComPtr<IAudioClock> clock;
  Mixer browser, local;
  WAVEFORMATEX* format = nullptr;
  UINT64 frequency = 0;
  HANDLE wake = nullptr, timer = nullptr, mmcss = nullptr;
  ~Sink() {
    if (client) client->Stop();
    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    if (wake) CloseHandle(wake);
    if (timer) CloseHandle(timer);
    CoTaskMemFree(format);
  }

  void open(DWORD pid, const std::wstring& name, IMMDevice* pinned = nullptr) {
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
      IID_PPV_ARGS(&devices)));
    if (pinned) device = pinned;
    else device = selectedEndpoint(devices.Get(), name);
    browser.session = findBrowser(device.Get(), pid);
    browser.verify(true);
    check(device->Activate(__uuidof(IAudioClient3), CLSCTX_INPROC_SERVER, nullptr,
      reinterpret_cast<void**>(client.GetAddressOf())));
    // Follow the engine's current mix rate and period. Never reconfigure it.
    UINT32 frames;
    check(client->GetCurrentSharedModeEnginePeriod(&format, &frames));
    const GUID pcmFloat{3,0,0x10,{0x80,0,0,0xaa,0,0x38,0x9b,0x71}};
    if (frames != period || format->nSamplesPerSec != 48000 || format->nChannels != 2 ||
        format->nBlockAlign != 8 || format->wBitsPerSample != 32 ||
        !(format->wFormatTag == WAVE_FORMAT_IEEE_FLOAT ||
          (format->wFormatTag == WAVE_FORMAT_EXTENSIBLE && format->cbSize >= 22 &&
           reinterpret_cast<WAVEFORMATEXTENSIBLE*>(format)->SubFormat == pcmFloat))) throw E_FAIL;
    check(client->InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, period, format, nullptr));
    wake = CreateEvent(nullptr, FALSE, FALSE, nullptr);
    timer = CreateWaitableTimerExW(nullptr, nullptr, 0x2, TIMER_ALL_ACCESS);
    if (!wake || !timer) throw E_FAIL;
    check(client->SetEventHandle(wake));
    check(client->GetService(IID_PPV_ARGS(&render)));
    check(client->GetService(IID_PPV_ARGS(&clock)));
    check(client->GetService(IID_PPV_ARGS(&local.session)));
    check(clock->GetFrequency(&frequency));
    if (!frequency) throw E_FAIL;
    DWORD index = 0;
    mmcss = AvSetMmThreadCharacteristicsW(L"Audio", &index);
    check(client->Start());
  }

  bool play(bool canReopen) {
    LARGE_INTEGER hz{}, tick{};
    QueryPerformanceFrequency(&hz);
    UINT64 written = 0;
    const auto submit = [&](double now, double first, bool audible) {
      BYTE* dst = nullptr;
      check(render->GetBuffer(period, &dst));
      if (audible) mix(reinterpret_cast<float*>(dst), now, first);
      else std::memset(dst, 0, period * 8);
      check(render->ReleaseBuffer(period, 0));
      written += period;
    };
    RenderPeriodClock timeline;
    RenderClockRecovery stalls;
    VoiceClockGuard clockGuard;
    unsigned lastReset = 0, validPeriods = 0;
    double previous = 0;
    unsigned late = 0, nextReport = 12, nextTiming = 112;
    unsigned timeouts = 0;
    bool confirmed = false, stalledOnOpen = false;
    double stableLead = -1, waitMs = 7.;
    for (unsigned i=0; !stopped.load(); ++i) {
      const DWORD signal = WaitForSingleObject(wake, 60);
      // One missed event is not device removal. Re-verify the endpoint and
      // clock before the next render. Never write while no event is pending.
      if (signal == WAIT_TIMEOUT && ++timeouts < 3) continue;
      if (signal != WAIT_OBJECT_0) throw HRESULT_FROM_WIN32(ERROR_TIMEOUT);
      timeouts = 0;
      const double start = wallMs();
      const double slip = previous ? std::max(0., start - previous - 10.) : 0.;
      previous = start;
      if (i % 100 == 0) {
        if (late == 0) waitMs = std::min(7.5, waitMs + .25);
        late = 0;
      }
      // Defer picking the packet until near the next mixer deadline. This
      // accepts packets arriving during the period without another 10 ms wait.
      // The new helper's own session may stay inactive until its first
      // silent buffer. Never mix or schedule a handoff before both are active.
      const bool warmup = (!confirmed && i < 90) || (lastReset && i - lastReset < 8);
      const bool verified = browser.verify(warmup) && local.verify(warmup);
      const double deadline = start + waitMs - slip;
      LARGE_INTEGER wait{};
      const double remaining = deadline - wallMs();
      if (remaining > .1) {
        wait.QuadPart = -static_cast<LONGLONG>(remaining * 10000.);
        if (!SetWaitableTimer(timer, &wait, 0, nullptr, nullptr, FALSE) ||
            WaitForSingleObject(timer, 25) == WAIT_FAILED) throw E_FAIL;
      }
      ResetEvent(arrival);
      // When an otherwise healthy speaker would run dry, spend only the
      // slack left in this engine period. Waking on arrival does not change
      // the hardware presentation deadline or add a permanent queue.
      // Keep two milliseconds for the device call, a wake-up overshoot
      // and mixing. Missing a render period costs more than the fraction
      // of a packet we can still collect here.
      const double budget = waitMs + (late == 0 && confirmed && stableLead > 3.0 ? .65 : .25);
      const double lastPickup = start + std::min(8., budget) - slip;
      const double left = lastPickup - wallMs();
      if (left > .1 && dueSoon(wallMs())) {
        wait.QuadPart = -static_cast<LONGLONG>(left * 10000.);
        HANDLE events[] = {arrival, timer};
        if (!SetWaitableTimer(timer, &wait, 0, nullptr, nullptr, FALSE) ||
            WaitForMultipleObjects(2, events, FALSE, 20) == WAIT_FAILED) throw E_FAIL;
      }
      UINT32 padding;
      UINT64 position, reference;
      check(client->GetCurrentPadding(&padding));
      if (padding) {
        // A pre-empted callback may have crossed a whole device period
        // while the previous block is still queued. Back off on that
        // path too, not only after successful writes.
        waitMs = std::max(3., waitMs - 1.);
        ++late;
        continue;
      }
      const HRESULT status = clock->GetPosition(&position, &reference);
      check(status);
      QueryPerformanceCounter(&tick);
      const double age = tick.QuadPart * 1000. / hz.QuadPart - reference / 10000.;
      const double raw = written * 1000. / 48000 - position * 1000. / frequency - age;
      const bool fresh = status == S_OK && age >= -1 && age < 15;
      const double measured = timeline.observe(tick.QuadPart * 1000. / hz.QuadPart, raw, fresh, padding);
      const double now = wallMs();
      // Position and timestamp must describe one coherent observation.
      // Ignore an isolated invalid clock read; never arm a cutover on it.
      const bool valid = fresh && position && measured > 0 && measured <= 400;
      // Some drivers consume silence for many callbacks before their
      // position leaves zero. Measure a fresh client once on the same warm
      // device, rather than reporting this startup debt as render latency.
      if (!position && written >= 3 * period) stalledOnOpen = true;
      // Do not authorize a warm device from an unverified high-lead epoch.
      if (canReopen && stalledOnOpen && !confirmed && i < 25 && measured > 35) nextReport = 25;
      if (canReopen && stalledOnOpen && !confirmed && verified && valid && i >= 25 && measured > 35)
        return true;
      // This client has no pending frames (padding was zero above). Reset
      // only our empty stream on the same device. Keep member queues, gain,
      // acknowledgements and the selected gate alive during the new epoch.
      const bool frozen = stalls.observe(start, position * 1000. / frequency, measured, valid, !padding);
      const double monotonic = tick.QuadPart * 1000. / hz.QuadPart;
      const auto action = clockGuard.observe(monotonic, valid, warmup, confirmed);
      if (action == VoiceClockGuard::retire) throw E_FAIL;
      const bool extra = clockGuard.extraPeriod(monotonic, position * 1000. / frequency,
                                                 measured, confirmed && verified && valid);
      if (frozen || extra || action == VoiceClockGuard::restart) {
        check(client->Stop());
        check(client->Reset());
        written = 0;
        // A restart with an empty buffer otherwise skips this entire period.
        // Prime only the already selected, verified endpoint. Do not assume
        // an advance from the failed clock for a member awaiting handoff.
        if (confirmed && verified) {
          const double at = wallMs();
          submit(at, at, true);
        }
        check(client->Start());
        lastReset = i;
        timeline = {};
        stalls.restarted(start);
        clockGuard.restarted(monotonic);
        validPeriods = late = 0;
        previous = 0;
        if (confirmed) nextReport = std::min(nextReport, i + 10);
        continue;
      }
      if (valid && verified) {
        if (validPeriods < 4) ++validPeriods;
      } else validPeriods = 0;
      if (valid) stableLead = measured;
      const double lead = std::max(0., stableLead);
      if (now - start + slip > 8.8) {
        waitMs = std::max(3., waitMs - 1.5);
        // A delayed thread can still have a healthy draining endpoint.
        // Tighten the next deadline; only device/clock errors retire the sink.
        ++late;
      }
      submit(now, now + lead, verified && confirmed);
      if (validPeriods >= 4 && i >= nextReport) {
        confirmed = true;
        nextReport = i + 20;
        unsigned flowing = 0;
        {
          std::lock_guard<std::mutex> guard(lock);
          for (unsigned j=0; j<voices.size(); ++j)
            if (now - voices[j].received < 100) flowing |= 1u << j;
        }
        std::printf("%.3f %u\n", lead, flowing);
        if (i >= nextTiming) {
          nextTiming = i + 100;
          for (unsigned j = 0; j < streams.size(); ++j) {
            auto& t = streams[j].timing;
            if ((flowing & (1u << j)) || t.underruns || t.discardedSamples || t.repairedSamples)
              std::printf("v %u %u %u %u %u %u\n", j, t.underruns, t.missingSamples,
                t.silentSamples, t.discardedSamples, t.repairedSamples);
            t = {};
          }
        }
        std::fflush(stdout);
      }
    }
    return false;
  }
};
}

int main(int argc, char** argv) {
  if (argc != 2) return 1;
  char* end = nullptr;
  const auto pid = std::strtoul(argv[1], &end, 10);
  if (!pid || !end || *end) return 1;
  _setmode(_fileno(stdin), _O_BINARY);
  Header init;
  if (!readExact(&init, sizeof(init)) || init.op != 0 || init.index > 256) return 1;
  std::wstring name(init.index, L'\0');
  if (!name.empty() && !readExact(name.data(), name.size() * sizeof(wchar_t))) return 1;
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
  arrival = CreateEvent(nullptr, FALSE, FALSE, nullptr);
  if (!arrival) return 1;
  int result = 0;
  std::thread reader(receive);
  try {
    Sink sink;
    sink.open(pid, name);
    if (sink.play(true) && !stopped.load()) {
      Sink warm;
      warm.open(pid, name, sink.device.Get());
      check(sink.client->Stop());
      warm.play(false);
    }
  } catch (HRESULT error) {
    std::fprintf(stderr, "wasapi:%08lx\n", static_cast<unsigned long>(error));
    std::fflush(stderr);
    result = 2;
  } catch (...) { result = 2; }
  CoUninitialize();
  if (!stopped.load()) {
    // The renderer may still own the pipe. Never wait on a blocked stdin
    // read after an endpoint fails.
    ExitProcess(result);
  }
  reader.join();
  CloseHandle(arrival);
  return result;
}
