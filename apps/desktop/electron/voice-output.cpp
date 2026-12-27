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
using Samples = std::array<float, period>;
struct Header { uint32_t op, index; double value; };
static_assert(sizeof(Header) == 16);
struct Packet { Samples samples; double at; };
struct Slot {
  std::array<Packet, 3> queue{};
  unsigned read = 0, write = 0, sparePeriods = 0;
  double activate = 0, received = 0;
  float gain = 0, previous = 0;
  bool gap = true;
  void reset() {
    read = write = sparePeriods = 0;
    activate = received = 0;
    gain = previous = 0;
    gap = true;
  }
};
std::array<Slot, maxVoices> voices;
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
    Packet next;
    if (cmd.op == 4) {
      if (!readExact(next.samples.data(), sizeof(Samples))) break;
      // Packet age is relative. A renderer's time origin and the Windows
      // device clock can differ by more than one packet on a busy machine.
      next.at = wallMs() - std::clamp(cmd.value, 0., 30.);
      for (float& s : next.samples)
        s = std::isfinite(s) ? std::clamp(s, -1.f, 1.f) : 0.f;
    }
    std::lock_guard<std::mutex> guard(lock);
    auto& v = voices[cmd.index];
    if (cmd.op == 1) {
      v.activate = cmd.value;
      v.read = v.write;
    } else if (cmd.op == 2 && cmd.value >= 0 && cmd.value <= 4) {
      v.gain = float(cmd.value);
      if (!v.gain) { v.previous = 0; v.read = v.write; v.gap = true; }
    } else if (cmd.op == 3) v.reset();
    else if (cmd.op == 4) {
      v.received = next.at;
      if (!v.activate || !v.gain) continue;
      if (v.write - v.read >= v.queue.size()) ++v.read;
      v.queue[v.write++ % v.queue.size()] = next;
      SetEvent(arrival);
    } else break;
  }
  stopped.store(true);
}

// If a member is very close to the boundary, wait for the packet itself
// instead of quantizing the miss to another whole device period.
bool dueSoon(double now) {
  std::unique_lock<std::mutex> guard(lock, std::try_to_lock);
  if (!guard) return false;
  for (const auto& voice : voices) {
    if (voice.activate && voice.gain && voice.read == voice.write &&
        now - voice.received < 18) return true;
  }
  return false;
}

void mix(float* stereo, double now, double first) {
  std::fill(stereo, stereo + period * 2, 0.f);
  std::unique_lock<std::mutex> guard(lock, std::try_to_lock);
  if (!guard) return;
  for (auto& v : voices) {
    if (!v.gain || !v.activate) continue;
    if (first < v.activate) {
      v.read = v.write;
      continue;
    }
    // A single 10 ms slip can leave a permanent extra packet in front of
    // every word. Catch up only if the newer packet has consistently beaten
    // the deadline. Dropping every pair loses speech near a period boundary.
    const unsigned depth = v.write - v.read;
    const bool early = depth > 1 && now - v.queue[(v.write - 1) % v.queue.size()].at >= 1.5;
    v.sparePeriods = early ? v.sparePeriods + 1 : 0;
    const bool caughtUp = depth > 2 || v.sparePeriods >= 3 ||
      (depth > 1 && now - v.queue[v.read % v.queue.size()].at > 20);
    if (caughtUp) {
      v.read = v.write - 1;
      v.sparePeriods = 0;
    }
    if (v.write != v.read && now - v.queue[v.read % v.queue.size()].at > 24) ++v.read;
    if (v.read == v.write) {
      for (unsigned i = 0; i < 48; i++) stereo[2*i] += (v.previous *= .9f);
      v.previous = 0;
      v.gap = true;
      continue;
    }
    const auto& packet = v.queue[v.read++ % v.queue.size()];
    if (packet.at > now + 5) continue;
    for (unsigned i = 0; i < period; ++i) {
      float s = packet.samples[i] * v.gain;
      if (v.gap && i < 48) s *= i / 48.f;
      else if (caughtUp && i < 48) s += (v.previous - s) * (1.f - i / 48.f);
      stereo[2*i] += s;
      v.previous = s;
    }
    v.gap = false;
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
    RenderPeriodClock timeline;
    RenderClockRecovery stalls;
    unsigned lastReset = 0, validPeriods = 0;
    double previous = 0;
    unsigned late = 0, invalid = 0, nextReport = 36;
    bool confirmed = false, stalledOnOpen = false;
    double stableLead = -1, waitMs = 7.;
    for (unsigned i=0; !stopped.load(); ++i) {
      if (WaitForSingleObject(wake, 100) != WAIT_OBJECT_0) throw E_FAIL;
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
      wait.QuadPart = -static_cast<LONGLONG>(std::max(.1, deadline - wallMs()) * 10000.);
      if (!SetWaitableTimer(timer, &wait, 0, nullptr, nullptr, FALSE) ||
          WaitForSingleObject(timer, 25) != WAIT_OBJECT_0) throw E_FAIL;
      ResetEvent(arrival);
      const double left = deadline + .75 - wallMs();
      if (left > 0.1 && dueSoon(wallMs())) {
        wait.QuadPart = -static_cast<LONGLONG>(left * 10000.);
        HANDLE events[] = {arrival, timer};
        if (!SetWaitableTimer(timer, &wait, 0, nullptr, nullptr, FALSE) ||
            WaitForMultipleObjects(2, events, FALSE, 20) > WAIT_OBJECT_0 + 1) throw E_FAIL;
      }
      UINT32 padding;
      UINT64 position, reference;
      check(client->GetCurrentPadding(&padding));
      if (padding) continue;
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
      if (canReopen && stalledOnOpen && !confirmed && verified && valid && i >= 25 && measured > 35)
        return true;
      // This client has no pending frames (padding was zero above). Reset
      // only our empty stream on the same device. Keep member queues, gain,
      // acknowledgements and the selected gate alive during the new epoch.
      const bool frozen = stalls.observe(start, position * 1000. / frequency, measured, valid, !padding);
      const bool invalidClock = !valid && !warmup && invalid >= 3;
      if (frozen || (invalidClock && (!lastReset || i - lastReset >= 500))) {
        check(client->Stop());
        check(client->Reset());
        check(client->Start());
        written = 0;
        lastReset = i;
        timeline = {};
        stalls.restarted(start);
        validPeriods = invalid = late = 0;
        previous = 0;
        if (confirmed) nextReport = std::min(nextReport, i + 10);
        continue;
      }
      if (valid && verified) {
        if (validPeriods < 4) ++validPeriods;
      } else validPeriods = 0;
      if (valid) { stableLead = measured; invalid = 0; }
      else if (!warmup && ++invalid > 3) throw E_FAIL;
      const double lead = std::max(0., stableLead);
      if (now - start + slip > 9.75) {
        waitMs = std::max(3., waitMs - 1.5);
        if (++late > 3) throw E_FAIL;
      }
      BYTE* dst = nullptr;
      check(render->GetBuffer(period, &dst));
      if (verified && confirmed) mix(reinterpret_cast<float*>(dst), now, now + lead);
      else std::memset(dst, 0, period * 8);
      check(render->ReleaseBuffer(period, 0));
      written += period;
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
