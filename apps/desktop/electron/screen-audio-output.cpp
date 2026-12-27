// Optional render-only mode of the Windows screen helper. The pipe carries
// decoded stereo from the existing authenticated screen track, never a device
// name, endpoint selector or compressed media. No device is opened for capture.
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
#include <thread>

namespace {
using Microsoft::WRL::ComPtr;
constexpr unsigned block = 480;
// At most 210 ms of already scheduled Web Audio can be in flight during
// a device handoff. This bound is not a steady-state playout target.
constexpr unsigned slots = 32;
constexpr unsigned maxHandoffBlocks = 21;
struct Packet {
  double receivedAt, deliveredAt;
  float samples[2 * block];  // planar, 48 kHz
};
static_assert(sizeof(Packet) == 3856);
struct Command {
  uint32_t op;
  uint32_t value;
  double time;
};
static_assert(sizeof(Command) == 16);

class EndpointWatch final : public IMMNotificationClient, public IAudioSessionEvents {
  std::atomic<ULONG> references{1};
public:
  std::atomic<bool> changed{false};
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** value) override {
    if (!value) return E_POINTER;
    *value = nullptr;
    if (id == __uuidof(IUnknown) || id == __uuidof(IMMNotificationClient))
      *value = static_cast<IMMNotificationClient*>(this);
    else if (id == __uuidof(IAudioSessionEvents))
      *value = static_cast<IAudioSessionEvents*>(this);
    else return E_NOINTERFACE;
    AddRef();
    return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG n = --references;
    if (!n) delete this;
    return n;
  }
  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
    if (flow == eRender && role == eConsole) changed.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDisplayNameChanged(LPCWSTR, LPCGUID) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnIconPathChanged(LPCWSTR, LPCGUID) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnSimpleVolumeChanged(float level, BOOL mute, LPCGUID) override {
    if (mute || level != 1) changed.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnChannelVolumeChanged(DWORD, float*, DWORD, LPCGUID) override {
    changed.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnGroupingParamChanged(LPCGUID, LPCGUID) override { changed.store(true); return S_OK; }
  HRESULT STDMETHODCALLTYPE OnStateChanged(AudioSessionState state) override {
    if (state != AudioSessionStateActive) changed.store(true);
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnSessionDisconnected(AudioSessionDisconnectReason) override {
    changed.store(true);
    return S_OK;
  }
};

void check(HRESULT result) { if (FAILED(result)) throw result; }
struct Device {
  ComPtr<IMMDeviceEnumerator> devices;
  ComPtr<EndpointWatch> watch;
  ComPtr<IAudioClient3> client;
  ComPtr<IAudioRenderClient> render;
  ComPtr<IAudioClock> clock;
  HANDLE wake = nullptr;
  HANDLE mmcss = nullptr;
  WAVEFORMATEX* format = nullptr;
  UINT32 capacity = 0;
  UINT64 frequency = 0;
  bool listening = false;
  ComPtr<IAudioSessionControl> browser, helper;
  ~Device() {
    if (browser) browser->UnregisterAudioSessionNotification(watch.Get());
    if (helper) helper->UnregisterAudioSessionNotification(watch.Get());
    if (client) client->Stop();
    if (listening) devices->UnregisterEndpointNotificationCallback(watch.Get());
    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    if (wake) CloseHandle(wake);
    CoTaskMemFree(format);
  }
  // A helper can have its own entry in the Windows volume mixer. Require
  // the active Cove audio service on this very endpoint, and never bypass
  // an application-specific level or mute. Do not modify either session.
  void monitor(IAudioSessionControl* session) {
    check(session->RegisterAudioSessionNotification(watch.Get()));
    AudioSessionState state;
    check(session->GetState(&state));
    ComPtr<ISimpleAudioVolume> volume;
    check(session->QueryInterface(IID_PPV_ARGS(&volume)));
    BOOL mute = FALSE;
    float level = 0;
    check(volume->GetMute(&mute));
    check(volume->GetMasterVolume(&level));
    if (state != AudioSessionStateActive || mute || level != 1) throw E_FAIL;
  }
  void verifyMixer(IMMDevice* endpoint, DWORD pid) {
    ComPtr<IAudioSessionManager2> mixer;
    ComPtr<IAudioSessionEnumerator> sessions;
    check(endpoint->Activate(__uuidof(IAudioSessionManager2), CLSCTX_INPROC_SERVER, nullptr,
                             reinterpret_cast<void**>(mixer.GetAddressOf())));
    check(mixer->GetSessionEnumerator(&sessions));
    int count = 0;
    check(sessions->GetCount(&count));
    for (int i=0; i<count; ++i) {
      ComPtr<IAudioSessionControl> session;
      ComPtr<IAudioSessionControl2> detail;
      DWORD owner = 0;
      AudioSessionState state;
      if (FAILED(sessions->GetSession(i, &session)) || FAILED(session.As(&detail)) ||
          detail->GetProcessId(&owner) != S_OK || owner != pid ||
          FAILED(session->GetState(&state)) || state != AudioSessionStateActive) continue;
      if (browser) throw E_FAIL;
      browser=session;
    }
    if (!browser) throw E_FAIL;
    monitor(browser.Get());
    check(client->GetService(IID_PPV_ARGS(&helper)));
    monitor(helper.Get());
  }
  void restartEmptyStream() {
    // Only this stream is reset. Keep the browser session and endpoint
    // observers active. Recheck the helper's mute and level before writing.
    check(helper->UnregisterAudioSessionNotification(watch.Get()));
    check(client->Stop());
    check(client->Reset());
    check(client->Start());
    monitor(helper.Get());
  }
  void open(DWORD pid) {
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                           IID_PPV_ARGS(&devices)));
    watch.Attach(new EndpointWatch());
    check(devices->RegisterEndpointNotificationCallback(watch.Get()));
    listening = true;
    ComPtr<IMMDevice> endpoint;
    check(devices->GetDefaultAudioEndpoint(eRender, eConsole, &endpoint));
    check(endpoint->Activate(__uuidof(IAudioClient3), CLSCTX_INPROC_SERVER, nullptr,
                             reinterpret_cast<void**>(client.GetAddressOf())));
    check(client->GetMixFormat(&format));
    // Never change the device format or shared engine period. Other output
    // layouts, non-default devices and resampling stay in Web Audio.
    const GUID floatPCM{3, 0, 0x0010, {0x80,0,0,0xaa,0,0x38,0x9b,0x71}};
    const bool floating = format->wFormatTag == WAVE_FORMAT_IEEE_FLOAT ||
      (format->wFormatTag == WAVE_FORMAT_EXTENSIBLE && format->cbSize >= 22 &&
       reinterpret_cast<WAVEFORMATEXTENSIBLE*>(format)->SubFormat == floatPCM);
    if (!floating || format->nSamplesPerSec != 48000 || format->nChannels != 2 ||
        format->nBlockAlign != 8 || format->wBitsPerSample != 32) throw E_INVALIDARG;
    WAVEFORMATEX* current = nullptr;
    UINT32 period = 0;
    check(client->GetCurrentSharedModeEnginePeriod(&current, &period));
    const bool matching = current && current->nSamplesPerSec == 48000 && period == block;
    CoTaskMemFree(current);
    if (!matching) throw E_INVALIDARG;
    check(client->InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, block, format, nullptr));
    wake = CreateEvent(nullptr, FALSE, FALSE, nullptr);
    if (!wake) throw E_FAIL;
    check(client->SetEventHandle(wake));
    check(client->GetBufferSize(&capacity));
    if (capacity < block) throw E_FAIL;
    check(client->GetService(IID_PPV_ARGS(&render)));
    check(client->GetService(IID_PPV_ARGS(&clock)));
    check(clock->GetFrequency(&frequency));
    if (!frequency) throw E_FAIL;
    DWORD index = 0;
    mmcss = AvSetMmThreadCharacteristicsW(L"Audio", &index);
    check(client->Start());
    verifyMixer(endpoint.Get(), pid);
  }
};

// The browser's render quantum runs ahead of the endpoint. Keep the
// output it has already mixed for the same upcoming deadline. A fallback
// never waits for a sample and cannot advance the primary media cursor.
struct WebCover {
  struct Chunk { double at; uint32_t through = 0; float pcm[2 * block]; };
  std::array<Chunk, slots> ring{};
  std::atomic<unsigned> head{0}, tail{0};
  bool active = false;
  unsigned offset = 0;
  float previous[2]{};
  uint64_t through = 0;

  void push(const Chunk& chunk) {
    const auto n = tail.load();
    if (n - head.load() >= slots) return;
    ring[n % slots] = chunk;
    tail.store(n + 1);
  }
  void expire(double at) {
    if (active) return;
    unsigned h = head.load();
    const unsigned t = tail.load();
    while (h != t && ring[h % slots].at < at - 12.) ++h;
    head.store(h);
  }
  bool needsChunk() const {
    // A fractional overlap consumes the end of one period and the start
    // of the next. Waiting only for the first chunk can strand this cursor.
    return active && tail.load() - head.load() < (offset ? 2u : 1u);
  }
  bool render(float* out, double at, double gain, double end) {
    const unsigned t = tail.load();
    unsigned h = head.load();
    if (h == t) return false;
    if (!active) {
      while (t - h > 1 && ring[(h + 1) % slots].at <= at) ++h;
      const double delta = at - ring[h % slots].at;
      if (!std::isfinite(delta) || delta < -1. || delta > 11.) return false;
      offset = static_cast<unsigned>(std::clamp(std::round(delta * 48.), 0., 479.));
    }
    const auto& a = ring[h % slots];
    if (std::abs(a.at + offset / 48. - at) > 6.) return false;
    if (offset && (t - h < 2 || std::abs(ring[(h + 1) % slots].at - a.at - 10.) > 4.)) return false;
    const auto& b = offset ? ring[(h + 1) % slots] : a;
    for (unsigned i = 0; i < block; ++i) {
      const auto pos = offset + i;
      const auto& chunk = pos >= block ? b : a;
      const auto blend = active ? 1.f : std::min(1.f, (i + 1) / 64.f);
      const double fade = end > 0 ? std::clamp((end - at - i/48.) / 5., 0., 1.) : 1.;
      for (unsigned c = 0; c < 2; ++c) {
        const float value = chunk.pcm[pos % block + c * block] * static_cast<float>(gain);
        out[2*i+c] = gain > 0 ? (value * blend + previous[c] * (1 - blend)) * static_cast<float>(fade) : 0.f;
      }
    }
    through = 0;
    if (a.through && (!offset || (b.through && std::abs(double(b.through) - a.through - block) <= 1.)))
      through = uint64_t(a.through) + offset;
    head.store(h + 1);
    active = true;
    return true;
  }
};

struct Pipe {
  WebCover cover;
  std::atomic<bool> covering{false};
  HANDLE arrived = CreateEvent(nullptr, FALSE, FALSE, nullptr);
  HANDLE deadline = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                                            TIMER_MODIFY_STATE | SYNCHRONIZE);
  std::atomic<bool> waiting{false};
  ~Pipe() {
    if (deadline) CloseHandle(deadline);
    if (arrived) CloseHandle(arrived);
  }
  // SPSC: the render callback never reads the IPC pipe or allocates.
  std::array<Packet, slots> ring{};
  std::atomic<unsigned> head{0}, tail{0};
  std::atomic<bool> closed{false}, ready{false};
  std::atomic<double> audibleAt{0}, silentAt{0}, gain{0}, webOrigin{0};
  std::atomic<int> state{0};
  std::atomic<double> age{0};
  std::atomic<uint32_t> gaps{0};
};
bool readExact(void* out, DWORD size) {
  auto* p = static_cast<BYTE*>(out);
  while (size) {
    DWORD n = 0;
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), p, size, &n, nullptr) || !n) return false;
    size -= n;
    p += n;
  }
  return true;
}
struct WallClock {
  double scale, offset;
  WallClock() {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    scale = 1000.0 / f.QuadPart;
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    ULARGE_INTEGER ticks;
    ticks.HighPart = ft.dwHighDateTime;
    ticks.LowPart = ft.dwLowDateTime;
    offset = (ticks.QuadPart - 116444736000000000ULL) / 10000.0 - mono();
  }
  double mono() const {
    LARGE_INTEGER c;
    QueryPerformanceCounter(&c);
    return scale * c.QuadPart;
  }
  double now() const { return offset + mono(); }
};

// Slow drift is corrected across an entire quantum. This filter is only
// evaluated for a one-sample correction, never at equal clock rates.
struct AudioRate {
  double sum = 0, phase = 0, rate = 0;
  int periods = 0;
  unsigned minimum = UINT32_MAX;
  double slack = 1000;
  bool align = false;
  bool quietHeadroom = false;
  int step(unsigned available, unsigned offset = 0, double margin = 0) {
    if (available < 3 * block || margin < 24.) quietHeadroom = false;
    slack = std::min(slack, margin);
    minimum = std::min(minimum, available);
    sum += available;
    if (++periods == 100) {
      const double mean = sum / periods;
      // Reclaim a complete period only if every callback in this second had
      // at least two spare periods and over two periods of arrival margin.
      quietHeadroom = minimum >= 3 * block && slack >= 24.;
      // A complete period of headroom is necessary for a late callback.
      // A non-integral packet cursor already needs the next packet for
      // every device period. Moving to its edge uses exactly that same
      // packet and no later one. Hold the edge until a full spare period
      // has been observed, not just the average depth of a partial packet.
      align = false;
      if (minimum < 540 && mean < 1040 && slack < 3.0)
        rate = std::max(-.6, (mean - 1040) / 400.);
      else if (minimum >= 3 * block && slack >= 15.) {
        // Reclaim measured handoff debt continuously on both channels.
        // The same fractional-delay filter is used at every sample, with
        // no whole packet skip, including when crossing a ring boundary.
        rate = minimum >= 4 * block && slack >= 26. ? 3. : 2.;
      } else if (offset && slack >= 3.0 && rate >= 0) {
        rate = 1.;
        align = true;
      } else if (minimum >= 2 * block && mean >= 2 * block && slack >= 14.)
        rate = 1.;
      else rate = 0;
      slack = 1000;
      sum = periods = 0;
      minimum = UINT32_MAX;
    }
    // Never carry a correction debt across a full or empty render period.
    phase = rate ? std::clamp(phase + rate, -1.6, 3.) : 0;
    if (rate > 0 && (margin < 2. || (align && !offset) ||
        (!align && (available < 2 * block || margin < 9.)))) phase = rate = 0;
    if (std::abs(phase) < 1 || available <= block) return 0;
    const int slip = phase > 0 ? std::min(int(phase), int(available-block)) : -1;
    phase -= slip;
    return slip;
  }
};

// While silent, map each 10 ms RTP slot to the time its decoded samples
// actually became available. A fixed packet count gives anywhere from zero
// to one extra period depending on the phase of the two device clocks.
struct Onset {
  std::array<double, 120> times{};
  unsigned sampled = 0, next = 0;
  void observe(const Pipe& pipe) {
    unsigned end = pipe.tail.load();
    for (; next < end; ++next) {
      const Packet& packet = pipe.ring[next % slots];
      times[sampled++ % times.size()] = packet.deliveredAt - next*10.;
    }
  }
  int reserve(double now) const {
    if (sampled < times.size()) return 0;
    auto sorted = times;
    std::sort(sorted.begin(), sorted.end());
    const double median=sorted[sorted.size()/2];
    const double high=sorted.back();
    // Reserve enough time for the observed arrival jitter and a late
    // callback. Skip the optional route if the link needs a deeper buffer.
    const bool regular = high - sorted.front() <= 5.;
    const double budget = regular ? std::max(median+8., high+4.) : std::max(median+13., high+4.);
    const int n = int(next) - static_cast<int>(std::floor((now-budget)/10.));
    return n >= (regular ? 1 : 2) && n <= 4 ? n : 0;
  }
};

// A one-sample clock correction is a fractional delay across this block.
// Use a normalized Blackman-Harris windowed sinc. The window stays inside
// the same samples as the original correction, even across a ring wrap.
constexpr unsigned radius = 24;
constexpr unsigned phases = block - 2 * radius - 1;
using Kernel = std::array<float, radius * 2>;
const auto& corrections() {
  static const auto table = [] {
    std::array<Kernel, phases> result{};
    constexpr double pi = 3.141592653589793;
    for (unsigned i = 0; i < phases; ++i) {
      const double phase = i / double(phases - 1);
      double sum = 0;
      for (unsigned j = 0; j < 2 * radius; ++j) {
        const double x = pi * (double(j) + 1 - radius - phase);
        const double t = x / radius;
        const double window = .35875 + .48829*std::cos(t) + .14128*std::cos(2*t) + .01168*std::cos(3*t);
        const double weight = window * (x == 0 ? 1 : std::sin(x) / x);
        result[i][j] = static_cast<float>(weight);
        sum += weight;
      }
      for (float& value : result[i]) value = static_cast<float>(value / sum);
    }
    return result;
  }();
  return table;
}

struct Cursor {
  Pipe& pipe;
  unsigned offset = 0;
  unsigned index = 0;
  unsigned remaining() const { return (pipe.tail.load() - index) * block - offset; }
  void consume(unsigned n) {
    offset += n;
    index += offset / block;
    offset %= block;
    pipe.head.store(index);
  }
  bool rejoin(uint64_t through) {
    const uint64_t current = uint64_t(index)*block + offset;
    if (through < current || !through || through-current+block > remaining()) return false;
    consume(static_cast<unsigned>(through-current));
    return true;
  }
  const Packet& front() const { return pipe.ring[index % slots]; }
  float read(unsigned n, unsigned channel) const {
    n += offset;
    return pipe.ring[(index + n / block) % slots].samples[n % block + channel * block];
  }
  bool repeatedSilence() const {
    // The Opus decoder may emit identical, extremely small non-zero
    // samples for digital silence. Require three identical periods on
    // both channels. Never classify quiet music or speech by loudness.
    if (remaining() < 3 * block) return false;
    for (unsigned i = 0; i < block; ++i) {
      for (unsigned c = 0; c < 2; ++c) {
        const float sample = read(i, c);
        if (std::abs(sample) > 1.e-30f || sample != read(i + block, c) ||
            sample != read(i + 2 * block, c)) return false;
      }
    }
    return true;
  }
  // Stereo synchronous overlap-add, only on already buffered PCM.
  // Search sparsely, then validate every sample in both channels. Unlike
  // independent L/R searches this cannot move the stereo image. A transient
  // or an uncorrelated channel leaves the continuous rate correction in use.
  static constexpr unsigned overlapSize = 192, maxAdvance = 384;
  unsigned matchingSpan(unsigned limit, unsigned& start) const {
    if (limit < 96 || remaining() < 3*block) return 0;
    limit = std::min(limit, maxAdvance);
    unsigned best = 0;
    double smallest = .045;
    // Three possible positions inside the current block. Prefer the centre
    // when two matches are equally good. Never search into the next write.
    for (unsigned at : {144u, 48u, 240u}) {
      for (unsigned step=96; step<=limit; ++step) {
        double energy=0, error=0;
        for (unsigned k=at; k<at+overlapSize; k+=6) {
          for (unsigned ch=0; ch<2; ++ch) {
            const double a=read(k,ch), b=read(k+step,ch);
            energy += a*a + b*b;
            error += (a-b)*(a-b);
          }
        }
        if (energy > 1e-12 && error < smallest*energy) {
          best = step;
          start = at;
          smallest = error / energy;
        }
      }
    }
    if (!best) return 0;
    for (unsigned ch=0; ch<2; ++ch) {
      double energy=0, error=0, peak=0, mismatch=0, slope=0;
      for (unsigned k=start; k<start+overlapSize; ++k) {
        const double a=read(k,ch), b=read(k+best,ch);
        energy += a*a + b*b;
        error += (a-b)*(a-b);
        peak = std::max(peak,std::max(std::abs(a),std::abs(b)));
        mismatch = std::max(mismatch,std::abs(a-b));
        slope = std::max({slope,std::abs(a-read(k-1,ch)),std::abs(b-read(k+best-1,ch))});
      }
      if (error > .045*energy || mismatch > .5*peak) return 0;
      // An isolated onset between the two similar windows is not
      // redundant. Protect both the amplitude and the attack in each channel.
      for (unsigned k=start+overlapSize; k<start+best; ++k) {
        const double value=read(k,ch);
        if (std::abs(value) > 1.1*peak || std::abs(value-read(k-1,ch)) > 1.2*slope) return 0;
      }
    }
    return best;
  }
  void render(float* out, int slip, double volume, double at, double begin, double end,
              unsigned advance = 0, unsigned overlapStart = 144) const {
    const auto* table = slip ? &corrections() : nullptr;
    for (unsigned i=0; i<block; ++i) {
      const double t = at + i / 48.;
      const double start = std::clamp((t - begin) / 5., 0., 1.);
      const float factor = static_cast<float>(volume * std::min(start,
        end > 0 ? std::clamp((end - t) / 5., 0., 1.) : 1.));
      float l, r;
      if (advance) {
        const float f = std::clamp((float(i)-overlapStart)/(overlapSize-1),0.f,1.f);
        const float fade = f*f*(3.f-2.f*f);
        const float x = read(i,0), y = read(i,1);
        l = x + (read(i+advance,0)-x)*fade;
        r = y + (read(i+advance,1)-y)*fade;
      } else if (!slip || i < radius) { l = read(i, 0); r = read(i, 1); }
      else if (i >= radius + phases) { l = read(i + slip, 0); r = read(i + slip, 1); }
      else {
        const unsigned phase = (i - radius) * unsigned(std::abs(slip));
        const unsigned from = i - radius + (slip > 0 ? 1 + phase / (phases - 1) : 0);
        const auto& taps = (*table)[slip > 0 ? phase % (phases - 1) : phases - 1 - phase];
        l = r = 0;
        // A window spans at most two packets. Resolve the ring boundary
        // once per contiguous run, not for each tap and channel.
        for (unsigned k = 0; k < taps.size();) {
          const auto pos = offset + from + k;
          const auto* pcm = pipe.ring[(index + pos / block) % slots].samples + pos % block;
          const auto count = std::min(unsigned(taps.size()) - k, block - pos % block);
          for (unsigned j = 0; j < count; ++j) {
            l += pcm[j] * taps[k+j];
            r += pcm[block + j] * taps[k+j];
          }
          k += count;
        }
      }
      out[2*i] = l*factor;
      out[2*i+1] = r*factor;
    }
  }
};
// Only accelerate the measured excess accumulated at a handoff. No
// look-ahead is added. At most 5% while far behind, taper to 2.5%, then
// leave the last period to slow drift compensation. Leave a full spare
// period and the time margin of the latest arriving packet intact.
struct HandoffCatchUp {
  unsigned excess = 0, credit = 0, cooldown = 0, at = 144;
  void start(unsigned samples) {
    excess = samples;
    credit = cooldown = 0;
  }
  unsigned plan(const Cursor& q, double margin) {
    if (excess <= block || q.remaining() < 3*block || margin < 14.) {
      credit = 0;
      return 0;
    }
    credit = std::min(Cursor::maxAdvance, credit + (excess >= 5*block ? 24u : 12u));
    if (cooldown) { --cooldown; return 0; }
    const unsigned limit = std::min({credit, excess-block,
      static_cast<unsigned>(std::min(10.,margin-10.)*48.)});
    if (limit < 96) return 0;
    const unsigned step = q.matchingSpan(limit,at);
    cooldown = step ? 4 : 2;
    credit -= step;
    excess -= step;
    return step;
  }
  void used(int slip) {
    if (slip > 0) {
      excess -= std::min(excess,unsigned(slip));
      credit -= std::min(credit,unsigned(slip));
    }
  }
};
// While muted, align to the worklet's exact sample. The new clock is
// faster, so its cursor is normally ahead. Wait on silent periods rather
// than jumping over unplayed source samples when enabling the output.
struct Handoff {
  bool aligned = false;
  unsigned allowance = 0;
  int settle(const Cursor& q, double at, double origin) {
    const double delta = (at - origin) * 48. - double(q.index)*block - q.offset;
    if (!std::isfinite(delta) || delta < -double(maxHandoffBlocks)*block || delta > 0) return -1;
    allowance = std::max(allowance, static_cast<unsigned>(std::ceil(-delta / block)));
    const int count = int(block) + int(std::round(delta));
    if (count < 0) return 0;
    aligned = true;
    return count;
  }
};

// A second wakeup during device startup can leave one complete silent
// period in the shared engine indefinitely. Only while priming, wait for
// that queued silence to drain instead of adding the same period again.
// A slow clock alone (e.g. Bluetooth) is not proof of queued silence.
class ScreenOutputPreroll {
  std::uint64_t last = 0;
  unsigned steady = 0;
  bool adjusted = false;
 public:
  bool drain(unsigned padding, double lead, std::uint64_t position) {
    if (adjusted) return false;
    const bool advancing = last && position > last;
    last = position;
    if (!advancing || padding != block || !(lead >= 26. && lead <= 34.)) {
      steady = 0;
      return false;
    }
    if (++steady < 3) return false;
    adjusted = true;
    return true;
  }
};

enum class Startup { RetryWarmEndpoint };

void play(Pipe& p, DWORD pid, bool mayReopen = true) {
  (void)corrections(); // Prepare once, before starting the device clock.
  Device device;
  device.open(pid);
  const WallClock clock;
  Cursor q{p};
  AudioRate drift;
  Handoff transition;
  HandoffCatchUp catchUp;
  unsigned steady = 0, dry = 0, covered = 0;
  double lastRejoin = -1e9;
  Onset onset;
  UINT64 written = 0;
  ScreenOutputPreroll preroll;
  RenderPeriodClock timeline;
  RenderClockRecovery recovery;
  double lastGoodLead = 0;
  bool started = false, stalledOnOpen = false;
  while (!p.closed && !device.watch->changed) {
    if (WaitForSingleObject(device.wake, p.ready ? 120 : 1500) != WAIT_OBJECT_0) return;
    UINT32 padding;
    check(device.client->GetCurrentPadding(&padding));
    if (padding > device.capacity || device.capacity-padding < block) continue;
    UINT64 position, qpc;
    const auto result = device.clock->GetPosition(&position, &qpc);
    check(result);
    const double now = clock.now();
    const double age = now - (clock.offset + qpc/10000.);
    const double raw = written/48. - position/(device.frequency/1000.) - age;
    const bool fresh = result == S_OK && age >= -1 && age < 15;
    const double ahead = timeline.observe(now, raw, fresh, padding);
    const bool valid = fresh && position && ahead > 0 && ahead <= 400;
    const bool restart = recovery.observe(now, position / (device.frequency / 1000.), ahead, valid, !padding);
    if (p.ready && restart && !device.watch->changed) {
      device.restartEmptyStream();
      recovery.restarted(now);
      timeline = {};
      written = 0;
      continue;
    }
    const bool healthy = ahead > 0 && ahead <= 34;
    if (healthy && fresh && position) lastGoodLead = ahead;
    // A stopped device position is not a usable timestamp for the gate.
    // Retain its last verified offset briefly while the engine recovers.
    const bool holding = p.ready && !healthy && !padding && lastGoodLead > 0 && recovery.recovering(now);
    const double at = now + (holding ? lastGoodLead : ahead);
    if (!p.ready && !started && !p.audibleAt && preroll.drain(padding, ahead, result == S_OK ? position : 0))
      continue;
    if (!position && written >= 3*block) stalledOnOpen = true;
    if (!p.ready && mayReopen && stalledOnOpen && written >= 25*block && ahead > 34 && !device.watch->changed)
      throw Startup::RetryWarmEndpoint;
    if (!p.ready && written >= 20*block && healthy && result == S_OK && position && age >= -1 && age < 15)
      p.ready.store(true);
    // Some cold endpoints start moving immediately but retain an invalid
    // epoch. Re-open once while the device is still completely silent.
    if (!p.ready && mayReopen && written >= 35*block && !device.watch->changed)
      throw Startup::RetryWarmEndpoint;
    if (!started) onset.observe(p);
    // Probe with real packet timings and inaudible output. There is no
    // transition until both the endpoint and the arrival queue are stable.
    if (!started) {
      const unsigned reserve = healthy ? onset.reserve(now) : 0;
      const unsigned keep = (reserve ? reserve : 5) * block;
      if (q.remaining() > keep) q.consume(q.remaining()-keep);
      if (reserve && q.remaining() == keep) started = true;
    }
    // The shared engine signals before the next mix. A slightly reordered
    // packet can still meet the *same* deadline. Only use this slack before
    // GetBuffer. No extra packet of delay is added to continuous playback.
    p.cover.expire(at);
    const auto readyToRender = [&] {
      return p.cover.active ? !p.cover.needsChunk() : q.remaining() >= block;
    };
    if (started && !readyToRender() && ahead>=12 && p.deadline && p.arrived) {
      // The missing data can be the next Opus packet or the tail of a
      // standby block. Use the same absolute deadline for all wakeups.
      const double slack = std::min({6.5, ahead - 7., 7. - (clock.now() - now)});
      LARGE_INTEGER due;
      due.QuadPart=-static_cast<LONGLONG>(std::max(.1,slack) * 10000.);
      ResetEvent(p.arrived);
      p.waiting.store(true);
      if (slack > .1 && !readyToRender() && SetWaitableTimer(p.deadline,&due,0,nullptr,nullptr,FALSE)) {
        const HANDLE events[] = {p.deadline,p.arrived};
        while (!readyToRender() && clock.now() < now+7. &&
               WaitForMultipleObjects(2,events,FALSE,7)==WAIT_OBJECT_0+1) {}
      }
      p.waiting.store(false);
    }
    const auto available = q.remaining();
    const double begin = p.audibleAt.load(), end = p.silentAt.load();
    // Only a verified handoff can expand the queue. Revoke its extra
    // allowance as the cursor catches up, even if later packets arrive late.
    if (begin && transition.aligned && transition.allowance)
      transition.allowance = std::min(transition.allowance, available / block);
    // During an interruption the warm browser mix is playing. Keep the
    // intact burst until its first unplayed sample is known. This does
    // not increase the target depth of the primary or the standby mix.
    const unsigned maxBlocks = begin ? std::max(p.cover.active ? 16u : 9u, 6u + transition.allowance) : 6u;
    if (available > maxBlocks*block || (started && !healthy && !holding)) return;
    // A fractional cursor may be exactly one sample short at a packet
    // boundary. Stretch the same stereo period with the existing filter.
    const bool oneShort = started && available == block-1 && transition.aligned && !p.cover.active;
    const bool feed = started && (available >= block || oneShort);
    const bool aligning = begin > 0 && !transition.aligned;
    if (aligning && (!feed || at+10 >= begin)) return;
    bool audible = feed && begin > 0 && at+10 > begin && (!end || at<end);
    if (end > 0 && at >= end) return;
    unsigned advance = 0;
    if (audible && !end && !p.cover.active && !aligning && at >= begin + 20. && available >= 3*block) {
      const auto& last = p.ring[(q.index+(q.offset ? 1 : 0))%slots];
      advance = catchUp.plan(q, now-last.deliveredAt);
    }
    BYTE* buffer;
    check(device.render->GetBuffer(block,&buffer));
    if (begin > 0 && at >= begin + 5. && (!feed || p.cover.active) &&
        p.cover.render(reinterpret_cast<float*>(buffer), at, p.gain, end)) {
      audible = true;
      // The warm graph may play an isolated late period. Leave the
      // primary cursor untouched until it can rejoin at exactly the first
      // unplayed sample, with a complete following period already present.
      if (!end && !p.covering && now-lastRejoin > 2000 && q.rejoin(p.cover.through)) {
        p.cover.active = false;
        catchUp.start(q.remaining() - block);
        lastRejoin = now;
        covered = dry = 0;
        drift = {};
        const auto* rendered = reinterpret_cast<const float*>(buffer);
        p.cover.previous[0] = rendered[2*block-2];
        p.cover.previous[1] = rendered[2*block-1];
      } else if (end || p.covering || now-lastRejoin <= 2000 || ++covered >= 14) {
        // Up to 120 ms of original-track concealment, then two periods
        // for the worklet to identify a fresh complete stereo boundary.
        if (!p.covering.exchange(true)) {
          p.gaps++;
          p.state.store(0);
        }
        q.consume(available);
      }
    } else if (p.cover.active) {
      check(device.render->ReleaseBuffer(block, AUDCLNT_BUFFERFLAGS_SILENT));
      return;
    } else if (aligning) {
      const int count = transition.settle(q,at,p.webOrigin.load());
      if (count < 0) {
        check(device.render->ReleaseBuffer(block,AUDCLNT_BUFFERFLAGS_SILENT));
        return;
      }
      q.consume(unsigned(count));
      if (transition.aligned) catchUp.start(transition.allowance * block);
      drift = {};
    } else if (feed) {
      const double age = at - q.front().receivedAt - q.offset/48.;
      if (!holding) p.age.store(age > 0 && age <= 250 ? age : 0);
      const auto& last = p.ring[(q.index+(q.offset+std::min(available,block)-1)/block)%slots];
      int slip = oneShort ? -1 : drift.step(available, q.offset, now-last.deliveredAt);
      const bool rejoin = audible && !end && at > begin + 10. && drift.quietHeadroom &&
        now-last.deliveredAt >= 24. && q.repeatedSilence();
      if (rejoin || advance) slip = 0;
      if (audible) {
        auto* out = reinterpret_cast<float*>(buffer);
        q.render(out,slip,p.gain,at,begin,end,advance,catchUp.at);
        p.cover.previous[0] = out[2*block-2];
        p.cover.previous[1] = out[2*block-1];
      }
#ifdef COVE_OUTPUT_TEST
      std::fprintf(stderr,"%.3f,%.3f,%u,%u,%u,%d,%d\n",now,ahead,available,q.index,q.offset,slip,int(audible));
      std::memset(buffer,0,block*8);
#endif
      q.consume(block+slip+advance);
      catchUp.used(slip);
      if (advance) drift = {};
      if (rejoin) {
        // The immediately following block is an exact silent duplicate.
        // Observe a complete new second before considering another one.
        q.consume(block);
        catchUp.used(block);
        drift = {};
      }
      dry = 0;
      if (++steady >= 65 && p.age > 0) p.state.store(1);
    } else if (started) {
      p.gaps++;
      steady=0;
      if (!begin) {
        started=false;
        drift={};
        onset.sampled=0;
        onset.next=p.tail.load();
        p.state.store(0);
      }
      else if (++dry >= 2) p.closed.store(true);
    }
#ifdef COVE_OUTPUT_TEST
    check(device.render->ReleaseBuffer(block,AUDCLNT_BUFFERFLAGS_SILENT));
#else
    check(device.render->ReleaseBuffer(block,audible?0:AUDCLNT_BUFFERFLAGS_SILENT));
#endif
    written+=block;
  }
}
void receive(Pipe& p) {
  const WallClock clock;
  Command cmd;
  int count=0;
  bool announced = false;
  while (!p.closed && readExact(&cmd,sizeof(cmd))) {
    if (!announced && p.covering.load()) {
      announced = true;
      std::puts("0 0.000 1");
      std::fflush(stdout);
    }
    if (!std::isfinite(cmd.time)) break;
    if (cmd.op==1) {
      const unsigned tail=p.tail.load();
      if (tail-p.head.load()>=slots || tail!=cmd.value) break;
      Packet& packet=p.ring[tail%slots];
      packet.receivedAt=cmd.time;
      if (!readExact(packet.samples,sizeof(packet.samples))) break;
      for (const float x:packet.samples) if (!std::isfinite(x)||std::abs(x)>8) return;
      packet.deliveredAt=clock.now();
      p.tail.store(tail+1);
      if (p.waiting) SetEvent(p.arrived);
      if (++count==10) {
        count=0;
        std::printf("%d %.3f %u\n",p.state.load(),p.age.load(),p.gaps.load());
        std::fflush(stdout);
      }
    } else if (cmd.op==2 && cmd.time>0 && cmd.value<=4000 && !p.audibleAt && p.state.load()) {
      double origin;
      if (!readExact(&origin,sizeof(origin)) || !std::isfinite(origin) || origin<=0) return;
      p.webOrigin.store(origin);
      p.gain.store(cmd.value/1000.);
      p.audibleAt.store(cmd.time);
    } else if (cmd.op==5 && cmd.time>0 && p.audibleAt) {
      WebCover::Chunk chunk;
      chunk.at=cmd.time;
      chunk.through=cmd.value;
      if (!readExact(chunk.pcm,sizeof(chunk.pcm))) break;
      for (const float x:chunk.pcm) if (!std::isfinite(x)||std::abs(x)>8) return;
      p.cover.push(chunk);
      if (p.waiting) SetEvent(p.arrived);
    } else if (cmd.op==3 && cmd.value<=4000) p.gain.store(cmd.value/1000.);
    else if (cmd.op==4 && cmd.time>0) p.silentAt.store(cmd.time);
    else break;
  }
}
} // namespace

// Exercised by the helper's existing CPU-only self-test. No endpoint, IPC,
// stream, or system setting is touched.
bool screenAudioOutputSelfTest() {
  {
    RenderPeriodClock clock;
    for (int i = 0; i < 12; ++i)
      if (clock.observe(i * 10., 12., true, 0) != 12.) return false;
    if (clock.observe(120., 2., true, 0) != 12. ||
        clock.observe(130., 2., true, 0) != 12. ||
        clock.observe(140., 12., true, 0) != 12. ||
        clock.observe(150., 2., false, 0) != 2. ||
        clock.observe(160., 2., true, block) != 2.) return false;
    RenderClockStall stall;
    for (int i = 1; i <= 16; ++i)
      if (stall.observe(i*10., 12., true)) return false;
    if (stall.observe(160., 22., true) || stall.observe(160., 32., true) ||
        stall.observe(164., 38., true)) return false;
    for (int i = 1; i <= 5; ++i)
      if (stall.observe(160.+i*10, 32., true) != (i == 5)) return false;
    for (int i = 1; i <= 14; ++i)
      if (stall.observe(210.+i*10, 30., true)) return false;
    if (stall.observe(350., 40., true) || stall.observe(370., 30., true)) return false;
    for (int i = 1; i <= 14; ++i)
      if (stall.observe(370.+i*10, 30., true)) return false;
    RenderPeriodClock invalid;
    if (invalid.observe(0., -10., true, 0) != -10. ||
        invalid.observe(10., 196., true, 0) != 196.) return false;
  }
  {
    RenderClockRecovery repair;
    double time = 0., pos = 0.;
    auto sample = [&](double lead, bool moving = true, bool empty = true) {
      time += 10.;
      if (moving) pos += 10.;
      return repair.observe(time, pos, lead, true, empty);
    };
    for (int i = 0; i < 15; ++i) if (sample(20.)) return false;
    if (sample(30., false)) return false;
    for (int i = 0; i < 5; ++i) if (sample(30.) != (i == 4)) return false;
    repair.restarted(time);
    for (int i = 0; i < 10; ++i) if (sample(20.)) return false;
    // A short second stall cannot continuously reset the client.
    if (sample(30., false)) return false;
    for (int i = 0; i < 180; ++i) if (sample(30.)) return false;
    // A much longer freeze during that same cooldown must not stick.
    for (int i = 0; i < 16; ++i)
      if (sample(40.+10*i, false) || !repair.recovering(time)) return false;
    for (int i = 0; i < 6; ++i) if (sample(190., true, false)) return false;
    for (int i = 0; i < 5; ++i) if (sample(190.) != (i == 4)) return false;
    repair.restarted(time);
    for (int i = 0; i < 95; ++i) if (sample(20.)) return false;
    if (repair.recovering(time)) return false;
    RenderClockRecovery slow;
    for (int i = 1; i < 200; ++i)
      if (slow.observe(i*10., i*10., 65., true, true)) return false;
  }
  {
    ScreenOutputPreroll priming;
    for (unsigned i = 0; i < 30; ++i) {
      // No spare period, insufficient lead, or a stalled clock.
      if (priming.drain(0, 30., i+1) || priming.drain(block-1, 30., i+2) ||
          priming.drain(block, 20., i+3) || priming.drain(block, 30., i+3)) return false;
    }
    if (priming.drain(block, 30., 0) || priming.drain(block, 30., 1) ||
        priming.drain(block, 30., 2) || priming.drain(block, 30., 3) ||
        !priming.drain(block, 30., 4)) return false;
    for (unsigned i=5; i<16; ++i) if (priming.drain(block, 30., i)) return false;
  }
  Pipe pipe;
  {
    WebCover::Chunk input{};
    std::array<float, 2*block> result{};
    auto& web = pipe.cover;
    if (web.render(result.data(), 1025., 1., 0.)) return false;
    for (unsigned i = 0; i < 8; ++i) {
      input.at = 1000. + i*10.;
      for (unsigned n = 0; n < block; ++n) {
        const float level = (i*block+n) / 4096.f;
        input.pcm[n] = level;
        input.pcm[block+n] = -level;
      }
      web.push(input);
    }
    web.expire(1025.);
    if (web.head.load() != 2 || web.render(result.data(), 1015., 1., 0.)) return false;
    if (!web.render(result.data(), 1025., .5, 0.) || result[128] != (1200+64)/8192.f ||
        result[129] != -result[128] || result[958] != (1200+479)/8192.f) return false;
    if (!web.render(result.data(), 1035., .5, 0.) || result[0] != 1680/8192.f) return false;
    if (!web.render(result.data(), 1045., 0., 0.) ||
        std::any_of(result.begin(), result.end(), [](float x) { return x != 0; })) return false;
    if (web.render(result.data(), 1095., 1., 0.) || web.needsChunk()) return false;
    if (!web.render(result.data(), 1055., 1., 0.) || !web.render(result.data(), 1065., 1., 0.) ||
        !web.needsChunk()) return false;
    input.at = 1080.;
    web.push(input);
    if (web.needsChunk() || !web.render(result.data(), 1075., 1., 0.)) return false;
  }
  Cursor q{pipe};
  Onset onset;
  for (unsigned k = 0; k < 203; ++k) {
    auto& packet = pipe.ring[k % slots];
    packet.deliveredAt = 100000 + k*10. + (k%17 == 0 ? 12 : 0);
    for (unsigned i = 0; i < block; ++i) {
      const float value = float(i+1) / block;
      packet.samples[i] = value;
      packet.samples[block+i] = -value;
    }
    pipe.tail.store(k+1);
    onset.observe(pipe);
    if (k < 191) q.consume(block);
    if (k == 100 && onset.reserve(packet.deliveredAt)) return false;
  }
  if (onset.reserve(102025) < 2 || onset.reserve(102025) > 4) return false;
  {
    auto check = q;
    const uint64_t first = uint64_t(q.index)*block;
    if (check.rejoin(first-1) || check.rejoin(first+q.remaining()) || check.rejoin(0) ||
        !check.rejoin(first+143) || check.index != q.index || check.offset != 143) return false;
    pipe.head.store(q.index);
  }
  Handoff sync;
  const auto now = 100000 + q.index*10. - 23.25;
  if (sync.settle(q,now,100000) != 0 || sync.aligned) return false;
  if (sync.settle(q,now+10,100000) != 0 || sync.aligned) return false;
  if (sync.settle(q,now+20,100000) != 324 || !sync.aligned) return false;
  Handoff slow;
  for (int i = 0; i < 14; ++i) {
    if (slow.settle(q,now-120+i*10.,100000) != 0 || slow.aligned) return false;
  }
  if (slow.settle(q,now+20,100000) != 324 || !slow.aligned || slow.allowance != 15) return false;
  Handoff stale;
  if (stale.settle(q,now-220,100000) >= 0 || stale.aligned) return false;
  // Crossing both packet and ring boundaries must preserve every channel.
  q.consume(block-11);
  std::array<float, block*2> result{};
  for (int step : {-1, 0, 1, 2, 3}) {
    q.render(result.data(), step, .75, 110, 100, 0);
    for (unsigned i = 0; i < block; ++i) {
      const float left = result[2*i];
      if (!std::isfinite(left) || left != -result[2*i+1]) return false;
      if (!step && left != q.read(i,0)*.75f) return false;
    }
    if (result[2*block-2] != q.read(block-1+step,0)*.75f) return false;
  }
  // Check the passband, channel separation and interpolation phase, not
  // just continuity on slow ramps. The cursor crosses the ring boundary.
  for (double hz : {1000., 14000., 18000., 20000.}) {
    const double w = 6.283185307179586 * hz / 48000.;
    for (unsigned n = 0; n < block + 3; ++n) {
      const unsigned pos = q.offset + n;
      auto& samples = pipe.ring[(q.index + pos / block) % slots].samples;
      samples[pos % block] = static_cast<float>(std::sin(w*n));
      samples[block + pos % block] = static_cast<float>(std::cos(w*n));
    }
    for (int slip : {-1, 1, 2, 3}) {
      q.render(result.data(), slip, 1, 100, 0, 0);
      for (unsigned n = 0; n < block; ++n) {
        const auto x = n + slip * std::clamp((double(n) - 24.) / (block - 50.), 0., 1.);
        if (std::abs(result[n*2] - std::sin(w*x)) > .00003 ||
            std::abs(result[n*2+1] - std::cos(w*x)) > .00003) return false;
      }
    }
  }
  q.render(result.data(), 0, 0, 110, 100, 0);
  for (float v : result) if (v != 0) return false;
  q.render(result.data(), 0, 1, 110, 111, 118);
  if (result[0] || result.back() || result[block] <= 0) return false;
  if (q.repeatedSilence()) return false;
  {
    for (unsigned n = 0; n < 3 * block; ++n) {
      const auto pos = q.offset + n;
      auto& packet = pipe.ring[(q.index + pos / block) % slots];
      const auto value = static_cast<float>(std::sin((n%120) * 6.283185307179586 / 120.));
      packet.samples[pos%block] = value;
      packet.samples[block+pos%block] = -.5f*value;
    }
    unsigned at = 0;
    if (q.matchingSpan(96,at) || q.matchingSpan(130,at) != 120) return false;
    HandoffCatchUp recovery;
    recovery.start(8*block);
    // The first 96-sample search cannot fit this 120-sample period.
    // The next search runs after two cooldown callbacks.
    for (int n=0; n<6; ++n) if (recovery.plan(q,52.)) return false;
    if (recovery.plan(q,52.) != 120) return false;
    q.render(result.data(), 0, 1., 100, 0, 0, 120);
    for (unsigned n=0; n<block; ++n) {
      if (result[2*n] != q.read(n,0) || result[2*n+1] != q.read(n,1)) return false;
    }
    const auto pulse = q.offset + 290;
    pipe.ring[(q.index + pulse / block) % slots].samples[block + pulse % block] = 1.;
    if (q.matchingSpan(130,at)) return false;
    for (int n=0; n<50; ++n) if (recovery.plan(q,6.)) return false;
  }
  for (auto& packet : pipe.ring)
    for (auto& value : packet.samples) value = 2.e-34f;
  if (!q.repeatedSilence()) return false;
  auto& edge = pipe.ring[(q.index+3)%slots].samples[block + q.offset-1];
  edge = 1.e-34f;
  if (q.repeatedSilence()) return false;
  for (auto& packet : pipe.ring)
    for (auto& value : packet.samples) value = 1.e-9f;
  if (q.repeatedSilence()) return false;
  for (auto& packet : pipe.ring)
    for (auto& value : packet.samples) value = 0;
  q.consume(q.remaining()-3*block);
  if (!q.repeatedSilence()) return false;
  q.consume(1);
  if (q.repeatedSilence()) return false;
  AudioRate reserve;
  for (int i = 0; i < 99; ++i) reserve.step(3*block, 0, 25.);
  if (reserve.quietHeadroom) return false;
  reserve.step(3*block, 0, 25.);
  if (!reserve.quietHeadroom) return false;
  reserve.step(3*block, 0, 8.);
  if (reserve.quietHeadroom) return false;
  AudioRate drift;
  for (int i=0; i<500; ++i) if (drift.step(block*2)) return false;
  // A partial cursor can return to a packet boundary without needing
  // one more packet. Never take the next step on insufficient headroom.
  AudioRate align;
  unsigned offset=369;
  for (int i=0; i<1000; ++i) {
    const unsigned depth=offset ? 3*block-offset : 2*block;
    const int slip=align.step(depth,offset,8.);
    if (slip<0 || slip>1 || (!offset && slip)) return false;
    offset=(offset+unsigned(slip))%block;
  }
  if (offset) return false;
  AudioRate burst;
  for (int i=0; i<500; ++i)
    if (burst.step(3*block-156,156,i%45 ? 17. : 1.) > 0) return false;
  return true;
}

int runScreenAudioOutput(const char* service) {
  char* end = nullptr;
  const auto pid = std::strtoul(service, &end, 10);
  if (!pid || !end || *end || pid >= UINT32_MAX) return 1;
  Pipe pipe;
  std::thread render([&]{
    const auto hr=CoInitializeEx(nullptr,COINIT_MULTITHREADED);
    if (SUCCEEDED(hr)) {
      try {
        try { play(pipe, pid); }
        catch (Startup) { if (!pipe.closed) play(pipe, pid, false); }
      } catch (...) {}
      CoUninitialize();
    }
    pipe.closed.store(true);
  });
  // The initial Windows audio engine wake-up can take hundreds of
  // milliseconds. Do not queue any pre-roll until the clock is advancing.
  for (int i=0; i<600 && !pipe.ready && !pipe.closed; ++i) Sleep(5);
  if (pipe.ready && !pipe.closed) {
    std::puts("0 0.000 0");
    std::fflush(stdout);
    receive(pipe);
  }
  pipe.closed.store(true);
  render.join();
  return 0;
}
