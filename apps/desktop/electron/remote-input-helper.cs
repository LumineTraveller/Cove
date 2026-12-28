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

// Windows has no single "the foreground game is using relative input" flag.
// Require consecutive observations from the same window. A hidden pointer on
// its own (typing, video playback, touch) must not lock the viewer's mouse.
internal sealed class RemoteMouseMode {
    internal const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_MOVE_NOCOALESCE = 0x2000;
    private IntPtr owner;
    private bool candidate;
    private bool stationaryHide;
    private bool pinned;
    private int lastX, lastY;
    public bool Relative { get; private set; }

    // A game can clip to a single point (including a zero-area Windows RECT).
    // These games can ignore MOVE_NOCOALESCE even when SendInput succeeds.
    // Keep the uncoalesced path for games that confine to a whole window.
    public uint RelativeMoveFlags {
        get { return Relative && pinned ? MOUSEEVENTF_MOVE : MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE; }
    }

    public static bool IsPointClip(int left, int top, int right, int bottom) {
        long width = (long)right - left, height = (long)bottom - top;
        return width >= 0 && width <= 1 && height >= 0 && height <= 1;
    }

    public void NoteAbsoluteMove(double x, double y) {
        // A game may recenter the pointer before our next observation.
        if (Math.Abs(x - .5) > .01 || Math.Abs(y - .5) > .01) stationaryHide = false;
    }

    public bool Observe(IntPtr window, bool hidden, bool confined, bool centered, bool fullscreen, int x, int y,
        bool pointClip = false) {
        bool sameWindow = owner == window;
        owner = window;
        if (!hidden) stationaryHide = true;
        else if (!sameWindow || Math.Abs(lastX - x) > 4 || Math.Abs(lastY - y) > 4)
            stationaryHide = false;
        lastX = x;
        lastY = y;
        bool eligible = window != IntPtr.Zero && hidden;
        // In borderless fullscreen the clip rectangle may equal the entire
        // virtual desktop. A centered pointer is needed to enter, but raw
        // motion can then take the hidden pointer away from the center.
        // Merely timing out at the center of a fullscreen movie isn't evidence.
        bool next = eligible && (confined || (fullscreen && ((centered && !stationaryHide) || (sameWindow && Relative))));
        // Retain the clip kind through a momentary fullscreen unclip, never
        // across a menu, a different foreground window or a desktop switch.
        pinned = next && (confined ? pointClip : sameWindow && pinned);
        Relative = next && candidate && sameWindow;
        candidate = next;
        return Relative;
    }
}

internal static class RemoteInputHelper
{
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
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
    private const int HeldTimeoutMs = 800;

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
    private sealed class Finger {
        public int id { get; set; }
        public double x { get; set; }
        public double y { get; set; }
    }
    private sealed class Message {
        public string phase { get; set; }
        public Finger[] contacts { get; set; }
        public long seq { get; set; }
        public string type { get; set; }
        public double x { get; set; }
        public double y { get; set; }
        public string button { get; set; }
        public int relative { get; set; }
        public int repeatPress { get; set; }
        public string[] keys { get; set; }
        public int buttons { get; set; }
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
    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO { public int size; public uint flags; public IntPtr cursor; public POINT point; }
    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO {
        public int size; public uint flags;
        public IntPtr active, focus, capture, menuOwner, moveSize, caret;
        public RECT caretRect;
    }
    [DllImport("user32.dll")]
    private static extern bool GetCursorInfo(ref CURSORINFO info);
    [DllImport("user32.dll")]
    private static extern bool GetClipCursor(out RECT clip);
    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr window, out RECT bounds);
    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr window, ref POINT point);
    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
    [DllImport("user32.dll")]
    private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);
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
    private static readonly RemoteMouseMode CursorMode = new RemoteMouseMode();
    private static bool MonitorMouseMode;

    private static void ObserveMouseMode(IntPtr window, bool hidden = false,
        bool confined = false, bool centered = false, bool fullscreen = false, int x = 0, int y = 0,
        bool pointClip = false) {
        bool wasRelative = CursorMode.Relative;
        if (CursorMode.Observe(window, hidden, confined, centered, fullscreen, x, y, pointClip) == wasRelative) return;
        PendingMinimize = IntPtr.Zero;
        Console.WriteLine(CursorMode.Relative ? "{\"relativeMouse\":true}" : "{\"relativeMouse\":false}");
        Console.Out.Flush();
    }

    private static void CheckMouseMode() {
        var info = new CURSORINFO { size = Marshal.SizeOf(typeof(CURSORINFO)) };
        // CURSOR_SUPPRESSED means pen/touch input, not a game hiding its cursor.
        if (!GetCursorInfo(ref info) || (info.flags & 2) != 0) {
            ObserveMouseMode(IntPtr.Zero);
            return;
        }
        var window = GetForegroundWindow();
        if ((info.flags & 1) != 0 && info.cursor != IntPtr.Zero) {
            ObserveMouseMode(window, x: info.point.x, y: info.point.y);
            return;
        }
        uint pid;
        uint thread = GetWindowThreadProcessId(window, out pid);
        var ui = new GUITHREADINFO { size = Marshal.SizeOf(typeof(GUITHREADINFO)) };
        RECT clip, area;
        var origin = new POINT();
        if (window == IntPtr.Zero || thread == 0 || pid == CoveProcessId || window == GetShellWindow() ||
            IsIconic(window) || !GetGUIThreadInfo(thread, ref ui) ||
            (ui.flags & 0x1E) != 0 || ui.caret != IntPtr.Zero ||
            !GetClientRect(window, out area) || !ClientToScreen(window, ref origin) ||
            area.right < 64 || area.bottom < 64 || !GetClipCursor(out clip)) {
            ObserveMouseMode(IntPtr.Zero);
            return;
        }
        int right = origin.x + area.right, bottom = origin.y + area.bottom;
        var p = info.point;
        bool inside = p.x >= origin.x && p.y >= origin.y && p.x < right && p.y < bottom;
        bool limited = clip.left > GetSystemMetrics(76) || clip.top > GetSystemMetrics(77) ||
            clip.right < GetSystemMetrics(76) + GetSystemMetrics(78) ||
            clip.bottom < GetSystemMetrics(77) + GetSystemMetrics(79);
        bool confined = limited && clip.left >= origin.x - 2 && clip.top >= origin.y - 2 &&
            clip.right <= right + 2 && clip.bottom <= bottom + 2;
        bool centered = Math.Abs(p.x - (origin.x + area.right / 2)) <= 4 &&
            Math.Abs(p.y - (origin.y + area.bottom / 2)) <= 4;
        // Cove shares the primary display. A game on a different monitor
        // must never grab the mouse over the shared desktop.
        bool fullscreen = origin.x <= 2 && origin.y <= 2 &&
            right >= GetSystemMetrics(0) - 2 && bottom >= GetSystemMetrics(1) - 2;
        bool primary = p.x >= 0 && p.y >= 0 && p.x < GetSystemMetrics(0) && p.y < GetSystemMetrics(1);
        ObserveMouseMode(window, inside && primary, confined, centered, fullscreen, p.x, p.y,
            RemoteMouseMode.IsPointClip(clip.left, clip.top, clip.right, clip.bottom));
    }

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
                dx = (flags & MOUSEEVENTF_ABSOLUTE) != 0 ? ClampAbsolute(x) : 0,
                dy = (flags & MOUSEEVENTF_ABSOLUTE) != 0 ? ClampAbsolute(y) : 0, mouseData = data,
                dwFlags = flags, time = 0, dwExtraInfo = UIntPtr.Zero,
            } },
        };
        Inject(input, x, y);
    }

    private static void MoveMouse(Message message) {
        if (MonitorMouseMode && CursorMode.Relative != (message.relative == 1)) return;
        if (message.relative != 1) {
            if (MonitorMouseMode) CursorMode.NoteAbsoluteMove(message.x, message.y);
            SendMouse(RemoteMouseMode.MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0, message.x, message.y);
            return;
        }
        // A locked game's cursor can stay in the centre forever. Feed signed
        // movement directly; moving to an absolute location here breaks raw look.
        if (message.x == 0 && message.y == 0) return;
        if (Math.Abs(message.x) > 32767 || Math.Abs(message.y) > 32767) return;
        Inject(new INPUT {
            type = INPUT_MOUSE,
            U = new InputUnion { mi = new MOUSEINPUT {
                dx = (int)message.x, dy = (int)message.y,
                dwFlags = CursorMode.RelativeMoveFlags,
            } },
        });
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

    // All fingers in a single InjectTouchInput call form one Windows frame.
    // Reuse a finger's Android pointer id across index reordering, starting at 1.
    [StructLayout(LayoutKind.Sequential)]
    private struct POINTER_INFO {
        public uint pointerType, pointerId, frameId, pointerFlags;
        public IntPtr sourceDevice, hwndTarget;
        public POINT ptPixelLocation, ptHimetricLocation, ptPixelLocationRaw, ptHimetricLocationRaw;
        public uint dwTime, historyCount;
        public int inputData;
        public uint dwKeyStates;
        public ulong performanceCount;
        public uint buttonChangeType;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct POINTER_TOUCH_INFO {
        public POINTER_INFO pointerInfo;
        public uint touchFlags, touchMask;
        public RECT rcContact, rcContactRaw;
        public uint orientation, pressure;
    }
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool InitializeTouchInjection(uint count, uint mode);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool InjectTouchInput(uint count, [In] POINTER_TOUCH_INFO[] contacts);

    private const uint InContact = 0x0002 | 0x0004; // INRANGE | INCONTACT
    private const uint TouchDown = InContact | 0x10000;
    private const uint TouchUpdate = InContact | 0x20000;
    private const uint TouchUp = 0x40000;
    private const uint TouchCancel = TouchUp | 0x8000;
    private const int TouchTimeoutMs = 700;
    private static readonly Stopwatch TouchClock = Stopwatch.StartNew();
    private static long LastTouch, LastFrame;
    private static int TouchWidth, TouchHeight;
    private static bool TouchReady;
    private static Dictionary<int, POINT> Fingers = new Dictionary<int, POINT>();

    private static POINTER_TOUCH_INFO Contact(int id, POINT point, uint flags) {
        return new POINTER_TOUCH_INFO {
            pointerInfo = new POINTER_INFO {
                pointerType = 2, pointerId = (uint)(id + 1), pointerFlags = flags, ptPixelLocation = point,
            },
            touchMask = 1, // TOUCH_MASK_CONTACTAREA
            rcContact = new RECT {
                left = Math.Max(0, point.x - 2), top = Math.Max(0, point.y - 2),
                right = Math.Min(TouchWidth, point.x + 3), bottom = Math.Min(TouchHeight, point.y + 3),
            },
        };
    }

    private static void TouchFrame(Dictionary<int, POINT> next, bool cancel) {
        if (!TouchReady) {
            if (!InitializeTouchInjection(10, 1)) throw new InputRejected(Marshal.GetLastWin32Error(), false);
            TouchReady = true;
        }
        var frame = new List<POINTER_TOUCH_INFO>(10);
        foreach (var finger in Fingers) {
            POINT point;
            // UP must use the exact pixel in the preceding injected frame.
            if (next.TryGetValue(finger.Key, out point))
                frame.Add(Contact(finger.Key, point, TouchUpdate));
            else frame.Add(Contact(finger.Key, finger.Value, cancel ? TouchCancel : TouchUp));
        }
        foreach (var finger in next) {
            if (!Fingers.ContainsKey(finger.Key)) frame.Add(Contact(finger.Key, finger.Value, TouchDown));
        }
        if (frame.Count == 0 || frame.Count > 10) return;
        var contacts = frame.ToArray();
        for (int attempt = 0; ; attempt++) {
            if (InjectTouchInput((uint)contacts.Length, contacts)) break;
            int error = Marshal.GetLastWin32Error();
            // Windows timestamps successive frames in 0.1 ms buckets.
            if (error == 21 && attempt < 2) { Thread.Sleep(1); continue; } // ERROR_NOT_READY
            if (error == 87) Fingers.Clear(); // Windows cancelled the whole sequence.
            if (cancel && error == 87) return;
            throw new InputRejected(error, IsHigherIntegrityWindow(WindowFromPoint(contacts[0].pointerInfo.ptPixelLocation)));
        }
        LastFrame = TouchClock.ElapsedMilliseconds;
        Fingers = next;
    }

    private static void CancelTouches() {
        if (Fingers.Count != 0) TouchFrame(new Dictionary<int, POINT>(), true);
    }

    private static void MaintainTouches() {
        if (Fingers.Count == 0) return;
        // Windows cancels all contacts on display change; never start a new
        // gesture from the middle of a drag on the resized screen.
        if (TouchWidth != GetSystemMetrics(0) || TouchHeight != GetSystemMetrics(1)) {
            Fingers.Clear();
            return;
        }
        long now = TouchClock.ElapsedMilliseconds;
        if (LocalMouseActive() || now - LastTouch >= TouchTimeoutMs) CancelTouches();
        else if (now - LastFrame >= 40) TouchFrame(Fingers, false);
    }

    private static void Touch(Message message) {
        if (message.phase == "cancel" || LocalMouseActive()) {
            CancelTouches();
            return;
        }
        if (message.contacts == null || message.contacts.Length > 10) return;
        if (Fingers.Count == 0) {
            if (message.phase != "start" || message.contacts.Length != 1) return;
            TouchWidth = GetSystemMetrics(0);
            TouchHeight = GetSystemMetrics(1);
        }
        var next = new Dictionary<int, POINT>();
        int added = 0;
        foreach (var c in message.contacts) {
            if (c == null || c.id < 0 || c.id > 31 || next.ContainsKey(c.id) ||
                !(c.x >= 0 && c.x <= 1 && c.y >= 0 && c.y <= 1)) return;
            if (!Fingers.ContainsKey(c.id)) added++;
            next.Add(c.id, ScreenPoint(c.x, c.y));
        }
        int removed = Fingers.Count + added - next.Count;
        if (!(message.phase == "start" && added == 1 && removed == 0) &&
            !(message.phase == "move" && added == 0 && removed == 0) &&
            !(message.phase == "end" && added == 0 && removed > 0)) return;
        TouchFrame(next, false);
        LastTouch = LastFrame;
    }

    private static bool Suppressed;
    private static void Handle(Message message) {
        Suppressed = false;
        if (message == null || String.IsNullOrEmpty(message.type)) return;
        if (message.type == "touch") {
            Touch(message);
            return;
        }
        if (message.type == "held") {
            var keep = new HashSet<ushort>();
            if (message.keys != null)
                foreach (var code in message.keys) keep.Add(KeyScanCode(code));
            ReleaseMissing(keep, message.buttons);
            return;
        }
        var isMouse = message.type == "pointer" || message.type == "button" || message.type == "wheel";
        if (isMouse && LocalMouseActive()) {
            Suppressed = true;
            // 本机用户正在操作鼠标：立即释放远控按下的鼠标键并丢弃本次远控输入。
            PendingMinimize = IntPtr.Zero;
            if (PressedButtons.Count > 0) ReleaseMouseButtons();
            return;
        }
        // In-flight positions belong to the old mode until the viewer has
        // received our mode change. Always let an already held button lift.
        if (isMouse && MonitorMouseMode && CursorMode.Relative != (message.relative == 1) &&
            (message.type != "button" || message.down)) return;
        if (message.type == "pointer") {
            MoveMouse(message);
        } else if (message.type == "button") {
            if (message.relative == 1 || CursorMode.Relative) PendingMinimize = IntPtr.Zero;
            else if (message.button == "left") {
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
            MoveMouse(message);
            uint flag = 0;
            if (message.button == "left") flag = message.down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            if (message.button == "right") flag = message.down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            if (message.button == "middle") flag = message.down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            if (flag != 0) {
                if (message.down && !PressedButtons.Contains(message.button)) {
                    SendMouse(flag, 0, message.x, message.y);
                    PressedButtons.Add(message.button);
                } else if (!message.down && PressedButtons.Contains(message.button)) {
                    SendMouse(flag, 0, message.x, message.y);
                    PressedButtons.Remove(message.button);
                }
            }
        } else if (message.type == "wheel") {
            MoveMouse(message);
            if (Math.Abs(message.deltaY) >= 1) SendMouse(MOUSEEVENTF_WHEEL, unchecked((uint)(int)-message.deltaY), message.x, message.y);
            if (Math.Abs(message.deltaX) >= 1) SendMouse(MOUSEEVENTF_HWHEEL, unchecked((uint)(int)message.deltaX), message.x, message.y);
        } else if (message.type == "key") {
            if (message.repeatPress == 1 && !PressedKeys.Contains(KeyScanCode(message.code))) return;
            SendKey(message.code, message.down);
        }
    }

    private static void ReleaseMouseButtons(int keep = 0) {
        Exception failure = null;
        foreach (var button in new List<string>(PressedButtons)) {
            if ((keep & (button == "left" ? 1 : button == "right" ? 2 : 4)) != 0) continue;
            uint flag = button == "left" ? MOUSEEVENTF_LEFTUP : button == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP;
            try { SendMouse(flag, 0, 0, 0); PressedButtons.Remove(button); }
            catch (Exception error) { if (failure == null) failure = error; }
        }
        if (failure != null) throw failure;
    }

    private static bool HasHeldInput() {
        return PressedKeys.Count != 0 || PressedButtons.Count != 0 || PendingMinimize != IntPtr.Zero;
    }

    // A state report may only release presses owned by this helper.
    private static void ReleaseMissing(HashSet<ushort> keep, int buttons) {
        if ((buttons & 1) == 0) PendingMinimize = IntPtr.Zero;
        Exception failure = null;
        foreach (var key in new List<ushort>(PressedKeys)) {
            if (keep != null && keep.Contains(key)) continue;
            try { InjectKey(key, false); PressedKeys.Remove(key); }
            catch (Exception error) { if (failure == null) failure = error; }
        }
        try { ReleaseMouseButtons(buttons); }
        catch (Exception error) { if (failure == null) failure = error; }
        if (failure != null) throw failure;
    }

    private static void ReleaseAll() {
        try { CancelTouches(); }
        finally { ReleaseMissing(null, 0); }
    }

    private static void ReportDesktopPause(bool paused) {
        if (paused) {
            PendingMinimize = IntPtr.Zero;
            if (MonitorMouseMode) ObserveMouseMode(IntPtr.Zero);
        }
        Console.WriteLine(paused ? "{\"desktopPaused\":true}" : "{\"desktopPaused\":false}");
        Console.Out.Flush();
    }

    private static void ConsumeCommands(JavaScriptSerializer serializer, bool diagnostic, bool syncHeld) {
        MonitorMouseMode = syncHeld;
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
        long lastHeld = 0;
        bool paused = false;
        while (!lines.IsCompleted) {
            string line;
            var wait = (int)Math.Max(0, nextCheck - desktopClock.ElapsedMilliseconds);
            var received = lines.TryTake(out line, wait);
            var message = received ? serializer.Deserialize<Message>(line) : null;
            if (received && (message == null || message.type == "stop" || message.seq <= 0)) break;
            bool suppress = paused;
            if (desktopClock.ElapsedMilliseconds >= nextCheck) {
                nextCheck = desktopClock.ElapsedMilliseconds + (syncHeld ? 40 : DesktopPollMs);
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
                if (MonitorMouseMode && active && !paused) CheckMouseMode();
            }
            if (!paused) {
                try {
                    if (Fingers.Count != 0) MaintainTouches();
                    if (syncHeld && HasHeldInput() && desktopClock.ElapsedMilliseconds - lastHeld >= HeldTimeoutMs)
                        ReleaseMissing(null, 0);
                }
                catch (InputRejected) {
                    if (InputDesktopIsActive()) throw;
                    paused = true;
                    ReportDesktopPause(true);
                }
            }
            if (!received) continue;
            var before = diagnostic ? Stopwatch.GetTimestamp() : 0;
            Suppressed = suppress || paused;
            if (!Suppressed) {
                try {
                    // Only a fresh snapshot renews a held chord. Mouse traffic
                    // and late typematic messages must not keep an old key down.
                    if (syncHeld && (!HasHeldInput() || message.type == "held"))
                        lastHeld = desktopClock.ElapsedMilliseconds;
                    Handle(message);
                }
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

    // A separate, local-only startup mode. Never accept an executable, verb or
    // command line from a room, the renderer or the input stream.
    private static string CoveAccess() {
        var level = IntegrityLevel(GetCurrentProcess());
        if (!level.HasValue) return "unavailable";
        using (var identity = WindowsIdentity.GetCurrent()) {
            bool admin = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
            return admin && level.Value >= 0x3000 ? "administrator" : "standard";
        }
    }

    private static string LocalCoveAction(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "--cove-admin-status") return CoveAccess();
            int ownerId;
            if (args.Length != 2 || args[0] != "--cove-admin-reopen" ||
                !Int32.TryParse(args[1], out ownerId) || ownerId <= 0 || CoveAccess() != "standard")
                return "unavailable";
            var resources = new System.IO.DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory);
            if (resources.Parent == null || !String.Equals(resources.Name, "resources", StringComparison.OrdinalIgnoreCase) ||
                !System.IO.File.Exists(System.IO.Path.Combine(resources.FullName, "app.asar"))) return "unavailable";
            string directory = resources.Parent.FullName;
            string executable = System.IO.Path.Combine(directory, "Cove.exe");
            if (!System.IO.File.Exists(executable) ||
                (System.IO.File.GetAttributes(executable) & System.IO.FileAttributes.ReparsePoint) != 0)
                return "unavailable";
            using (var owner = Process.GetProcessById(ownerId)) {
                if (!String.Equals(owner.MainModule.FileName, executable, StringComparison.OrdinalIgnoreCase) ||
                    owner.SessionId != Process.GetCurrentProcess().SessionId || owner.HasExited) return "unavailable";
                var start = new ProcessStartInfo {
                    FileName = executable,
                    WorkingDirectory = directory,
                    UseShellExecute = true,
                    Verb = "runas",
                    Arguments = "--cove-wait-for-process=" + ownerId.ToString(System.Globalization.CultureInfo.InvariantCulture),
                };
                using (var child = Process.Start(start)) {
                    if (child == null || child.WaitForExit(600)) return "failed";
                    return "started";
                }
            }
        } catch (Win32Exception error) {
            return error.NativeErrorCode == 1223 ? "cancelled" : "failed";
        } catch (Exception) {
            return "failed";
        }
    }

    public static void Main(string[] args) {
        if (args.Length > 0 && args[0].StartsWith("--cove-admin-", StringComparison.Ordinal)) {
            Console.WriteLine(LocalCoveAction(args));
            return;
        }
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
            ConsumeCommands(serializer, diagnostic, Array.IndexOf(args, "--sync-held") >= 0);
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
