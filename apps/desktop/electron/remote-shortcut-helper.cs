using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

[Flags]
internal enum ShortcutModifiers { None = 0, Alt = 1, Shift = 2, Control = 4, Win = 8 }

internal enum SystemShortcut {
    None, AltTab, AltShiftTab, AltTabReleased, AltEscape, AltF4,
    WinDesktop, WinExplorer, WinTaskView, WinMinimize, TaskManager,
    WinLeftDown, WinLeftUp, WinRightDown, WinRightUp
}

/// Only the listed shortcuts and the desktop viewer's own Win presses are
/// captured. An already-held Win key still belongs to the local shell.
internal sealed class RemoteShortcutFilter {
    private readonly Dictionary<uint, SystemShortcut> held = new Dictionary<uint, SystemShortcut>();
    private static readonly uint[] ModifierKeys = { 0xA4, 0xA5, 0xA0, 0xA1, 0xA2, 0xA3, 0x5B, 0x5C };
    private int heldModifiers;
    private bool altTabActive;
    private readonly bool forwardWindows;
    private int capturedWindows;

    public RemoteShortcutFilter(bool forwardWindows = false) {
        this.forwardWindows = forwardWindows;
    }

    private static bool IsActionKey(uint key) {
        return key == 0x09 || key == 0x1B || key == 0x73 || key == 0x44 || key == 0x45 || key == 0x4D;
    }

    public void SeedModifiers(Func<uint, bool> isDown) {
        for (int i = 0; i < ModifierKeys.Length; ++i) {
            if (isDown(ModifierKeys[i])) heldModifiers |= 1 << i;
        }
    }

    private ShortcutModifiers Modifiers() {
        var modifiers = ShortcutModifiers.None;
        if ((heldModifiers & 0x03) != 0) modifiers |= ShortcutModifiers.Alt;
        if ((heldModifiers & 0x0C) != 0) modifiers |= ShortcutModifiers.Shift;
        if ((heldModifiers & 0x30) != 0) modifiers |= ShortcutModifiers.Control;
        if ((heldModifiers & 0xC0) != 0) modifiers |= ShortcutModifiers.Win;
        return modifiers;
    }

    private static SystemShortcut Match(uint key, ShortcutModifiers modifiers) {
        if (modifiers == ShortcutModifiers.Alt) {
            if (key == 0x09) return SystemShortcut.AltTab;
            if (key == 0x1B) return SystemShortcut.AltEscape;
            if (key == 0x73) return SystemShortcut.AltF4;
        }
        if (modifiers == (ShortcutModifiers.Alt | ShortcutModifiers.Shift) && key == 0x09)
            return SystemShortcut.AltShiftTab;
        if (modifiers == (ShortcutModifiers.Control | ShortcutModifiers.Shift) && key == 0x1B)
            return SystemShortcut.TaskManager;
        if (modifiers == ShortcutModifiers.Win) {
            if (key == 0x44) return SystemShortcut.WinDesktop;
            if (key == 0x45) return SystemShortcut.WinExplorer;
            if (key == 0x09) return SystemShortcut.WinTaskView;
            if (key == 0x4D) return SystemShortcut.WinMinimize;
        }
        return SystemShortcut.None;
    }

    public bool Consume(uint key, bool up, bool foreground, Func<SystemShortcut, bool> send, out bool markWindows) {
        markWindows = false;
        int modifierIndex = Array.IndexOf(ModifierKeys, key);
        if (modifierIndex >= 0) {
            int bit = 1 << modifierIndex;
            bool wasHeld = (heldModifiers & bit) != 0;
            if (up) heldModifiers &= ~bit;
            else heldModifiers |= bit;
            if (forwardWindows && modifierIndex >= 6) {
                bool left = modifierIndex == 6;
                bool owned = (capturedWindows & bit) != 0;
                if (up) {
                    capturedWindows &= ~bit;
                    if (!owned || !foreground) return false;
                    send(left ? SystemShortcut.WinLeftUp : SystemShortcut.WinRightUp);
                    return true;
                }
                if (!foreground) return false;
                if (owned) return true;
                if (wasHeld || !send(left ? SystemShortcut.WinLeftDown : SystemShortcut.WinRightDown))
                    return false;
                capturedWindows |= bit;
                return true;
            }
            if (altTabActive && up && modifierIndex < 2 && (heldModifiers & 0x03) == 0) {
                altTabActive = false;
                if (foreground) send(SystemShortcut.AltTabReleased);
            }
            return false;
        }
        if (!IsActionKey(key)) return false;
        if (up) {
            var captured = held.Remove(key);
            return foreground && captured;
        }
        if (!foreground) return false;
        var modifiers = Modifiers();
        if (forwardWindows && (modifiers & ShortcutModifiers.Win) != 0 && capturedWindows == 0)
            return false;
        var shortcut = Match(key, modifiers);
        SystemShortcut initial;
        if (held.TryGetValue(key, out initial)) {
            if (initial == shortcut && (shortcut == SystemShortcut.AltTab || shortcut == SystemShortcut.AltShiftTab))
                send(shortcut);
            return true;
        }
        if (shortcut == SystemShortcut.None || !send(shortcut)) return false;
        held.Add(key, shortcut);
        if (shortcut == SystemShortcut.AltTab || shortcut == SystemShortcut.AltShiftTab) altTabActive = true;
        markWindows = !forwardWindows && modifiers == ShortcutModifiers.Win;
        return true;
    }
}

internal static class RemoteShortcutHelper {
    private const int WH_KEYBOARD_LL = 13;
    private const uint WM_QUIT = 0x0012;
    private const uint LLKHF_INJECTED = 0x10;

    [StructLayout(LayoutKind.Sequential)]
    private struct HookKey {
        public uint key, scan, flags, time;
        public UIntPtr extra;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Message {
        public IntPtr hwnd;
        public uint message;
        public UIntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int x, y;
        public uint privateData;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint type; public InputData data; }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData {
        [FieldOffset(0)] public KeyboardInput keyboard;
        [FieldOffset(0)] public MouseInput mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput {
        public ushort key, scan;
        public uint flags, time;
        public UIntPtr extra;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput {
        public int x, y;
        public uint data, flags, time;
        public UIntPtr extra;
    }

    private delegate IntPtr HookCallback(int code, UIntPtr message, IntPtr data);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int type, HookCallback callback, IntPtr module, uint threadId);
    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hook, int code, UIntPtr message, IntPtr data);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    private static extern bool PeekMessage(out Message message, IntPtr window, uint minimum, uint maximum, uint remove);
    [DllImport("user32.dll")]
    private static extern int GetMessage(out Message message, IntPtr window, uint minimum, uint maximum);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostThreadMessage(uint thread, uint message, UIntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, Input[] values, int size);

    private static uint NormalizeModifier(HookKey key) {
        if (key.key == 0x10) return key.scan == 0x36 ? 0xA1u : 0xA0u;
        if (key.key == 0x11) return (key.flags & 1) != 0 ? 0xA3u : 0xA2u;
        if (key.key == 0x12) return (key.flags & 1) != 0 ? 0xA5u : 0xA4u;
        return key.key;
    }

    private static void MarkWindowsKeyAsUsed() {
        // Like PowerToys' centralized hotkey handler, mark the Windows key as
        // part of a chord without consuming it or leaving its local state down.
        var marker = new Input {
            type = 1,
            data = new InputData { keyboard = new KeyboardInput { key = 0xFF, flags = 2 } },
        };
        SendInput(1, new[] { marker }, Marshal.SizeOf(typeof(Input)));
    }

    public static int Main(string[] args) {
        uint owner, actualOwner;
        long handle;
        bool desktop = args.Length == 3 && args[2] == "--desktop";
        if ((!desktop && args.Length != 2) || !UInt32.TryParse(args[0], out owner) ||
            !Int64.TryParse(args[1], out handle) || handle <= 0) return 2;
        var window = new IntPtr(handle);
        if (GetWindowThreadProcessId(window, out actualOwner) == 0 || owner != actualOwner) return 2;

        var filter = new RemoteShortcutFilter(desktop);
        var delivery = new BlockingCollection<SystemShortcut>(32);
        Message pending;
        PeekMessage(out pending, IntPtr.Zero, 0, 0, 0);
        uint thread = GetCurrentThreadId();
        Func<SystemShortcut, bool> send = shortcut => {
            if (delivery.TryAdd(shortcut)) return true;
            // The client releases outstanding modifiers if the helper exits.
            if (shortcut == SystemShortcut.AltTabReleased ||
                shortcut == SystemShortcut.WinLeftUp || shortcut == SystemShortcut.WinRightUp)
                PostThreadMessage(thread, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
            return false;
        };
        HookCallback callback = (code, message, data) => {
            if (code == 0) {
                var action = message.ToUInt32();
                var key = (HookKey)Marshal.PtrToStructure(data, typeof(HookKey));
                if ((key.flags & LLKHF_INJECTED) == 0) {
                    bool up = action == 0x0101 || action == 0x0105;
                    bool down = action == 0x0100 || action == 0x0104;
                    bool markWindows;
                    if ((up || down) && filter.Consume(NormalizeModifier(key), up, GetForegroundWindow() == window,
                            send, out markWindows)) {
                        if (markWindows) MarkWindowsKeyAsUsed();
                        return new IntPtr(1);
                    }
                }
            }
            return CallNextHookEx(IntPtr.Zero, code, message, data);
        };

        // Seed once outside the callback. The hook reports modifier changes
        // before their asynchronous Win32 state is updated.
        filter.SeedModifiers(key => (GetAsyncKeyState((int)key) & 0x8000) != 0);
        var hook = SetWindowsHookEx(WH_KEYBOARD_LL, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) return 3;
        try {
            Console.WriteLine("ready");
            var reader = new Thread(() => {
                try {
                    // Only the owning Electron window can ask about its own
                    // held keys. Return a bit mask, never key codes or text.
                    string query;
                    while ((query = Console.ReadLine()) != null) {
                        if (query.Length > 96) return;
                        var keys = query.Split(' ');
                        if (keys.Length > 24) return;
                        int mask = 0;
                        for (int i = 0; i < keys.Length; ++i) {
                            if (GetForegroundWindow() != window) { mask = -1; break; }
                            int vk;
                            if (!Int32.TryParse(keys[i], out vk) ||
                                !((vk >= 8 && vk <= 165) || (vk >= 186 && vk <= 192) || (vk >= 219 && vk <= 222))) return;
                            if ((GetAsyncKeyState(vk) & 0x8000) != 0) mask |= 1 << i;
                        }
                        Console.WriteLine("held " + mask);
                    }
                } catch (System.IO.IOException) { }
                finally { PostThreadMessage(thread, WM_QUIT, UIntPtr.Zero, IntPtr.Zero); }
            }) { IsBackground = true };
            var writer = new Thread(() => {
                try {
                    foreach (var shortcut in delivery.GetConsumingEnumerable()) {
                        // Only emit enum names. Ordinary key codes never leave the hook.
                        if (GetForegroundWindow() == window) Console.WriteLine(shortcut);
                    }
                } catch (System.IO.IOException) {
                    PostThreadMessage(thread, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
                }
            }) { IsBackground = true };
            reader.Start();
            writer.Start();
            int result;
            while ((result = GetMessage(out pending, IntPtr.Zero, 0, 0)) > 0) { }
            return result < 0 ? 4 : 0;
        } finally {
            UnhookWindowsHookEx(hook);
            // The Win32 registration does not itself root the managed delegate.
            GC.KeepAlive(callback);
        }
    }
}
