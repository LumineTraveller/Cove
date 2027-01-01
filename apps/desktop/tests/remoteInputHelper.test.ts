import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { RemoteKeyboardSender, type RemoteControlInput } from '../src/features/remote-control/remoteControl';

test('Windows shortcut filter is focus-scoped, repeat-safe, and preserves reserved local input', {
  skip: process.platform !== 'win32',
}, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-shortcut-test-'));
  const fixture = path.join(temp, 'shortcut-test.cs');
  const executable = path.join(temp, 'shortcut-test.exe');
  t.after(() => {
    fs.rmSync(fixture, { force: true });
    fs.rmSync(executable, { force: true });
    fs.rmdirSync(temp);
  });
  fs.writeFileSync(fixture, `
using System;
using System.Collections.Generic;

internal static class ShortcutTest {
    public static int Main() {
        var filter = new RemoteShortcutFilter();
        var sent = new List<SystemShortcut>();
        var expected = new[] {SystemShortcut.AltTab, SystemShortcut.AltTab, SystemShortcut.AltTabReleased,
            SystemShortcut.WinDesktop, SystemShortcut.WinExplorer, SystemShortcut.TaskManager};
        Func<SystemShortcut, bool> emit = chord => { sent.Add(chord); return true; };
        bool mark;
        Func<uint, bool, bool> key = (vk, up) => {
            bool handled;
            return filter.Consume(vk, up, true, emit, out handled);
        };
        filter.SeedModifiers(vk => vk == 0xA4);
        if (filter.Consume(9, false, false, emit, out mark)) return 1;
        if (filter.Consume(9, false, true, _ => false, out mark)) return 2;
        if (!key(9, false) || !key(9, false) || !key(9, true)) return 3;
        if (key(0xA4, true) || key(0xA4, true)) return 4;
        if (key(0x5B, false) || !filter.Consume(0x44, false, true, emit, out mark) || !mark ||
            !key(0x44, false) || !key(0x44, true)) return 5;
        if (key(0x5C, false) || key(0x5B, true) || !key(0x45, false) || !key(0x45, true) ||
            key(0x4C, false) || key(0x5C, true) || key(0x44, false)) return 6;
        if (key(0xA2, false) || key(0xA1, false) || !key(0x1B, false) || !key(0x1B, true) ||
            key(0xA1, true) || key(0xA4, false) || key(0x2E, false) || key(0xA4, true) ||
            key(0xA2, true) || key(0x7A, false) || key(0x1B, false)) return 7;
        if (String.Join(",", sent) != String.Join(",", expected)) return 8;
        filter = new RemoteShortcutFilter(true);
        sent.Clear();
        filter.SeedModifiers(vk => vk == 0x5B);
        if (key(0x5B, false) || key(0x5B, true)) return 9; // held before entering Cove
        if (filter.Consume(0x5C, false, false, emit, out mark) || key(0x5C, true)) return 10;
        if (filter.Consume(0x5B, false, true, _ => false, out mark) || key(0x5B, true)) return 11;
        if (!key(0x5B, false) || !key(0x5B, false) || !key(0x5B, true) || key(0x5B, true)) return 12;
        if (!key(0x5C, false) || !filter.Consume(0x44, false, true, emit, out mark) || mark ||
            !key(0x44, true) || !key(0x5C, true) || key(0x7A, false)) return 13;
        if (String.Join(",", sent) != "WinLeftDown,WinLeftUp,WinRightDown,WinDesktop,WinRightUp") return 14;
        if (!key(0x5B, false) || !key(0x5C, false) || !key(0x5C, true) || !key(0x5B, true)) return 15;
        return 0;
    }
}
`);
  const compiler = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const source = fileURLToPath(new URL('../electron/remote-shortcut-helper.cs', import.meta.url));
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10_000 } as const;
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/main:ShortcutTest',
    `/out:${executable}`, source, fixture], options);
  assert.equal(built.status, 0, built.error?.message ?? built.stdout + built.stderr);
  const run = spawnSync(executable, [], options);
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
});

test('Windows selects relative move flags for pinned and window-confined cursors and releases menus', {
  skip: process.platform !== 'win32',
}, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-mouse-mode-'));
  const fixture = path.join(temp, 'modes.cs');
  const executable = path.join(temp, 'modes.exe');
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(fixture, `
using System;
internal class MouseModes {
    public static int Main() {
        var detector = new RemoteMouseMode();
        var a = new IntPtr(1);
        var b = new IntPtr(2);
        // Hiding an otherwise stationary cursor over the center of a movie.
        if (detector.Observe(a, false, false, true, true, 800, 450)) return 1;
        for (int i = 0; i < 10; i++)
            if (detector.Observe(a, true, false, true, true, 800, 450)) return 2;
        detector.NoteAbsoluteMove(.25, .7);
        if (detector.Observe(a, true, false, true, true, 800, 450)) return 3;
        if (!detector.Observe(a, true, false, true, true, 800, 450)) return 4;
        if (!detector.Observe(a, true, false, false, true, 820, 490)) return 5;
        if (detector.Observe(a, false, true, true, true, 800, 450)) return 6;
        // A windowed game can capture away from center. Changing windows
        // or losing access to the interactive desktop drops lock immediately.
        if (detector.Observe(a, true, true, false, false, 94, 81)) return 7;
        if (!detector.Observe(a, true, true, false, false, 94, 81)) return 8;
        if (detector.Observe(b, true, true, false, false, 94, 81)) return 9;
        if (!detector.Observe(b, true, true, false, false, 94, 81)) return 10;
        if (detector.Observe(IntPtr.Zero, false, false, false, false, 0, 0)) return 11;
        if (detector.Observe(b, true, false, false, false, 450, 101)) return 12;
        // Observed at 2560x1600: Windows can report either side of the
        // center pixel for a zero-area clip. Do not compare cursor == anchor.
        bool pinned = RemoteMouseMode.IsPointClip(1280, 800, 1280, 800);
        if (!pinned || !RemoteMouseMode.IsPointClip(1280, 800, 1281, 801)) return 13;
        if (RemoteMouseMode.IsPointClip(0, 0, 2560, 1600) ||
            RemoteMouseMode.IsPointClip(1280, 0, 1280, 1600) ||
            RemoteMouseMode.IsPointClip(2, 2, 1, 1)) return 14;
        if (detector.Observe(a, true, true, true, true, 1279, 799, pinned)) return 15;
        if (!detector.Observe(a, true, true, true, true, 1280, 800, pinned) || detector.RelativeMoveFlags != 1) return 16;
        if (!detector.Observe(a, true, false, true, true, 1280, 800) || detector.RelativeMoveFlags != 1) return 17;
        // Alt / UI cursor, then return to the same gameplay window.
        if (detector.Observe(a, false, false, true, true, 1279, 799)) return 18;
        if (detector.Observe(a, true, true, true, true, 1280, 800, pinned)) return 19;
        if (!detector.Observe(a, true, true, true, true, 1279, 799, pinned) || detector.RelativeMoveFlags != 1) return 20;
        // Same window changes clip kind without dropping pointer lock.
        if (!detector.Observe(a, true, true, true, true, 1280, 800) || detector.RelativeMoveFlags != 0x2001) return 21;
        if (!detector.Observe(a, true, true, true, true, 1280, 800, pinned) || detector.RelativeMoveFlags != 1) return 22;
        if (detector.Observe(b, true, false, true, true, 800, 450)) return 23;
        if (!detector.Observe(b, true, false, true, true, 800, 450) || detector.RelativeMoveFlags != 0x2001) return 24;
        if (!detector.Observe(b, true, true, false, false, 477, 331) || detector.RelativeMoveFlags != 0x2001) return 25;
        if (detector.Observe(IntPtr.Zero, false, false, false, false, 0, 0, pinned)) return 26;
        if (detector.Observe(a, false, true, true, true, 1280, 800, pinned)) return 27;
        return 0;
    }
}`);
  const compiler = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const source = fileURLToPath(new URL('../electron/remote-input-helper.cs', import.meta.url));
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10_000 } as const;
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/main:MouseModes',
    '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', `/out:${executable}`, source, fixture], options);
  assert.equal(built.status, 0, built.error?.message ?? built.stdout + built.stderr);
  const run = spawnSync(executable, [], options);
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
});

test('desktop keys keep taps observable between game polls without delaying other keys or renewing a release', {
  skip: process.platform !== 'win32',
}, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-key-timing-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const fixture = path.join(temp, 'keys.cs');
  const executable = path.join(temp, 'keys.exe');
  fs.writeFileSync(fixture, `
using System;
using System.Collections.Generic;
internal class KeyTimingTest {
    public static int Main() {
        const ushort E = 0x12, W = 0x11, Ctrl = 0x1D;
        double now = 0;
        var window = new IntPtr(1);
        var pressed = new HashSet<ushort>();
        var edges = new List<double>();
        var keys = new RemoteKeyPlayout(pressed, (key, down) => {
            if (key == E) edges.Add(now);
            if (down) pressed.Add(key); else pressed.Remove(key);
        }, () => now, () => window);
        keys.Push(W, true, false, true);
        for (int i = 0; i < 8; ++i) {
            keys.Push(E, true, false, true);
            keys.Push(E, false, false, true);
        }
        if (edges.Count != 1 || !pressed.Contains(E)) return 1;
        for (now = 1; now <= 400; ++now) {
            if (now == 120 || now == 240) {
                var keep = new HashSet<ushort>();
                keys.Reconcile(keep);
                pressed.IntersectWith(keep);
            }
            if (now == 48) {
                keys.Push(W, false, false, true);
                if (pressed.Contains(W)) return 2;
            }
            keys.Advance();
        }
        if (edges.Count != 16 || pressed.Count != 0 || !Double.IsPositiveInfinity(keys.Due)) return 3;
        for (int phase = 0; phase < 100; ++phase) {
            int i = 0, hits = 0;
            bool last = false;
            for (double time = phase / 6.0; time <= 400; time += 1000.0 / 60) {
                while (i < edges.Count && edges[i] <= time) ++i;
                bool down = (i & 1) != 0;
                if (down && !last) ++hits;
                last = down;
            }
            if (hits != 8) return 4;
        }
        keys.Push(E, true, false, true);
        now += 300;
        keys.Push(E, true, true, true);
        keys.Push(E, false, false, true);
        keys.Push(E, true, true, true);
        if (pressed.Contains(E) || edges.Count != 19) return 5;
        keys.Push(E, true, false, true);
        keys.Reconcile(new HashSet<ushort>());
        now += 50; keys.Advance();
        if (pressed.Contains(E) || edges.Count != 19) return 6;
        keys.Push(E, true, false, true);
        now += 30;
        keys.Push(E, true, false, true); // fresh down after a missing up
        if (pressed.Contains(E)) return 7;
        window = new IntPtr(2);
        now += 30; keys.Advance();
        if (pressed.Contains(E)) return 8;
        keys.Push(E, true, false, true);
        keys.Push(E, false, false, true);
        keys.Push(Ctrl, true, false, false);
        if (!pressed.SetEquals(new ushort[]{Ctrl})) return 9;
        keys.Push(Ctrl, false, false, false);
        now += 50;
        keys.Push(E, true, false, true);
        now += 50;
        keys.Push(E, false, false, true);
        keys.Push(E, true, false, true);
        keys.Cancel();
        now += 50; keys.Advance();
        if (pressed.Count != 0 || !Double.IsPositiveInfinity(keys.Due)) return 10;
        return 0;
    }
}`);
  const compiler = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const source = fileURLToPath(new URL('../electron/remote-input-helper.cs', import.meta.url));
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10000 } as const;
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/main:KeyTimingTest',
    '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', `/out:${executable}`, source, fixture], options);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const run = spawnSync(executable, [], options);
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
});

test('desktop pointer pacing preserves turns, barriers and the last target across burst delivery', {
  skip: process.platform !== 'win32',
}, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-pointer-playout-'));
  const fixture = path.join(temp, 'playout.cs');
  const executable = path.join(temp, 'playout.exe');
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(fixture, `
using System;
internal class PlayoutTest {
    public static int Main() {
        double x = 0, y = 0;
        int count = 0;
        var m = new RemotePointerPlayout((relative, a, b) => {
            if (relative && (Math.Truncate(a) != a || Math.Truncate(b) != b)) throw new Exception("fraction");
            x = relative ? x + a : a;
            y = relative ? y + b : b;
            ++count;
        });
        m.Push(false, .1, .5, 0);
        if (m.Pending || x != .1 || count != 1) return 1;
        m.Push(false, .2, .5, 8);
        if (!m.Pending || x <= .1 || x >= .2) return 2;
        var due = m.Due;
        m.Push(false, .22, .5, 8.2);
        if (m.Due != due) return 3;
        m.Advance(due);
        if (x <= .1 || x > .22) return 4;
        m.Advance(14.1);
        if (m.Pending || x != .22) return 5;
        m.Push(false, .23, .5, 16);
        m.Finish(); // release button before the final tick
        int edge = count;
        m.Advance(30);
        if (x != .23 || m.Pending || edge != count) return 6;
        m.Push(false, .8, .2, 36);
        if (x != .8 || m.Pending) return 7;
        m.Push(false, .81, .2, 46);
        m.Cancel(); // local priority, secure desktop or session teardown
        edge = count;
        m.Advance(52);
        if (edge != count || m.Pending) return 8;
        x = y = 0;
        int expectedX = 0, expectedY = 0;
        double now = 70;
        for (int i = 0; i < 600; ++i) {
            int dx = (i % 21 < 10 ? 1 : -1) * (i % 17 + 1), dy = i % 7 - 3;
            expectedX += dx; expectedY += dy;
            now += i % 4 == 0 ? 17 : i % 4 == 1 ? .2 : 8;
            while (m.Pending && m.Due <= now) m.Advance(m.Due);
            m.Push(true, dx, dy, now);
            if (i % 29 == 28) m.Finish();
        }
        m.Advance(now + 7);
        if (m.Pending || x != expectedX || y != expectedY) return 9;
        m.Push(true, 1, 1, now + 12);
        m.Push(false, .33, .47, now + 12.2);
        m.Advance(now + 40);
        if (x != .33 || y != .47 || m.Pending) return 10;
        // After a network gap the first movement is immediate. A coalesced
        // update cannot keep delaying completion or pass the known target.
        now += 100;
        m.Push(false, .33, .47, now);
        m.Push(false, .43, .47, now + 18);
        if (x < .38 || x > .43 || !m.Pending) return 11;
        double nextTick = m.Due;
        m.Push(false, .46, .47, now + 18.25);
        if (nextTick != m.Due) return 12;
        m.Advance(nextTick);
        m.Advance(now + 25);
        if (x != .46 || m.Pending) return 13;
        // Recurring stalls followed by batches of positions must keep a
        // moving target alive without extrapolating, including after a turn.
        now += 200;
        m.Push(false, .1, .5, now);
        m.Push(false, .12, .5, now + 24);
        m.Advance(now + 31);
        m.Push(false, .14, .5, now + 32);
        m.Advance(now + 39);
        m.Push(false, .16, .5, now + 55);
        m.Advance(now + 62);
        m.Push(false, .18, .5, now + 63);
        m.Advance(now + 72);
        if (!m.Pending || x <= .16 || x >= .18) return 14;
        m.Push(false, .15, .5, now + 73);
        m.Finish();
        edge = count;
        m.Advance(now + 97);
        if (x != .15 || m.Pending || edge != count) return 15;
        m.Push(false, .17, .5, now + 101);
        m.Push(false, .18, .5, now + 109);
        m.Advance(now + 116);
        if (m.Pending || x != .18) return 16;
        return 0;
    }
}`);
  const compiler = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const source = fileURLToPath(new URL('../electron/remote-input-helper.cs', import.meta.url));
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10_000 } as const;
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/main:PlayoutTest',
    '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', `/out:${executable}`, source, fixture], options);
  assert.equal(built.status, 0, built.error?.message ?? built.stdout + built.stderr);
  const run = spawnSync(executable, [], options);
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
});

test('Windows helper starts, acknowledges consumption and stops without consuming later input', { skip: process.platform !== 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-input-test-'));
  const executable = path.join(directory, 'remote-input-helper.exe');
  t.after(() => {
    fs.rmSync(executable, { force: true });
    fs.rmSync(path.join(directory, 'remote-shortcut-helper.exe'), { force: true });
    fs.rmdirSync(directory);
  });
  const build = spawnSync(process.execPath, [fileURLToPath(new URL('../electron/build-remote-input.cjs', import.meta.url)), directory], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.equal(build.status, 0, build.error?.message ?? build.stdout + build.stderr);
  // Unknown input types are intentional no-ops. Never move the user's pointer
  // or inject a key/button while validating the native process protocol.
  for (const [input, expected] of [
    [[{ type: 'noop', seq: 1 }, { type: 'stop' }, { type: 'noop', seq: 2 }], [{ ready: true }, { seq: 1 }]],
    [[{ type: 'noop', seq: 1 }], [{ ready: true }, { seq: 1 }]],
  ] as const) {
    const run = spawnSync(executable, [String(process.pid)], {
      input: input.map(message => JSON.stringify(message)).join('\n') + '\n',
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    assert.equal(run.status, 0, run.stderr || run.error?.message);
    const responses = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    // A headless Windows runner can also report desktop availability.
    assert.deepEqual(responses.filter(packet =>
      typeof packet.desktopPaused !== 'boolean' || Object.keys(packet).length !== 1), expected);
  }
});

test('native warmup injects nothing; a stubbed OS boundary preserves drag, wheel, keys and stop release order',
  { skip: process.platform !== 'win32', timeout: 15000 }, async () => {
    const source = fs.readFileSync(fileURLToPath(new URL('../electron/remote-input-helper.cs', import.meta.url)), 'utf8');
    const nativeBoundary = '[DllImport("user32.dll", SetLastError = true)]\n    private static extern uint SendInput(uint count, INPUT[] inputs, int size);';
    const normalized = source.replace(/\r\n/g, '\n');
    assert.equal(normalized.split(nativeBoundary).length, 2, 'exactly one OS input boundary must be replaced');
    // The fixture records native dispatch into stdout instead of injecting any
    // system input. It also omits the global hardware hook in this test binary.
    const stubbed = normalized.replace(nativeBoundary, `private static uint SendInput(uint count, INPUT[] inputs, int size) {
        var input = inputs[0];
        var record = new { injected = new { type = input.type,
            flags = input.type == 0 ? input.U.mi.dwFlags : input.U.ki.dwFlags,
            x = input.U.mi.dx, y = input.U.mi.dy, scan = input.U.ki.wScan, vk = input.U.ki.wVk } };
        Console.WriteLine(new JavaScriptSerializer().Serialize(record));
        return count;
    }`).replace('        StartMouseActivityHook();', '        // No global hook in this owned fixture.')
      .replace('long now = TouchClock.ElapsedMilliseconds;', `long now = TouchClock.ElapsedMilliseconds;
        if (Environment.GetEnvironmentVariable("COVE_TEST_DUE_HOLD") == "1") LastFrame = now - 41;`)
      .replace('private static bool InputDesktopIsActive() {', `private static bool InputDesktopIsActive() {
        var signal = Environment.GetEnvironmentVariable("COVE_FIXTURE_DESKTOP_SIGNAL");
        if (signal != null) return !System.IO.File.Exists(signal);`)
      .replace('IsHigherIntegrityWindow(target)', 'false')
      .replace('[DllImport("user32.dll", SetLastError = true)]\n    private static extern bool InitializeTouchInjection(uint count, uint mode);',
        'private static bool InitializeTouchInjection(uint count, uint mode) { return count == 10 && Marshal.SizeOf(typeof(POINTER_TOUCH_INFO)) == 144; }')
      .replace('[DllImport("user32.dll", SetLastError = true)]\n    private static extern bool InjectTouchInput(uint count, [In] POINTER_TOUCH_INFO[] contacts);',
        `private static bool InjectTouchInput(uint count, POINTER_TOUCH_INFO[] contacts) {
            var items = new List<object>();
            foreach (var contact in contacts) {
                var p = contact.pointerInfo;
                items.Add(new { id = p.pointerId, flags = p.pointerFlags, x = p.ptPixelLocation.x, y = p.ptPixelLocation.y });
            }
            Console.WriteLine(new JavaScriptSerializer().Serialize(new { touches = items }));
            return true;
        }`);
    assert.doesNotMatch(stubbed, /extern bool (InitializeTouchInjection|InjectTouchInput)/);
    const artifacts = fileURLToPath(new URL('../../../runtime/', import.meta.url));
    fs.mkdirSync(artifacts, { recursive: true });
    const temp = fs.mkdtempSync(path.join(artifacts, 'cove-native-input-fixture-'));
    const signal = path.join(temp, 'desktop-away');
    const fixtureEnv = { ...process.env, COVE_FIXTURE_DESKTOP_SIGNAL: signal };
    try {
      const fixtureSource = path.join(temp, 'fixture.cs');
      const executable = path.join(temp, 'fixture.exe');
      fs.writeFileSync(fixtureSource, stubbed);
      const compiler = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
      const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/optimize+', '/platform:x64',
        `/out:${executable}`, '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', fixtureSource],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
      assert.match(stubbed, /COVE_TEST_DUE_HOLD/);
      const run = (messages: object[], holdDue = false) => {
        const child = spawnSync(executable, ['0'], { input: messages.map(message => JSON.stringify(message)).join('\n') + '\n',
          encoding: 'utf8', windowsHide: true, timeout: 3000,
          env: { ...fixtureEnv, COVE_TEST_DUE_HOLD: holdDue ? '1' : '0' } });
        assert.equal(child.status, 0, child.stderr);
        return child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      };
      assert.deepEqual(run([{ type: 'stop' }]), [{ ready: true }], 'readiness warmup must never inject a pointer/key');
      const first = { id: 31, x: .25, y: .25 };
      const second = { id: 3, x: .5, y: .5 };
      const moved = { ...second, x: .75 };
      const delayed = run([
        { type: 'touch', seq: 1, phase: 'start', contacts: [second] },
        { type: 'touch', seq: 2, phase: 'move', contacts: [moved] },
        { type: 'touch', seq: 3, phase: 'end', contacts: [] },
      ], true).flatMap(row => row.touches ?? []);
      assert.deepEqual(delayed.map(p => p.flags), [0x10006, 0x20006, 0x40000],
        'a pending touch replaces a due stationary frame');
      assert.ok(delayed[1].x > delayed[0].x);
      assert.equal(delayed[1].x, delayed[2].x);
      const gesture = run([
        { phase: 'move', contacts: [first] },
        { phase: 'start', contacts: [first] },
        { phase: 'start', contacts: [first, second] },
        { phase: 'move', contacts: [moved, first] },
        { phase: 'end', contacts: [first] },
        { phase: 'end', contacts: [] },
        { phase: 'start', contacts: [first] },
        { phase: 'cancel', contacts: [] },
        { phase: 'start', contacts: [second] },
      ].map((data, i) => ({ ...data, type: 'touch', seq: i + 1 })));
      assert.equal(gesture.some(row => row.injected || row.error), false);
      const frames = gesture.filter(row => row.touches).map(row => row.touches);
      const edges = frames.flat().filter((p: any) => p.flags !== 0x20006);
      assert.deepEqual(edges.map((p: any) => [p.id, p.flags]), [
        [32, 0x10006], [4, 0x10006], [4, 0x40000], [32, 0x40000],
        [32, 0x10006], [32, 0x48000], [4, 0x10006], [4, 0x48000],
      ]);
      const up = frames.findIndex(f => f.some((p: any) => p.flags === 0x40000));
      assert.equal(frames[up].length, 2);
      assert.equal(frames[up - 1].find((p: any) => p.id === 4).x, edges[2].x);
      assert.ok(edges[2].x > edges[1].x);
      const messages = [
        { type: 'pointer', x: .25, y: .5 },
        { type: 'button', button: 'left', down: true, x: .25, y: .5 },
        { type: 'pointer', x: .5, y: .6 },
        { type: 'wheel', deltaY: 120, x: .5, y: .6 },
        { type: 'key', code: 'ShiftLeft', down: true },
        { type: 'button', button: 'left', down: false, x: .5, y: .6 },
        { type: 'key', code: 'ShiftLeft', down: false },
        { type: 'pointer', x: .75, y: .25 },
      ].map((input, i) => ({ ...input, seq: i + 1 }));
      const output = run([...messages, { type: 'stop' }, { type: 'pointer', x: 1, y: 1, seq: 9 }]);
      assert.deepEqual(output.filter(row => row.seq).map(row => row.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
      const injected = output.filter(row => row.injected).map(row => row.injected);
      assert.deepEqual(injected.map(row => [row.type, row.flags]), [
        [0, 0x8001], [0, 0x8001], [0, 2], [0, 0x8001], [0, 0x8001], [0, 0x800],
        [1, 8], [0, 0x8001], [0, 4], [1, 10], [0, 0x8001],
      ]);
      assert.equal(injected[0].x, 16384); assert.equal(injected[0].y, 32768);
      const relative = { relative: 1, x: 0, y: 0 };
      const game = run([
        {type:'pointer',relative:1,x:-11,y:47},
        {type:'button',button:'left',down:true,...relative},
        {type:'button',button:'right',down:true,...relative},
        {type:'key',code:'KeyW',down:true},
        {type:'held',keys:['KeyW','KeyS'],buttons:2},
        {type:'wheel',deltaY:120,...relative,x:5,y:-7},
        {type:'held',keys:[],buttons:0},
        {type:'key',code:'KeyW',down:true,repeatPress:1},
        {type:'held',keys:['KeyD'],buttons:7},
      ].map((event,i)=>({...event,seq:i+1})));
      assert.deepEqual(game.filter(r=>r.injected).map(r=>r.injected.flags),
        [0x2001,2,8,8,4,0x2001,0x800,10,16], 'no absolute warp, missing releases only, no re-press');
      assert.deepEqual(game.filter(r=>r.injected?.flags===0x2001).map(r=>[r.injected.x,r.injected.y]),
        [[-11,47],[5,-7]]);
      const keyboard = run([
        { code: 'ControlRight', down: true },
        { code: 'KeyW', down: true },
        { code: 'KeyW', down: true },
        { code: 'KeyW', down: false },
        { code: 'Enter', down: true },
        { code: 'NumpadEnter', down: true },
        { code: 'Enter', down: false },
        { code: 'NumpadEnter', down: false },
        { code: 'ControlRight', down: false },
      ].map((input, index) => ({ ...input, type: 'key', seq: index + 1 })));
      assert.deepEqual(keyboard.filter(row => row.injected).map(row => [row.injected.scan, row.injected.flags]),
        [[0x1D, 9], [0x11, 8], [0x11, 8], [0x11, 10], [0x1C, 8], [0x1C, 9], [0x1C, 10], [0x1C, 11], [0x1D, 11]]);
      const keyEdges: RemoteControlInput[] = [];
      const sender = new RemoteKeyboardSender(input => keyEdges.push(input));
      sender.sendSystemShortcut('WinLeftDown');
      sender.sendSystemShortcut('WinLeftUp');
      sender.sendSystemShortcut('WinRightDown');
      sender.sendSystemShortcut('WinDesktop');
      sender.sendSystemShortcut('WinRightUp');
      sender.sendSystemShortcut('AltTab');
      sender.sendSystemShortcut('AltTabReleased');
      sender.sendSystemShortcut('WinDesktop');
      sender.sendSystemShortcut('TaskManager');
      const shortcuts = run(keyEdges.map((input, index) => ({ ...input, seq: index + 1 })));
      assert.deepEqual(shortcuts.filter(row => row.injected).map(row => [row.injected.vk, row.injected.scan, row.injected.flags]), [
        [0x5B, 0, 1], [0x5B, 0, 3],
        [0x5C, 0, 1], [0, 0x20, 8], [0, 0x20, 10], [0x5C, 0, 3],
        [0, 0x38, 8], [0, 0x0F, 8], [0, 0x0F, 10], [0, 0x38, 10],
        [0x5B, 0, 1], [0, 0x20, 8], [0, 0x20, 10], [0x5B, 0, 3],
        [0, 0x1D, 8], [0, 0x2A, 8], [0, 0x01, 8], [0, 0x01, 10], [0, 0x2A, 10], [0, 0x1D, 10],
      ]);
      const held = run([{ type: 'key', code: 'ShiftLeft', down: true, seq: 1 },
        { type: 'button', button: 'left', down: true, x: .5, y: .5, seq: 2 }, { type: 'stop' },
        { type: 'pointer', x: 1, y: 1, seq: 3 }]);
      assert.deepEqual(held.filter(row => row.seq).map(row => row.seq), [1, 2]);
      assert.deepEqual(held.filter(row => row.injected).slice(-2).map(row => [row.injected.type, row.injected.flags]),
        [[1, 10], [0, 4]], 'stop releases held key and mouse button before exiting');
      // A rejected real OS boundary must produce a failure, never a successful
      // consumption ACK. The fixture remains a recorder and injects nothing.
      const rejectedSource = stubbed.replace('private static uint SendInput(',
        'private static bool RejectOnce = true;\n    private static uint SendInput(')
        .replace('return count;', 'if (RejectOnce) { RejectOnce = false; return 0; } return count;');
      const rejectedPath = path.join(temp, 'rejected.cs');
      const rejectedExecutable = path.join(temp, 'rejected.exe');
      fs.writeFileSync(rejectedPath, rejectedSource);
      const rejectedBuild = spawnSync(compiler, ['/nologo', '/target:exe', '/optimize+', '/platform:x64',
        `/out:${rejectedExecutable}`, '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', rejectedPath],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      assert.equal(rejectedBuild.status, 0, rejectedBuild.stdout + rejectedBuild.stderr);
      const rejectedChild = spawnSync(rejectedExecutable, ['0'], { input: [
        { type: 'key', code: 'ShiftLeft', down: true, seq: 1 },
        { type: 'pointer', x: .75, y: .25, seq: 2 },
      ].map(message => JSON.stringify(message)).join('\n') + '\n',
        encoding: 'utf8', windowsHide: true, timeout: 3000, env: fixtureEnv });
      assert.equal(rejectedChild.status, 0, rejectedChild.stderr);
      const rejected = rejectedChild.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.equal(rejected.filter(row => row.seq).length, 0);
      assert.deepEqual(rejected.filter(row => row.error), [{ error: true }]);
      assert.deepEqual(rejected.filter(row => row.injected).map(row => [row.injected.type, row.injected.flags]),
        [[1, 8]], 'a rejected first press is never recorded as held');
      fs.writeFileSync(rejectedPath, stubbed.replace('return count;',
        'return input.type == 1 && input.U.ki.dwFlags == 10 && input.U.ki.wScan == 0x2A ? 0U : count;'));
      const releaseExecutable = path.join(temp, 'release-rejected.exe');
      const releaseBuild = spawnSync(compiler, ['/nologo', '/target:exe', '/optimize+', '/platform:x64',
        `/out:${releaseExecutable}`, '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', rejectedPath],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      assert.equal(releaseBuild.status, 0, releaseBuild.stdout + releaseBuild.stderr);
      const releaseFailure = spawnSync(releaseExecutable, ['0'], { input: [
        { type: 'key', code: 'ShiftLeft', down: true, seq: 1 },
        { type: 'key', code: 'ControlLeft', down: true, seq: 2 },
        { type: 'button', button: 'left', down: true, x: .5, y: .5, seq: 3 },
        { type: 'stop' },
      ].map(message => JSON.stringify(message)).join('\n') + '\n',
        encoding: 'utf8', windowsHide: true, timeout: 3000, env: fixtureEnv });
      assert.equal(releaseFailure.status, 0);
      const released = releaseFailure.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.deepEqual(released.filter(row => row.error), [{ error: true }]);
      assert.deepEqual(released.filter(row => row.injected).slice(-3).map(row => [row.injected.type, row.injected.flags]),
        [[1, 10], [1, 10], [0, 4]], 'one rejected key release must not skip another key or the mouse release');

      const lease = spawn(executable, ['0','--sync-held'], { windowsHide:true,env:fixtureEnv });
      const guard = setTimeout(() => lease.kill(), 5500);
      const ended = once(lease,'exit');
      const reader = createInterface({input:lease.stdout})[Symbol.asyncIterator]();
      const next = async () => {
        for (;;) {
          const message = JSON.parse((await reader.next()).value!);
          // The desktop helper reports real cursor-mode changes independently
          // of key acknowledgements, even with an entirely stubbed SendInput.
          if (typeof message.relativeMouse !== 'boolean' || Object.keys(message).length !== 1) return message;
        }
      };
      try {
        assert.deepEqual(await next(),{ready:true});
        lease.stdin.write(JSON.stringify({type:'key',code:'KeyW',down:true,seq:1})+'\n');
        assert.equal((await next()).injected.scan,0x11);
        assert.equal((await next()).seq,1);
        for(let seq=2;seq<=6;++seq){
          await new Promise(resolve=>setTimeout(resolve,190));
          lease.stdin.write(JSON.stringify({type:'held',keys:['KeyW'],buttons:0,seq})+'\n');
          assert.deepEqual(await next(),{seq},'continuous hold outlives the timeout');
        }
        const stale=Date.now();
        const lift=(await next()).injected;
        assert.deepEqual([lift.scan,lift.flags],[0x11,10]);
        assert.ok(Date.now()-stale>=650 && Date.now()-stale<1500);
        lease.stdin.end(JSON.stringify({type:'key',code:'KeyW',down:true,repeatPress:1,seq:7})+'\n');
        assert.deepEqual(await next(),{seq:7},'late repeat cannot re-arm an expired key');
        await ended;
      } finally {
        clearTimeout(guard);
        if (lease.exitCode === null) lease.kill();
      }

      const paused = spawn(executable, ['0'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: fixtureEnv,
      });
      const deadline = setTimeout(() => paused.kill(), 5000);
      const exited = once(paused, 'exit');
      const journal = createInterface({ input: paused.stdout })[Symbol.asyncIterator]();
      const read = async () => {
        const entry = await journal.next();
        assert.equal(entry.done, false, 'native input fixture exited early');
        return JSON.parse(entry.value);
      };
      const send = (input: object) => paused.stdin.write(JSON.stringify(input) + '\n');
      try {
        assert.deepEqual(await read(), { ready: true });
        send({ type: 'key', code: 'AltLeft', down: true, seq: 1 });
        assert.equal((await read()).injected.scan, 0x38);
        assert.deepEqual(await read(), { seq: 1 });
        fs.writeFileSync(signal, '');
        assert.deepEqual(await read(), { desktopPaused: true });
        send({ type: 'key', code: 'Escape', down: true, seq: 2 });
        assert.deepEqual(await read(), { seq: 2 }, 'input must be dropped and acknowledged while away');
        fs.unlinkSync(signal);
        const releasedAlt = (await read()).injected;
        assert.deepEqual([releasedAlt.scan, releasedAlt.flags], [0x38, 10]);
        assert.deepEqual(await read(), { desktopPaused: false });
        send({ type: 'key', code: 'Enter', down: true, seq: 3 });
        assert.equal((await read()).injected.scan, 0x1C);
        assert.deepEqual(await read(), { seq: 3 });
        send({ type: 'touch', phase: 'start', contacts: [first], seq: 4 });
        assert.equal((await read()).touches[0].flags, 0x10006);
        assert.deepEqual(await read(), { seq: 4 });
        let updates = 0;
        for (;;) {
          const flags = (await read()).touches[0].flags;
          if (flags === 0x48000) break;
          assert.equal(flags, 0x20006);
          updates++;
        }
        assert.ok(updates > 0, 'press and hold must emit updates until the mobile heartbeat expires');
        send({ type: 'touch', phase: 'move', contacts: [first], seq: 5 });
        assert.deepEqual(await read(), { seq: 5 }, 'expired motion must never create another down');
        paused.stdin.end('{"type":"stop"}\n');
        assert.equal((await read()).injected.flags, 10);
        assert.deepEqual(await exited, [0, null]);
      } finally {
        clearTimeout(deadline);
        if (paused.exitCode === null && !paused.killed) paused.kill();
      }
    } finally {
      // Retain this small fixture beside the other diagnostic evidence. The
      // active cleanup inventory is read-only and owns any later removal.
    }
  });
