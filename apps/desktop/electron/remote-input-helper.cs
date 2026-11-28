using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class RemoteInputHelper
{
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x01000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_SCANCODE = 0x0008;
    private const int DesktopPollMs = 80;

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT { public uint type; public InputUnion U; }
    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData; public uint dwFlags;
        public uint time; public UIntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags;
        public uint time; public UIntPtr dwExtraInfo;
    }
    private sealed class Message {
        public long seq { get; set; }
        public string type { get; set; }
        public double x { get; set; }
        public double y { get; set; }
        public string button { get; set; }
        public bool down { get; set; }
        public double deltaX { get; set; }
        public double deltaY { get; set; }
        public string code { get; set; }
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    // ── 本机鼠标活动监测 ─────────────────────────────────────────────────────────
    // 低层鼠标钩子可以区分真实硬件输入与 SendInput 注入（LLMHF_INJECTED）。
    // 只要本机用户在操作鼠标，就短暂丢弃远控的鼠标输入，让本机操作始终优先。
    private const int WH_MOUSE_LL = 14;
    private const uint LLMHF_INJECTED = 0x00000001;
    private const uint MouseSuppressionMs = 400;

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc callback, IntPtr module, uint threadId);
    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string moduleName);

    private static IntPtr MouseHook = IntPtr.Zero;
    private static LowLevelMouseProc MouseHookCallback;
    private static volatile int LastLocalMouseTick;

    private static bool LocalMouseActive() {
        // Environment.TickCount 是 32 位并会回绕，用无符号差值规避回绕问题。
        return LastLocalMouseTick != 0 && unchecked((uint)(Environment.TickCount - LastLocalMouseTick)) < MouseSuppressionMs;
    }

    private static IntPtr MouseHookProc(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            var info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            if ((info.flags & LLMHF_INJECTED) == 0) LastLocalMouseTick = Environment.TickCount;
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    private static void StartMouseActivityHook() {
        MouseHookCallback = MouseHookProc;
        var thread = new Thread(delegate() {
            MouseHook = SetWindowsHookEx(WH_MOUSE_LL, MouseHookCallback, GetModuleHandle(null), 0);
            if (MouseHook == IntPtr.Zero) return;
            try { Application.Run(); }
            finally { UnhookWindowsHookEx(MouseHook); MouseHook = IntPtr.Zero; }
        });
        thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x; public int y; }
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")]
    private static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info,
        int length, out uint required);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll")]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int required);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]
    private static extern bool GetPhysicalCursorPos(out POINT point);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message,
        UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window, int command);

    private static uint CoveProcessId;
    private static IntPtr PendingMinimize = IntPtr.Zero;
    private static string OwnDesktop;

    private static string DesktopName(IntPtr desktop) {
        if (desktop == IntPtr.Zero) return null;
        var name = new StringBuilder(256);
        uint required;
        return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out required)
            ? name.ToString() : null; // UOI_NAME
    }

    private static bool InputDesktopIsActive() {
        if (OwnDesktop == null) return false;
        // Read the desktop identity only. Never switch desktops or inject across them.
        var input = OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
        if (input == IntPtr.Zero) return false;
        try { return String.Equals(OwnDesktop, DesktopName(input), StringComparison.OrdinalIgnoreCase); }
        finally { CloseDesktop(input); }
    }

    private static POINT ScreenPoint(double x, double y) {
        // Use the same primary-screen coordinates as absolute SendInput.
        return new POINT {
            x = (int)Math.Round(x * (GetSystemMetrics(0) - 1)),
            y = (int)Math.Round(y * (GetSystemMetrics(1) - 1)),
        };
    }

    private static IntPtr CoveMinimizeButton(double x, double y) {
        if (CoveProcessId == 0) return IntPtr.Zero;
        var point = ScreenPoint(x, y);
        var window = GetAncestor(WindowFromPoint(point), 2); // GA_ROOT
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (window == IntPtr.Zero || owner != CoveProcessId) return IntPtr.Zero;
        UIntPtr hit;
        var position = new IntPtr(unchecked((point.y << 16) | (point.x & 0xffff)));
        // Bound the query: never block the input helper on an unresponsive window.
        if (SendMessageTimeout(window, 0x0084, UIntPtr.Zero, position,
            2, 100, out hit) == IntPtr.Zero) return IntPtr.Zero; // WM_NCHITTEST
        return hit.ToUInt64() == 8 ? window : IntPtr.Zero; // HTMINBUTTON
    }

    private static readonly HashSet<ushort> PressedKeys = new HashSet<ushort>();
    private static readonly HashSet<string> PressedButtons = new HashSet<string>();
    // KeyboardEvent.code names physical keys. Preserve that identity with
    // set 1 scan codes, including E0-prefixed navigation and numpad keys.
    private static readonly ushort[] LetterScans = {
        0x1E, 0x30, 0x2E, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32,
        0x31, 0x18, 0x19, 0x10, 0x13, 0x1F, 0x14, 0x16, 0x2F, 0x11, 0x2D, 0x15, 0x2C
    };
    private static readonly ushort[] NumpadScans = {
        0x52, 0x4F, 0x50, 0x51, 0x4B, 0x4C, 0x4D, 0x47, 0x48, 0x49
    };
    private static readonly Dictionary<string, ushort> NamedKeys = new Dictionary<string, ushort>(StringComparer.Ordinal) {
        { "Enter", 0x1C }, { "Escape", 0x01 }, { "Backspace", 0x0E }, { "Tab", 0x0F }, { "Space", 0x39 },
        { "Delete", 0xE053 }, { "Insert", 0xE052 }, { "Home", 0xE047 }, { "End", 0xE04F }, { "PageUp", 0xE049 }, { "PageDown", 0xE051 },
        { "ArrowLeft", 0xE04B }, { "ArrowUp", 0xE048 }, { "ArrowRight", 0xE04D }, { "ArrowDown", 0xE050 }, { "CapsLock", 0x3A },
        { "ShiftLeft", 0x2A }, { "ShiftRight", 0x36 }, { "ControlLeft", 0x1D }, { "ControlRight", 0xE01D },
        { "AltLeft", 0x38 }, { "AltRight", 0xE038 }, { "MetaLeft", 0xE05B }, { "MetaRight", 0xE05C },
        { "Minus", 0x0C }, { "Equal", 0x0D }, { "BracketLeft", 0x1A }, { "BracketRight", 0x1B }, { "Backslash", 0x2B },
        { "Semicolon", 0x27 }, { "Quote", 0x28 }, { "Comma", 0x33 }, { "Period", 0x34 }, { "Slash", 0x35 }, { "Backquote", 0x29 },
        { "NumpadAdd", 0x4E }, { "NumpadSubtract", 0x4A }, { "NumpadMultiply", 0x37 }, { "NumpadDivide", 0xE035 },
        { "NumpadDecimal", 0x53 }, { "NumpadEnter", 0xE01C }, { "F11", 0x57 }, { "F12", 0x58 }
    };

    private static int ClampAbsolute(double value) {
        if (value < 0) value = 0; else if (value > 1) value = 1;
        return (int)Math.Round(value * 65535.0);
    }

    private sealed class InputRejected : Win32Exception {
        public readonly bool RequiresElevation;
        public InputRejected(int error, bool requiresElevation) : base(error, "Windows rejected remote input") {
            RequiresElevation = requiresElevation;
        }
    }

    private static uint? IntegrityLevel(IntPtr process) {
        IntPtr token;
        if (!OpenProcessToken(process, 0x0008, out token)) return null; // TOKEN_QUERY
        try {
            const int TokenIntegrityLevel = 25;
            int length;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out length);
            if (length <= IntPtr.Size || length > 4096) return null;
            var buffer = Marshal.AllocHGlobal(length);
            try {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, length, out length)) return null;
                var sid = new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
                const string prefix = "S-1-16-";
                uint level;
                return sid.StartsWith(prefix, StringComparison.Ordinal) &&
                    UInt32.TryParse(sid.Substring(prefix.Length), out level) ? (uint?)level : null;
            } catch (ArgumentException) { return null; }
            finally { Marshal.FreeHGlobal(buffer); }
        } finally { CloseHandle(token); }
    }

    private static bool IsHigherIntegrityWindow(IntPtr window) {
        uint processId;
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window, out processId) == 0) return false;
        var process = OpenProcess(0x1000, false, processId); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) return false;
        try {
            var target = IntegrityLevel(process);
            var current = IntegrityLevel(GetCurrentProcess());
            return target.HasValue && current.HasValue && target.Value > current.Value;
        } finally { CloseHandle(process); }
    }

    private static void Inject(INPUT input, double x = 0, double y = 0) {
        if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))) == 1) return;
        var error = Marshal.GetLastWin32Error();
        // SendInput does not identify UIPI in its return value or last error.
        var target = input.type == INPUT_MOUSE && (input.U.mi.dwFlags & MOUSEEVENTF_ABSOLUTE) != 0
            ? WindowFromPoint(ScreenPoint(x, y)) : GetForegroundWindow();
        throw new InputRejected(error, IsHigherIntegrityWindow(target));
    }

    private static void SendMouse(uint flags, uint data, double x, double y) {
        var input = new INPUT {
            type = INPUT_MOUSE,
            U = new InputUnion { mi = new MOUSEINPUT {
                dx = ClampAbsolute(x), dy = ClampAbsolute(y), mouseData = data,
                dwFlags = flags, time = 0, dwExtraInfo = UIntPtr.Zero,
            } },
        };
        Inject(input, x, y);
    }

    private static ushort KeyScanCode(string code) {
        if (String.IsNullOrEmpty(code)) return 0;
        ushort named;
        if (NamedKeys.TryGetValue(code, out named)) return named;
        if (code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal) && code[3] >= 'A' && code[3] <= 'Z')
            return LetterScans[code[3] - 'A'];
        if (code.Length == 6 && code.StartsWith("Digit", StringComparison.Ordinal) && code[5] >= '0' && code[5] <= '9')
            return (ushort)(code[5] == '0' ? 0x0B : 1 + code[5] - '0');
        if (code.Length == 7 && code.StartsWith("Numpad", StringComparison.Ordinal) && code[6] >= '0' && code[6] <= '9')
            return NumpadScans[code[6] - '0'];
        if (code.StartsWith("F", StringComparison.Ordinal)) {
            int number;
            if (Int32.TryParse(code.Substring(1), out number) && number >= 1 && number <= 10) return (ushort)(0x3A + number);
        }
        return 0;
    }

    private static void SendKey(string code, bool down) {
        var key = KeyScanCode(code);
        if (key == 0 || (!down && !PressedKeys.Contains(key))) return;
        InjectKey(key, down);
        if (down) PressedKeys.Add(key); else PressedKeys.Remove(key);
    }

    private static void InjectKey(ushort scanCode, bool down) {
        // The shell shortcuts use VK_LWIN/VK_RWIN. Keep physical scan codes
        // for ordinary letters, game controls and distinct navigation keys.
        ushort virtualKey = scanCode == 0xE05B || scanCode == 0xE05C ? (ushort)(scanCode & 0xFF) : (ushort)0;
        var flags = virtualKey == 0 ? KEYEVENTF_SCANCODE : 0u;
        if ((scanCode & 0xFF00) == 0xE000) flags |= KEYEVENTF_EXTENDEDKEY;
        if (!down) flags |= KEYEVENTF_KEYUP;
        var input = new INPUT {
            type = INPUT_KEYBOARD,
            U = new InputUnion { ki = new KEYBDINPUT {
                wVk = virtualKey, wScan = virtualKey == 0 ? (ushort)(scanCode & 0xFF) : (ushort)0, dwFlags = flags,
                time = 0, dwExtraInfo = UIntPtr.Zero,
            } },
        };
        Inject(input);
    }

    private static bool Suppressed;
    private static void Handle(Message message) {
        Suppressed = false;
        if (message == null || String.IsNullOrEmpty(message.type)) return;
        var isMouse = message.type == "pointer" || message.type == "button" || message.type == "wheel";
        if (isMouse && LocalMouseActive()) {
            Suppressed = true;
            // 本机用户正在操作鼠标：立即释放远控按下的鼠标键并丢弃本次远控输入。
            PendingMinimize = IntPtr.Zero;
            if (PressedButtons.Count > 0) ReleaseMouseButtons();
            return;
        }
        if (message.type == "pointer") {
            SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0, message.x, message.y);
        } else if (message.type == "button") {
            if (message.button == "left") {
                if (message.down && !PressedButtons.Contains("left")) {
                    var target = CoveMinimizeButton(message.x, message.y);
                    if (target != IntPtr.Zero) {
                        // Do not enter Cove's native caption tracking loop: the
                        // matching remote up event also needs its main thread.
                        PendingMinimize = target;
                        return;
                    }
                } else if (!message.down && PendingMinimize != IntPtr.Zero) {
                    var target = PendingMinimize;
                    PendingMinimize = IntPtr.Zero;
                    // Preserve click cancellation when released outside the button.
                    if (CoveMinimizeButton(message.x, message.y) == target)
                        ShowWindowAsync(target, 6); // SW_MINIMIZE
                    return;
                }
            }
            SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0, message.x, message.y);
            uint flag = 0;
            if (message.button == "left") flag = message.down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            if (message.button == "right") flag = message.down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            if (message.button == "middle") flag = message.down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            if (flag != 0) {
                if (message.down) {
                    SendMouse(flag, 0, message.x, message.y);
                    PressedButtons.Add(message.button);
                } else if (PressedButtons.Contains(message.button)) {
                    SendMouse(flag, 0, message.x, message.y);
                    PressedButtons.Remove(message.button);
                }
            }
        } else if (message.type == "wheel") {
            SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0, message.x, message.y);
            if (Math.Abs(message.deltaY) >= 1) SendMouse(MOUSEEVENTF_WHEEL, unchecked((uint)(int)-message.deltaY), message.x, message.y);
            if (Math.Abs(message.deltaX) >= 1) SendMouse(MOUSEEVENTF_HWHEEL, unchecked((uint)(int)message.deltaX), message.x, message.y);
        } else if (message.type == "key") {
            SendKey(message.code, message.down);
        }
    }

    private static void ReleaseMouseButtons() {
        Exception failure = null;
        foreach (var button in new List<string>(PressedButtons)) {
            uint flag = button == "left" ? MOUSEEVENTF_LEFTUP : button == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP;
            try { SendMouse(flag, 0, 0, 0); PressedButtons.Remove(button); }
            catch (Exception error) { if (failure == null) failure = error; }
        }
        if (failure != null) throw failure;
    }

    private static void ReleaseAll() {
        PendingMinimize = IntPtr.Zero;
        Exception failure = null;
        foreach (var key in new List<ushort>(PressedKeys)) {
            try { InjectKey(key, false); PressedKeys.Remove(key); }
            catch (Exception error) { if (failure == null) failure = error; }
        }
        try { ReleaseMouseButtons(); }
        catch (Exception error) { if (failure == null) failure = error; }
        if (failure != null) throw failure;
    }

    private static void ReportDesktopPause(bool paused) {
        if (paused) PendingMinimize = IntPtr.Zero;
        Console.WriteLine(paused ? "{\"desktopPaused\":true}" : "{\"desktopPaused\":false}");
        Console.Out.Flush();
    }

    private static void ConsumeCommands(JavaScriptSerializer serializer, bool diagnostic) {
        var lines = new BlockingCollection<string>(4);
        var reader = new Thread(() => {
            try {
                string line;
                while ((line = Console.ReadLine()) != null) lines.Add(line);
            } catch (System.IO.IOException) { }
            finally { lines.CompleteAdding(); }
        }) { IsBackground = true };
        reader.Start();
        var desktopClock = Stopwatch.StartNew();
        long nextCheck = 0;
        bool paused = false;
        while (!lines.IsCompleted) {
            string line;
            var wait = (int)Math.Max(0, nextCheck - desktopClock.ElapsedMilliseconds);
            var received = lines.TryTake(out line, wait);
            var message = received ? serializer.Deserialize<Message>(line) : null;
            if (received && (message == null || message.type == "stop" || message.seq <= 0)) break;
            bool suppress = paused;
            if (desktopClock.ElapsedMilliseconds >= nextCheck) {
                nextCheck = desktopClock.ElapsedMilliseconds + DesktopPollMs;
                var active = InputDesktopIsActive();
                if (!active && !paused) {
                    paused = true;
                    ReportDesktopPause(true);
                } else if (active && paused) {
                    // Restore no pending clicks or presses. Release only keys
                    // injected before the switch, once our desktop is available.
                    try {
                        ReleaseAll();
                        paused = false;
                        ReportDesktopPause(false);
                    } catch (InputRejected) {
                        if (InputDesktopIsActive()) throw;
                    }
                }
            }
            if (!received) continue;
            var before = diagnostic ? Stopwatch.GetTimestamp() : 0;
            Suppressed = suppress || paused;
            if (!Suppressed) {
                try { Handle(message); }
                catch (InputRejected) {
                    // The desktop may switch between the poll and SendInput.
                    if (InputDesktopIsActive()) throw;
                    paused = Suppressed = true;
                    ReportDesktopPause(true);
                }
            }
            // Acknowledge a dropped command too, so the local pipe can drain.
            if (diagnostic) {
                POINT cursor; GetPhysicalCursorPos(out cursor);
                Console.WriteLine(serializer.Serialize(new { seq = message.seq, suppressed = Suppressed,
                    handleMs = (Stopwatch.GetTimestamp() - before) * 1000.0 / Stopwatch.Frequency,
                    cursorX = cursor.x, cursorY = cursor.y }));
            } else Console.WriteLine("{\"seq\":" + message.seq + "}");
            Console.Out.Flush();
        }
    }

    public static void Main(string[] args) {
        // Absolute SendInput addresses physical primary-screen pixels. Keep
        // caption hit-testing and diagnostic cursor coordinates in that space.
        SetProcessDPIAware();
        if (args.Length > 0) UInt32.TryParse(args[0], out CoveProcessId);
        var diagnostic = Array.IndexOf(args, "--diagnostic") >= 0;
        OwnDesktop = DesktopName(GetThreadDesktop(GetCurrentThreadId()));
        StartMouseActivityHook();
        var serializer = new JavaScriptSerializer { MaxJsonLength = 8192 };
        try {
            // Pay serializer/dispatcher JIT cost before declaring readiness.
            // The unknown type is a no-op: no pointer, button or key injection.
            Handle(serializer.Deserialize<Message>("{\"type\":\"noop\",\"seq\":1}"));
            Console.WriteLine("{\"ready\":true}");
            Console.Out.Flush();
            ConsumeCommands(serializer, diagnostic);
        } catch (InputRejected error) {
            Console.WriteLine(error.RequiresElevation
                ? "{\"error\":true,\"reason\":\"higher_integrity_window\"}" : "{\"error\":true}");
            Console.Out.Flush();
        } catch {
            Console.WriteLine("{\"error\":true}");
            Console.Out.Flush();
        } finally {
            try { if (InputDesktopIsActive()) ReleaseAll(); }
            catch {
                Console.WriteLine("{\"error\":true}");
                Console.Out.Flush();
            }
        }
    }
}
