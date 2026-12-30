import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizedVideoPoint, phoneInputSink, remoteMouseButton, RemoteKeyboardSender, RemotePointerSender, type RemoteControlInput } from '../src/features/remote-control/remoteControl';
import { sanitizeRemoteControlInput } from '../../server/src/features/remote-control/remoteControl';
import { RemoteKeyReleaseCheck } from '../electron/remote-control-keys';
import { DesktopInputSender, HELD_SYNC_INTERVAL_MS } from '../src/features/remote-control/desktopInput';

test('phone taps omit stationary raw updates and preserve both edges on repeated clicks', () => {
  const wire: RemoteControlInput[] = [];
  const sender = new RemotePointerSender(phoneInputSink(input => wire.push(input)), () => 0);
  const at = { x: .37126717555898153, y: .473455339277307 };
  const press = { type: 'button', button: 'left', down: true, ...at } as const;
  const lift = { ...press, down: false };
  const idle = { type: 'pointer', ...at } as const;
  for (let i = 0; i < 2; ++i) {
    sender.send(press);
    sender.send(idle);
    sender.send(idle);
    sender.send(lift);
    sender.send(idle);
  }
  sender.flush();
  assert.deepEqual(wire, [press, lift, press, lift]);
});

test('phone drag coalescing compares with the last transmitted point and never discards release', () => {
  const wire: RemoteControlInput[] = [];
  const sender = new RemotePointerSender(phoneInputSink(input => wire.push(input)), () => 0);
  const down = { type: 'button', button: 'left', down: true, x: .3, y: .4 } as const;
  const move = { type: 'pointer', x: .31, y: .4 } as const;
  const lift = { ...down, down: false, x: .31 };
  sender.send(down);
  sender.send(move);
  sender.send({ ...move, x: .32 });
  sender.send(move);
  sender.send(lift);
  const back = { ...down, button: 'right' as const };
  sender.send(back);
  sender.send({ ...back, down: false });
  assert.deepEqual(wire, [down, move, lift, back, { ...back, down: false }]);
});

test('a foreground check tolerates a transient miss and cannot lift a later press', () => {
  const check = new RemoteKeyReleaseCheck();
  const sender = new RemoteKeyboardSender(edge => edges.push(edge));
  const edges: RemoteControlInput[] = [];
  const send = (code: string, down: boolean, repeat = false) => {
    check.observe({ code, down, repeat });
    sender.handle({ code, down, repeat });
  };
  const ack = (mask: number) => check.complete(mask, code => send(code, false));
  check.observe({ code: 'F11', down: true, repeat: false });
  assert.equal(check.request(), undefined);
  send('KeyW', true);
  send('KeyW', true);
  send('ShiftLeft', true);
  assert.equal(check.request(), '87 160');
  ack(3);
  check.request(); ack(2);
  check.request(); ack(3);
  check.request(); ack(2);
  check.request();
  send('KeyW', false);
  send('KeyW', true);
  ack(2);
  check.request(); ack(-1);
  assert.equal(edges.length, 4);
  check.request(); ack(3);
  check.request(); ack(1);
  check.request(); ack(1);
  send('KeyW', true, true);
  send('KeyW', false);
  assert.equal(edges.length, 5);
  assert.deepEqual(edges.at(-1), { type: 'key', code: 'KeyW', down: false });
  check.clear();
  assert.equal(check.request(), undefined);
  for (const code of ['NumpadEnter', 'NumpadAdd', 'Slash', 'Quote'])
    check.observe({ code, down: true, repeat: false });
  assert.equal(check.request(), '13 107 191 222');
});

test('a missed short tap release before the first poll stops renewing the desktop hold', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: RemoteControlInput[] = [];
  const wire = new DesktopInputSender(input => sent.push(input));
  const keyboard = new RemoteKeyboardSender(input => wire.send(input));
  const check = new RemoteKeyReleaseCheck();
  const down = { code: 'KeyE', down: true, repeat: false };
  const lift = (code: string) => keyboard.handleCaptured({ code, down: false, repeat: false });
  check.observe(down);
  keyboard.handleCaptured(down);
  for (const mask of [0, -1, 0]) {
    assert.equal(check.request(), '69');
    check.complete(mask, lift);
    assert.equal(check.active, true);
  }
  t.mock.timers.tick(HELD_SYNC_INTERVAL_MS);
  check.request(); check.complete(0, lift);
  assert.equal(check.active, false);
  keyboard.handleCaptured({ ...down, repeat: true });
  lift(down.code);
  t.mock.timers.tick(2000);
  assert.deepEqual(sent, [
    { type: 'key', code: 'KeyE', down: true },
    { type: 'held', keys: ['KeyE'], buttons: 0 },
    { type: 'key', code: 'KeyE', down: false },
    { type: 'held', keys: [], buttons: 0 },
  ]);
  wire.close();
});

test('new captured downs repair lost ups, while a real repeat leaves one continuous press', () => {
  const sent: RemoteControlInput[] = [];
  const wire = new DesktopInputSender(input => sent.push(input));
  const keyboard = new RemoteKeyboardSender(input => wire.send(input));
  const check = new RemoteKeyReleaseCheck();
  const edge = (down: boolean, repeat = false) => {
    const event = { code: 'KeyE', down, repeat };
    check.observe(event);
    keyboard.handleCaptured(event);
  };
  for (let i = 0; i < 6; ++i) {
    edge(true);
    // A late low sample belongs to the previous press, not this one.
    if (i) check.complete(0, () => assert.fail('stale release'));
    assert.equal(check.request(), '69');
  }
  check.complete(1, () => assert.fail('still held'));
  edge(true, true); edge(true, true); edge(false);
  edge(true, true); // An old typematic message cannot start a seventh tap.
  assert.deepEqual(sent.map(k => k.type === 'key' && (k.repeatPress ? 'repeat' : k.down)), [
    true, false, true, false, true, false, true, false, true, false, true, 'repeat', 'repeat', false,
  ]);
  wire.close();
});

test('foreground samples follow the local keyboard layout and repeated loss of focus releases the physical code', () => {
  const check = new RemoteKeyReleaseCheck();
  const released: string[] = [];
  const lift = (code: string) => released.push(code);
  check.observe({ code: 'KeyW', down: true, repeat: false }, 'z');
  check.observe({ code: 'Numpad1', down: true, repeat: false }, 'End');
  assert.equal(check.request(), '90 35');
  check.complete(3, lift);
  check.request(); check.complete(-1, lift);
  assert.deepEqual(released, []);
  check.request(); check.complete(-1, lift);
  assert.deepEqual(released, ['KeyW', 'Numpad1']);
});

test('losing the helper releases only pending physical keys and retires outstanding checks', () => {
  const check = new RemoteKeyReleaseCheck();
  const released: string[] = [];
  for (const code of ['KeyW', 'KeyE', 'ShiftLeft', 'F11']) check.observe({ code, down: true, repeat: false });
  check.request();
  check.observe({ code: 'KeyE', down: false, repeat: false });
  check.releaseAll(code => released.push(code));
  check.complete(0, () => assert.fail('late reply after helper exit'));
  assert.deepEqual(released, ['KeyW', 'ShiftLeft']);
  assert.equal(check.active, false);
});

test('a slightly early 125 Hz report is sent immediately but pays for its slot', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const at: number[] = [];
  const sender = new RemotePointerSender(() => at.push(now), () => now);
  const sample = { type: 'pointer', relative: 1, x: 1, y: 0 } as const;
  for (now of [0, 7.5, 15]) sender.send(sample);
  assert.deepEqual(at, [0, 7.5]);
  now = 16;
  sender.send(sample);
  now = 23.8;
  sender.send(sample);
  assert.deepEqual(at, [0, 7.5, 16, 23.8]);
  sender.cancel();
  t.mock.timers.tick(50);
  assert.equal(at.length, 4);
});

test('relative movement adds every sample while throttle, wheel and button barriers preserve distance', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: RemoteControlInput[] = [];
  const wire = new DesktopInputSender(input => sent.push(input));
  const mouse = new RemotePointerSender(i => wire.send(i), () => 0);
  for (let i=0; i<40; ++i) mouse.send({ type: 'pointer', relative: 1, x: -5, y: 3 });
  mouse.send({ type: 'button', relative: 1, x: 0, y: 0, button: 'left', down: true });
  for (let i=0; i<10; ++i) mouse.send({ type: 'pointer', relative: 1, x: 10, y: -5 });
  mouse.send({ type: 'wheel', relative: 1, x: 0, y: 0, deltaX: 0, deltaY: 120 });
  mouse.send({ type: 'button', relative: 1, x: 0, y: 0, button: 'left', down: false });
  assert.deepEqual(sent.map(e => 'x' in e && [e.type, e.x, e.y]), [
    ['pointer', -5, 3], ['pointer', -200, 120], ['button', -200, 120],
    ['pointer', -100, 70], ['wheel', -100, 70], ['button', -100, 70],
  ]);
  wire.close();
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 6);
});

test('stationary long presses renew, repeats do not postpone sync and a final empty snapshot follows release', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: RemoteControlInput[] = [];
  const wire = new DesktopInputSender(input => sent.push(input));
  const w = { type: 'key', code: 'KeyW', down: true } as const;
  const b = { type: 'button', button: 'right', down: true, x: .5, y: .5 } as const;
  wire.send(w); wire.send(b);
  for (let i=0; i<10; ++i) t.mock.timers.tick(HELD_SYNC_INTERVAL_MS);
  assert.equal(sent.length, 12);
  assert.deepEqual(sent.at(-1), {type:'held',keys:['KeyW'],buttons:2});
  wire.send(w);
  assert.deepEqual(sent.at(-1), {...w,repeatPress:1});
  wire.send({...b,down:false});
  t.mock.timers.tick(HELD_SYNC_INTERVAL_MS);
  assert.deepEqual(sent.at(-1), {type:'held',keys:['KeyW'],buttons:0});
  wire.send({...w,down:false});
  t.mock.timers.tick(2000);
  assert.deepEqual(sent.at(-1), {type:'held',keys:[],buttons:0});
  assert.equal(sent.length, 17);
  wire.close();
});

test('remote key repeat and chord edges are ordered, with F11 reserved for the local viewer', () => {
  const sent: RemoteControlInput[] = [];
  const keyboard = new RemoteKeyboardSender(input => sent.push(input));
  const press = (code: string, down = true, repeat = false) => keyboard.handle({ code, down, repeat });
  assert.equal(press('KeyW', true, true), true, 'stray repeat is consumed before local shortcuts');
  assert.equal(press('F11'), false);
  assert.equal(press('F11', false), false);
  assert.equal(press('Unidentified'), true);
  press('ControlRight');
  press('KeyW');
  press('KeyW', true, true);
  press('KeyW', false);
  press('Escape');
  press('Escape', false);
  keyboard.release();
  press('ControlRight', false);
  assert.deepEqual(sent, [
    { type: 'key', code: 'ControlRight', down: true },
    { type: 'key', code: 'KeyW', down: true },
    { type: 'key', code: 'KeyW', down: true },
    { type: 'key', code: 'KeyW', down: false },
    { type: 'key', code: 'Escape', down: true },
    { type: 'key', code: 'Escape', down: false },
    { type: 'key', code: 'ControlRight', down: false },
  ]);
});

test('a physical Alt up ends Alt+Tab even if native chord completion goes missing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: RemoteControlInput[] = [];
  const keyboard = new RemoteKeyboardSender(input => sent.push(input));
  keyboard.sendSystemShortcut('AltTab');
  keyboard.handle({ code: 'AltLeft', down: false, repeat: false });
  t.mock.timers.tick(85);
  assert.deepEqual(sent.at(-1), { type: 'key', code: 'AltLeft', down: false });
  keyboard.sendSystemShortcut('AltTabReleased');
  assert.equal(sent.length, 4);
});

test('both physical Win keys follow the authorized viewer, with one press per key and no re-press on blur', () => {
  const sent: [string, boolean][] = [];
  const keyboard = new RemoteKeyboardSender(input => sent.push([input.code, input.down]));
  keyboard.sendSystemShortcut('WinLeftDown');
  keyboard.sendSystemShortcut('WinLeftDown');
  keyboard.sendSystemShortcut('WinLeftUp');
  keyboard.sendSystemShortcut('WinRightDown');
  keyboard.sendSystemShortcut('WinDesktop');
  keyboard.sendSystemShortcut('WinExplorer');
  keyboard.release();
  keyboard.sendSystemShortcut('WinRightUp');
  assert.deepEqual(sent, [
    ['MetaLeft', true], ['MetaLeft', false], ['MetaRight', true],
    ['KeyD', true], ['KeyD', false], ['KeyE', true], ['KeyE', false], ['MetaRight', false],
  ]);
});

test('system shortcuts use the existing relay and retain physically held modifiers', () => {
  const sent: [string, boolean][] = [];
  const keyboard = new RemoteKeyboardSender(input => {
    assert.deepEqual(sanitizeRemoteControlInput(input), input);
    sent.push([input.code, input.down]);
  });
  keyboard.sendSystemShortcut('WinDesktop');
  keyboard.sendSystemShortcut('TaskManager');
  keyboard.handle({ code: 'AltRight', down: true, repeat: false });
  keyboard.sendSystemShortcut('AltTab');
  keyboard.sendSystemShortcut('AltShiftTab');
  keyboard.handle({ code: 'AltRight', down: false, repeat: false });
  assert.deepEqual(sent.at(-1), ['ShiftLeft', false], 'the native release completes the switch');
  keyboard.sendSystemShortcut('AltTabReleased');
  keyboard.sendSystemShortcut('AltTabReleased');
  keyboard.release();
  assert.deepEqual(sent, [
    ['MetaLeft', true], ['KeyD', true], ['KeyD', false], ['MetaLeft', false],
    ['ControlLeft', true], ['ShiftLeft', true], ['Escape', true], ['Escape', false],
    ['ShiftLeft', false], ['ControlLeft', false],
    ['AltRight', true], ['Tab', true], ['Tab', false],
    ['ShiftLeft', true], ['Tab', true], ['Tab', false], ['ShiftLeft', false],
    ['AltRight', false],
  ]);
});

test('Alt+Tab releases a synthesized Alt even when Electron never receives a modifier edge', () => {
  const sent: [string, boolean][] = [];
  const keyboard = new RemoteKeyboardSender(input => sent.push([input.code, input.down]));
  keyboard.sendSystemShortcut('AltTab');
  keyboard.sendSystemShortcut('AltTab');
  keyboard.sendSystemShortcut('AltTabReleased');
  keyboard.sendSystemShortcut('WinDesktop');
  assert.deepEqual(sent, [
    ['AltLeft', true], ['Tab', true], ['Tab', false], ['Tab', true], ['Tab', false], ['AltLeft', false],
    ['MetaLeft', true], ['KeyD', true], ['KeyD', false], ['MetaLeft', false],
  ]);
});

test('pointer throttle sends the first event immediately and the newest tail without further movement', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const sent: RemoteControlInput[] = [];
  const sender = new RemotePointerSender(input => sent.push(input), () => now);
  sender.send({ type: 'pointer', x: 0, y: 0 });
  now = 2; t.mock.timers.tick(2);
  sender.send({ type: 'pointer', x: 0.1, y: 0.1 });
  sender.send({ type: 'pointer', x: 0.2, y: 0.2 });
  assert.equal(sent.length, 1);
  now = 8; t.mock.timers.tick(6);
  assert.deepEqual(sent, [{ type: 'pointer', x: 0, y: 0 }, { type: 'pointer', x: 0.2, y: 0.2 }]);
  t.mock.timers.tick(100);
  assert.equal(sent.length, 2);
});

test('120Hz samples retain their native cadence and a stopped fast movement sends its latest tail within 8ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const sent: { input: RemoteControlInput; at: number }[] = [];
  const sender = new RemotePointerSender(input => sent.push({ input, at: now }), () => now);
  // Rounded 120Hz timestamps, as delivered by a frame-aligned pointermove.
  for (const time of [0, 8, 17, 25, 33, 42, 50, 58, 67, 75, 83, 92]) {
    const elapsed = time - now;
    now = time;
    t.mock.timers.tick(elapsed);
    sender.send({ type: 'pointer', x: time / 100, y: 0.5 });
  }
  assert.equal(sent.length, 12, 'do not discard every other high-refresh sample');
  assert.deepEqual(sent.map(sample => sample.at), [0, 8, 17, 25, 33, 42, 50, 58, 67, 75, 83, 92]);
  now = 94; t.mock.timers.tick(2);
  sender.send({ type: 'pointer', x: 0.96, y: 0.5 });
  sender.send({ type: 'pointer', x: 1, y: 0.5 });
  now = 100; t.mock.timers.tick(6);
  assert.deepEqual(sent.at(-1), { input: { type: 'pointer', x: 1, y: 0.5 }, at: 100 });
  now = 1100; t.mock.timers.tick(1000);
  assert.equal(sent.length, 13, 'stationary input must not produce interpolation or repeated packets');
});

test('500Hz input is bounded to 125Hz while click, drag, wheel and key edges stay in order', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const sent: RemoteControlInput[] = [];
  const sender = new RemotePointerSender(input => sent.push(input), () => now);
  for (let time = 0; time < 1000; time += 2) {
    now = time;
    if (time) t.mock.timers.tick(2);
    sender.send({ type: 'pointer', x: time / 1000, y: 0.5 });
  }
  assert.equal(sent.length, 125);
  sender.send({ type: 'button', button: 'left', down: true, x: 1, y: 0.5 });
  sender.send({ type: 'pointer', x: 0.8, y: 0.5 });
  sender.send({ type: 'wheel', deltaX: 0, deltaY: 120, x: 0.8, y: 0.5 });
  sender.send({ type: 'key', code: 'ShiftLeft', down: true });
  sender.send({ type: 'pointer', x: 0.6, y: 0.5 });
  sender.send({ type: 'button', button: 'left', down: false, x: 0.6, y: 0.5 });
  sender.send({ type: 'key', code: 'ShiftLeft', down: false });
  assert.deepEqual(sent.slice(125).map(input => input.type), [
    'pointer', 'button', 'pointer', 'wheel', 'key', 'pointer', 'button', 'key',
  ]);
  assert.deepEqual(sent.filter(input => input.type === 'button' || input.type === 'key').map(input => input.down),
    [true, true, false, false]);
  sender.cancel();
  now = 2000; t.mock.timers.tick(1002);
  assert.equal(sent.length, 133, 'no input can escape cancellation');
});

test('button/key/wheel barriers flush earlier movement and cancel prevents a late old-session tail', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const sent: RemoteControlInput[] = [];
  const sender = new RemotePointerSender(input => sent.push(input), () => now);
  sender.send({ type: 'pointer', x: 0, y: 0 });
  now = 2;
  sender.send({ type: 'pointer', x: 0.1, y: 0.1 });
  sender.send({ type: 'button', button: 'left', down: true, x: 0.2, y: 0.2 });
  now = 4;
  sender.send({ type: 'pointer', x: 0.3, y: 0.3 });
  sender.send({ type: 'button', button: 'left', down: false, x: 0.4, y: 0.4 });
  assert.deepEqual(sent.map(input => input.type), ['pointer', 'pointer', 'button', 'pointer', 'button']);
  now = 5;
  sender.send({ type: 'pointer', x: 0.9, y: 0.9 });
  sender.cancel();
  t.mock.timers.tick(100);
  assert.equal(sent.length, 5);
  sender.send({ type: 'pointer', x: 1, y: 1 });
  assert.equal(sent.length, 6, 'a new session does not inherit the previous throttle');
});

test('remote pointer excludes top and bottom letterbox bars', () => {
  const rect = { left: 0, top: 0, width: 1000, height: 1000 };
  assert.equal(normalizedVideoPoint(500, 50, rect, 1920, 1080), null);
  const center = normalizedVideoPoint(500, 500, rect, 1920, 1080);
  assert.ok(center);
  assert.equal(center.x, 0.5);
  assert.equal(center.y, 0.5);
});

test('remote pointer maps exact video edges', () => {
  const rect = { left: 10, top: 20, width: 1600, height: 900 };
  assert.deepEqual(normalizedVideoPoint(10, 20, rect, 1920, 1080), { x: 0, y: 0 });
  assert.deepEqual(normalizedVideoPoint(1610, 920, rect, 1920, 1080), { x: 1, y: 1 });
  assert.equal(normalizedVideoPoint(500, 500, rect, 0, 1080), null);
});

test('normalized coordinates stay precise across resized, scaled and portrait video surfaces', () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const rect = { left: 17, top: 23, width: 2560 / scale, height: 1440 / scale };
    const p = normalizedVideoPoint(rect.left + rect.width * 0.333333, rect.top + rect.height * 0.777777,
      rect, 2560, 1440)!;
    assert.ok(Math.abs(p.x - 0.333333) < 1e-12);
    assert.ok(Math.abs(p.y - 0.777777) < 1e-12);
  }
  const portrait = { left: 0, top: 0, width: 1600, height: 900 };
  assert.equal(normalizedVideoPoint(100, 450, portrait, 1080, 1920), null, 'exclude side letterbox bars');
  assert.deepEqual(normalizedVideoPoint(800, 450, portrait, 1080, 1920), { x: 0.5, y: 0.5 });
});

test('browser mouse buttons map only supported controls', () => {
  assert.equal(remoteMouseButton(0), 'left');
  assert.equal(remoteMouseButton(1), 'middle');
  assert.equal(remoteMouseButton(2), 'right');
  assert.equal(remoteMouseButton(4), null);
});

test('fullscreen aspect-ratio rounding preserves the top row and both corners at different pixel scales', () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const rect = { left: 0, top: 0, width: 1707 / scale, height: 1067 / scale };
    for (const x of [0, rect.width / 2, rect.width]) {
      const top = normalizedVideoPoint(x, 0, rect, 2560, 1600, scale)!;
      assert.ok(top, `top edge at ${scale} scale`);
      assert.equal(top.y, 0);
      assert.equal(top.x, x / rect.width);
      assert.equal(normalizedVideoPoint(x, -0.01, rect, 2560, 1600, scale), null,
        'never map points outside the actual video element');
    }
    const bottom = normalizedVideoPoint(rect.width, rect.height, rect, 2560, 1600, scale)!;
    assert.deepEqual(bottom, { x: 1, y: 1 });
    const side = { left: -1707, top: 0, width: 1707 / scale, height: 1066 / scale };
    assert.deepEqual(normalizedVideoPoint(side.left, side.top, side, 2560, 1600, scale), { x: 0, y: 0 },
      'negative monitor origins and tiny side gutters are accepted');
  }
});

test('edge rounding tolerance does not admit genuine black bars or expand with high DPI', () => {
  const rect = { left: 0, top: 0, width: 1600, height: 1000 };
  assert.equal(normalizedVideoPoint(800, 0, rect, 1920, 1080, 1.5), null);
  assert.equal(normalizedVideoPoint(800, 49.9, rect, 1920, 1080, 1.5), null);
  assert.deepEqual(normalizedVideoPoint(800, 50, rect, 1920, 1080, 1.5), { x: 0.5, y: 0 });
  const narrowBar = { left: 0, top: 0, width: 1600, height: 902 };
  assert.equal(normalizedVideoPoint(800, 0, narrowBar, 1920, 1080, 2), null,
    'one CSS pixel at 200% is a two-physical-pixel bar, not rounding');
});
