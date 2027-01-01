// Cove Windows Native Remote Control & UAC Secure Desktop Service
//
// Provides explicit, session-scoped Windows Secure Desktop (WinSta0\Winlogon)
// capture and input injection for Cove's native remote control without
// disabling UAC, without disabling Secure Desktop, without auto-approving
// prompts, and without any third-party remote control software.
//
// Modes:
//   --self-test                             CPU-only unit tests (non-privileged)
//   --status                                Query service status & pipe health
//   --elevate-install --cove-exe <path>     Prompt UAC once to install service
//   --elevate-uninstall                     Prompt UAC once to uninstall service
//   --install --cove-exe <path>             Elevated: install & start SCM service
//   --uninstall                             Elevated: stop & delete SCM service
//   --service                               SCM LocalSystem service entrypoint
//   --session-worker --boot <id>            SYSTEM worker inside Console Session

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00

#include <windows.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <sddl.h>
#include <shellapi.h>
#include <shlobj.h>
#include <tlhelp32.h>
#include <wtsapi32.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <condition_variable>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

constexpr int kServiceVersion = 1;
constexpr const wchar_t* kServiceName = L"CoveRemoteDesktopService";
constexpr const wchar_t* kServiceDisplayName = L"Cove Remote Control UAC Service";
constexpr const wchar_t* kServiceDescription =
    L"Allows Cove remote control to display and manually interact with Windows UAC prompts during an explicitly authorized session.";
constexpr const wchar_t* kServicePipeName = L"\\\\.\\pipe\\CoveUacServiceV1";

constexpr size_t kMaxJsonLineBytes = 16 * 1024;
constexpr size_t kMaxFrameBytes = 32 * 1024 * 1024; // up to 4096x2048 BGRA
constexpr int kHeldTimeoutMs = 800;
constexpr int kLocalMouseSuppressionMs = 400;
constexpr int kUacEntryGuardMs = 150;
constexpr uint32_t kFrameMagic = 0x46555643u; // 'CVUF' little-endian (full frame)
constexpr uint32_t kFramePatchMagic = 0x50555643u; // 'CVUP' little-endian (dirty-rect patch)
constexpr uint32_t kFrameAuthMagic = 0x41555643u; // 'CVUA' little-endian
constexpr uint8_t kFrameAckOk = 0x01u;
constexpr uint8_t kFrameAckResetRef = 0x02u;
constexpr double kSecureCaptureIntervalMs = 1000.0 / 60.0;
constexpr uint64_t kSecureKeepaliveMs = 250;
constexpr uint64_t kSecureAckTimeoutMs = 180;

// ── RAII Handles ─────────────────────────────────────────────────────────────

struct UniqueHandle {
  HANDLE h = nullptr;
  UniqueHandle() = default;
  explicit UniqueHandle(HANDLE handle) : h(handle) {}
  ~UniqueHandle() { reset(); }
  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;
  UniqueHandle(UniqueHandle&& other) noexcept : h(other.h) { other.h = nullptr; }
  UniqueHandle& operator=(UniqueHandle&& other) noexcept {
    if (this != &other) { reset(); h = other.h; other.h = nullptr; }
    return *this;
  }
  bool valid() const { return h != nullptr && h != INVALID_HANDLE_VALUE; }
  void reset(HANDLE next = nullptr) {
    if (valid()) CloseHandle(h);
    h = next;
  }
  HANDLE release() { HANDLE out = h; h = nullptr; return out; }
};

struct UniqueDesktop {
  HDESK h = nullptr;
  UniqueDesktop() = default;
  explicit UniqueDesktop(HDESK desk) : h(desk) {}
  ~UniqueDesktop() { reset(); }
  UniqueDesktop(const UniqueDesktop&) = delete;
  UniqueDesktop& operator=(const UniqueDesktop&) = delete;
  UniqueDesktop(UniqueDesktop&& other) noexcept : h(other.h) { other.h = nullptr; }
  UniqueDesktop& operator=(UniqueDesktop&& other) noexcept {
    if (this != &other) { reset(); h = other.h; other.h = nullptr; }
    return *this;
  }
  void reset(HDESK next = nullptr) {
    if (h) CloseDesktop(h);
    h = next;
  }
  HDESK release() { HDESK out = h; h = nullptr; return out; }
};

struct UniqueScHandle {
  SC_HANDLE h = nullptr;
  UniqueScHandle() = default;
  explicit UniqueScHandle(SC_HANDLE handle) : h(handle) {}
  ~UniqueScHandle() { if (h) CloseServiceHandle(h); }
  UniqueScHandle(const UniqueScHandle&) = delete;
  UniqueScHandle& operator=(const UniqueScHandle&) = delete;
};

// ── UTF-8 / Wide / String Helpers ────────────────────────────────────────────

static std::string wideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr);
  if (n <= 0) return {};
  std::string out(size_t(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), out.data(), n, nullptr, nullptr);
  return out;
}

static std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), nullptr, 0);
  if (n <= 0) return {};
  std::wstring out(size_t(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), out.data(), n);
  return out;
}

static std::wstring toLowerWide(std::wstring s) {
  for (wchar_t& c : s) {
    if (c >= L'A' && c <= L'Z') c = wchar_t(c - L'A' + L'a');
  }
  return s;
}

static std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '\"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", unsigned(c));
          out += buf;
        } else {
          out.push_back(char(c));
        }
    }
  }
  return out;
}

static bool constantTimeEquals(const std::string& a, const std::string& b) {
  if (a.size() != b.size()) return false;
  unsigned char diff = 0;
  for (size_t i = 0; i < a.size(); ++i) diff |= static_cast<unsigned char>(a[i] ^ b[i]);
  return diff == 0;
}

static std::string randomHex(size_t byteCount) {
  std::vector<unsigned char> buf(byteCount);
  if (BCryptGenRandom(nullptr, buf.data(), ULONG(buf.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
    return {};
  }
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(byteCount * 2);
  for (unsigned char b : buf) {
    out.push_back(kHex[b >> 4]);
    out.push_back(kHex[b & 0x0f]);
  }
  return out;
}

static uint64_t monotonicUs() {
  static LARGE_INTEGER freq = []() {
    LARGE_INTEGER f{};
    QueryPerformanceFrequency(&f);
    return f;
  }();
  LARGE_INTEGER now{};
  QueryPerformanceCounter(&now);
  const uint64_t ticks = static_cast<uint64_t>(now.QuadPart);
  const uint64_t f = static_cast<uint64_t>(freq.QuadPart);
  if (f == 0) return 0;
  const uint64_t sec = ticks / f;
  const uint64_t rem = ticks % f;
  return sec * 1000000ULL + (rem * 1000000ULL) / f;
}

static uint64_t monotonicMs() { return monotonicUs() / 1000ULL; }
static double monotonicMsDouble() { return static_cast<double>(monotonicUs()) / 1000.0; }

static bool validSessionId(const std::string& id) {
  if (id.size() < 8 || id.size() > 80) return false;
  for (char c : id) {
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-';
    if (!ok) return false;
  }
  return true;
}

static bool validHexId(const std::string& s, size_t expectedLen) {
  if (s.size() != expectedLen) return false;
  for (char c : s) {
    bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
    if (!ok) return false;
  }
  return true;
}

// ── Minimal Strict JSON Parser ───────────────────────────────────────────────

struct JsonValue {
  enum class Type { Null, Bool, Number, String, Array, Object };
  Type type = Type::Null;
  bool boolVal = false;
  double numVal = 0.0;
  std::string strVal;
  std::vector<JsonValue> arrVal;
  std::map<std::string, JsonValue> objVal;

  const JsonValue* get(const std::string& key) const {
    if (type != Type::Object) return nullptr;
    auto it = objVal.find(key);
    return it == objVal.end() ? nullptr : &it->second;
  }
  std::string str(const std::string& key, const std::string& def = {}) const {
    const auto* v = get(key);
    return (v && v->type == Type::String) ? v->strVal : def;
  }
  bool boolean(const std::string& key, bool def = false) const {
    const auto* v = get(key);
    return (v && v->type == Type::Bool) ? v->boolVal : def;
  }
  double number(const std::string& key, double def = 0.0) const {
    const auto* v = get(key);
    return (v && v->type == Type::Number) ? v->numVal : def;
  }
  int64_t integer(const std::string& key, int64_t def = 0) const {
    const auto* v = get(key);
    if (!v || v->type != Type::Number || !std::isfinite(v->numVal)) return def;
    return static_cast<int64_t>(v->numVal);
  }
  bool has(const std::string& key) const { return get(key) != nullptr; }
};

class JsonParser {
  const std::string& s_;
  size_t pos_ = 0;
  int depth_ = 0;

  void skipWs() {
    while (pos_ < s_.size() && (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\r' || s_[pos_] == '\n'))
      ++pos_;
  }
  bool consume(char c) {
    skipWs();
    if (pos_ < s_.size() && s_[pos_] == c) { ++pos_; return true; }
    return false;
  }
  bool parseString(std::string& out) {
    skipWs();
    if (pos_ >= s_.size() || s_[pos_] != '"') return false;
    ++pos_;
    out.clear();
    while (pos_ < s_.size()) {
      char c = s_[pos_++];
      if (c == '"') return true;
      if (static_cast<unsigned char>(c) < 0x20) return false;
      if (c == '\\') {
        if (pos_ >= s_.size()) return false;
        char e = s_[pos_++];
        switch (e) {
          case '"': out.push_back('"'); break;
          case '\\': out.push_back('\\'); break;
          case '/': out.push_back('/'); break;
          case 'b': out.push_back('\b'); break;
          case 'f': out.push_back('\f'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          case 'u': {
            if (pos_ + 4 > s_.size()) return false;
            unsigned code = 0;
            for (int i = 0; i < 4; ++i) {
              char h = s_[pos_++];
              code <<= 4;
              if (h >= '0' && h <= '9') code |= unsigned(h - '0');
              else if (h >= 'a' && h <= 'f') code |= unsigned(h - 'a' + 10);
              else if (h >= 'A' && h <= 'F') code |= unsigned(h - 'A' + 10);
              else return false;
            }
            if (code < 0x80) {
              out.push_back(char(code));
            } else if (code < 0x800) {
              out.push_back(char(0xC0 | (code >> 6)));
              out.push_back(char(0x80 | (code & 0x3F)));
            } else {
              out.push_back(char(0xE0 | (code >> 12)));
              out.push_back(char(0x80 | ((code >> 6) & 0x3F)));
              out.push_back(char(0x80 | (code & 0x3F)));
            }
            break;
          }
          default: return false;
        }
      } else {
        out.push_back(c);
      }
    }
    return false;
  }
  bool parseNumber(double& out) {
    skipWs();
    if (pos_ >= s_.size()) return false;
    const char* start = s_.c_str() + pos_;
    char* end = nullptr;
    double val = std::strtod(start, &end);
    if (end == start || !std::isfinite(val)) return false;
    pos_ = size_t(end - s_.c_str());
    out = val;
    return true;
  }
  bool parseValue(JsonValue& out) {
    if (++depth_ > 16) return false;
    skipWs();
    bool ok = false;
    if (pos_ < s_.size()) {
      char c = s_[pos_];
      if (c == '"') {
        out.type = JsonValue::Type::String;
        ok = parseString(out.strVal);
      } else if (c == '{') {
        ++pos_;
        out.type = JsonValue::Type::Object;
        skipWs();
        if (pos_ < s_.size() && s_[pos_] == '}') { ++pos_; ok = true; }
        else {
          ok = true;
          while (ok) {
            std::string key;
            if (!parseString(key) || !consume(':')) { ok = false; break; }
            JsonValue val;
            if (!parseValue(val)) { ok = false; break; }
            out.objVal[std::move(key)] = std::move(val);
            if (consume(',')) continue;
            if (consume('}')) break;
            ok = false;
          }
        }
      } else if (c == '[') {
        ++pos_;
        out.type = JsonValue::Type::Array;
        skipWs();
        if (pos_ < s_.size() && s_[pos_] == ']') { ++pos_; ok = true; }
        else {
          ok = true;
          while (ok) {
            JsonValue val;
            if (!parseValue(val)) { ok = false; break; }
            out.arrVal.push_back(std::move(val));
            if (out.arrVal.size() > 64) { ok = false; break; }
            if (consume(',')) continue;
            if (consume(']')) break;
            ok = false;
          }
        }
      } else if (s_.compare(pos_, 4, "true") == 0) {
        pos_ += 4; out.type = JsonValue::Type::Bool; out.boolVal = true; ok = true;
      } else if (s_.compare(pos_, 5, "false") == 0) {
        pos_ += 5; out.type = JsonValue::Type::Bool; out.boolVal = false; ok = true;
      } else if (s_.compare(pos_, 4, "null") == 0) {
        pos_ += 4; out.type = JsonValue::Type::Null; ok = true;
      } else if (c == '-' || (c >= '0' && c <= '9')) {
        out.type = JsonValue::Type::Number;
        ok = parseNumber(out.numVal);
      }
    }
    --depth_;
    return ok;
  }

public:
  explicit JsonParser(const std::string& s) : s_(s) {}
  bool parse(JsonValue& out) {
    if (s_.size() > kMaxJsonLineBytes) return false;
    if (!parseValue(out)) return false;
    skipWs();
    return pos_ == s_.size();
  }
};

static bool parseJson(const std::string& text, JsonValue& out) {
  JsonParser parser(text);
  return parser.parse(out);
}

// ── Overlapped Pipe I/O Helpers ──────────────────────────────────────────────
// Every Named Pipe handle in this binary (both CreateNamedPipeW and CreateFileW)
// is opened with FILE_FLAG_OVERLAPPED so full-duplex concurrent reads and writes
// never block each other and CancelIoEx cleanly unblocks shutdown.

static HANDLE threadLocalIoEvent(bool writeDir) {
  thread_local UniqueHandle writeEvt;
  thread_local UniqueHandle readEvt;
  UniqueHandle& slot = writeDir ? writeEvt : readEvt;
  if (!slot.valid()) slot.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  return slot.h;
}

static bool overlappedWriteAll(HANDLE handle, const void* data, size_t size, DWORD timeoutMs = 5000) {
  const auto* p = static_cast<const uint8_t*>(data);
  size_t remaining = size;
  HANDLE evt = threadLocalIoEvent(true);
  if (!evt) return false;
  while (remaining > 0) {
    ResetEvent(evt);
    OVERLAPPED ov{};
    ov.hEvent = evt;
    DWORD written = 0;
    DWORD chunk = static_cast<DWORD>(std::min<size_t>(remaining, 1024 * 1024));
    BOOL ok = WriteFile(handle, p, chunk, nullptr, &ov);
    if (!ok) {
      DWORD err = GetLastError();
      if (err != ERROR_IO_PENDING) return false;
      DWORD w = WaitForSingleObject(evt, timeoutMs);
      if (w != WAIT_OBJECT_0) {
        CancelIoEx(handle, &ov);
        DWORD dummy = 0;
        GetOverlappedResult(handle, &ov, &dummy, TRUE);
        return false;
      }
    }
    if (!GetOverlappedResult(handle, &ov, &written, FALSE)) return false;
    if (written == 0) return false;
    p += written;
    remaining -= written;
  }
  return true;
}

static bool writeAll(HANDLE handle, const void* data, size_t size) {
  return overlappedWriteAll(handle, data, size);
}

static bool writeLine(HANDLE handle, const std::string& line) {
  std::string payload = line;
  if (payload.empty() || payload.back() != '\n') payload.push_back('\n');
  return writeAll(handle, payload.data(), payload.size());
}

static bool overlappedReadSome(HANDLE handle, void* data, DWORD capacity, DWORD& outGot, DWORD timeoutMs = INFINITE) {
  outGot = 0;
  HANDLE evt = threadLocalIoEvent(false);
  if (!evt) return false;
  ResetEvent(evt);
  OVERLAPPED ov{};
  ov.hEvent = evt;
  BOOL ok = ReadFile(handle, data, capacity, nullptr, &ov);
  if (!ok) {
    DWORD err = GetLastError();
    if (err != ERROR_IO_PENDING) return false;
    DWORD w = WaitForSingleObject(evt, timeoutMs);
    if (w != WAIT_OBJECT_0) {
      CancelIoEx(handle, &ov);
      DWORD dummy = 0;
      GetOverlappedResult(handle, &ov, &dummy, TRUE);
      return false;
    }
  }
  if (!GetOverlappedResult(handle, &ov, &outGot, FALSE)) return false;
  return outGot > 0;
}

static bool readAll(HANDLE handle, void* data, size_t size, DWORD timeoutMs = 5000) {
  auto* p = static_cast<uint8_t*>(data);
  size_t remaining = size;
  while (remaining > 0) {
    DWORD got = 0;
    DWORD chunk = static_cast<DWORD>(std::min<size_t>(remaining, 1024 * 1024));
    if (!overlappedReadSome(handle, p, chunk, got, timeoutMs) || got == 0) return false;
    p += got;
    remaining -= got;
  }
  return true;
}

class PipeLineReader {
  HANDLE h_;
  DWORD timeoutMs_;
  std::string buf_;
public:
  explicit PipeLineReader(HANDLE h, DWORD timeoutMs = INFINITE) : h_(h), timeoutMs_(timeoutMs) {}
  bool readLine(std::string& out) {
    while (true) {
      size_t nl = buf_.find('\n');
      if (nl != std::string::npos) {
        out = buf_.substr(0, nl);
        if (!out.empty() && out.back() == '\r') out.pop_back();
        buf_.erase(0, nl + 1);
        return true;
      }
      if (buf_.size() > kMaxJsonLineBytes) return false;
      char tmp[4096];
      DWORD got = 0;
      if (!overlappedReadSome(h_, tmp, sizeof(tmp), got, timeoutMs_) || got == 0) return false;
      buf_.append(tmp, got);
    }
  }
};

static HANDLE openOverlappedPipeClient(const std::wstring& pipePath, DWORD waitMs = 600, DWORD* outLastError = nullptr) {
  if (outLastError) *outLastError = ERROR_SUCCESS;
  uint64_t deadline = monotonicMs() + waitMs;
  while (true) {
    HANDLE h = CreateFileW(
        pipePath.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
        OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
    if (h != INVALID_HANDLE_VALUE) return h;
    DWORD err = GetLastError();
    if (outLastError) *outLastError = err;
    uint64_t now = monotonicMs();
    if (now >= deadline) return INVALID_HANDLE_VALUE;
    if (err == ERROR_PIPE_BUSY) {
      DWORD step = static_cast<DWORD>(std::min<uint64_t>(200, deadline - now));
      WaitNamedPipeW(pipePath.c_str(), step);
    } else if (err == ERROR_FILE_NOT_FOUND) {
      Sleep(30);
    } else {
      return INVALID_HANDLE_VALUE;
    }
  }
}

static bool createSecurityAttributesFromSddl(const wchar_t* sddl, SECURITY_ATTRIBUTES& sa, PSECURITY_DESCRIPTOR& sd) {
  sd = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, nullptr)) return false;
  sa.nLength = sizeof(SECURITY_ATTRIBUTES);
  sa.lpSecurityDescriptor = sd;
  sa.bInheritHandle = FALSE;
  return true;
}

static bool setPathDacl(const std::wstring& path, const wchar_t* sddl) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, nullptr)) return false;
  BOOL daclPresent = FALSE, daclDefaulted = FALSE;
  PACL dacl = nullptr;
  bool ok = false;
  if (GetSecurityDescriptorDacl(sd, &daclPresent, &dacl, &daclDefaulted) && daclPresent) {
    DWORD res = SetNamedSecurityInfoW(
        const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        nullptr, nullptr, dacl, nullptr);
    ok = (res == ERROR_SUCCESS);
  }
  LocalFree(sd);
  return ok;
}

static bool waitConnectNamedPipeTimeout(HANDLE pipe, DWORD timeoutMs, std::atomic<bool>* stopFlag = nullptr) {
  OVERLAPPED ov{};
  UniqueHandle evt(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!evt.valid()) return false;
  ov.hEvent = evt.h;
  BOOL ok = ConnectNamedPipe(pipe, &ov);
  if (ok) return true;
  DWORD err = GetLastError();
  if (err == ERROR_PIPE_CONNECTED) return true;
  if (err != ERROR_IO_PENDING) return false;
  const bool infinite = (timeoutMs == INFINITE);
  uint64_t deadline = infinite ? 0 : monotonicMs() + timeoutMs;
  while (true) {
    if (stopFlag && stopFlag->load()) {
      CancelIoEx(pipe, &ov);
      DWORD dummy = 0;
      GetOverlappedResult(pipe, &ov, &dummy, TRUE);
      return false;
    }
    DWORD step = 150;
    if (!infinite) {
      uint64_t now = monotonicMs();
      if (now >= deadline) {
        CancelIoEx(pipe, &ov);
        DWORD dummy = 0;
        GetOverlappedResult(pipe, &ov, &dummy, TRUE);
        return false;
      }
      step = static_cast<DWORD>(std::min<uint64_t>(150, deadline - now));
    }
    DWORD w = WaitForSingleObject(evt.h, step);
    if (w == WAIT_OBJECT_0) {
      DWORD transferred = 0;
      return GetOverlappedResult(pipe, &ov, &transferred, FALSE) != FALSE;
    }
    if (w != WAIT_TIMEOUT) {
      CancelIoEx(pipe, &ov);
      DWORD dummy = 0;
      GetOverlappedResult(pipe, &ov, &dummy, TRUE);
      return false;
    }
  }
}

// ── Paths & Process Inspection Helpers ───────────────────────────────────────

static std::wstring getSelfPath() {
  wchar_t buf[32768];
  DWORD len = GetModuleFileNameW(nullptr, buf, DWORD(std::size(buf)));
  return len > 0 && len < std::size(buf) ? std::wstring(buf, len) : std::wstring{};
}

static std::wstring getKnownFolder(REFKNOWNFOLDERID id) {
  PWSTR raw = nullptr;
  if (FAILED(SHGetKnownFolderPath(id, 0, nullptr, &raw)) || !raw) return {};
  std::wstring out(raw);
  CoTaskMemFree(raw);
  return out;
}

static std::wstring serviceInstallDir() {
  std::wstring pf = getKnownFolder(FOLDERID_ProgramFiles);
  if (pf.empty()) return {};
  return pf + L"\\Cove\\CoveUacService";
}

static std::wstring serviceInstalledExe() {
  std::wstring dir = serviceInstallDir();
  return dir.empty() ? std::wstring{} : (dir + L"\\cove-uac-service.exe");
}

static std::wstring serviceConfigDir() {
  std::wstring pd = getKnownFolder(FOLDERID_ProgramData);
  return pd.empty() ? std::wstring{} : (pd + L"\\Cove");
}

static std::wstring serviceConfigPath() {
  std::wstring dir = serviceConfigDir();
  return dir.empty() ? std::wstring{} : (dir + L"\\uac-service-config.json");
}

static bool hasReparsePointInPath(const std::wstring& path) {
  DWORD attr = GetFileAttributesW(path.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES) return true;
  if ((attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return true;
  size_t pos = path.find_last_of(L"\\/");
  if (pos != std::wstring::npos && pos > 2) {
    std::wstring parent = path.substr(0, pos);
    DWORD pAttr = GetFileAttributesW(parent.c_str());
    if (pAttr == INVALID_FILE_ATTRIBUTES || (pAttr & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return true;
  }
  return false;
}

static std::wstring canonicalizeExistingPath(const std::wstring& input) {
  UniqueHandle h(CreateFileW(
      input.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  if (!h.valid()) return {};
  wchar_t buf[32768];
  DWORD len = GetFinalPathNameByHandleW(h.h, buf, DWORD(std::size(buf)), FILE_NAME_NORMALIZED);
  if (len == 0 || len >= std::size(buf)) return {};
  std::wstring out(buf, len);
  if (out.rfind(L"\\\\?\\UNC\\", 0) == 0) out = L"\\\\" + out.substr(8);
  else if (out.rfind(L"\\\\?\\", 0) == 0) out = out.substr(4);
  return out;
}

static std::wstring processImagePath(HANDLE proc) {
  wchar_t buf[32768];
  DWORD len = DWORD(std::size(buf));
  if (!QueryFullProcessImageNameW(proc, 0, buf, &len) || len == 0) return {};
  return std::wstring(buf, len);
}

static std::wstring processUserSid(HANDLE proc) {
  HANDLE tokRaw = nullptr;
  if (!OpenProcessToken(proc, TOKEN_QUERY, &tokRaw)) return {};
  UniqueHandle tok(tokRaw);
  DWORD needed = 0;
  GetTokenInformation(tok.h, TokenUser, nullptr, 0, &needed);
  if (needed == 0 || needed > 4096) return {};
  std::vector<uint8_t> buf(needed);
  if (!GetTokenInformation(tok.h, TokenUser, buf.data(), needed, &needed)) return {};
  auto* tu = reinterpret_cast<TOKEN_USER*>(buf.data());
  LPWSTR sidStr = nullptr;
  if (!ConvertSidToStringSidW(tu->User.Sid, &sidStr) || !sidStr) return {};
  std::wstring out(sidStr);
  LocalFree(sidStr);
  return out;
}

static bool isCurrentProcessElevatedAdmin() {
  HANDLE tokRaw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokRaw)) return false;
  UniqueHandle tok(tokRaw);
  TOKEN_ELEVATION elev{};
  DWORD size = 0;
  if (!GetTokenInformation(tok.h, TokenElevation, &elev, sizeof(elev), &size) || !elev.TokenIsElevated)
    return false;
  SID_IDENTIFIER_AUTHORITY ntAuth = SECURITY_NT_AUTHORITY;
  PSID adminGroup = nullptr;
  BOOL isMember = FALSE;
  if (AllocateAndInitializeSid(&ntAuth, 2, SECURITY_BUILTIN_DOMAIN_RID, DOMAIN_ALIAS_RID_ADMINS,
                               0, 0, 0, 0, 0, 0, &adminGroup)) {
    CheckTokenMembership(nullptr, adminGroup, &isMember);
    FreeSid(adminGroup);
  }
  return isMember != FALSE;
}

static bool isSessionLocked(DWORD sessionId) {
  constexpr auto kWtsSessionInfoEx = static_cast<WTS_INFO_CLASS>(25);
  constexpr LONG kWtsSessionStateLock = 0;
  struct CoveWtsInfoExPrefix {
    DWORD level;
    DWORD reserved;
    ULONG sessionId;
    WTS_CONNECTSTATE_CLASS sessionState;
    LONG sessionFlags;
  };
  LPWSTR raw = nullptr;
  DWORD bytes = 0;
  if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, sessionId, kWtsSessionInfoEx, &raw, &bytes) || !raw)
    return false;
  bool locked = false;
  if (bytes >= sizeof(CoveWtsInfoExPrefix)) {
    const auto* info = reinterpret_cast<const CoveWtsInfoExPrefix*>(raw);
    if (info->level == 1) {
      // On Windows 8 / 10 / 11: WTS_SESSIONSTATE_LOCK == 0, WTS_SESSIONSTATE_UNLOCK == 1.
      locked = (info->sessionFlags == kWtsSessionStateLock);
    }
  }
  WTSFreeMemory(raw);
  return locked;
}

static std::wstring basenameLower(const std::wstring& fullPath) {
  size_t pos = fullPath.find_last_of(L"\\/");
  return toLowerWide(pos == std::wstring::npos ? fullPath : fullPath.substr(pos + 1));
}

static std::wstring foregroundProcessNameLower() {
  HWND fg = GetForegroundWindow();
  if (!fg) return {};
  DWORD pid = 0;
  GetWindowThreadProcessId(fg, &pid);
  if (!pid) return {};
  UniqueHandle proc(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  if (!proc.valid()) return {};
  return basenameLower(processImagePath(proc.h));
}

static bool isProcessRunningInSession(DWORD sessionId, const wchar_t* exeNameLower) {
  UniqueHandle snap(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (!snap.valid()) return false;
  PROCESSENTRY32W pe{};
  pe.dwSize = sizeof(pe);
  if (Process32FirstW(snap.h, &pe)) {
    do {
      if (toLowerWide(pe.szExeFile) == exeNameLower) {
        DWORD procSession = 0xFFFFFFFFu;
        if (ProcessIdToSessionId(pe.th32ProcessID, &procSession) && procSession == sessionId) {
          return true;
        }
      }
    } while (Process32NextW(snap.h, &pe));
  }
  return false;
}

// ── Scan Code Mapping & Input State Machine ──────────────────────────────────

static uint16_t keyScanCode(const std::string& code) {
  static const std::unordered_map<std::string, uint16_t> kNamed = {
      {"Enter", 0x1C}, {"Escape", 0x01}, {"Backspace", 0x0E}, {"Tab", 0x0F}, {"Space", 0x39},
      {"Delete", 0xE053}, {"Insert", 0xE052}, {"Home", 0xE047}, {"End", 0xE04F},
      {"PageUp", 0xE049}, {"PageDown", 0xE051},
      {"ArrowLeft", 0xE04B}, {"ArrowUp", 0xE048}, {"ArrowRight", 0xE04D}, {"ArrowDown", 0xE050},
      {"CapsLock", 0x3A},
      {"ShiftLeft", 0x2A}, {"ShiftRight", 0x36},
      {"ControlLeft", 0x1D}, {"ControlRight", 0xE01D},
      {"AltLeft", 0x38}, {"AltRight", 0xE038},
      {"MetaLeft", 0xE05B}, {"MetaRight", 0xE05C},
      {"Minus", 0x0C}, {"Equal", 0x0D}, {"BracketLeft", 0x1A}, {"BracketRight", 0x1B},
      {"Backslash", 0x2B}, {"Semicolon", 0x27}, {"Quote", 0x28}, {"Comma", 0x33},
      {"Period", 0x34}, {"Slash", 0x35}, {"Backquote", 0x29},
      {"NumpadAdd", 0x4E}, {"NumpadSubtract", 0x4A}, {"NumpadMultiply", 0x37},
      {"NumpadDivide", 0xE035}, {"NumpadDecimal", 0x53}, {"NumpadEnter", 0xE01C},
      {"F11", 0x57}, {"F12", 0x58},
  };
  static constexpr uint16_t kLetters[26] = {
      0x1E, 0x30, 0x2E, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32,
      0x31, 0x18, 0x19, 0x10, 0x13, 0x1F, 0x14, 0x16, 0x2F, 0x11, 0x2D, 0x15, 0x2C,
  };
  static constexpr uint16_t kNumpad[10] = {
      0x52, 0x4F, 0x50, 0x51, 0x4B, 0x4C, 0x4D, 0x47, 0x48, 0x49,
  };
  if (code.empty()) return 0;
  auto it = kNamed.find(code);
  if (it != kNamed.end()) return it->second;
  if (code.size() == 4 && code.compare(0, 3, "Key") == 0 && code[3] >= 'A' && code[3] <= 'Z')
    return kLetters[code[3] - 'A'];
  if (code.size() == 6 && code.compare(0, 5, "Digit") == 0 && code[5] >= '0' && code[5] <= '9')
    return static_cast<uint16_t>(code[5] == '0' ? 0x0B : (1 + (code[5] - '0')));
  if (code.size() == 7 && code.compare(0, 6, "Numpad") == 0 && code[6] >= '0' && code[6] <= '9')
    return kNumpad[code[6] - '0'];
  if (code.size() >= 2 && code[0] == 'F') {
    int n = std::atoi(code.c_str() + 1);
    if (n >= 1 && n <= 10 && std::to_string(n) == code.substr(1))
      return static_cast<uint16_t>(0x3A + n);
  }
  return 0;
}

static int clampAbsoluteCoord(double v) {
  if (!std::isfinite(v)) return 0;
  if (v < 0.0) v = 0.0;
  else if (v > 1.0) v = 1.0;
  return static_cast<int>(std::llround(v * 65535.0));
}

// ── Pixel Conversion & Scaling (BGRA -> BGRA / NV12) ─────────────────────────

enum class PixelFormat : uint32_t { Bgra = 0, Nv12 = 1 };
enum class ColorSpace : uint32_t { Srgb = 0, Bt709Limited = 1, Bt601Limited = 2 };

#pragma pack(push, 1)
struct SecureFrameHeader {
  uint32_t magic;
  uint32_t width;
  uint32_t height;
  uint32_t pixelFormat;
  uint32_t colorSpace;
  uint32_t byteLength;
  uint64_t timestampUs;
};
struct SecureFramePatchHeader {
  uint32_t magic;
  uint32_t width;
  uint32_t height;
  uint32_t pixelFormat;
  uint32_t colorSpace;
  uint32_t byteLength;
  uint64_t timestampUs;
  uint32_t rectX;
  uint32_t rectY;
  uint32_t rectW;
  uint32_t rectH;
};
#pragma pack(pop)
static_assert(sizeof(SecureFrameHeader) == 32, "SecureFrameHeader must be 32 bytes");
static_assert(sizeof(SecureFramePatchHeader) == 48, "SecureFramePatchHeader must be 48 bytes");

struct DirtyRect {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
  bool empty() const { return w <= 0 || h <= 0; }
};

static DirtyRect alignDirtyRect(int x0, int y0, int x1, int y1, int frameW, int frameH) {
  x0 = std::clamp(x0, 0, frameW);
  y0 = std::clamp(y0, 0, frameH);
  x1 = std::clamp(x1, 0, frameW);
  y1 = std::clamp(y1, 0, frameH);
  if (x1 <= x0 || y1 <= y0) return {};
  x0 &= ~1;
  y0 &= ~1;
  x1 = std::min(frameW, (x1 + 1) & ~1);
  y1 = std::min(frameH, (y1 + 1) & ~1);
  if (x1 - x0 < 2) {
    if (x0 + 2 <= frameW) x1 = x0 + 2;
    else if (x1 >= 2) x0 = x1 - 2;
  }
  if (y1 - y0 < 2) {
    if (y0 + 2 <= frameH) y1 = y0 + 2;
    else if (y1 >= 2) y0 = y1 - 2;
  }
  if (x1 - x0 < 2 || y1 - y0 < 2) return {};
  return { x0, y0, x1 - x0, y1 - y0 };
}

static DirtyRect unionDirtyRect(DirtyRect a, DirtyRect b, int frameW, int frameH) {
  if (a.empty()) return b;
  if (b.empty()) return a;
  return alignDirtyRect(
      std::min(a.x, b.x), std::min(a.y, b.y),
      std::max(a.x + a.w, b.x + b.w), std::max(a.y + a.h, b.y + b.h),
      frameW, frameH);
}

static DirtyRect diffBgraBounds(const uint8_t* a, const uint8_t* b, int w, int h) {
  const size_t rowBytes = size_t(w) * 4;
  int minY = h, maxY = -1;
  int minX = w, maxX = -1;
  for (int y = 0; y < h; ++y) {
    const uint8_t* ra = a + size_t(y) * rowBytes;
    const uint8_t* rb = b + size_t(y) * rowBytes;
    if (std::memcmp(ra, rb, rowBytes) == 0) continue;
    if (y < minY) minY = y;
    maxY = y;
    int lx = 0;
    while (lx < minX) {
      uint32_t pa = 0, pb = 0;
      std::memcpy(&pa, ra + size_t(lx) * 4, 4);
      std::memcpy(&pb, rb + size_t(lx) * 4, 4);
      if (pa != pb) { minX = lx; break; }
      ++lx;
    }
    int rx = w - 1;
    while (rx > maxX) {
      uint32_t pa = 0, pb = 0;
      std::memcpy(&pa, ra + size_t(rx) * 4, 4);
      std::memcpy(&pb, rb + size_t(rx) * 4, 4);
      if (pa != pb) { maxX = rx; break; }
      --rx;
    }
  }
  if (maxY < minY || maxX < minX) return {};
  return alignDirtyRect(minX, minY, maxX + 1, maxY + 1, w, h);
}

static void copyBgraRect(const uint8_t* src, uint8_t* dst, int fullW, DirtyRect r) {
  if (r.empty()) return;
  const size_t stride = size_t(fullW) * 4;
  const size_t copyBytes = size_t(r.w) * 4;
  const size_t xOff = size_t(r.x) * 4;
  for (int y = r.y; y < r.y + r.h; ++y) {
    std::memcpy(dst + size_t(y) * stride + xOff, src + size_t(y) * stride + xOff, copyBytes);
  }
}

static void extractBgraRect(const uint8_t* fullBgra, int fullW, DirtyRect r, uint8_t* dstPatch) {
  const size_t srcStride = size_t(fullW) * 4;
  const size_t dstStride = size_t(r.w) * 4;
  const size_t xOff = size_t(r.x) * 4;
  for (int row = 0; row < r.h; ++row) {
    std::memcpy(dstPatch + size_t(row) * dstStride,
                fullBgra + size_t(r.y + row) * srcStride + xOff,
                dstStride);
  }
}

static void forceOpaqueAlpha(uint8_t* bgra, size_t pixelCount) {
  for (size_t i = 0; i < pixelCount; ++i) bgra[i * 4 + 3] = 255;
}

static void scaleBgraBilinear(
    const uint8_t* src, int srcW, int srcH, int srcStride,
    uint8_t* dst, int dstW, int dstH) {
  if (srcW == dstW && srcH == dstH) {
    for (int y = 0; y < dstH; ++y) {
      uint8_t* out = dst + size_t(y) * size_t(dstW) * 4;
      std::memcpy(out, src + size_t(y) * size_t(srcStride), size_t(dstW) * 4);
      forceOpaqueAlpha(out, size_t(dstW));
    }
    return;
  }
  thread_local int cachedSrcW = 0, cachedDstW = 0;
  thread_local std::vector<int> x0Lut, x1Lut, wx1Lut;
  if (cachedSrcW != srcW || cachedDstW != dstW) {
    cachedSrcW = srcW;
    cachedDstW = dstW;
    x0Lut.resize(size_t(dstW));
    x1Lut.resize(size_t(dstW));
    wx1Lut.resize(size_t(dstW));
    const double scaleX = double(srcW) / double(dstW);
    for (int x = 0; x < dstW; ++x) {
      const double fx = (x + 0.5) * scaleX - 0.5;
      int x0 = static_cast<int>(std::floor(fx));
      int x1 = x0 + 1;
      double wx1 = fx - x0;
      if (x0 < 0) { x0 = 0; x1 = 0; wx1 = 0.0; }
      if (x1 >= srcW) { x1 = srcW - 1; x0 = std::min(x0, x1); }
      x0Lut[size_t(x)] = x0 * 4;
      x1Lut[size_t(x)] = x1 * 4;
      wx1Lut[size_t(x)] = static_cast<int>(std::llround(wx1 * 256.0));
    }
  }
  const int* x0Ptr = x0Lut.data();
  const int* x1Ptr = x1Lut.data();
  const int* wx1Ptr = wx1Lut.data();
  const double scaleY = double(srcH) / double(dstH);
  for (int y = 0; y < dstH; ++y) {
    const double fy = (y + 0.5) * scaleY - 0.5;
    int y0 = static_cast<int>(std::floor(fy));
    int y1 = y0 + 1;
    double wy1 = fy - y0;
    if (y0 < 0) { y0 = 0; y1 = 0; wy1 = 0.0; }
    if (y1 >= srcH) { y1 = srcH - 1; y0 = std::min(y0, y1); }
    const int wy1i = static_cast<int>(std::llround(wy1 * 256.0));
    const int wy0i = 256 - wy1i;
    const uint8_t* row0 = src + size_t(y0) * size_t(srcStride);
    const uint8_t* row1 = src + size_t(y1) * size_t(srcStride);
    uint8_t* out = dst + size_t(y) * size_t(dstW) * 4;
    for (int x = 0; x < dstW; ++x) {
      const int o0 = x0Ptr[x];
      const int o1 = x1Ptr[x];
      const int wx1i = wx1Ptr[x];
      const int wx0i = 256 - wx1i;
      const uint8_t* p00 = row0 + o0;
      const uint8_t* p01 = row0 + o1;
      const uint8_t* p10 = row1 + o0;
      const uint8_t* p11 = row1 + o1;
      const int bTop = p00[0] * wx0i + p01[0] * wx1i;
      const int bBot = p10[0] * wx0i + p11[0] * wx1i;
      const int gTop = p00[1] * wx0i + p01[1] * wx1i;
      const int gBot = p10[1] * wx0i + p11[1] * wx1i;
      const int rTop = p00[2] * wx0i + p01[2] * wx1i;
      const int rBot = p10[2] * wx0i + p11[2] * wx1i;
      out[x * 4 + 0] = static_cast<uint8_t>((bTop * wy0i + bBot * wy1i + 32768) >> 16);
      out[x * 4 + 1] = static_cast<uint8_t>((gTop * wy0i + gBot * wy1i + 32768) >> 16);
      out[x * 4 + 2] = static_cast<uint8_t>((rTop * wy0i + rBot * wy1i + 32768) >> 16);
      out[x * 4 + 3] = 255;
    }
  }
}

static inline uint8_t clampByte(int v) {
  return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

static void convertBgraRectToNv12(
    const uint8_t* fullBgra, int fullW, DirtyRect r, ColorSpace cs, uint8_t* nv12) {
  const bool bt601 = (cs == ColorSpace::Bt601Limited);
  const int yr = bt601 ? 66 : 47;
  const int yg = bt601 ? 129 : 157;
  const int yb = bt601 ? 25 : 16;
  const int ur = bt601 ? -38 : -26;
  const int ug = bt601 ? -74 : -86;
  const int ub = 112;
  const int vr = 112;
  const int vg = bt601 ? -94 : -102;
  const int vb = bt601 ? -18 : -10;

  const size_t fullStride = size_t(fullW) * 4;
  const size_t xOff = size_t(r.x) * 4;
  uint8_t* yPlane = nv12;
  uint8_t* uvPlane = nv12 + size_t(r.w) * size_t(r.h);

  for (int row = 0; row < r.h; ++row) {
    const uint8_t* src = fullBgra + size_t(r.y + row) * fullStride + xOff;
    uint8_t* yOut = yPlane + size_t(row) * size_t(r.w);
    for (int x = 0; x < r.w; ++x) {
      const int b = src[x * 4 + 0];
      const int g = src[x * 4 + 1];
      const int red = src[x * 4 + 2];
      yOut[x] = clampByte(((yr * red + yg * g + yb * b + 128) >> 8) + 16);
    }
  }

  for (int row = 0; row < r.h; row += 2) {
    const uint8_t* r0 = fullBgra + size_t(r.y + row) * fullStride + xOff;
    const uint8_t* r1 = fullBgra + size_t(r.y + row + 1) * fullStride + xOff;
    uint8_t* uvOut = uvPlane + size_t(row / 2) * size_t(r.w);
    for (int x = 0; x < r.w; x += 2) {
      const int i0 = x * 4;
      const int i1 = (x + 1) * 4;
      const int b = (r0[i0 + 0] + r0[i1 + 0] + r1[i0 + 0] + r1[i1 + 0] + 2) >> 2;
      const int g = (r0[i0 + 1] + r0[i1 + 1] + r1[i0 + 1] + r1[i1 + 1] + 2) >> 2;
      const int red = (r0[i0 + 2] + r0[i1 + 2] + r1[i0 + 2] + r1[i1 + 2] + 2) >> 2;
      uvOut[x + 0] = clampByte(((ur * red + ug * g + ub * b + 128) >> 8) + 128);
      uvOut[x + 1] = clampByte(((vr * red + vg * g + vb * b + 128) >> 8) + 128);
    }
  }
}

static void convertBgraToNv12(
    const uint8_t* bgra, int width, int height, ColorSpace cs, uint8_t* nv12) {
  convertBgraRectToNv12(bgra, width, { 0, 0, width, height }, cs, nv12);
}

// ── Desktop State Classification & Anti-Accidental-Click Gate ────────────────

enum class DesktopKind { Normal, UacSecure, Locked, OtherSecure };

static DesktopKind classifyDesktop(
    const std::wstring& desktopNameLower,
    bool sessionLocked,
    const std::wstring& foregroundExeLower,
    bool consentRunning) {
  if (sessionLocked) return DesktopKind::Locked;
  if (desktopNameLower == L"default") return DesktopKind::Normal;
  if (desktopNameLower == L"winlogon") {
    if (foregroundExeLower == L"logonui.exe") return DesktopKind::OtherSecure;
    if (foregroundExeLower == L"consent.exe" || consentRunning) return DesktopKind::UacSecure;
  }
  return DesktopKind::OtherSecure;
}

class UacEntryInputGate {
  bool active_ = false;
  uint64_t enteredAtMs_ = 0;
  bool frameSent_ = false;
public:
  void enter(uint64_t nowMs) {
    active_ = true;
    enteredAtMs_ = nowMs;
    frameSent_ = false;
  }
  void leave() {
    active_ = false;
    frameSent_ = false;
  }
  void markFrameSent() { frameSent_ = true; }
  bool allowAction(uint64_t nowMs) const {
    if (!active_) return true;
    return frameSent_ && nowMs >= enteredAtMs_ + kUacEntryGuardMs;
  }
};

// ── Service Config File (%ProgramData%\Cove\uac-service-config.json) ─────────

struct ServiceConfig {
  int serviceVersion = kServiceVersion;
  std::vector<std::wstring> allowedExePaths;
};

static bool loadServiceConfig(ServiceConfig& out) {
  std::wstring cfgPath = serviceConfigPath();
  if (cfgPath.empty() || hasReparsePointInPath(cfgPath)) return false;
  std::ifstream ifs(cfgPath.c_str(), std::ios::binary);
  if (!ifs) return false;
  std::string content((std::istreambuf_iterator<char>(ifs)), std::istreambuf_iterator<char>());
  JsonValue root;
  if (!parseJson(content, root) || root.type != JsonValue::Type::Object) return false;
  out.serviceVersion = static_cast<int>(root.integer("serviceVersion", 0));
  out.allowedExePaths.clear();
  const JsonValue* list = root.get("allowedExePaths");
  if (list && list->type == JsonValue::Type::Array) {
    for (const auto& item : list->arrVal) {
      if (item.type == JsonValue::Type::String && !item.strVal.empty()) {
        out.allowedExePaths.push_back(toLowerWide(utf8ToWide(item.strVal)));
      }
    }
  }
  return out.serviceVersion == kServiceVersion && !out.allowedExePaths.empty();
}

static bool saveServiceConfig(const ServiceConfig& cfg) {
  std::wstring dir = serviceConfigDir();
  if (dir.empty()) return false;
  CreateDirectoryW(dir.c_str(), nullptr);
  std::wstring cfgPath = serviceConfigPath();
  std::ostringstream oss;
  oss << "{\"serviceVersion\":" << cfg.serviceVersion << ",\"allowedExePaths\":[";
  for (size_t i = 0; i < cfg.allowedExePaths.size(); ++i) {
    if (i > 0) oss << ',';
    oss << '"' << jsonEscape(wideToUtf8(cfg.allowedExePaths[i])) << '"';
  }
  oss << "]}\n";
  {
    std::ofstream ofs(cfgPath.c_str(), std::ios::binary | std::ios::trunc);
    if (!ofs) return false;
    std::string body = oss.str();
    ofs.write(body.data(), std::streamsize(body.size()));
    if (!ofs) return false;
  }
  return setPathDacl(cfgPath, L"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;BU)");
}

static bool isClientExecutableAllowed(const ServiceConfig& cfg, HANDLE clientProcess) {
  std::wstring img = processImagePath(clientProcess);
  if (img.empty() || hasReparsePointInPath(img)) return false;
  std::wstring canon = toLowerWide(canonicalizeExistingPath(img));
  if (canon.empty()) return false;
  for (const auto& allowed : cfg.allowedExePaths) {
    if (canon == allowed) return true;
  }
  return false;
}

// ── Secure Desktop Capture (DXGI primary + GDI BitBlt instant fallback) ──────

struct CaptureConfig {
  int width = 1280;
  int height = 720;
  PixelFormat pixelFormat = PixelFormat::Bgra;
  ColorSpace colorSpace = ColorSpace::Srgb;
};

static bool frameLooksNonBlack(const uint8_t* bgra, int w, int h) {
  const int stepY = std::max(1, h / 16);
  const int stepX = std::max(1, w / 16);
  for (int y = stepY / 2; y < h; y += stepY) {
    const uint8_t* row = bgra + size_t(y) * size_t(w) * 4;
    for (int x = stepX / 2; x < w; x += stepX) {
      if (row[x * 4 + 0] != 0 || row[x * 4 + 1] != 0 || row[x * 4 + 2] != 0) return true;
    }
  }
  return false;
}

class PersistentCursorOverlay {
  static constexpr int kBox = 64;
  HDC memDc_ = nullptr;
  HBITMAP dib_ = nullptr;
  HGDIOBJ oldObj_ = nullptr;
  uint8_t* patch_ = nullptr;
  HCURSOR cachedCursor_ = nullptr;
  int cachedHotX_ = 0;
  int cachedHotY_ = 0;

  bool hasPrev_ = false;
  bool prevShowing_ = false;
  int prevCx_ = 0;
  int prevCy_ = 0;
  int prevDrawW_ = 0;
  int prevDrawH_ = 0;
  HCURSOR prevCursor_ = nullptr;
  DirtyRect prevRect_{};

  void release() {
    if (memDc_ && oldObj_) SelectObject(memDc_, oldObj_);
    oldObj_ = nullptr;
    if (dib_) DeleteObject(dib_);
    dib_ = nullptr;
    if (memDc_) DeleteDC(memDc_);
    memDc_ = nullptr;
    patch_ = nullptr;
  }

  bool ensureSurface() {
    if (memDc_ && dib_ && patch_) return true;
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    memDc_ = CreateCompatibleDC(screenDc);
    if (!memDc_) { ReleaseDC(nullptr, screenDc); return false; }
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = kBox;
    bmi.bmiHeader.biHeight = -kBox;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    dib_ = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    ReleaseDC(nullptr, screenDc);
    if (!dib_ || !bits) { release(); return false; }
    oldObj_ = SelectObject(memDc_, dib_);
    patch_ = static_cast<uint8_t*>(bits);
    return true;
  }

public:
  ~PersistentCursorOverlay() { release(); }

  void resetState() {
    hasPrev_ = false;
    prevShowing_ = false;
    prevRect_ = {};
    prevCursor_ = nullptr;
  }

  // Updates `composed` with the live Windows cursor scaled into [dstW, dstH].
  // When `desktopChanged` is false, restores only the old cursor rect from
  // `scaledBase` and stamps the new cursor, returning the exact dirty rect.
  DirtyRect apply(
      const uint8_t* scaledBase, uint8_t* composed,
      int dstW, int dstH, int srcW, int srcH,
      bool desktopChanged, bool& outCursorChanged) {
    outCursorChanged = false;
    CURSORINFO ci{};
    ci.cbSize = sizeof(ci);
    const bool showing = GetCursorInfo(&ci) && (ci.flags & CURSOR_SHOWING) != 0 && ci.hCursor != nullptr;
    int cx = 0, cy = 0, drawW = 0, drawH = 0;
    HCURSOR hcur = showing ? ci.hCursor : nullptr;
    if (showing) {
      if (hcur != cachedCursor_) {
        cachedCursor_ = hcur;
        cachedHotX_ = 0;
        cachedHotY_ = 0;
        ICONINFO ii{};
        if (GetIconInfo(hcur, &ii)) {
          cachedHotX_ = int(ii.xHotspot);
          cachedHotY_ = int(ii.yHotspot);
          if (ii.hbmMask) DeleteObject(ii.hbmMask);
          if (ii.hbmColor) DeleteObject(ii.hbmColor);
        }
      }
      const int safeSrcW = std::max(1, srcW);
      const int safeSrcH = std::max(1, srcH);
      cx = static_cast<int>(std::llround(double(ci.ptScreenPos.x - cachedHotX_) * double(dstW) / double(safeSrcW)));
      cy = static_cast<int>(std::llround(double(ci.ptScreenPos.y - cachedHotY_) * double(dstH) / double(safeSrcH)));
      const int sysW = std::max(16, GetSystemMetrics(SM_CXCURSOR));
      const int sysH = std::max(16, GetSystemMetrics(SM_CYCURSOR));
      drawW = std::clamp(static_cast<int>(std::llround(double(sysW) * double(dstW) / double(safeSrcW))), 16, kBox);
      drawH = std::clamp(static_cast<int>(std::llround(double(sysH) * double(dstH) / double(safeSrcH))), 16, kBox);
    }

    const bool changed = !hasPrev_ || showing != prevShowing_ ||
        (showing && (cx != prevCx_ || cy != prevCy_ || drawW != prevDrawW_ || drawH != prevDrawH_ || hcur != prevCursor_));
    outCursorChanged = changed;
    if (!desktopChanged && !changed) return {};

    const DirtyRect oldRect = prevRect_;
    if (desktopChanged) {
      std::memcpy(composed, scaledBase, size_t(dstW) * size_t(dstH) * 4);
    } else if (!oldRect.empty()) {
      copyBgraRect(scaledBase, composed, dstW, oldRect);
    }

    DirtyRect newRect{};
    if (showing && ensureSurface()) {
      const int copyW = std::min(kBox, drawW);
      const int copyH = std::min(kBox, drawH);
      std::memset(patch_, 0, size_t(kBox) * size_t(kBox) * 4);
      const size_t dstStride = size_t(dstW) * 4;
      for (int py = 0; py < copyH; ++py) {
        const int sy = cy + py;
        if (sy < 0 || sy >= dstH) continue;
        const int xStart = std::max(0, -cx);
        const int xEnd = std::min(copyW, dstW - cx);
        if (xEnd > xStart) {
          std::memcpy(
              patch_ + (size_t(py) * kBox + size_t(xStart)) * 4,
              composed + size_t(sy) * dstStride + size_t(cx + xStart) * 4,
              size_t(xEnd - xStart) * 4);
        }
      }
      DrawIconEx(memDc_, 0, 0, hcur, copyW, copyH, 0, nullptr, DI_NORMAL);
      for (int py = 0; py < copyH; ++py) {
        const int sy = cy + py;
        if (sy < 0 || sy >= dstH) continue;
        const int xStart = std::max(0, -cx);
        const int xEnd = std::min(copyW, dstW - cx);
        uint8_t* dstRow = composed + size_t(sy) * dstStride;
        const uint8_t* srcRow = patch_ + size_t(py) * kBox * 4;
        for (int px = xStart; px < xEnd; ++px) {
          uint8_t* d = dstRow + size_t(cx + px) * 4;
          const uint8_t* s = srcRow + size_t(px) * 4;
          d[0] = s[0]; d[1] = s[1]; d[2] = s[2]; d[3] = 255;
        }
      }
      newRect = alignDirtyRect(cx, cy, cx + copyW, cy + copyH, dstW, dstH);
    }

    hasPrev_ = true;
    prevShowing_ = showing;
    prevCx_ = cx;
    prevCy_ = cy;
    prevDrawW_ = drawW;
    prevDrawH_ = drawH;
    prevCursor_ = hcur;
    prevRect_ = newRect;
    return unionDirtyRect(oldRect, newRect, dstW, dstH);
  }
};

class GdiDesktopCapturer {
  int width_ = 0;
  int height_ = 0;
  HDC memDc_ = nullptr;
  HBITMAP dib_ = nullptr;
  HGDIOBJ oldObj_ = nullptr;
  uint8_t* pixels_ = nullptr;

  void release() {
    if (memDc_ && oldObj_) SelectObject(memDc_, oldObj_);
    oldObj_ = nullptr;
    if (dib_) DeleteObject(dib_);
    dib_ = nullptr;
    if (memDc_) DeleteDC(memDc_);
    memDc_ = nullptr;
    pixels_ = nullptr;
    width_ = height_ = 0;
  }

  bool ensureSurface(int w, int h) {
    if (w == width_ && h == height_ && memDc_ && dib_ && pixels_) return true;
    release();
    if (w < 2 || h < 2 || w > 8192 || h > 4320) return false;
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    memDc_ = CreateCompatibleDC(screenDc);
    if (!memDc_) { ReleaseDC(nullptr, screenDc); return false; }
    SetStretchBltMode(memDc_, COLORONCOLOR);
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h; // top-down BGRA
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    dib_ = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    ReleaseDC(nullptr, screenDc);
    if (!dib_ || !bits) { release(); return false; }
    oldObj_ = SelectObject(memDc_, dib_);
    pixels_ = static_cast<uint8_t*>(bits);
    width_ = w;
    height_ = h;
    return true;
  }

public:
  ~GdiDesktopCapturer() { release(); }

  // Captures the Winlogon desktop directly into [dstW, dstH] (without cursor;
  // PersistentCursorOverlay composites the cursor identically for DXGI & GDI).
  bool captureScaled(int dstW, int dstH, int& outSrcW, int& outSrcH, const uint8_t*& outBgra) {
    const int srcW = GetSystemMetrics(SM_CXSCREEN);
    const int srcH = GetSystemMetrics(SM_CYSCREEN);
    if (srcW < 2 || srcH < 2 || !ensureSurface(dstW, dstH)) return false;
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    BOOL ok = FALSE;
    if (srcW == dstW && srcH == dstH) {
      ok = BitBlt(memDc_, 0, 0, dstW, dstH, screenDc, 0, 0, SRCCOPY | CAPTUREBLT);
    } else {
      ok = StretchBlt(memDc_, 0, 0, dstW, dstH, screenDc, 0, 0, srcW, srcH, SRCCOPY | CAPTUREBLT);
    }
    ReleaseDC(nullptr, screenDc);
    if (!ok) return false;
    forceOpaqueAlpha(pixels_, size_t(dstW) * size_t(dstH));
    outSrcW = srcW;
    outSrcH = srcH;
    outBgra = pixels_;
    return true;
  }
};

class DxgiSecureCapturer {
  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<IDXGIOutputDuplication> dupl_;
  ComPtr<ID3D11Texture2D> fullStaging_;

  // GPU VideoProcessor downscaler (srcW x srcH -> dstW x dstH on GPU before readback).
  ComPtr<ID3D11VideoDevice> videoDev_;
  ComPtr<ID3D11VideoContext> videoCtx_;
  ComPtr<ID3D11VideoProcessorEnumerator> vpEnum_;
  ComPtr<ID3D11VideoProcessor> vp_;
  ComPtr<ID3D11Texture2D> vpSrcTex_;
  ComPtr<ID3D11VideoProcessorInputView> vpIn_;
  ComPtr<ID3D11Texture2D> vpDstTex_;
  ComPtr<ID3D11VideoProcessorOutputView> vpOut_;
  ComPtr<ID3D11Texture2D> scaledStaging_;
  bool vpReady_ = false;
  bool vpAttempted_ = false;

  int srcW_ = 0;
  int srcH_ = 0;
  int dstW_ = 0;
  int dstH_ = 0;
  bool hasDesktopSurface_ = false;
  std::vector<uint8_t> scaledBaseBgra_;

  void resetScaler() {
    vpOut_.Reset();
    vpDstTex_.Reset();
    vpIn_.Reset();
    vpSrcTex_.Reset();
    vp_.Reset();
    vpEnum_.Reset();
    scaledStaging_.Reset();
    vpReady_ = false;
    vpAttempted_ = false;
  }

  void ensureOutput(int dstW, int dstH) {
    if (dstW_ == dstW && dstH_ == dstH && !scaledBaseBgra_.empty()) return;
    resetScaler();
    dstW_ = dstW;
    dstH_ = dstH;
    scaledBaseBgra_.assign(size_t(dstW_) * size_t(dstH_) * 4, 0);
    hasDesktopSurface_ = false;
    if (dstW_ == srcW_ && dstH_ == srcH_) return;
    vpAttempted_ = true;
    if (!device_ || !context_) return;
    if (FAILED(device_.As(&videoDev_)) || FAILED(context_.As(&videoCtx_))) return;
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
    cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    cd.InputWidth = UINT(srcW_);
    cd.InputHeight = UINT(srcH_);
    cd.OutputWidth = UINT(dstW_);
    cd.OutputHeight = UINT(dstH_);
    cd.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    if (FAILED(videoDev_->CreateVideoProcessorEnumerator(&cd, vpEnum_.GetAddressOf()))) return;
    if (FAILED(videoDev_->CreateVideoProcessor(vpEnum_.Get(), 0, vp_.GetAddressOf()))) return;

    D3D11_TEXTURE2D_DESC sd{};
    sd.Width = UINT(srcW_);
    sd.Height = UINT(srcH_);
    sd.MipLevels = 1;
    sd.ArraySize = 1;
    sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.SampleDesc.Count = 1;
    sd.Usage = D3D11_USAGE_DEFAULT;
    sd.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    if (FAILED(device_->CreateTexture2D(&sd, nullptr, vpSrcTex_.GetAddressOf()))) { resetScaler(); return; }

    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
    ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    ivd.Texture2D.MipSlice = 0;
    if (FAILED(videoDev_->CreateVideoProcessorInputView(vpSrcTex_.Get(), vpEnum_.Get(), &ivd, vpIn_.GetAddressOf()))) {
      resetScaler(); return;
    }

    D3D11_TEXTURE2D_DESC dd{};
    dd.Width = UINT(dstW_);
    dd.Height = UINT(dstH_);
    dd.MipLevels = 1;
    dd.ArraySize = 1;
    dd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    dd.SampleDesc.Count = 1;
    dd.Usage = D3D11_USAGE_DEFAULT;
    dd.BindFlags = D3D11_BIND_RENDER_TARGET;
    if (FAILED(device_->CreateTexture2D(&dd, nullptr, vpDstTex_.GetAddressOf()))) { resetScaler(); return; }

    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
    ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    ovd.Texture2D.MipSlice = 0;
    if (FAILED(videoDev_->CreateVideoProcessorOutputView(vpDstTex_.Get(), vpEnum_.Get(), &ovd, vpOut_.GetAddressOf()))) {
      resetScaler(); return;
    }

    D3D11_TEXTURE2D_DESC st{};
    st.Width = UINT(dstW_);
    st.Height = UINT(dstH_);
    st.MipLevels = 1;
    st.ArraySize = 1;
    st.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    st.SampleDesc.Count = 1;
    st.Usage = D3D11_USAGE_STAGING;
    st.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(device_->CreateTexture2D(&st, nullptr, scaledStaging_.GetAddressOf()))) { resetScaler(); return; }

    vpReady_ = true;
  }

public:
  int srcWidth() const { return srcW_; }
  int srcHeight() const { return srcH_; }

  bool init() {
    reset();
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())))) return false;
    ComPtr<IDXGIAdapter1> chosenAdapter;
    ComPtr<IDXGIOutput1> chosenOutput;
    for (UINT a = 0; ; ++a) {
      ComPtr<IDXGIAdapter1> adapter;
      if (factory->EnumAdapters1(a, adapter.GetAddressOf()) == DXGI_ERROR_NOT_FOUND) break;
      for (UINT o = 0; ; ++o) {
        ComPtr<IDXGIOutput> output;
        if (adapter->EnumOutputs(o, output.GetAddressOf()) == DXGI_ERROR_NOT_FOUND) break;
        DXGI_OUTPUT_DESC desc{};
        if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop) continue;
        if (desc.DesktopCoordinates.left == 0 && desc.DesktopCoordinates.top == 0) {
          ComPtr<IDXGIOutput1> out1;
          if (SUCCEEDED(output.As(&out1))) {
            chosenAdapter = adapter;
            chosenOutput = out1;
            break;
          }
        }
      }
      if (chosenOutput) break;
    }
    if (!chosenOutput) return false;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_0 };
    if (FAILED(D3D11CreateDevice(
            chosenAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 1, D3D11_SDK_VERSION,
            device_.GetAddressOf(), nullptr, context_.GetAddressOf()))) {
      reset();
      return false;
    }
    if (FAILED(chosenOutput->DuplicateOutput(device_.Get(), dupl_.GetAddressOf()))) {
      reset();
      return false;
    }
    DXGI_OUTDUPL_DESC dd{};
    dupl_->GetDesc(&dd);
    srcW_ = int(dd.ModeDesc.Width);
    srcH_ = int(dd.ModeDesc.Height);
    if (srcW_ < 2 || srcH_ < 2 || srcW_ > 8192 || srcH_ > 4320 ||
        dd.ModeDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
      reset();
      return false;
    }
    D3D11_TEXTURE2D_DESC td{};
    td.Width = UINT(srcW_);
    td.Height = UINT(srcH_);
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_STAGING;
    td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(device_->CreateTexture2D(&td, nullptr, fullStaging_.GetAddressOf()))) {
      reset();
      return false;
    }
    hasDesktopSurface_ = false;
    return true;
  }

  void reset() {
    resetScaler();
    videoCtx_.Reset();
    videoDev_.Reset();
    dupl_.Reset();
    fullStaging_.Reset();
    context_.Reset();
    device_.Reset();
    scaledBaseBgra_.clear();
    hasDesktopSurface_ = false;
    srcW_ = srcH_ = dstW_ = dstH_ = 0;
  }

  // Non-blocking acquire (0 ms timeout). Only performs GPU scale + CPU readback
  // when LastPresentTime != 0 (actual desktop image update) or first frame;
  // cursor-only DXGI updates skip GPU readback completely.
  bool captureScaled(int reqW, int reqH, bool& desktopChanged, const uint8_t*& outScaledBgra) {
    desktopChanged = false;
    outScaledBgra = nullptr;
    if (!dupl_) return false;
    ensureOutput(reqW, reqH);

    DXGI_OUTDUPL_FRAME_INFO info{};
    ComPtr<IDXGIResource> res;
    HRESULT hr = dupl_->AcquireNextFrame(0, &info, res.GetAddressOf());
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
      if (!hasDesktopSurface_) return false;
      outScaledBgra = scaledBaseBgra_.data();
      return true;
    }
    if (FAILED(hr)) return false;

    bool ok = true;
    const bool needImageReadback = !hasDesktopSurface_ || info.LastPresentTime.QuadPart != 0;
    if (needImageReadback) {
      ok = false;
      ComPtr<ID3D11Texture2D> tex;
      if (SUCCEEDED(res.As(&tex))) {
        if (vpReady_ && (dstW_ != srcW_ || dstH_ != srcH_)) {
          context_->CopyResource(vpSrcTex_.Get(), tex.Get());
          D3D11_VIDEO_PROCESSOR_STREAM stream{};
          stream.Enable = TRUE;
          stream.pInputSurface = vpIn_.Get();
          if (SUCCEEDED(videoCtx_->VideoProcessorBlt(vp_.Get(), vpOut_.Get(), 0, 1, &stream))) {
            context_->CopyResource(scaledStaging_.Get(), vpDstTex_.Get());
            D3D11_MAPPED_SUBRESOURCE mapped{};
            if (SUCCEEDED(context_->Map(scaledStaging_.Get(), 0, D3D11_MAP_READ, 0, &mapped)) && mapped.pData) {
              const auto* src = static_cast<const uint8_t*>(mapped.pData);
              for (int y = 0; y < dstH_; ++y) {
                uint8_t* dstRow = scaledBaseBgra_.data() + size_t(y) * size_t(dstW_) * 4;
                std::memcpy(dstRow, src + size_t(y) * size_t(mapped.RowPitch), size_t(dstW_) * 4);
                forceOpaqueAlpha(dstRow, size_t(dstW_));
              }
              context_->Unmap(scaledStaging_.Get(), 0);
              ok = true;
            }
          }
        }
        if (!ok) {
          context_->CopyResource(fullStaging_.Get(), tex.Get());
          D3D11_MAPPED_SUBRESOURCE mapped{};
          if (SUCCEEDED(context_->Map(fullStaging_.Get(), 0, D3D11_MAP_READ, 0, &mapped)) && mapped.pData) {
            scaleBgraBilinear(
                static_cast<const uint8_t*>(mapped.pData), srcW_, srcH_, int(mapped.RowPitch),
                scaledBaseBgra_.data(), dstW_, dstH_);
            context_->Unmap(fullStaging_.Get(), 0);
            ok = true;
          }
        }
      }
      if (ok) {
        hasDesktopSurface_ = true;
        desktopChanged = true;
      }
    }
    dupl_->ReleaseFrame();
    if (!ok || !hasDesktopSurface_) return false;
    outScaledBgra = scaledBaseBgra_.data();
    return true;
  }
};

// ── Desktop-Bound Low-Level Hook Thread (Emergency Stop + Local Mouse) ───────

struct SharedHookState {
  std::atomic<bool> revoked{false};
  std::atomic<bool> emergencyTriggered{false};
  std::atomic<bool> emergencyOnSecure{false};
  std::atomic<uint32_t> lastLocalMouseTick{0};
  std::atomic<bool> onSecureDesktop{false};
  std::function<void(bool onSecure)> onEmergency;
};

static SharedHookState* g_activeHookState = nullptr;

static LRESULT CALLBACK lowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION && g_activeHookState) {
    const auto* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
    if ((kb->flags & LLKHF_INJECTED) == 0 && (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN)) {
      if (kb->vkCode == 'X') {
        const bool ctrl = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
        const bool alt = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
        const bool shift = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
        if (ctrl && alt && shift) {
          const bool secure = g_activeHookState->onSecureDesktop.load();
          g_activeHookState->revoked.store(true);
          g_activeHookState->emergencyOnSecure.store(secure);
          if (!g_activeHookState->emergencyTriggered.exchange(true)) {
            if (g_activeHookState->onEmergency) g_activeHookState->onEmergency(secure);
          }
          return 1; // Consume emergency stop key so it never triggers anything on UAC.
        }
      }
    }
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

static LRESULT CALLBACK lowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION && g_activeHookState) {
    const auto* ms = reinterpret_cast<const MSLLHOOKSTRUCT*>(lParam);
    if ((ms->flags & LLMHF_INJECTED) == 0) {
      g_activeHookState->lastLocalMouseTick.store(GetTickCount());
    }
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

class DesktopHookRunner {
  std::thread thread_;
  std::atomic<DWORD> threadId_{0};
  std::atomic<bool> running_{false};
  std::wstring attachedDesktop_;

public:
  ~DesktopHookRunner() { stop(); }

  void ensureDesktop(const std::wstring& desktopNameLower) {
    if (running_.load() && attachedDesktop_ == desktopNameLower) return;
    stop();
    attachedDesktop_ = desktopNameLower;
    running_.store(true);
    threadId_.store(0);
    std::mutex readyMu;
    std::condition_variable readyCv;
    bool ready = false;
    thread_ = std::thread([this, &readyMu, &readyCv, &ready]() {
      UniqueDesktop desk(OpenInputDesktop(0, FALSE, MAXIMUM_ALLOWED));
      if (desk.h) SetThreadDesktop(desk.h);
      MSG msg{};
      PeekMessageW(&msg, nullptr, 0, 0, PM_NOREMOVE);
      threadId_.store(GetCurrentThreadId());
      HHOOK kb = SetWindowsHookExW(WH_KEYBOARD_LL, lowLevelKeyboardProc, GetModuleHandleW(nullptr), 0);
      HHOOK ms = SetWindowsHookExW(WH_MOUSE_LL, lowLevelMouseProc, GetModuleHandleW(nullptr), 0);
      {
        std::lock_guard<std::mutex> lk(readyMu);
        ready = true;
      }
      readyCv.notify_one();
      while (running_.load() && GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
      if (kb) UnhookWindowsHookEx(kb);
      if (ms) UnhookWindowsHookEx(ms);
      running_.store(false);
    });
    std::unique_lock<std::mutex> lk(readyMu);
    readyCv.wait_for(lk, std::chrono::milliseconds(500), [&]() { return ready; });
  }

  void stop() {
    running_.store(false);
    DWORD tid = threadId_.load();
    if (tid) PostThreadMessageW(tid, WM_QUIT, 0, 0);
    if (thread_.joinable()) thread_.join();
    threadId_.store(0);
    attachedDesktop_.clear();
  }
};

// ── Game Mouse Mode Detection, Pointer Playout & Key Tap Pacing ──────────────
// Mirrors remote-input-helper.cs so UAC-enabled sessions preserve full game
// specialization (e.g. Genshin Impact center-pinned cursor, borderless
// fullscreen capture, window-confined FPS cameras, smooth 3.35ms motion pacing,
// and 18ms key-tap observability for 60 Hz frame polling).

class RemoteMouseMode {
  HWND owner_ = nullptr;
  bool candidate_ = false;
  bool stationaryHide_ = false;
  bool pinned_ = false;
  int lastX_ = 0;
  int lastY_ = 0;
  bool relative_ = false;

public:
  static constexpr uint32_t kMouseMove = MOUSEEVENTF_MOVE;
  static constexpr uint32_t kMouseMoveNoCoalesce = 0x2000u;

  bool relative() const { return relative_; }
  bool pinned() const { return pinned_; }

  // Games that clip to a single point (including a zero-area RECT, such as
  // Genshin Impact) can ignore MOUSEEVENTF_MOVE_NOCOALESCE even when SendInput
  // succeeds. Keep NOCOALESCE for games that confine to a whole window.
  uint32_t relativeMoveFlags() const {
    return (relative_ && pinned_) ? kMouseMove : (kMouseMove | kMouseMoveNoCoalesce);
  }

  static bool isPointClip(int left, int top, int right, int bottom) {
    const int64_t width = static_cast<int64_t>(right) - left;
    const int64_t height = static_cast<int64_t>(bottom) - top;
    return width >= 0 && width <= 1 && height >= 0 && height <= 1;
  }

  void noteAbsoluteMove(double x, double y) {
    if (std::abs(x - 0.5) > 0.01 || std::abs(y - 0.5) > 0.01) stationaryHide_ = false;
  }

  bool observe(HWND window, bool hidden = false, bool confined = false, bool centered = false,
               bool fullscreen = false, int x = 0, int y = 0, bool pointClip = false) {
    const bool sameWindow = (owner_ == window);
    owner_ = window;
    if (!hidden) stationaryHide_ = true;
    else if (!sameWindow || std::abs(lastX_ - x) > 4 || std::abs(lastY_ - y) > 4)
      stationaryHide_ = false;
    lastX_ = x;
    lastY_ = y;
    const bool eligible = (window != nullptr) && hidden;
    const bool next = eligible && (confined || (fullscreen && ((centered && !stationaryHide_) || (sameWindow && relative_))));
    pinned_ = next && (confined ? pointClip : (sameWindow && pinned_));
    relative_ = next && candidate_ && sameWindow;
    candidate_ = next;
    return relative_;
  }
};

class RemotePointerPlayout {
  static constexpr double kStepMs = 3.35;
  static constexpr double kTailMs = 6.0;
  static constexpr int kSamplesPerGap = 11;
  static constexpr int kBurstThreshold = 14;

  std::function<void(bool, double, double)> emit_;
  int settling_ = 0;
  int burstScore_ = 0;
  bool catchUp_ = false;
  bool slowInput_ = false;
  bool started_ = false;
  bool relative_ = false;
  double last_ = 0.0;
  double from_ = 0.0;
  double end_ = 0.0;
  double x_ = 0.0;
  double y_ = 0.0;
  double targetX_ = 0.0;
  double targetY_ = 0.0;
  double due_ = 0.0;

  void moveTo(double nextX, double nextY) {
    if (relative_) {
      nextX = std::round(nextX);
      nextY = std::round(nextY);
    }
    if (nextX == x_ && nextY == y_) return;
    emit_(relative_, relative_ ? (nextX - x_) : nextX, relative_ ? (nextY - y_) : nextY);
    x_ = nextX;
    y_ = nextY;
  }

public:
  explicit RemotePointerPlayout(std::function<void(bool, double, double)> emit)
      : emit_(std::move(emit)) {}

  double due() const { return due_; }
  bool pending() const { return started_ && (x_ != targetX_ || y_ != targetY_); }
  void cancel() { started_ = false; }

  void finish() {
    if (pending()) moveTo(targetX_, targetY_);
    cancel();
  }

  void push(bool delta, double a, double b, double now) {
    if (delta && ((a == 0.0 && b == 0.0) || std::abs(a) > 32767.0 || std::abs(b) > 32767.0)) return;
    if (delta != relative_) cancel();
    const bool jump = delta
        ? (std::abs(a) > 512.0 || std::abs(b) > 512.0)
        : (std::abs(a - targetX_) > 0.2 || std::abs(b - targetY_) > 0.2);
    if (!started_ || now - last_ > 36.0 || jump) {
      if (delta) finish();
      started_ = true;
      relative_ = delta;
      last_ = from_ = now;
      settling_ = burstScore_ = 0;
      catchUp_ = slowInput_ = false;
      x_ = targetX_ = a;
      y_ = targetY_ = b;
      emit_(delta, a, b);
      return;
    }
    const bool moving = pending();
    targetX_ = delta ? (targetX_ + a) : a;
    targetY_ = delta ? (targetY_ + b) : b;
    const double gap = now - last_;
    catchUp_ = gap >= 10.5;
    if (catchUp_) settling_ = 3;
    else if (gap >= 5.0 && settling_ != 0) --settling_;
    const bool sustained = gap >= 12.5 && gap <= 22.0;
    if (gap >= 18.0 && gap <= 35.0) burstScore_ = std::min(38, burstScore_ + kSamplesPerGap);
    else if (gap >= 4.0 && gap < 14.0 && burstScore_ > 0) --burstScore_;
    if (!moving || gap >= 1.5) {
      const double tail = kTailMs + ((sustained && slowInput_) ? 2.6 : settling_ / 3.0);
      end_ = now + ((burstScore_ >= kBurstThreshold && gap < 14.0) ? 16.0 : tail);
    }
    slowInput_ = sustained;
    last_ = now;
    from_ = std::max(from_, now - kStepMs);
    due_ = moving ? std::max(due_, from_ + kStepMs) : (from_ + kStepMs);
    advance(now);
  }

  void advance(double now) {
    if (!pending() || now < due_) return;
    if (now >= end_ - 0.5) {
      moveTo(targetX_, targetY_);
    } else {
      double t = (now - from_) / (end_ - from_);
      if (burstScore_ >= kBurstThreshold) t += t * (1.0 - t) * ((catchUp_ && !relative_) ? (2.0 - t) : 1.0);
      else t += (catchUp_ ? 1.0 : 0.5) * t * (1.0 - t);
      moveTo(x_ + (targetX_ - x_) * t, y_ + (targetY_ - y_) * t);
    }
    from_ = now;
    due_ = now + kStepMs;
    if (end_ - due_ < 1.75) due_ = end_;
  }
};

class RemoteKeyPlayout {
  static constexpr double kPhaseMs = 18.0;
  static constexpr int kMaxEdges = 16;

  struct Lane {
    int pending = 0;
    double next = 0.0;
    HWND window = nullptr;
  };

  std::unordered_map<uint16_t, Lane> lanes_;
  const std::set<uint16_t>& pressed_;
  std::function<void(uint16_t, bool)> send_;
  std::function<double()> clock_;
  std::function<HWND()> foreground_;
  double due_ = std::numeric_limits<double>::infinity();

  bool target(uint16_t key, const Lane& lane) const {
    return (pressed_.count(key) != 0) ^ ((lane.pending & 1) != 0);
  }

  void toggle(uint16_t key, Lane& lane) {
    send_(key, pressed_.count(key) == 0);
    --lane.pending;
    lane.next = clock_() + kPhaseMs;
  }

public:
  RemoteKeyPlayout(const std::set<uint16_t>& pressed,
                   std::function<void(uint16_t, bool)> send,
                   std::function<double()> clock,
                   std::function<HWND()> foreground)
      : pressed_(pressed), send_(std::move(send)), clock_(std::move(clock)), foreground_(std::move(foreground)) {}

  double due() const { return due_; }

  void push(uint16_t key, bool down, bool repeat, bool pace) {
    auto it = lanes_.find(key);
    if (repeat) {
      if (pressed_.count(key) != 0 && (it == lanes_.end() || it->second.pending == 0)) send_(key, true);
      return;
    }
    if (!pace) {
      advance(true);
      lanes_.erase(key);
      send_(key, down);
      return;
    }
    Lane& lane = lanes_[key];
    const bool prior = target(key, lane);
    if (!down && !prior) return;
    if (lane.pending == 0) lane.window = foreground_();
    lane.pending += (down && prior) ? 2 : 1;
    if (lane.next <= clock_()) toggle(key, lane);
    while (lane.pending > kMaxEdges) toggle(key, lane);
    if (lane.pending != 0) due_ = std::min(due_, lane.next);
  }

  void advance(bool finish = false) {
    if (std::isinf(due_) || (!finish && clock_() < due_)) return;
    const HWND window = foreground_();
    due_ = std::numeric_limits<double>::infinity();
    for (auto& [key, lane] : lanes_) {
      if (lane.pending == 0) continue;
      if (lane.window != window || clock_() - lane.next > 400.0) {
        lane.pending = 0;
        if (pressed_.count(key) != 0) send_(key, false);
        lane.next = 0.0;
        continue;
      }
      if (finish || clock_() >= lane.next) {
        do { toggle(key, lane); } while (finish && lane.pending > 0);
      }
      if (lane.pending != 0) due_ = std::min(due_, lane.next);
    }
  }

  void reconcile(std::set<uint16_t>* keep) {
    if (!keep) { cancel(); return; }
    for (auto& [key, lane] : lanes_) {
      if (keep->count(key) != 0) continue;
      if (!target(key, lane)) {
        if (lane.pending != 0) keep->insert(key);
      } else {
        lane.pending = 0;
        lane.next = clock_() + kPhaseMs;
      }
    }
  }

  void cancel() {
    lanes_.clear();
    due_ = std::numeric_limits<double>::infinity();
  }
};

class PointerDeadline {
  UniqueHandle timer_;
  HANDLE inputEvt_ = nullptr;
public:
  bool init(HANDLE inputEvt) {
    inputEvt_ = inputEvt;
    constexpr DWORD kHighRes = 0x00000002u;
    constexpr DWORD kAccess = SYNCHRONIZE | TIMER_MODIFY_STATE;
    timer_.reset(CreateWaitableTimerExW(nullptr, nullptr, kHighRes, kAccess));
    return timer_.valid();
  }
  bool valid() const { return timer_.valid(); }
  bool waitForInput(double ms) {
    if (ms <= 0.0) return true;
    const double clamped = std::min(ms, 20.0);
    LARGE_INTEGER due{};
    due.QuadPart = -static_cast<LONGLONG>(std::ceil(clamped * 10000.0));
    if (!SetWaitableTimer(timer_.h, &due, 0, nullptr, nullptr, FALSE)) return false;
    HANDLE handles[2] = { inputEvt_, timer_.h };
    DWORD w = WaitForMultipleObjects(2, handles, FALSE, 35);
    return w == WAIT_OBJECT_0 || w == WAIT_OBJECT_0 + 1;
  }
};

// ── Session Worker (Runs as NT AUTHORITY\SYSTEM inside Active Console Session) ──

struct WorkerBootstrap {
  DWORD clientPid = 0;
  DWORD clientSessionId = 0;
  std::wstring clientUserSid;
  std::string sessionId;
  std::string pipeToken;
  std::wstring controlPipeName;
  std::wstring framePipeName;
  bool desktopInput = false;
  CaptureConfig capture;
};

class SessionWorker {
  WorkerBootstrap boot_;
  UniqueHandle ownerProc_;
  UniqueHandle ctrlPipe_;
  UniqueHandle framePipe_;
  std::mutex ctrlWriteMu_;
  std::mutex captureCfgMu_;
  CaptureConfig captureCfg_;
  SharedHookState hookState_;
  DesktopHookRunner hookRunner_;
  UacEntryInputGate uacGate_;
  RemoteMouseMode cursorMode_;
  std::unique_ptr<RemotePointerPlayout> motionPlayout_;
  std::unique_ptr<RemoteKeyPlayout> keyPlayout_;

  std::atomic<bool> stopAll_{false};
  std::atomic<bool> secureCaptureActive_{false};
  std::thread secureCaptureThread_;
  UniqueHandle captureWakeEvt_;
  UniqueHandle ackStopEvt_;

  std::set<uint16_t> pressedKeys_;
  std::set<std::string> pressedButtons_;
  HWND pendingMinimize_ = nullptr;
  DesktopKind currentKind_ = DesktopKind::Normal;
  std::wstring currentDesktopName_;
  UniqueDesktop attachedDesktop_;
  uint64_t lastHeldMs_ = 0;
  uint64_t lastConsentScanMs_ = 0;
  bool lastConsentRunning_ = false;

  void wakeSecureCapture() {
    if (secureCaptureActive_.load() && captureWakeEvt_.valid()) {
      SetEvent(captureWakeEvt_.h);
    }
  }

  void emitControl(const std::string& json) {
    std::lock_guard<std::mutex> lk(ctrlWriteMu_);
    if (ctrlPipe_.valid()) writeLine(ctrlPipe_.h, json);
  }

  bool isLocalMouseActive() const {
    uint32_t last = hookState_.lastLocalMouseTick.load();
    if (last == 0) return false;
    return static_cast<uint32_t>(GetTickCount() - last) < kLocalMouseSuppressionMs;
  }

  bool hasHeldInput() const {
    return !pressedKeys_.empty() || !pressedButtons_.empty() || pendingMinimize_ != nullptr;
  }

  void observeMouseMode(HWND window, bool hidden = false, bool confined = false, bool centered = false,
                        bool fullscreen = false, int x = 0, int y = 0, bool pointClip = false) {
    const bool wasRelative = cursorMode_.relative();
    if (cursorMode_.observe(window, hidden, confined, centered, fullscreen, x, y, pointClip) == wasRelative) return;
    pendingMinimize_ = nullptr;
    if (motionPlayout_) motionPlayout_->cancel();
    emitControl(cursorMode_.relative() ? "{\"relativeMouse\":true}" : "{\"relativeMouse\":false}");
  }

  void checkMouseMode() {
    if (!boot_.desktopInput || currentKind_ != DesktopKind::Normal) {
      observeMouseMode(nullptr);
      return;
    }
    CURSORINFO info{};
    info.cbSize = sizeof(info);
    constexpr DWORD kCursorSuppressed = 0x00000002u;
    if (!GetCursorInfo(&info) || (info.flags & kCursorSuppressed) != 0) {
      observeMouseMode(nullptr);
      return;
    }
    HWND window = GetForegroundWindow();
    if ((info.flags & CURSOR_SHOWING) != 0 && info.hCursor != nullptr) {
      observeMouseMode(window, false, false, false, false, info.ptScreenPos.x, info.ptScreenPos.y);
      return;
    }
    DWORD pid = 0;
    DWORD thread = window ? GetWindowThreadProcessId(window, &pid) : 0;
    GUITHREADINFO ui{};
    ui.cbSize = sizeof(ui);
    RECT clip{}, area{};
    POINT origin{0, 0};
    if (!window || thread == 0 || pid == boot_.clientPid || window == GetShellWindow() ||
        IsIconic(window) || !GetGUIThreadInfo(thread, &ui) ||
        (ui.flags & 0x1Eu) != 0 || ui.hwndCaret != nullptr ||
        !GetClientRect(window, &area) || !ClientToScreen(window, &origin) ||
        area.right < 64 || area.bottom < 64 || !GetClipCursor(&clip)) {
      observeMouseMode(nullptr);
      return;
    }
    const int right = origin.x + area.right;
    const int bottom = origin.y + area.bottom;
    const POINT p = info.ptScreenPos;
    const bool inside = p.x >= origin.x && p.y >= origin.y && p.x < right && p.y < bottom;
    const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    const int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    const bool limited = clip.left > vx || clip.top > vy || clip.right < vx + vw || clip.bottom < vy + vh;
    const bool confined = limited && clip.left >= origin.x - 2 && clip.top >= origin.y - 2 &&
                          clip.right <= right + 2 && clip.bottom <= bottom + 2;
    const bool centered = std::abs(p.x - (origin.x + area.right / 2)) <= 4 &&
                          std::abs(p.y - (origin.y + area.bottom / 2)) <= 4;
    const int primaryW = GetSystemMetrics(SM_CXSCREEN);
    const int primaryH = GetSystemMetrics(SM_CYSCREEN);
    const bool fullscreen = origin.x <= 2 && origin.y <= 2 && right >= primaryW - 2 && bottom >= primaryH - 2;
    const bool primary = p.x >= 0 && p.y >= 0 && p.x < primaryW && p.y < primaryH;
    observeMouseMode(window, inside && primary, confined, centered, fullscreen, p.x, p.y,
                     RemoteMouseMode::isPointClip(clip.left, clip.top, clip.right, clip.bottom));
  }

  POINT screenPoint(double x, double y) const {
    return POINT{
        static_cast<LONG>(std::llround(x * (GetSystemMetrics(SM_CXSCREEN) - 1))),
        static_cast<LONG>(std::llround(y * (GetSystemMetrics(SM_CYSCREEN) - 1))),
    };
  }

  HWND coveMinimizeButton(double x, double y) const {
    if (!boot_.clientPid) return nullptr;
    POINT pt = screenPoint(x, y);
    HWND window = GetAncestor(WindowFromPoint(pt), GA_ROOT);
    if (!window) return nullptr;
    DWORD owner = 0;
    GetWindowThreadProcessId(window, &owner);
    if (owner != boot_.clientPid) return nullptr;
    DWORD_PTR hit = 0;
    LPARAM pos = static_cast<LPARAM>((pt.y << 16) | (pt.x & 0xFFFF));
    if (SendMessageTimeoutW(window, WM_NCHITTEST, 0, pos, SMTO_ABORTIFHUNG, 100, &hit) == 0) return nullptr;
    return hit == HTMINBUTTON ? window : nullptr;
  }

  static bool paceKey(const std::set<uint16_t>& pressed, uint16_t key) {
    switch (key) {
      case 0x1D: case 0xE01D: case 0x38: case 0xE038:
      case 0xE05B: case 0xE05C: case 0x2A: case 0x36:
        return false;
      default: break;
    }
    return pressed.count(0x1D) == 0 && pressed.count(0xE01D) == 0 &&
           pressed.count(0x38) == 0 && pressed.count(0xE038) == 0 &&
           pressed.count(0xE05B) == 0 && pressed.count(0xE05C) == 0;
  }

  void injectInput(const INPUT& input) {
    INPUT copy = input;
    SendInput(1, &copy, sizeof(INPUT));
    if (currentKind_ == DesktopKind::UacSecure) wakeSecureCapture();
  }

  void sendMouseAbsolute(uint32_t flags, uint32_t data, double x, double y) {
    INPUT in{};
    in.type = INPUT_MOUSE;
    in.mi.dx = (flags & MOUSEEVENTF_ABSOLUTE) ? clampAbsoluteCoord(x) : 0;
    in.mi.dy = (flags & MOUSEEVENTF_ABSOLUTE) ? clampAbsoluteCoord(y) : 0;
    in.mi.mouseData = data;
    in.mi.dwFlags = flags;
    injectInput(in);
  }

  void moveMouse(bool rel, double x, double y) {
    if (boot_.desktopInput && currentKind_ == DesktopKind::Normal && cursorMode_.relative() != rel) return;
    if (!rel) {
      if (boot_.desktopInput && currentKind_ == DesktopKind::Normal) cursorMode_.noteAbsoluteMove(x, y);
      sendMouseAbsolute(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0, x, y);
      return;
    }
    if (currentKind_ == DesktopKind::UacSecure) return;
    if ((x == 0.0 && y == 0.0) || std::abs(x) > 32767.0 || std::abs(y) > 32767.0) return;
    INPUT in{};
    in.type = INPUT_MOUSE;
    in.mi.dx = static_cast<LONG>(x);
    in.mi.dy = static_cast<LONG>(y);
    in.mi.dwFlags = cursorMode_.relativeMoveFlags();
    injectInput(in);
  }

  void sendKeyScan(uint16_t scan, bool down) {
    if (scan == 0) return;
    if (!down && pressedKeys_.find(scan) == pressedKeys_.end()) return;
    uint16_t vk = (scan == 0xE05B || scan == 0xE05C) ? static_cast<uint16_t>(scan & 0xFF) : 0;
    uint32_t flags = vk == 0 ? KEYEVENTF_SCANCODE : 0u;
    if ((scan & 0xFF00) == 0xE000) flags |= KEYEVENTF_EXTENDEDKEY;
    if (!down) flags |= KEYEVENTF_KEYUP;
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = vk == 0 ? static_cast<uint16_t>(scan & 0xFF) : 0;
    in.ki.dwFlags = flags;
    injectInput(in);
    if (down) pressedKeys_.insert(scan);
    else pressedKeys_.erase(scan);
  }

  void releaseMouseButtons(int keepMask = 0) {
    std::vector<std::string> copy(pressedButtons_.begin(), pressedButtons_.end());
    for (const auto& btn : copy) {
      int bit = btn == "left" ? 1 : btn == "right" ? 2 : 4;
      if ((keepMask & bit) != 0) continue;
      uint32_t flag = btn == "left" ? MOUSEEVENTF_LEFTUP
                    : btn == "right" ? MOUSEEVENTF_RIGHTUP
                    : MOUSEEVENTF_MIDDLEUP;
      sendMouseAbsolute(flag, 0, 0, 0);
      pressedButtons_.erase(btn);
    }
  }

  void releaseMissing(std::set<uint16_t>* keepKeys, int keepButtons) {
    if (keyPlayout_) keyPlayout_->reconcile(keepKeys);
    if ((keepButtons & 1) == 0) pendingMinimize_ = nullptr;
    std::vector<uint16_t> copy(pressedKeys_.begin(), pressedKeys_.end());
    for (uint16_t scan : copy) {
      if (keepKeys && keepKeys->count(scan) != 0) continue;
      sendKeyScan(scan, false);
    }
    releaseMouseButtons(keepButtons);
  }

  void releaseAll() {
    if (motionPlayout_) motionPlayout_->cancel();
    if (keyPlayout_) keyPlayout_->cancel();
    pendingMinimize_ = nullptr;
    releaseMissing(nullptr, 0);
  }

  bool isMotionBarrier(const JsonValue& msg) const {
    const std::string type = msg.str("type");
    if (type == "pointer" || type == "capture-config" ||
        (type == "key" && msg.integer("repeatPress", 0) == 1)) return false;
    if (type != "held") return true;
    const int buttons = static_cast<int>(msg.integer("buttons", 0));
    return ((buttons & 1) == 0 && pressedButtons_.count("left") != 0) ||
           ((buttons & 2) == 0 && pressedButtons_.count("right") != 0) ||
           ((buttons & 4) == 0 && pressedButtons_.count("middle") != 0);
  }

  void stopSecureCapture() {
    secureCaptureActive_.store(false);
    if (captureWakeEvt_.valid()) SetEvent(captureWakeEvt_.h);
    if (ackStopEvt_.valid()) SetEvent(ackStopEvt_.h);
    if (secureCaptureThread_.joinable()) secureCaptureThread_.join();
  }

  void startSecureCapture() {
    stopSecureCapture();
    if (!framePipe_.valid()) return;
    if (!captureWakeEvt_.valid()) captureWakeEvt_.reset(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!ackStopEvt_.valid()) ackStopEvt_.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    ResetEvent(ackStopEvt_.h);
    secureCaptureActive_.store(true);
    secureCaptureThread_ = std::thread([this]() {
      UniqueDesktop desk(OpenInputDesktop(0, FALSE, MAXIMUM_ALLOWED));
      if (!desk.h || !SetThreadDesktop(desk.h)) {
        secureCaptureActive_.store(false);
        return;
      }

      UniqueHandle ackEvt(CreateEventW(nullptr, FALSE, FALSE, nullptr));
      UniqueHandle frameTimer(CreateWaitableTimerExW(
          nullptr, nullptr, 0x00000002u /* CREATE_WAITABLE_TIMER_HIGH_RESOLUTION */,
          SYNCHRONIZE | TIMER_MODIFY_STATE));
      std::atomic<int> framesInFlight{0};
      std::atomic<bool> forceFullFrame{true};

      // Non-blocking 1-byte credit listener on duplex framePipe_ so we never
      // build up stale frames in the OS pipe buffer.
      std::thread ackThread([this, &ackEvt, &framesInFlight, &forceFullFrame]() {
        UniqueHandle readEvt(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        if (!readEvt.valid()) return;
        uint8_t ackBytes[64];
        while (secureCaptureActive_.load() && !stopAll_.load() && !hookState_.revoked.load()) {
          ResetEvent(readEvt.h);
          OVERLAPPED ov{};
          ov.hEvent = readEvt.h;
          DWORD got = 0;
          BOOL ok = ReadFile(framePipe_.h, ackBytes, sizeof(ackBytes), nullptr, &ov);
          if (!ok) {
            DWORD err = GetLastError();
            if (err != ERROR_IO_PENDING) break;
            HANDLE waits[2] = { readEvt.h, ackStopEvt_.h };
            DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
            if (w != WAIT_OBJECT_0) {
              CancelIoEx(framePipe_.h, &ov);
              DWORD dummy = 0;
              GetOverlappedResult(framePipe_.h, &ov, &dummy, TRUE);
              break;
            }
          }
          if (!GetOverlappedResult(framePipe_.h, &ov, &got, FALSE) || got == 0) break;
          for (DWORD i = 0; i < got; ++i) {
            if (ackBytes[i] == kFrameAckResetRef) forceFullFrame.store(true);
            int cur = framesInFlight.load();
            while (cur > 0 && !framesInFlight.compare_exchange_weak(cur, cur - 1)) {}
          }
          if (ackEvt.valid()) SetEvent(ackEvt.h);
        }
      });

      DxgiSecureCapturer dxgi;
      GdiDesktopCapturer gdi;
      PersistentCursorOverlay cursorOverlay;
      bool useDxgi = dxgi.init();
      int dxgiConsecutiveFailures = 0;

      std::vector<uint8_t> composedBgra;
      std::vector<uint8_t> lastSentBgra;
      std::vector<uint8_t> patchBuf;
      int activeW = 0, activeH = 0;
      PixelFormat activeFormat = PixelFormat::Bgra;
      ColorSpace activeColor = ColorSpace::Srgb;
      bool hasSentReference = false;
      uint64_t lastTimestamp = 0;
      uint64_t lastSentMs = 0;
      double nextFrameDueMs = monotonicMsDouble();

      while (secureCaptureActive_.load() && !stopAll_.load() && !hookState_.revoked.load()) {
        const uint64_t nowMs = monotonicMs();

        // If renderer credit stalled beyond timeout, allow recovery with a full frame.
        if (framesInFlight.load() > 0) {
          if (nowMs >= lastSentMs + kSecureAckTimeoutMs) {
            framesInFlight.store(0);
            forceFullFrame.store(true);
          } else {
            const DWORD waitMs = static_cast<DWORD>(std::min<uint64_t>(16, (lastSentMs + kSecureAckTimeoutMs) - nowMs));
            HANDLE waits[2] = { ackEvt.h, ackStopEvt_.h };
            WaitForMultipleObjects(2, waits, FALSE, waitMs);
            continue;
          }
        }

        // Double-check session didn't lock and Winlogon is still active.
        if (isSessionLocked(boot_.clientSessionId)) {
          hookState_.revoked.store(true);
          break;
        }

        CaptureConfig cfg;
        {
          std::lock_guard<std::mutex> lk(captureCfgMu_);
          cfg = captureCfg_;
        }
        const int sysW = std::max(2, GetSystemMetrics(SM_CXSCREEN) & ~1);
        const int sysH = std::max(2, GetSystemMetrics(SM_CYSCREEN) & ~1);
        const int dstW = (cfg.width >= 2 && cfg.width <= 4096) ? (cfg.width & ~1) : sysW;
        const int dstH = (cfg.height >= 2 && cfg.height <= 2560) ? (cfg.height & ~1) : sysH;

        if (dstW != activeW || dstH != activeH || cfg.pixelFormat != activeFormat || cfg.colorSpace != activeColor) {
          activeW = dstW;
          activeH = dstH;
          activeFormat = cfg.pixelFormat;
          activeColor = cfg.colorSpace;
          composedBgra.assign(size_t(dstW) * size_t(dstH) * 4, 0);
          lastSentBgra.assign(size_t(dstW) * size_t(dstH) * 4, 0);
          cursorOverlay.resetState();
          hasSentReference = false;
          forceFullFrame.store(true);
        }

        int srcW = dstW, srcH = dstH;
        const uint8_t* scaledBase = nullptr;
        bool desktopChanged = false;
        bool captured = false;

        if (useDxgi) {
          if (dxgi.captureScaled(dstW, dstH, desktopChanged, scaledBase) &&
              scaledBase && (!desktopChanged || frameLooksNonBlack(scaledBase, dstW, dstH))) {
            srcW = dxgi.srcWidth();
            srcH = dxgi.srcHeight();
            dxgiConsecutiveFailures = 0;
            captured = true;
          } else {
            if (++dxgiConsecutiveFailures >= 3) {
              dxgi.reset();
              useDxgi = false;
            }
          }
        }
        if (!captured) {
          if (gdi.captureScaled(dstW, dstH, srcW, srcH, scaledBase) && scaledBase) {
            desktopChanged = true;
            captured = true;
          }
        }

        if (captured && scaledBase) {
          const bool needFullInit = !hasSentReference || forceFullFrame.load();
          bool cursorChanged = false;
          DirtyRect cursorDirty = cursorOverlay.apply(
              scaledBase, composedBgra.data(), dstW, dstH, srcW, srcH,
              desktopChanged || needFullInit, cursorChanged);

          DirtyRect dirty{};
          if (needFullInit) {
            dirty = { 0, 0, dstW, dstH };
          } else if (desktopChanged) {
            dirty = diffBgraBounds(composedBgra.data(), lastSentBgra.data(), dstW, dstH);
          } else if (cursorChanged) {
            dirty = cursorDirty;
          }

          const bool keepaliveDue = hasSentReference && dirty.empty() && (nowMs >= lastSentMs + kSecureKeepaliveMs);
          if (keepaliveDue) {
            dirty = { 0, 0, 2, 2 };
          }

          if (!dirty.empty()) {
            const bool sendFull = needFullInit ||
                (int64_t(dirty.w) * int64_t(dirty.h) * 2 >= int64_t(dstW) * int64_t(dstH));
            forceFullFrame.store(false);

            uint64_t ts = monotonicUs();
            if (ts <= lastTimestamp) ts = lastTimestamp + 1;
            lastTimestamp = ts;

            const ColorSpace nv12Cs = cfg.colorSpace == ColorSpace::Bt601Limited
                ? ColorSpace::Bt601Limited : ColorSpace::Bt709Limited;
            const uint8_t* payload = nullptr;
            uint32_t payloadBytes = 0;
            bool writeOk = false;

            if (sendFull) {
              if (cfg.pixelFormat == PixelFormat::Nv12) {
                payloadBytes = static_cast<uint32_t>(size_t(dstW) * size_t(dstH) * 3 / 2);
                patchBuf.resize(payloadBytes);
                convertBgraToNv12(composedBgra.data(), dstW, dstH, nv12Cs, patchBuf.data());
                payload = patchBuf.data();
              } else {
                payloadBytes = static_cast<uint32_t>(composedBgra.size());
                payload = composedBgra.data();
              }
              SecureFrameHeader hdr{};
              hdr.magic = kFrameMagic;
              hdr.width = static_cast<uint32_t>(dstW);
              hdr.height = static_cast<uint32_t>(dstH);
              hdr.pixelFormat = static_cast<uint32_t>(cfg.pixelFormat);
              hdr.colorSpace = static_cast<uint32_t>(cfg.colorSpace);
              hdr.byteLength = payloadBytes;
              hdr.timestampUs = ts;
              writeOk = writeAll(framePipe_.h, &hdr, sizeof(hdr)) && writeAll(framePipe_.h, payload, payloadBytes);
              if (writeOk) {
                std::memcpy(lastSentBgra.data(), composedBgra.data(), composedBgra.size());
                hasSentReference = true;
              }
            } else {
              if (cfg.pixelFormat == PixelFormat::Nv12) {
                payloadBytes = static_cast<uint32_t>(size_t(dirty.w) * size_t(dirty.h) * 3 / 2);
                patchBuf.resize(payloadBytes);
                convertBgraRectToNv12(composedBgra.data(), dstW, dirty, nv12Cs, patchBuf.data());
                payload = patchBuf.data();
              } else {
                payloadBytes = static_cast<uint32_t>(size_t(dirty.w) * size_t(dirty.h) * 4);
                patchBuf.resize(payloadBytes);
                extractBgraRect(composedBgra.data(), dstW, dirty, patchBuf.data());
                payload = patchBuf.data();
              }
              SecureFramePatchHeader hdr{};
              hdr.magic = kFramePatchMagic;
              hdr.width = static_cast<uint32_t>(dstW);
              hdr.height = static_cast<uint32_t>(dstH);
              hdr.pixelFormat = static_cast<uint32_t>(cfg.pixelFormat);
              hdr.colorSpace = static_cast<uint32_t>(cfg.colorSpace);
              hdr.byteLength = payloadBytes;
              hdr.timestampUs = ts;
              hdr.rectX = static_cast<uint32_t>(dirty.x);
              hdr.rectY = static_cast<uint32_t>(dirty.y);
              hdr.rectW = static_cast<uint32_t>(dirty.w);
              hdr.rectH = static_cast<uint32_t>(dirty.h);
              writeOk = writeAll(framePipe_.h, &hdr, sizeof(hdr)) && writeAll(framePipe_.h, payload, payloadBytes);
              if (writeOk) {
                copyBgraRect(composedBgra.data(), lastSentBgra.data(), dstW, dirty);
              }
            }

            if (!writeOk) break;
            framesInFlight.fetch_add(1);
            lastSentMs = monotonicMs();
            uacGate_.markFrameSent();
          }
        }

        const double nowD = monotonicMsDouble();
        nextFrameDueMs = std::max(nowD, nextFrameDueMs + kSecureCaptureIntervalMs);
        const double sleepMs = std::min(kSecureCaptureIntervalMs, std::max(0.0, nextFrameDueMs - nowD));
        if (sleepMs > 0.25) {
          if (frameTimer.valid()) {
            LARGE_INTEGER due{};
            due.QuadPart = -static_cast<LONGLONG>(std::ceil(sleepMs * 10000.0));
            SetWaitableTimer(frameTimer.h, &due, 0, nullptr, nullptr, FALSE);
            HANDLE waits[3] = { captureWakeEvt_.h, frameTimer.h, ackStopEvt_.h };
            WaitForMultipleObjects(3, waits, FALSE, 25);
          } else {
            HANDLE waits[2] = { captureWakeEvt_.h, ackStopEvt_.h };
            WaitForMultipleObjects(2, waits, FALSE, static_cast<DWORD>(std::ceil(sleepMs)));
          }
        }
      }

      SetEvent(ackStopEvt_.h);
      if (ackThread.joinable()) ackThread.join();
      dxgi.reset();
      secureCaptureActive_.store(false);
    });
  }

  void pollDesktopState() {
    if (isSessionLocked(boot_.clientSessionId)) {
      hookState_.revoked.store(true);
      stopSecureCapture();
      releaseAll();
      emitControl("{\"error\":true,\"reason\":\"session_locked\"}");
      stopAll_.store(true);
      return;
    }

    UniqueDesktop inputDesk(OpenInputDesktop(0, FALSE, MAXIMUM_ALLOWED));
    std::wstring nameLower;
    if (inputDesk.h) {
      wchar_t buf[256]{};
      DWORD needed = 0;
      if (GetUserObjectInformationW(inputDesk.h, UOI_NAME, buf, sizeof(buf), &needed)) {
        nameLower = toLowerWide(buf);
      }
    }

    bool switchedDesktopHandle = false;
    if (inputDesk.h && nameLower != currentDesktopName_) {
      releaseAll();
      if (SetThreadDesktop(inputDesk.h)) {
        attachedDesktop_ = std::move(inputDesk);
        currentDesktopName_ = nameLower;
        switchedDesktopHandle = true;
      }
    }

    const std::wstring fgExe = foregroundProcessNameLower();
    bool consentRunning = false;
    if (nameLower == L"winlogon") {
      if (fgExe == L"consent.exe") {
        consentRunning = true;
        lastConsentRunning_ = true;
      } else if (fgExe == L"logonui.exe") {
        consentRunning = false;
        lastConsentRunning_ = false;
      } else {
        const uint64_t nowMs = monotonicMs();
        if (switchedDesktopHandle || nowMs >= lastConsentScanMs_ + 250) {
          lastConsentScanMs_ = nowMs;
          lastConsentRunning_ = isProcessRunningInSession(boot_.clientSessionId, L"consent.exe");
        }
        consentRunning = lastConsentRunning_;
      }
    } else {
      lastConsentRunning_ = false;
    }
    const DesktopKind nextKind = classifyDesktop(nameLower, false, fgExe, consentRunning);

    if (nextKind == DesktopKind::Locked) {
      hookState_.revoked.store(true);
      stopSecureCapture();
      releaseAll();
      emitControl("{\"error\":true,\"reason\":\"session_locked\"}");
      stopAll_.store(true);
      return;
    }

    if (nextKind != currentKind_ || switchedDesktopHandle) {
      const DesktopKind prevKind = currentKind_;
      currentKind_ = nextKind;
      releaseAll();

      if (nextKind == DesktopKind::UacSecure) {
        hookState_.onSecureDesktop.store(true);
        observeMouseMode(nullptr);
        if (prevKind == DesktopKind::OtherSecure) {
          emitControl("{\"desktopPaused\":false}");
        }
        uacGate_.enter(monotonicMs());
        hookRunner_.ensureDesktop(L"winlogon");
        startSecureCapture();
        emitControl("{\"secureDesktop\":true,\"kind\":\"uac\"}");
      } else if (nextKind == DesktopKind::Normal) {
        hookState_.onSecureDesktop.store(false);
        uacGate_.leave();
        stopSecureCapture();
        hookRunner_.ensureDesktop(L"default");
        if (prevKind == DesktopKind::UacSecure) {
          emitControl("{\"secureDesktop\":false}");
        } else if (prevKind == DesktopKind::OtherSecure) {
          emitControl("{\"desktopPaused\":false}");
        }
      } else {
        hookState_.onSecureDesktop.store(false);
        observeMouseMode(nullptr);
        uacGate_.leave();
        stopSecureCapture();
        if (prevKind == DesktopKind::UacSecure) {
          emitControl("{\"secureDesktop\":false}");
        }
        if (prevKind != DesktopKind::OtherSecure) {
          emitControl("{\"desktopPaused\":true}");
        }
      }
    }
  }

  void handleCommand(const JsonValue& msg) {
    const std::string type = msg.str("type");
    if (type == "capture-config") {
      CaptureConfig next;
      next.width = static_cast<int>(msg.integer("width", 1280));
      next.height = static_cast<int>(msg.integer("height", 720));
      next.pixelFormat = (msg.str("pixelFormat") == "nv12") ? PixelFormat::Nv12 : PixelFormat::Bgra;
      const std::string cs = msg.str("colorSpace");
      next.colorSpace = cs == "bt601-limited" ? ColorSpace::Bt601Limited
                      : cs == "bt709-limited" ? ColorSpace::Bt709Limited
                      : ColorSpace::Srgb;
      if (next.width >= 2 && next.width <= 4096 && next.height >= 2 && next.height <= 2560) {
        std::lock_guard<std::mutex> lk(captureCfgMu_);
        captureCfg_ = next;
      }
      return;
    }

    if (hookState_.revoked.load() || stopAll_.load()) return;
    if (currentKind_ == DesktopKind::OtherSecure || currentKind_ == DesktopKind::Locked) return;

    if (type == "held") {
      std::set<uint16_t> keep;
      const JsonValue* keys = msg.get("keys");
      if (keys && keys->type == JsonValue::Type::Array) {
        for (const auto& k : keys->arrVal) {
          if (k.type == JsonValue::Type::String) {
            uint16_t sc = keyScanCode(k.strVal);
            if (sc) keep.insert(sc);
          }
        }
      }
      releaseMissing(&keep, static_cast<int>(msg.integer("buttons", 0)));
      lastHeldMs_ = monotonicMs();
      return;
    }

    const bool isMouse = (type == "pointer" || type == "button" || type == "wheel");
    if (isMouse && isLocalMouseActive()) {
      pendingMinimize_ = nullptr;
      if (motionPlayout_) motionPlayout_->cancel();
      if (!pressedButtons_.empty()) releaseMouseButtons();
      return;
    }

    const bool rel = msg.integer("relative", 0) == 1;
    // In-flight positions belong to the old mode until the viewer has
    // received our mode change. Always let an already held button lift.
    if (isMouse && boot_.desktopInput && currentKind_ == DesktopKind::Normal &&
        cursorMode_.relative() != rel && (type != "button" || msg.boolean("down", false))) {
      return;
    }

    const bool uacActionAllowed = uacGate_.allowAction(monotonicMs());

    if (type == "pointer") {
      moveMouse(rel, msg.number("x", 0), msg.number("y", 0));
    } else if (type == "button") {
      const std::string button = msg.str("button");
      const bool down = msg.boolean("down", false);
      if (down && !uacActionAllowed) return;
      if (rel || cursorMode_.relative() || currentKind_ != DesktopKind::Normal) {
        pendingMinimize_ = nullptr;
      } else if (button == "left") {
        if (down && pressedButtons_.find("left") == pressedButtons_.end()) {
          HWND target = coveMinimizeButton(msg.number("x", 0), msg.number("y", 0));
          if (target) {
            pendingMinimize_ = target;
            return;
          }
        } else if (!down && pendingMinimize_ != nullptr) {
          HWND target = pendingMinimize_;
          pendingMinimize_ = nullptr;
          if (coveMinimizeButton(msg.number("x", 0), msg.number("y", 0)) == target)
            ShowWindowAsync(target, SW_MINIMIZE);
          return;
        }
      }
      moveMouse(rel, msg.number("x", 0), msg.number("y", 0));
      uint32_t flag = 0;
      if (button == "left") flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
      else if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
      else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
      if (flag != 0) {
        if (down && pressedButtons_.find(button) == pressedButtons_.end()) {
          sendMouseAbsolute(flag, 0, msg.number("x", 0), msg.number("y", 0));
          pressedButtons_.insert(button);
        } else if (!down && pressedButtons_.find(button) != pressedButtons_.end()) {
          sendMouseAbsolute(flag, 0, msg.number("x", 0), msg.number("y", 0));
          pressedButtons_.erase(button);
        }
      }
    } else if (type == "wheel") {
      if (!uacActionAllowed) return;
      moveMouse(rel, msg.number("x", 0), msg.number("y", 0));
      double dy = msg.number("deltaY", 0);
      double dx = msg.number("deltaX", 0);
      if (std::abs(dy) >= 1.0)
        sendMouseAbsolute(MOUSEEVENTF_WHEEL, static_cast<uint32_t>(static_cast<int32_t>(-dy)), msg.number("x", 0), msg.number("y", 0));
      if (std::abs(dx) >= 1.0)
        sendMouseAbsolute(MOUSEEVENTF_HWHEEL, static_cast<uint32_t>(static_cast<int32_t>(dx)), msg.number("x", 0), msg.number("y", 0));
    } else if (type == "key") {
      const bool down = msg.boolean("down", false);
      if (down && !uacActionAllowed) return;
      const uint16_t scan = keyScanCode(msg.str("code"));
      if (scan == 0) return;
      const bool repeat = msg.integer("repeatPress", 0) == 1;
      if (keyPlayout_ && currentKind_ == DesktopKind::Normal) {
        keyPlayout_->push(scan, down, repeat, paceKey(pressedKeys_, scan));
      } else if (!repeat || pressedKeys_.count(scan) != 0) {
        sendKeyScan(scan, down);
      }
    }
  }

public:
  explicit SessionWorker(WorkerBootstrap boot) : boot_(std::move(boot)), captureCfg_(boot_.capture) {}

  int run() {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    ownerProc_.reset(OpenProcess(SYNCHRONIZE, FALSE, boot_.clientPid));
    if (!ownerProc_.valid()) return 2;

    std::wstring sddl = L"D:(A;;GA;;;SY)(A;;GRGW;;;" + boot_.clientUserSid + L")";
    SECURITY_ATTRIBUTES sa{};
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (!createSecurityAttributesFromSddl(sddl.c_str(), sa, sd)) return 3;

    ctrlPipe_.reset(CreateNamedPipeW(
        boot_.controlPipeName.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, 65536, 65536, 0, &sa));

    framePipe_.reset(CreateNamedPipeW(
        boot_.framePipeName.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, 4 * 1024 * 1024, 65536, 0, &sa));
    LocalFree(sd);

    if (!ctrlPipe_.valid() || !framePipe_.valid()) return 4;

    return 0;
  }

  // Wait for authenticated client after service sends pipe names to Electron.
  int serveConnectedClients() {
    if (!waitConnectNamedPipeTimeout(ctrlPipe_.h, 5000, &stopAll_)) return 5;
    ULONG peerPid = 0;
    if (!GetNamedPipeClientProcessId(ctrlPipe_.h, &peerPid) || peerPid != boot_.clientPid) return 6;

    PipeLineReader ctrlReader(ctrlPipe_.h);
    std::string authLine;
    if (!ctrlReader.readLine(authLine)) return 7;
    JsonValue auth;
    if (!parseJson(authLine, auth) || auth.str("type") != "auth" ||
        !constantTimeEquals(auth.str("token"), boot_.pipeToken) ||
        auth.str("sessionId") != boot_.sessionId) {
      return 8;
    }

    // Frame pipe is also authenticated by PID + token.
    if (!waitConnectNamedPipeTimeout(framePipe_.h, 5000, &stopAll_)) return 9;
    ULONG framePeerPid = 0;
    if (!GetNamedPipeClientProcessId(framePipe_.h, &framePeerPid) || framePeerPid != boot_.clientPid) return 10;
    struct { uint32_t magic; char token[64]; } frameAuth{};
    if (!readAll(framePipe_.h, &frameAuth, sizeof(frameAuth)) ||
        frameAuth.magic != kFrameAuthMagic ||
        !constantTimeEquals(std::string(frameAuth.token, 64), boot_.pipeToken)) {
      return 11;
    }

    // Install emergency stop callback before declaring ready.
    g_activeHookState = &hookState_;
    hookState_.onEmergency = [this](bool onSecure) {
      stopAll_.store(true);
      emitControl(onSecure
          ? "{\"emergencyStop\":true,\"onSecureDesktop\":true}"
          : "{\"emergencyStop\":true,\"onSecureDesktop\":false}");
    };

    // Attach to initial desktop and start hook thread.
    pollDesktopState();
    if (stopAll_.load()) {
      cleanup();
      return 0;
    }

    emitControl("{\"ready\":true,\"uacActive\":true}");

    // Bounded command queue fed by control pipe reader thread.
    // Signal an auto-reset Win32 event on enqueue so high-resolution pointer/key
    // playout timers wake immediately on new input with sub-ms latency.
    std::mutex qMu;
    std::condition_variable qSpaceCv;
    std::deque<std::string> queue;
    bool pipeClosed = false;
    UniqueHandle queueEvt(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    PointerDeadline pointerTimer;
    if (boot_.desktopInput && queueEvt.valid()) {
      if (pointerTimer.init(queueEvt.h)) {
        motionPlayout_ = std::make_unique<RemotePointerPlayout>([this](bool delta, double x, double y) {
          if (!isLocalMouseActive()) moveMouse(delta, x, y);
        });
      }
      keyPlayout_ = std::make_unique<RemoteKeyPlayout>(
          pressedKeys_,
          [this](uint16_t key, bool down) { sendKeyScan(key, down); },
          []() { return monotonicMsDouble(); },
          []() { return GetForegroundWindow(); });
    }

    std::thread readerThread([&]() {
      std::string line;
      while (!stopAll_.load() && ctrlReader.readLine(line)) {
        std::unique_lock<std::mutex> lk(qMu);
        qSpaceCv.wait(lk, [&]() { return queue.size() < 16 || stopAll_.load(); });
        if (stopAll_.load()) break;
        queue.push_back(std::move(line));
        lk.unlock();
        if (queueEvt.valid()) SetEvent(queueEvt.h);
      }
      {
        std::lock_guard<std::mutex> lk(qMu);
        pipeClosed = true;
      }
      if (queueEvt.valid()) SetEvent(queueEvt.h);
    });

    uint64_t nextDesktopCheck = 0;
    uint64_t nextMouseModeCheck = 0;
    lastHeldMs_ = monotonicMs();

    while (!stopAll_.load() && !hookState_.revoked.load()) {
      if (WaitForSingleObject(ownerProc_.h, 0) != WAIT_TIMEOUT) {
        stopAll_.store(true);
        break;
      }

      bool hasQueued = false;
      bool isClosed = false;
      {
        std::lock_guard<std::mutex> lk(qMu);
        hasQueued = !queue.empty();
        isClosed = pipeClosed;
      }

      bool timerFailed = false;
      if (!hasQueued && !isClosed && queueEvt.valid()) {
        const double nowD = monotonicMsDouble();
        const double nextPollD = static_cast<double>(
            boot_.desktopInput ? std::min(nextDesktopCheck, nextMouseModeCheck) : nextDesktopCheck);
        double due = keyPlayout_ ? keyPlayout_->due() : std::numeric_limits<double>::infinity();
        if (motionPlayout_ && motionPlayout_->pending()) due = std::min(due, motionPlayout_->due());
        const double targetD = std::min(nextPollD, due);
        const double waitMs = std::max(0.0, targetD - nowD);
        if (waitMs > 0.0) {
          if (!std::isinf(due) && pointerTimer.valid() && motionPlayout_) {
            timerFailed = !pointerTimer.waitForInput(waitMs);
            if (timerFailed && !motionPlayout_->pending()) timerFailed = false;
          } else {
            WaitForSingleObject(queueEvt.h, static_cast<DWORD>(std::min(25.0, std::ceil(waitMs))));
          }
        }
      }

      std::string line;
      bool received = false;
      {
        std::lock_guard<std::mutex> lk(qMu);
        if (!queue.empty()) {
          line = std::move(queue.front());
          queue.pop_front();
          received = true;
          qSpaceCv.notify_one();
        } else if (pipeClosed) {
          break;
        }
      }

      JsonValue msg;
      if (received) {
        if (!parseJson(line, msg) || msg.type != JsonValue::Type::Object) break;
        if (msg.str("type") == "stop") {
          stopAll_.store(true);
          break;
        }
      }

      uint64_t now = monotonicMs();
      if (now >= nextDesktopCheck) {
        nextDesktopCheck = now + 25;
        pollDesktopState();
        if (stopAll_.load() || hookState_.revoked.load()) break;
      }
      if (boot_.desktopInput && now >= nextMouseModeCheck) {
        nextMouseModeCheck = now + 40;
        if (currentKind_ == DesktopKind::Normal) checkMouseMode();
      }

      const bool pointerPlayoutDesktop = (currentKind_ == DesktopKind::Normal || currentKind_ == DesktopKind::UacSecure);
      if (motionPlayout_ && (!pointerPlayoutDesktop || isLocalMouseActive())) {
        motionPlayout_->cancel();
      }

      if (boot_.desktopInput && hasHeldInput() && now >= lastHeldMs_ + kHeldTimeoutMs) {
        if (motionPlayout_) motionPlayout_->cancel();
        releaseMissing(nullptr, 0);
      }

      if (currentKind_ == DesktopKind::Normal) {
        if (keyPlayout_ && (!received || msg.str("type") != "held")) keyPlayout_->advance();
      }
      if (pointerPlayoutDesktop && motionPlayout_) {
        if (timerFailed || (received && isMotionBarrier(msg))) motionPlayout_->finish();
        else if (!received || msg.str("type") != "pointer") motionPlayout_->advance(monotonicMsDouble());
        if (timerFailed) motionPlayout_.reset();
      }

      if (!received) continue;

      const std::string type = msg.str("type");
      if (boot_.desktopInput && (!hasHeldInput() || type == "held")) lastHeldMs_ = now;
      const bool relMove = msg.integer("relative", 0) == 1;
      const bool canPacePointer = motionPlayout_ && type == "pointer" && !isLocalMouseActive() &&
          ((currentKind_ == DesktopKind::Normal && cursorMode_.relative() == relMove) ||
           (currentKind_ == DesktopKind::UacSecure && !relMove));
      if (canPacePointer) {
        motionPlayout_->push(relMove, msg.number("x", 0), msg.number("y", 0), monotonicMsDouble());
      } else {
        handleCommand(msg);
      }
      const int64_t seq = msg.integer("seq", 0);
      if (seq > 0) {
        emitControl("{\"seq\":" + std::to_string(seq) + "}");
      }
    }

    stopAll_.store(true);
    // Cancel pending blocking ReadFile on control pipe so reader thread exits cleanly.
    if (ctrlPipe_.valid()) CancelIoEx(ctrlPipe_.h, nullptr);
    qSpaceCv.notify_all();
    if (readerThread.joinable()) readerThread.join();
    cleanup();
    return 0;
  }

  void cleanup() {
    stopAll_.store(true);
    stopSecureCapture();
    hookRunner_.stop();
    g_activeHookState = nullptr;
    try { releaseAll(); } catch (...) {}
    framePipe_.reset();
    ctrlPipe_.reset();
  }
};

static int runSessionWorker(const std::string& bootId) {
  if (!validHexId(bootId, 32)) return 2;
  std::wstring bootPipePath = L"\\\\.\\pipe\\CoveUacBoot_" + utf8ToWide(bootId);
  UniqueHandle bootPipe(openOverlappedPipeClient(bootPipePath, 2000));
  if (!bootPipe.valid()) return 3;

  PipeLineReader reader(bootPipe.h, 3000);
  std::string line;
  if (!reader.readLine(line)) return 4;
  JsonValue j;
  if (!parseJson(line, j) || j.type != JsonValue::Type::Object) return 5;

  WorkerBootstrap boot;
  boot.clientPid = static_cast<DWORD>(j.integer("clientPid", 0));
  boot.clientSessionId = static_cast<DWORD>(j.integer("clientSessionId", 0));
  boot.clientUserSid = utf8ToWide(j.str("clientUserSid"));
  boot.sessionId = j.str("sessionId");
  boot.pipeToken = j.str("pipeToken");
  boot.controlPipeName = utf8ToWide(j.str("controlPipeName"));
  boot.framePipeName = utf8ToWide(j.str("framePipeName"));
  boot.desktopInput = j.boolean("desktopInput", false);
  boot.capture.width = static_cast<int>(j.integer("captureWidth", 1280));
  boot.capture.height = static_cast<int>(j.integer("captureHeight", 720));
  boot.capture.pixelFormat = j.str("pixelFormat") == "nv12" ? PixelFormat::Nv12 : PixelFormat::Bgra;
  const std::string cs = j.str("colorSpace");
  boot.capture.colorSpace = cs == "bt601-limited" ? ColorSpace::Bt601Limited
                          : cs == "bt709-limited" ? ColorSpace::Bt709Limited
                          : ColorSpace::Srgb;

  if (!boot.clientPid || boot.clientUserSid.empty() || !validSessionId(boot.sessionId) ||
      !validHexId(boot.pipeToken, 64)) return 6;

  SessionWorker worker(std::move(boot));
  int rc = worker.run();
  if (rc != 0) {
    writeLine(bootPipe.h, "{\"bootReady\":false}");
    return rc;
  }
  writeLine(bootPipe.h, "{\"bootReady\":true}");
  FlushFileBuffers(bootPipe.h);
  bootPipe.reset();
  return worker.serveConnectedClients();
}

// ── Windows SCM Service (Session 0, NT AUTHORITY\SYSTEM) ─────────────────────

struct ActiveWorkerState {
  std::mutex mu;
  UniqueHandle process;
  DWORD clientPid = 0;
  std::string sessionId;

  void terminateLocked() {
    if (process.valid()) {
      TerminateProcess(process.h, 0);
      WaitForSingleObject(process.h, 1500);
      process.reset();
    }
    clientPid = 0;
    sessionId.clear();
  }

  void terminateAll() {
    std::lock_guard<std::mutex> lk(mu);
    terminateLocked();
  }

  bool isActive() {
    std::lock_guard<std::mutex> lk(mu);
    if (!process.valid()) return false;
    if (WaitForSingleObject(process.h, 0) != WAIT_TIMEOUT) {
      process.reset();
      clientPid = 0;
      sessionId.clear();
      return false;
    }
    return true;
  }
};

static SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
static SERVICE_STATUS g_serviceStatus{};
static std::atomic<bool> g_serviceStopping{false};
static ActiveWorkerState g_activeWorker;

static void reportServiceState(DWORD state, DWORD win32Exit = NO_ERROR, DWORD waitHint = 0) {
  static DWORD checkPoint = 1;
  g_serviceStatus.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_serviceStatus.dwCurrentState = state;
  g_serviceStatus.dwWin32ExitCode = win32Exit;
  g_serviceStatus.dwWaitHint = waitHint;
  g_serviceStatus.dwControlsAccepted = (state == SERVICE_RUNNING)
      ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE) : 0;
  g_serviceStatus.dwCheckPoint = (state == SERVICE_RUNNING || state == SERVICE_STOPPED) ? 0 : checkPoint++;
  if (g_statusHandle) SetServiceStatus(g_statusHandle, &g_serviceStatus);
}

static DWORD WINAPI serviceHandlerEx(DWORD control, DWORD eventType, LPVOID, LPVOID) {
  if (control == SERVICE_CONTROL_STOP || control == SERVICE_CONTROL_SHUTDOWN) {
    reportServiceState(SERVICE_STOP_PENDING, NO_ERROR, 3000);
    g_serviceStopping.store(true);
    g_activeWorker.terminateAll();
    return NO_ERROR;
  }
  if (control == SERVICE_CONTROL_SESSIONCHANGE) {
    if (eventType == WTS_SESSION_LOCK || eventType == WTS_CONSOLE_DISCONNECT || eventType == WTS_SESSION_LOGOFF) {
      g_activeWorker.terminateAll();
    }
    return NO_ERROR;
  }
  return NO_ERROR;
}

static bool spawnSessionWorkerProcess(DWORD sessionId, const std::string& bootId, UniqueHandle& outProcess, DWORD& outPid) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &rawToken)) return false;
  UniqueHandle sysToken(rawToken);

  HANDLE dupRaw = nullptr;
  if (!DuplicateTokenEx(sysToken.h, MAXIMUM_ALLOWED, nullptr, SecurityImpersonation, TokenPrimary, &dupRaw))
    return false;
  UniqueHandle sessionToken(dupRaw);

  if (!SetTokenInformation(sessionToken.h, TokenSessionId, &sessionId, sizeof(sessionId))) return false;

  std::wstring self = getSelfPath();
  if (self.empty()) return false;
  std::wstring cmd = L"\"" + self + L"\" --session-worker --boot " + utf8ToWide(bootId);
  std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
  cmdBuf.push_back(L'\0');

  STARTUPINFOW si{};
  si.cb = sizeof(si);
  wchar_t desktop[] = L"WinSta0\\Default";
  si.lpDesktop = desktop;
  PROCESS_INFORMATION pi{};

  BOOL ok = CreateProcessAsUserW(
      sessionToken.h, self.c_str(), cmdBuf.data(),
      nullptr, nullptr, FALSE, CREATE_NO_WINDOW | ABOVE_NORMAL_PRIORITY_CLASS,
      nullptr, nullptr, &si, &pi);
  if (!ok) return false;
  CloseHandle(pi.hThread);
  outProcess.reset(pi.hProcess);
  outPid = pi.dwProcessId;
  return true;
}

static void handleServicePipeClient(HANDLE pipe) {
  PipeLineReader reader(pipe, 3000);
  std::string line;
  if (!reader.readLine(line)) return;
  JsonValue req;
  if (!parseJson(line, req) || req.type != JsonValue::Type::Object) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"invalid_request\"}");
    return;
  }
  const std::string cmd = req.str("cmd");
  if (cmd == "ping") {
    bool active = g_activeWorker.isActive();
    writeLine(pipe, "{\"ok\":true,\"serviceVersion\":" + std::to_string(kServiceVersion) +
                    ",\"activeSession\":" + (active ? "true" : "false") + "}");
    FlushFileBuffers(pipe);
    return;
  }

  ULONG clientPid = 0;
  if (!GetNamedPipeClientProcessId(pipe, &clientPid) || !clientPid) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"client_pid_unavailable\"}");
    return;
  }
  DWORD clientSessionId = 0xFFFFFFFFu;
  if (!ProcessIdToSessionId(clientPid, &clientSessionId)) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"client_session_unavailable\"}");
    return;
  }
  const DWORD activeConsole = WTSGetActiveConsoleSessionId();
  if (activeConsole == 0xFFFFFFFFu || clientSessionId != activeConsole) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"not_console_session\"}");
    return;
  }
  UniqueHandle clientProc(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, clientPid));
  if (!clientProc.valid()) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"client_open_failed\"}");
    return;
  }

  ServiceConfig cfg;
  if (!loadServiceConfig(cfg) || !isClientExecutableAllowed(cfg, clientProc.h)) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"client_not_authorized\"}");
    return;
  }

  if (cmd == "stop-session") {
    std::lock_guard<std::mutex> lk(g_activeWorker.mu);
    const std::string sid = req.str("sessionId");
    if (g_activeWorker.clientPid == clientPid && (sid.empty() || g_activeWorker.sessionId == sid)) {
      g_activeWorker.terminateLocked();
    }
    writeLine(pipe, "{\"ok\":true}");
    FlushFileBuffers(pipe);
    return;
  }

  if (cmd != "start-session") {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"unknown_command\"}");
    return;
  }

  if (isSessionLocked(clientSessionId)) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"session_locked\"}");
    return;
  }

  const std::string sessionId = req.str("sessionId");
  if (!validSessionId(sessionId)) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"invalid_session_id\"}");
    return;
  }

  const std::wstring clientSid = processUserSid(clientProc.h);
  if (clientSid.empty()) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"client_sid_unavailable\"}");
    return;
  }

  const std::string bootId = randomHex(16);
  const std::string workerId = randomHex(16);
  const std::string pipeToken = randomHex(32);
  if (bootId.empty() || workerId.empty() || pipeToken.empty()) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"rng_failed\"}");
    return;
  }

  // Create SYSTEM-only internal bootstrap pipe.
  SECURITY_ATTRIBUTES bootSa{};
  PSECURITY_DESCRIPTOR bootSd = nullptr;
  if (!createSecurityAttributesFromSddl(L"D:(A;;GA;;;SY)", bootSa, bootSd)) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"security_descriptor_failed\"}");
    return;
  }
  std::wstring bootPipeName = L"\\\\.\\pipe\\CoveUacBoot_" + utf8ToWide(bootId);
  UniqueHandle bootPipe(CreateNamedPipeW(
      bootPipeName.c_str(),
      PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      1, 16384, 16384, 0, &bootSa));
  LocalFree(bootSd);
  if (!bootPipe.valid()) {
    writeLine(pipe, "{\"ok\":false,\"reason\":\"boot_pipe_failed\"}");
    return;
  }

  const std::string ctrlPipeUtf8 = "\\\\.\\pipe\\CoveUacCtrl_" + workerId;
  const std::string framePipeUtf8 = "\\\\.\\pipe\\CoveUacFrm_" + workerId;

  UniqueHandle workerProc;
  DWORD workerPid = 0;
  {
    std::lock_guard<std::mutex> lk(g_activeWorker.mu);
    g_activeWorker.terminateLocked();
    if (!spawnSessionWorkerProcess(clientSessionId, bootId, workerProc, workerPid)) {
      writeLine(pipe, "{\"ok\":false,\"reason\":\"worker_spawn_failed\"}");
      return;
    }
    g_activeWorker.process = std::move(workerProc);
    g_activeWorker.clientPid = clientPid;
    g_activeWorker.sessionId = sessionId;
  }

  if (!waitConnectNamedPipeTimeout(bootPipe.h, 3000, &g_serviceStopping)) {
    g_activeWorker.terminateAll();
    writeLine(pipe, "{\"ok\":false,\"reason\":\"worker_boot_timeout\"}");
    return;
  }
  ULONG bootPeerPid = 0;
  if (!GetNamedPipeClientProcessId(bootPipe.h, &bootPeerPid) || bootPeerPid != workerPid) {
    g_activeWorker.terminateAll();
    writeLine(pipe, "{\"ok\":false,\"reason\":\"worker_boot_mismatch\"}");
    return;
  }

  const int captureW = static_cast<int>(std::clamp<int64_t>(req.integer("captureWidth", 1280), 2, 4096));
  const int captureH = static_cast<int>(std::clamp<int64_t>(req.integer("captureHeight", 720), 2, 2560));
  const std::string pixelFormat = req.str("pixelFormat") == "nv12" ? "nv12" : "bgra";
  const std::string colorSpace = req.str("colorSpace", "srgb");
  const bool desktopInput = req.integer("desktopInput", 0) == 1 || req.boolean("desktopInput", false);

  std::ostringstream bootJson;
  bootJson << "{\"clientPid\":" << clientPid
           << ",\"clientSessionId\":" << clientSessionId
           << ",\"clientUserSid\":\"" << jsonEscape(wideToUtf8(clientSid)) << "\""
           << ",\"sessionId\":\"" << jsonEscape(sessionId) << "\""
           << ",\"pipeToken\":\"" << pipeToken << "\""
           << ",\"controlPipeName\":\"" << jsonEscape(ctrlPipeUtf8) << "\""
           << ",\"framePipeName\":\"" << jsonEscape(framePipeUtf8) << "\""
           << ",\"desktopInput\":" << (desktopInput ? "true" : "false")
           << ",\"captureWidth\":" << captureW
           << ",\"captureHeight\":" << captureH
           << ",\"pixelFormat\":\"" << pixelFormat << "\""
           << ",\"colorSpace\":\"" << jsonEscape(colorSpace) << "\"}";

  if (!writeLine(bootPipe.h, bootJson.str())) {
    g_activeWorker.terminateAll();
    writeLine(pipe, "{\"ok\":false,\"reason\":\"worker_boot_write_failed\"}");
    return;
  }

  PipeLineReader bootReader(bootPipe.h, 3000);
  std::string bootReplyLine;
  JsonValue bootReply;
  if (!bootReader.readLine(bootReplyLine) || !parseJson(bootReplyLine, bootReply) ||
      !bootReply.boolean("bootReady", false)) {
    g_activeWorker.terminateAll();
    writeLine(pipe, "{\"ok\":false,\"reason\":\"worker_not_ready\"}");
    return;
  }

  std::ostringstream reply;
  reply << "{\"ok\":true,\"controlPipe\":\"" << jsonEscape(ctrlPipeUtf8)
        << "\",\"framePipe\":\"" << jsonEscape(framePipeUtf8)
        << "\",\"token\":\"" << pipeToken << "\"}";
  writeLine(pipe, reply.str());
  FlushFileBuffers(pipe);
}

static void WINAPI serviceMain(DWORD, LPWSTR*) {
  g_statusHandle = RegisterServiceCtrlHandlerExW(kServiceName, serviceHandlerEx, nullptr);
  if (!g_statusHandle) return;
  reportServiceState(SERVICE_START_PENDING, NO_ERROR, 2000);

  SECURITY_ATTRIBUTES sa{};
  PSECURITY_DESCRIPTOR sd = nullptr;
  // Interactive users, Administrators, and SYSTEM may connect locally; remote clients rejected.
  if (!createSecurityAttributesFromSddl(L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)", sa, sd)) {
    reportServiceState(SERVICE_STOPPED, GetLastError());
    return;
  }

  reportServiceState(SERVICE_RUNNING);

  UniqueHandle pipe(CreateNamedPipeW(
      kServicePipeName,
      PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      PIPE_UNLIMITED_INSTANCES, 16384, 16384, 0, &sa));

  while (!g_serviceStopping.load()) {
    if (!pipe.valid()) {
      Sleep(100);
      pipe.reset(CreateNamedPipeW(
          kServicePipeName,
          PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
          PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
          PIPE_UNLIMITED_INSTANCES, 16384, 16384, 0, &sa));
      continue;
    }
    // Wait persistently on the SAME listening instance so clients never see a
    // recreated-pipe gap during idle periods.
    if (waitConnectNamedPipeTimeout(pipe.h, INFINITE, &g_serviceStopping)) {
      if (!g_serviceStopping.load()) {
        handleServicePipeClient(pipe.h);
      }
      FlushFileBuffers(pipe.h);
      DisconnectNamedPipe(pipe.h);
    }
  }

  pipe.reset();
  LocalFree(sd);
  g_activeWorker.terminateAll();
  reportServiceState(SERVICE_STOPPED);
}

// ── Install / Uninstall / Status / Elevate Helpers ───────────────────────────

static bool isCurrentProcessLowIntegrity() {
  HANDLE tokRaw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokRaw)) return false;
  UniqueHandle tok(tokRaw);
  DWORD needed = 0;
  GetTokenInformation(tok.h, TokenIntegrityLevel, nullptr, 0, &needed);
  if (needed == 0 || needed > 4096) return false;
  std::vector<uint8_t> buf(needed);
  if (!GetTokenInformation(tok.h, TokenIntegrityLevel, buf.data(), needed, &needed)) return false;
  const auto* tml = reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(buf.data());
  if (!tml->Label.Sid) return false;
  PUCHAR count = GetSidSubAuthorityCount(tml->Label.Sid);
  if (!count || *count == 0) return false;
  DWORD rid = *GetSidSubAuthority(tml->Label.Sid, DWORD(*count - 1));
  return rid < SECURITY_MANDATORY_MEDIUM_RID;
}

static bool pingServicePipe(bool& activeSession, DWORD& outErr) {
  activeSession = false;
  outErr = ERROR_SUCCESS;
  UniqueHandle h(openOverlappedPipeClient(kServicePipeName, 800, &outErr));
  if (!h.valid()) return false;
  if (!writeLine(h.h, "{\"cmd\":\"ping\"}")) {
    outErr = GetLastError();
    return false;
  }
  PipeLineReader r(h.h, 1000);
  std::string line;
  JsonValue j;
  if (!r.readLine(line)) {
    outErr = GetLastError();
    return false;
  }
  if (!parseJson(line, j) || !j.boolean("ok", false)) return false;
  activeSession = j.boolean("activeSession", false);
  return j.integer("serviceVersion", 0) == kServiceVersion;
}

static bool filesByteIdentical(const std::wstring& a, const std::wstring& b) {
  std::ifstream fa(a.c_str(), std::ios::binary | std::ios::ate);
  std::ifstream fb(b.c_str(), std::ios::binary | std::ios::ate);
  if (!fa || !fb) return false;
  auto sa = fa.tellg(), sb = fb.tellg();
  if (sa != sb || sa <= 0) return false;
  fa.seekg(0); fb.seekg(0);
  std::vector<char> ba(65536), bb(65536);
  while (fa && fb) {
    fa.read(ba.data(), std::streamsize(ba.size()));
    fb.read(bb.data(), std::streamsize(bb.size()));
    auto na = fa.gcount(), nb = fb.gcount();
    if (na != nb) return false;
    if (na > 0 && std::memcmp(ba.data(), bb.data(), size_t(na)) != 0) return false;
  }
  return true;
}

static int runStatus(const std::wstring& checkExe) {
  bool installed = false;
  bool running = false;
  bool needsUpdate = false;
  bool exeAuthorized = true;
  std::wstring configuredPath;

  UniqueScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
  if (scm.h) {
    UniqueScHandle svc(OpenServiceW(scm.h, kServiceName, SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG));
    if (svc.h) {
      installed = true;
      SERVICE_STATUS_PROCESS ssp{};
      DWORD needed = 0;
      if (QueryServiceStatusEx(svc.h, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &needed)) {
        running = (ssp.dwCurrentState == SERVICE_RUNNING);
      }
      DWORD cfgBytes = 0;
      QueryServiceConfigW(svc.h, nullptr, 0, &cfgBytes);
      if (cfgBytes > 0 && cfgBytes < 32768) {
        std::vector<uint8_t> buf(cfgBytes);
        auto* qsc = reinterpret_cast<QUERY_SERVICE_CONFIGW*>(buf.data());
        if (QueryServiceConfigW(svc.h, qsc, cfgBytes, &cfgBytes) && qsc->lpBinaryPathName) {
          configuredPath = qsc->lpBinaryPathName;
        }
      }
    }
  }

  std::wstring expectedDest = serviceInstalledExe();
  std::wstring self = getSelfPath();
  if (installed && !expectedDest.empty() && !self.empty()) {
    if (!filesByteIdentical(self, expectedDest)) needsUpdate = true;
  }
  if (installed && !checkExe.empty()) {
    ServiceConfig cfg;
    std::wstring canon = toLowerWide(canonicalizeExistingPath(checkExe));
    exeAuthorized = false;
    if (loadServiceConfig(cfg) && !canon.empty()) {
      for (const auto& p : cfg.allowedExePaths) {
        if (p == canon) { exeAuthorized = true; break; }
      }
    }
    if (!exeAuthorized) needsUpdate = true;
  }

  bool activeSession = false;
  DWORD pipeErr = ERROR_SUCCESS;
  bool lowIntegrity = isCurrentProcessLowIntegrity();
  bool pipeReady = installed && running && pingServicePipe(activeSession, pipeErr);
  bool ready = installed && running && pipeReady && !needsUpdate && exeAuthorized;

  std::cout << "{\"installed\":" << (installed ? "true" : "false")
            << ",\"running\":" << (running ? "true" : "false")
            << ",\"pipeReady\":" << (pipeReady ? "true" : "false")
            << ",\"needsUpdate\":" << (needsUpdate ? "true" : "false")
            << ",\"exeAuthorized\":" << (exeAuthorized ? "true" : "false")
            << ",\"ready\":" << (ready ? "true" : "false")
            << ",\"lowIntegrity\":" << (lowIntegrity ? "true" : "false")
            << ",\"pipeError\":" << pipeErr
            << ",\"serviceVersion\":" << kServiceVersion
            << ",\"binaryPath\":\"" << jsonEscape(wideToUtf8(configuredPath)) << "\"}"
            << std::endl;
  return 0;
}

static void stopServiceIfRunning(SC_HANDLE svc) {
  SERVICE_STATUS status{};
  ControlService(svc, SERVICE_CONTROL_STOP, &status);
  for (int i = 0; i < 50; ++i) {
    SERVICE_STATUS_PROCESS ssp{};
    DWORD needed = 0;
    if (!QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &needed)) break;
    if (ssp.dwCurrentState == SERVICE_STOPPED) break;
    Sleep(100);
  }
}

static int runInstall(const std::wstring& coveExe) {
  if (!isCurrentProcessElevatedAdmin()) {
    std::cout << "{\"ok\":false,\"reason\":\"not_elevated\"}" << std::endl;
    return 1;
  }
  if (coveExe.empty() || hasReparsePointInPath(coveExe)) {
    std::cout << "{\"ok\":false,\"reason\":\"invalid_cove_executable\"}" << std::endl;
    return 2;
  }
  std::wstring canonCove = toLowerWide(canonicalizeExistingPath(coveExe));
  if (canonCove.empty()) {
    std::cout << "{\"ok\":false,\"reason\":\"cove_executable_not_found\"}" << std::endl;
    return 2;
  }

  std::wstring self = getSelfPath();
  std::wstring pf = getKnownFolder(FOLDERID_ProgramFiles);
  std::wstring covePf = pf + L"\\Cove";
  std::wstring dir = serviceInstallDir();
  std::wstring dest = serviceInstalledExe();
  if (self.empty() || pf.empty() || dir.empty() || dest.empty()) {
    std::cout << "{\"ok\":false,\"reason\":\"paths_unavailable\"}" << std::endl;
    return 3;
  }

  CreateDirectoryW(covePf.c_str(), nullptr);
  CreateDirectoryW(dir.c_str(), nullptr);
  if (!setPathDacl(dir, L"D:P(A;OICI;GA;;;SY)(A;OICI;GA;;;BA)(A;OICI;GRGX;;;BU)")) {
    std::cout << "{\"ok\":false,\"reason\":\"acl_failed\"}" << std::endl;
    return 4;
  }

  UniqueScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_ALL_ACCESS));
  if (!scm.h) {
    std::cout << "{\"ok\":false,\"reason\":\"scm_open_failed\"}" << std::endl;
    return 5;
  }

  {
    UniqueScHandle existing(OpenServiceW(scm.h, kServiceName, SERVICE_ALL_ACCESS));
    if (existing.h) stopServiceIfRunning(existing.h);
  }

  if (toLowerWide(self) != toLowerWide(dest)) {
    bool copied = false;
    for (int i = 0; i < 20; ++i) {
      if (CopyFileW(self.c_str(), dest.c_str(), FALSE)) { copied = true; break; }
      Sleep(150);
    }
    if (!copied) {
      std::cout << "{\"ok\":false,\"reason\":\"copy_failed\"}" << std::endl;
      return 6;
    }
  }
  setPathDacl(dest, L"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;BU)");

  ServiceConfig cfg;
  cfg.serviceVersion = kServiceVersion;
  cfg.allowedExePaths.push_back(canonCove);
  if (!saveServiceConfig(cfg)) {
    std::cout << "{\"ok\":false,\"reason\":\"config_write_failed\"}" << std::endl;
    return 7;
  }

  std::wstring binPath = L"\"" + dest + L"\" --service";
  UniqueScHandle svc(OpenServiceW(scm.h, kServiceName, SERVICE_ALL_ACCESS));
  if (!svc.h) {
    svc.h = CreateServiceW(
        scm.h, kServiceName, kServiceDisplayName, SERVICE_ALL_ACCESS,
        SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START, SERVICE_ERROR_NORMAL,
        binPath.c_str(), nullptr, nullptr, nullptr, nullptr, nullptr);
  } else {
    ChangeServiceConfigW(
        svc.h, SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START, SERVICE_ERROR_NORMAL,
        binPath.c_str(), nullptr, nullptr, nullptr, L"LocalSystem", L"", kServiceDisplayName);
  }
  if (!svc.h) {
    std::cout << "{\"ok\":false,\"reason\":\"service_create_failed\"}" << std::endl;
    return 8;
  }

  SERVICE_DESCRIPTIONW desc{};
  desc.lpDescription = const_cast<LPWSTR>(kServiceDescription);
  ChangeServiceConfig2W(svc.h, SERVICE_CONFIG_DESCRIPTION, &desc);

  SC_ACTION actions[3] = {
      { SC_ACTION_RESTART, 3000 },
      { SC_ACTION_RESTART, 5000 },
      { SC_ACTION_NONE, 0 },
  };
  SERVICE_FAILURE_ACTIONSW fa{};
  fa.dwResetPeriod = 86400;
  fa.cActions = 3;
  fa.lpsaActions = actions;
  ChangeServiceConfig2W(svc.h, SERVICE_CONFIG_FAILURE_ACTIONS, &fa);

  if (!StartServiceW(svc.h, 0, nullptr) && GetLastError() != ERROR_SERVICE_ALREADY_RUNNING) {
    std::cout << "{\"ok\":false,\"reason\":\"service_start_failed\"}" << std::endl;
    return 9;
  }

  bool started = false;
  for (int i = 0; i < 50; ++i) {
    SERVICE_STATUS_PROCESS ssp{};
    DWORD needed = 0;
    if (QueryServiceStatusEx(svc.h, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &needed) &&
        ssp.dwCurrentState == SERVICE_RUNNING) {
      started = true;
      break;
    }
    Sleep(100);
  }
  if (!started) {
    std::cout << "{\"ok\":false,\"reason\":\"service_start_timeout\"}" << std::endl;
    return 10;
  }

  std::cout << "{\"ok\":true}" << std::endl;
  return 0;
}

static int runUninstall() {
  if (!isCurrentProcessElevatedAdmin()) {
    std::cout << "{\"ok\":false,\"reason\":\"not_elevated\"}" << std::endl;
    return 1;
  }
  UniqueScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_ALL_ACCESS));
  if (scm.h) {
    UniqueScHandle svc(OpenServiceW(scm.h, kServiceName, SERVICE_ALL_ACCESS));
    if (svc.h) {
      stopServiceIfRunning(svc.h);
      DeleteService(svc.h);
    }
  }
  std::wstring dest = serviceInstalledExe();
  if (!dest.empty()) DeleteFileW(dest.c_str());
  std::wstring cfg = serviceConfigPath();
  if (!cfg.empty()) DeleteFileW(cfg.c_str());
  std::wstring dir = serviceInstallDir();
  if (!dir.empty()) RemoveDirectoryW(dir.c_str());
  std::cout << "{\"ok\":true}" << std::endl;
  return 0;
}

static int runElevatedAction(const std::wstring& params) {
  std::wstring self = getSelfPath();
  if (self.empty()) {
    std::cout << "{\"ok\":false,\"reason\":\"self_path_unavailable\"}" << std::endl;
    return 1;
  }
  SHELLEXECUTEINFOW sei{};
  sei.cbSize = sizeof(sei);
  sei.fMask = SEE_MASK_NOCLOSEPROCESS;
  sei.lpVerb = L"runas";
  sei.lpFile = self.c_str();
  sei.lpParameters = params.c_str();
  sei.nShow = SW_HIDE;
  if (!ShellExecuteExW(&sei)) {
    DWORD err = GetLastError();
    if (err == ERROR_CANCELLED) {
      std::cout << "{\"ok\":false,\"cancelled\":true}" << std::endl;
      return 0;
    }
    std::cout << "{\"ok\":false,\"reason\":\"elevation_failed\"}" << std::endl;
    return 1;
  }
  if (!sei.hProcess) {
    std::cout << "{\"ok\":false,\"reason\":\"elevation_process_missing\"}" << std::endl;
    return 1;
  }
  UniqueHandle proc(sei.hProcess);
  DWORD w = WaitForSingleObject(proc.h, 30000);
  if (w != WAIT_OBJECT_0) {
    std::cout << "{\"ok\":false,\"reason\":\"elevation_timeout\"}" << std::endl;
    return 1;
  }
  DWORD exitCode = 1;
  GetExitCodeProcess(proc.h, &exitCode);
  if (exitCode == 0) {
    std::cout << "{\"ok\":true}" << std::endl;
    return 0;
  }
  std::cout << "{\"ok\":false,\"reason\":\"action_failed\",\"code\":" << exitCode << "}" << std::endl;
  return 1;
}

// ── CPU-Only Self-Test (non-privileged) ──────────────────────────────────────

static int runSelfTest() {
  auto expect = [](bool cond, const char* name) {
    if (!cond) {
      std::cerr << "SELF-TEST FAILED: " << name << std::endl;
      std::exit(1);
    }
  };

  // 1. JSON parser & escape checks
  {
    JsonValue j;
    expect(parseJson("{\"type\":\"key\",\"code\":\"KeyA\",\"down\":true,\"seq\":42}", j), "json_parse_key");
    expect(j.str("type") == "key", "json_str_type");
    expect(j.str("code") == "KeyA", "json_str_code");
    expect(j.boolean("down") == true, "json_bool");
    expect(j.integer("seq") == 42, "json_int");

    JsonValue held;
    expect(parseJson("{\"type\":\"held\",\"keys\":[\"ControlLeft\",\"KeyC\"],\"buttons\":3}", held), "json_held");
    expect(held.get("keys") && held.get("keys")->arrVal.size() == 2, "json_held_keys");
    expect(held.integer("buttons") == 3, "json_held_buttons");

    JsonValue bad;
    expect(!parseJson("{invalid", bad), "json_reject_malformed");
    expect(!parseJson("{\"a\":1} trailing", bad), "json_reject_trailing");
  }

  // 2. Scan code mapping checks
  {
    expect(keyScanCode("KeyA") == 0x1E, "scan_KeyA");
    expect(keyScanCode("KeyZ") == 0x2C, "scan_KeyZ");
    expect(keyScanCode("Digit0") == 0x0B, "scan_Digit0");
    expect(keyScanCode("Digit1") == 0x02, "scan_Digit1");
    expect(keyScanCode("Enter") == 0x1C, "scan_Enter");
    expect(keyScanCode("Escape") == 0x01, "scan_Escape");
    expect(keyScanCode("AltLeft") == 0x38, "scan_AltLeft");
    expect(keyScanCode("ArrowLeft") == 0xE04B, "scan_ArrowLeft");
    expect(keyScanCode("MetaLeft") == 0xE05B, "scan_MetaLeft");
    expect(keyScanCode("F1") == 0x3B, "scan_F1");
    expect(keyScanCode("F12") == 0x58, "scan_F12");
    expect(keyScanCode("UnknownKey") == 0, "scan_Unknown");
  }

  // 3. Desktop classification (UAC vs Lock Screen vs LogonUI Ctrl+Alt+Del vs Normal)
  {
    expect(classifyDesktop(L"default", false, L"explorer.exe", false) == DesktopKind::Normal, "desk_normal");
    expect(classifyDesktop(L"winlogon", false, L"consent.exe", true) == DesktopKind::UacSecure, "desk_uac_fg");
    expect(classifyDesktop(L"winlogon", false, L"", true) == DesktopKind::UacSecure, "desk_uac_init");
    expect(classifyDesktop(L"winlogon", false, L"logonui.exe", true) == DesktopKind::OtherSecure, "desk_logonui_block");
    expect(classifyDesktop(L"winlogon", true, L"consent.exe", true) == DesktopKind::Locked, "desk_locked_block");
    expect(classifyDesktop(L"winlogon", false, L"", false) == DesktopKind::OtherSecure, "desk_winlogon_no_consent");
    expect(classifyDesktop(L"screen-saver", false, L"", false) == DesktopKind::OtherSecure, "desk_screensaver");
  }

  // 4. Anti-accidental-click gate on UAC entry
  {
    UacEntryInputGate gate;
    expect(gate.allowAction(1000), "gate_normal_allowed");
    gate.enter(1000);
    expect(!gate.allowAction(1000), "gate_blocks_before_frame");
    expect(!gate.allowAction(1500), "gate_blocks_without_frame");
    gate.markFrameSent();
    expect(!gate.allowAction(1100), "gate_blocks_before_guard_ms");
    expect(gate.allowAction(1150), "gate_allows_after_frame_and_guard");
    gate.leave();
    expect(gate.allowAction(1151), "gate_leave_allows");
  }

  // 5. Constant-time token & ID validation
  {
    std::string tok = randomHex(32);
    expect(validHexId(tok, 64), "random_hex_64");
    expect(constantTimeEquals(tok, tok), "ct_eq_same");
    std::string mutated = tok;
    mutated[0] = (mutated[0] == '0') ? '1' : '0';
    expect(!constantTimeEquals(tok, mutated), "ct_eq_diff");
    expect(validSessionId("session-12345678"), "valid_sid");
    expect(!validSessionId("../evil"), "invalid_sid");
  }

  // 6. BGRA scaling + NV12 conversion (bt709-limited & bt601-limited)
  {
    std::vector<uint8_t> src(4 * 4 * 4);
    for (int i = 0; i < 16; ++i) {
      src[i * 4 + 0] = 255; // B
      src[i * 4 + 1] = 255; // G
      src[i * 4 + 2] = 255; // R (pure white)
      src[i * 4 + 3] = 255;
    }
    std::vector<uint8_t> scaled(2 * 2 * 4);
    scaleBgraBilinear(src.data(), 4, 4, 16, scaled.data(), 2, 2);
    expect(scaled[0] == 255 && scaled[1] == 255 && scaled[2] == 255 && scaled[3] == 255, "scale_white");

    std::vector<uint8_t> nv12_709(2 * 2 * 3 / 2);
    convertBgraToNv12(scaled.data(), 2, 2, ColorSpace::Bt709Limited, nv12_709.data());
    expect(nv12_709[0] >= 234 && nv12_709[0] <= 236, "nv12_709_white_y");
    expect(nv12_709[4] == 128 && nv12_709[5] == 128, "nv12_709_white_uv");

    std::vector<uint8_t> nv12_601(2 * 2 * 3 / 2);
    convertBgraToNv12(scaled.data(), 2, 2, ColorSpace::Bt601Limited, nv12_601.data());
    expect(nv12_601[0] >= 234 && nv12_601[0] <= 236, "nv12_601_white_y");
    expect(nv12_601[4] == 128 && nv12_601[5] == 128, "nv12_601_white_uv");
  }

  // 7. Live Windows WTS session ABI sanity check
  {
    DWORD mySession = 0xFFFFFFFFu;
    expect(ProcessIdToSessionId(GetCurrentProcessId(), &mySession) != FALSE, "wts_session_id");
    // Must not crash or mis-parse on current interactive session.
    (void)isSessionLocked(mySession);
  }

  // 8. Live overlapped Named Pipe multi-client reuse roundtrip check
  {
    const uint64_t t0 = monotonicUs();
    Sleep(2);
    const uint64_t t1 = monotonicUs();
    expect(t1 > t0, "monotonic_us_advances");

    std::wstring testPipe = L"\\\\.\\pipe\\CoveUacSelfTest_" + utf8ToWide(randomHex(8));
    UniqueHandle server(CreateNamedPipeW(
        testPipe.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_UNLIMITED_INSTANCES, 16384, 16384, 0, nullptr));
    expect(server.valid(), "pipe_selftest_create");
    int servedCount = 0;
    std::thread srv([&]() {
      for (int i = 0; i < 3; ++i) {
        if (!waitConnectNamedPipeTimeout(server.h, 2000)) return;
        PipeLineReader r(server.h, 2000);
        std::string req;
        if (!r.readLine(req)) {
          DisconnectNamedPipe(server.h);
          return;
        }
        if (writeLine(server.h, "{\"ok\":true,\"echo\":" + std::to_string(i + 1) + "}")) {
          ++servedCount;
        }
        FlushFileBuffers(server.h);
        DisconnectNamedPipe(server.h);
      }
    });
    for (int i = 0; i < 3; ++i) {
      UniqueHandle client(openOverlappedPipeClient(testPipe, 2000));
      expect(client.valid(), "pipe_selftest_connect");
      expect(writeLine(client.h, "{\"cmd\":\"ping\"}"), "pipe_selftest_write");
      PipeLineReader cr(client.h, 2000);
      std::string reply;
      expect(cr.readLine(reply), "pipe_selftest_read");
      JsonValue parsed;
      expect(parseJson(reply, parsed) && parsed.boolean("ok", false) && parsed.integer("echo", 0) == i + 1, "pipe_selftest_reply");
    }
    srv.join();
    expect(servedCount == 3, "pipe_selftest_server_reuse");
  }

  // 9. Game mouse mode detection (Genshin point-clip, window-confined, borderless fullscreen)
  {
    RemoteMouseMode detector;
    HWND a = reinterpret_cast<HWND>(static_cast<uintptr_t>(1));
    HWND b = reinterpret_cast<HWND>(static_cast<uintptr_t>(2));
    // Stationary hidden cursor over center of fullscreen movie must not lock.
    expect(!detector.observe(a, false, false, true, true, 800, 450), "mouse_movie_init");
    for (int i = 0; i < 10; ++i) {
      expect(!detector.observe(a, true, false, true, true, 800, 450), "mouse_movie_stay_abs");
    }
    detector.noteAbsoluteMove(0.25, 0.7);
    expect(!detector.observe(a, true, false, true, true, 800, 450), "mouse_fs_1");
    expect(detector.observe(a, true, false, true, true, 800, 450), "mouse_fs_2");
    expect(detector.observe(a, true, false, false, true, 820, 490), "mouse_fs_hold");
    expect(!detector.observe(a, false, true, true, true, 800, 450), "mouse_menu_exit");

    // Single-point clip (e.g. Genshin Impact at 2560x1600): uses MOUSEEVENTF_MOVE without NOCOALESCE.
    const bool pinned = RemoteMouseMode::isPointClip(1280, 800, 1280, 800);
    expect(pinned && RemoteMouseMode::isPointClip(1280, 800, 1281, 801), "mouse_point_clip_true");
    expect(!RemoteMouseMode::isPointClip(0, 0, 2560, 1600) &&
           !RemoteMouseMode::isPointClip(1280, 0, 1280, 1600) &&
           !RemoteMouseMode::isPointClip(2, 2, 1, 1), "mouse_point_clip_false");
    expect(!detector.observe(a, true, true, true, true, 1279, 799, pinned), "mouse_pinned_1");
    expect(detector.observe(a, true, true, true, true, 1280, 800, pinned), "mouse_pinned_2");
    expect(detector.relativeMoveFlags() == MOUSEEVENTF_MOVE, "mouse_pinned_flags");
    // Momentary unclip in fullscreen retains pinned flag on the same window.
    expect(detector.observe(a, true, false, true, true, 1280, 800) &&
           detector.relativeMoveFlags() == MOUSEEVENTF_MOVE, "mouse_pinned_retain");
    // Window-confined clip switches to MOVE | MOVE_NOCOALESCE.
    expect(detector.observe(a, true, true, true, true, 1280, 800) &&
           detector.relativeMoveFlags() == (MOUSEEVENTF_MOVE | RemoteMouseMode::kMouseMoveNoCoalesce), "mouse_confined_flags");
    // Switching windows or entering UAC/desktop pause immediately drops lock.
    expect(!detector.observe(b, true, true, false, false, 94, 81), "mouse_switch_window");
    expect(detector.observe(b, true, true, false, false, 94, 81) &&
           detector.relativeMoveFlags() == (MOUSEEVENTF_MOVE | RemoteMouseMode::kMouseMoveNoCoalesce), "mouse_b_confined");
    expect(!detector.observe(nullptr), "mouse_desktop_pause_drop");
  }

  // 10. Pointer playout cumulative delta conservation & key tap 18ms pacing
  {
    double sumDx = 0.0, sumDy = 0.0;
    RemotePointerPlayout playout([&](bool delta, double dx, double dy) {
      if (delta) { sumDx += dx; sumDy += dy; }
    });
    playout.push(true, 10.0, -5.0, 0.0);
    playout.push(true, 15.0, 7.0, 8.0);
    playout.push(true, 20.0, -12.0, 16.0);
    for (double t = 18.0; t <= 40.0; t += 2.0) playout.advance(t);
    playout.finish();
    expect(std::llround(sumDx) == 45 && std::llround(sumDy) == -10, "pointer_playout_sum");

    std::set<uint16_t> pressed;
    double now = 0.0;
    HWND win = reinterpret_cast<HWND>(static_cast<uintptr_t>(1));
    std::vector<double> edges;
    RemoteKeyPlayout keys(
        pressed,
        [&](uint16_t k, bool down) {
          if (k == 0x12) edges.push_back(now);
          if (down) pressed.insert(k); else pressed.erase(k);
        },
        [&]() { return now; },
        [&]() { return win; });
    for (int i = 0; i < 4; ++i) {
      keys.push(0x12, true, false, true);
      keys.push(0x12, false, false, true);
    }
    expect(edges.size() == 1 && pressed.count(0x12) == 1, "key_playout_immediate_first");
    for (now = 1.0; now <= 200.0; now += 1.0) {
      if (now == 60.0) {
        std::set<uint16_t> keep;
        keys.reconcile(&keep);
      }
      keys.advance();
    }
    expect(edges.size() == 8 && pressed.empty() && std::isinf(keys.due()), "key_playout_all_edges");
  }

  // 11. Dirty-rect diffing, BGRA patch extraction, and partial-rect NV12 parity
  {
    const int w = 16, h = 12;
    std::vector<uint8_t> a(size_t(w) * size_t(h) * 4, 40);
    for (size_t i = 0; i < size_t(w) * size_t(h); ++i) a[i * 4 + 3] = 255;
    std::vector<uint8_t> b = a;
    expect(diffBgraBounds(a.data(), b.data(), w, h).empty(), "dirty_empty_same");

    // Mutate odd pixel (5, 3) -> must produce even-aligned rect covering [4, 2, 2, 2]
    b[(3 * w + 5) * 4 + 0] = 200;
    b[(3 * w + 5) * 4 + 1] = 120;
    b[(3 * w + 5) * 4 + 2] = 240;
    DirtyRect d = diffBgraBounds(a.data(), b.data(), w, h);
    expect(d.x == 4 && d.y == 2 && d.w == 2 && d.h == 2, "dirty_single_pixel_aligned");

    // Mutate wider region [3..10, 4..9] -> aligned [2, 4, 10, 6]
    for (int y = 4; y <= 9; ++y) {
      for (int x = 3; x <= 10; ++x) {
        uint8_t* p = &b[(size_t(y) * w + size_t(x)) * 4];
        p[0] = static_cast<uint8_t>((x * 17 + y * 9) & 0xFF);
        p[1] = static_cast<uint8_t>((x * 31 + y * 13) & 0xFF);
        p[2] = static_cast<uint8_t>((x * 7 + y * 29) & 0xFF);
        p[3] = 255;
      }
    }
    DirtyRect d2 = diffBgraBounds(a.data(), b.data(), w, h);
    expect(d2.x == 2 && d2.y == 2 && d2.w == 10 && d2.h == 8, "dirty_multi_region_aligned");

    // Patch BGRA extraction matches exact sub-region
    std::vector<uint8_t> bgraPatch(size_t(d2.w) * size_t(d2.h) * 4);
    extractBgraRect(b.data(), w, d2, bgraPatch.data());
    for (int row = 0; row < d2.h; ++row) {
      expect(std::memcmp(
          bgraPatch.data() + size_t(row) * size_t(d2.w) * 4,
          b.data() + (size_t(d2.y + row) * size_t(w) + size_t(d2.x)) * 4,
          size_t(d2.w) * 4) == 0, "extract_bgra_rect_parity");
    }

    // Partial-rect NV12 matches full-frame NV12 pixel-for-pixel in both Y and UV planes
    std::vector<uint8_t> fullNv12(size_t(w) * size_t(h) * 3 / 2);
    convertBgraToNv12(b.data(), w, h, ColorSpace::Bt709Limited, fullNv12.data());
    std::vector<uint8_t> patchNv12(size_t(d2.w) * size_t(d2.h) * 3 / 2);
    convertBgraRectToNv12(b.data(), w, d2, ColorSpace::Bt709Limited, patchNv12.data());
    for (int row = 0; row < d2.h; ++row) {
      expect(std::memcmp(
          patchNv12.data() + size_t(row) * size_t(d2.w),
          fullNv12.data() + size_t(d2.y + row) * size_t(w) + size_t(d2.x),
          size_t(d2.w)) == 0, "nv12_rect_y_parity");
    }
    const size_t fullUv = size_t(w) * size_t(h);
    const size_t patchUv = size_t(d2.w) * size_t(d2.h);
    for (int row = 0; row < d2.h / 2; ++row) {
      expect(std::memcmp(
          patchNv12.data() + patchUv + size_t(row) * size_t(d2.w),
          fullNv12.data() + fullUv + size_t(d2.y / 2 + row) * size_t(w) + size_t(d2.x),
          size_t(d2.w)) == 0, "nv12_rect_uv_parity");
    }
  }

  std::cout << "{\"ok\":true,\"selfTest\":\"passed\"}" << std::endl;
  return 0;
}

} // namespace

int main() {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv || argc < 2) {
    if (argv) LocalFree(argv);
    std::cerr << "Usage: cove-uac-service.exe [--self-test|--status|--service|--install|--uninstall|--elevate-install|--elevate-uninstall|--session-worker]" << std::endl;
    return 2;
  }

  std::vector<std::wstring> args;
  args.reserve(size_t(argc));
  for (int i = 0; i < argc; ++i) args.emplace_back(argv[i]);
  LocalFree(argv);

  auto findArg = [&](const wchar_t* flag) -> std::wstring {
    for (size_t i = 1; i + 1 < args.size(); ++i) {
      if (args[i] == flag) return args[i + 1];
    }
    return {};
  };

  const std::wstring& mode = args[1];
  if (mode == L"--self-test") return runSelfTest();
  if (mode == L"--status") return runStatus(findArg(L"--cove-exe"));
  if (mode == L"--install") return runInstall(findArg(L"--cove-exe"));
  if (mode == L"--uninstall") return runUninstall();
  if (mode == L"--elevate-install") {
    std::wstring exe = findArg(L"--cove-exe");
    if (exe.empty() || exe.find(L'"') != std::wstring::npos) {
      std::cout << "{\"ok\":false,\"reason\":\"invalid_cove_executable\"}" << std::endl;
      return 2;
    }
    return runElevatedAction(L"--install --cove-exe \"" + exe + L"\"");
  }
  if (mode == L"--elevate-uninstall") {
    return runElevatedAction(L"--uninstall");
  }
  if (mode == L"--session-worker") {
    return runSessionWorker(wideToUtf8(findArg(L"--boot")));
  }
  if (mode == L"--service") {
    SERVICE_TABLE_ENTRYW table[] = {
        { const_cast<LPWSTR>(kServiceName), serviceMain },
        { nullptr, nullptr },
    };
    return StartServiceCtrlDispatcherW(table) ? 0 : 1;
  }

  std::cerr << "Unknown mode" << std::endl;
  return 2;
}
