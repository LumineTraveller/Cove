import {
  MobileRemoteControl,
  type MobileRemoteSocket,
} from '../src/features/remote-control/mobileRemoteControl';
import {
  remoteCharacterKeys,
  remoteShortcut,
  remoteWheel,
  textToRemoteInputs,
} from '../src/features/remote-control/remoteInput';

function fixture(onControlInput?: (peerId: string) => void) {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const emitted: { event: string; payload: any; ack?: (reply: any) => void }[] =
    [];
  const socket: MobileRemoteSocket = {
    id: 'mobile',
    connected: true,
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    off: (event, fn) => {
      listeners.get(event)?.delete(fn);
    },
    emit: (event, payload, ack) => {
      emitted.push({ event, payload, ack });
    },
  };
  const state = jest.fn();
  const control = new MobileRemoteControl({
    socket,
    roomId: 'room',
    onState: state,
    onControlInput,
  });
  control.setTarget('desktop', true);
  const receive = (event: string, payload?: any) => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };
  const ack = (requestId = 'request') =>
    [...emitted].reverse().find(e => e.event === 'remote-control:request')!
      .ack!({ ok: true, requestId, expiresAt: Date.now() + 30000 });
  const start = (overrides: object = {}) =>
    receive('remote-control:started', {
      roomId: 'room',
      sessionId: 'session',
      role: 'controller',
      sharerSocketId: 'desktop',
      requestId: 'request',
      ...overrides,
    });
  const activate = () => {
    expect(control.request()).toBe(true);
    ack();
    start();
  };
  const inputs = () =>
    emitted
      .filter(e => e.event === 'remote-control:input')
      .map(e => e.payload.input);
  return {
    socket,
    listeners,
    emitted,
    control,
    receive,
    ack,
    start,
    activate,
    inputs,
  };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1000);
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

test('checks for visual feedback only after sending authorized input', () => {
  const feedback = jest.fn();
  const f = fixture(feedback);
  const point = { x: 0.3, y: 0.4 };
  expect(f.control.click(point)).toBe(false);
  f.activate();
  f.control.pointer(point);
  jest.advanceTimersByTime(50);
  expect(feedback).not.toHaveBeenCalled();
  expect(f.control.wheel(point, 0, 60)).toBe(true);
  expect(feedback).toHaveBeenCalledWith('desktop');
  f.control.stop();
  expect(f.control.wheel(point, 0, 60)).toBe(false);
  expect(feedback).toHaveBeenCalledTimes(1);
  f.control.dispose();
});

test('a native surface sends bounded ordered touch frames only to its negotiated desktop', () => {
  const f = fixture();
  const a = { id: 31, x: 0.1, y: 0.2 };
  const b = { id: 1, x: 0.8, y: 0.9 };
  const send = (phase: string, ...contacts: typeof a[]) =>
    f.control.fromSurface('session', { type: 'touch', phase, contacts });
  f.activate();
  expect(send('start', a)).toBe(false);
  f.control.stop();
  f.control.request();
  f.ack();
  f.start({ nativeTouch: 1 });
  expect(send('start', { ...a, x: -1 })).toBe(false);
  expect(send('start', a, a)).toBe(false);
  expect(send('start', a)).toBe(true);
  expect(send('move', a)).toBe(true);
  expect(send('move', { ...a, x: .3 })).toBe(true);
  expect(send('move', { ...a, x: .4 })).toBe(true);
  expect(send('start', a, b)).toBe(true);
  expect(send('move', b, a)).toBe(true);
  expect(send('end', b)).toBe(true);
  expect(f.control.fromSurface('old', null)).toBe(false);
  f.control.setInputEnabled(false);
  f.control.setInputEnabled(true);
  expect(send('move', b)).toBe(false);
  expect(send('start', b)).toBe(true);
  f.control.stop();
  jest.advanceTimersByTime(500);
  expect(f.inputs().map(i => i.phase)).toEqual(
    ['start', 'move', 'move', 'start', 'move', 'end', 'cancel', 'start', 'cancel'],
  );
  expect(f.inputs()[2].contacts[0].x).toBe(.4);
});

test.each([60, 90, 120])('%i Hz touch does not lose alternate positions to the mouse timer', hz => {
  const f = fixture();
  f.control.request();
  f.ack();
  f.start({ nativeTouch: 1 });
  const frame = (phase: string, y: number) =>
    f.control.fromSurface('session', {
      type: 'touch', phase, contacts: [{ id: 0, x: 0.5, y }],
    });
  frame('start', 0);
  let last = 0;
  for (let i = 1; i <= hz; i++) {
    const now = Math.round(i * 1000 / hz) + (i % 2);
    jest.advanceTimersByTime(now - last);
    last = now;
    frame('move', i / hz);
    expect(f.inputs()).toHaveLength(i + 1);
  }
  f.control.fromSurface('session', { type: 'touch', phase: 'end', contacts: [] });
  jest.advanceTimersByTime(100);
  expect(f.inputs().at(-2).contacts[0].y).toBe(1);
  expect(f.inputs().at(-1).phase).toBe('end');
  f.control.dispose();
});

test('a busy bridge retains the latest touch, bounds bursts and never replays after cancellation', () => {
  const f = fixture();
  f.control.request();
  f.ack();
  f.start({ nativeTouch: 1 });
  const send = (phase: string, y: number) =>
    f.control.fromSurface('session', {
      type: 'touch', phase, contacts: [{ id: 1, x: 0.2, y }],
    });
  send('start', 0);
  for (let i = 0; i < 1000; i++) {
    jest.advanceTimersByTime(1);
    send('move', i / 1000);
  }
  expect(f.inputs().length).toBeLessThanOrEqual(127);
  jest.advanceTimersByTime(100);
  expect(f.inputs().at(-1).contacts[0].y).toBe(0.999);
  const count = f.inputs().length;
  for (let i = 1; i <= 50; i++) send('move', i / 100);
  expect(f.inputs()).toHaveLength(count + 1);
  f.control.fromSurface('session', { type: 'touch', phase: 'cancel', contacts: [] });
  send('start', 0.1);
  send('move', 0.2);
  jest.advanceTimersByTime(100);
  expect(f.inputs().slice(-3).map(frame => frame.phase)).toEqual(['cancel', 'start', 'move']);
  expect(f.inputs().at(-1).contacts[0].y).toBe(0.2);
  f.control.dispose();
});

function foregroundTouch() {
  const feedback = jest.fn();
  const f = fixture(feedback);
  const arm = jest.fn();
  const ws = {
    _socketId: 0, readyState: 1,
    url: 'wss://test.invalid/socket.io/?EIO=4&transport=websocket',
  };
  const listeners = new Map<string, (packet?: unknown) => void>();
  const transport = { name: 'websocket', writable: true, ws };
  const engine = {
    transport,
    writeBuffer: [] as unknown[],
    on: (event: string, fn: (packet?: unknown) => void) => listeners.set(event, fn),
    off: (event: string) => listeners.delete(event),
  };
  f.socket.io = { engine };
  const emit = f.socket.emit;
  const parser = { prefix: '2' };
  f.socket.emit = (event, ...args) => {
    listeners.get('packetCreate')?.({
      type: 'message', data: parser.prefix + JSON.stringify([event, args[0]]),
    });
    return emit(event, ...args);
  };
  f.control.request();
  f.ack();
  f.start({ nativeTouch: 1 });
  const point = { id: 31, x: 0.4, y: 0.6 };
  const frame = (phase: string, nativeMoveSent = false) => f.control.fromSurface('session', {
    type: 'touch', phase, nativeMoveSent,
    contacts: phase === 'end' ? [] : [point],
  }, false, arm);
  return { ...f, frame, arm, engine, transport, listeners, parser, feedback };
}

test('a foreground move is offered only after the first normal send; previews never duplicate it', async () => {
  const f = foregroundTouch();
  expect(f.frame('move', true)).toBe(false);
  expect(f.frame('start')).toBe(true);
  expect(f.frame('move')).toBe(true);
  expect(f.arm).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(f.arm).toHaveBeenCalledWith(0);
  expect(f.listeners.size).toBe(0);
  expect(f.frame('move', true)).toBe(true);
  expect(f.feedback).toHaveBeenCalledTimes(3);
  expect(f.frame('end')).toBe(true);
  expect(f.inputs().map(p => p.phase)).toEqual(['start', 'move', 'end']);
  expect(f.frame('move', true)).toBe(false);
  f.control.dispose();
});

test.each(['disconnect', 'stop', 'pause', 'end', 'replacement', 'busy'])(
  'a %s before transport drain invalidates the motion offer',
  async reason => {
    const f = foregroundTouch();
    f.frame('start');
    f.frame('move');
    if (reason === 'disconnect') f.receive('disconnect');
    if (reason === 'stop') f.control.stop();
    if (reason === 'pause') f.control.setInputEnabled(false);
    if (reason === 'end') f.frame('end');
    if (reason === 'replacement') f.engine.transport = { ...f.transport };
    if (reason === 'busy') f.engine.writeBuffer.push({});
    await Promise.resolve();
    expect(f.arm).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
    f.control.dispose();
  },
);

test.each(['polling', 'parser', 'id', 'protocol', 'closed'])(
  '%s mismatch keeps the standard Socket.IO sender and delivers final position',
  async kind => {
    const f = foregroundTouch();
    if (kind === 'polling') f.transport.name = 'polling';
    if (kind === 'parser') f.parser.prefix = '2/other,';
    if (kind === 'id') f.transport.ws._socketId = -1;
    if (kind === 'protocol') f.transport.ws.url = 'wss://test.invalid/?EIO=3&transport=websocket';
    if (kind === 'closed') f.transport.ws.readyState = 3;
    f.frame('start');
    f.frame('move');
    await Promise.resolve();
    f.frame('end');
    expect(f.arm).not.toHaveBeenCalled();
    expect(f.inputs().map(p => p.phase)).toEqual(['start', 'move', 'end']);
    expect(f.listeners.size).toBe(0);
    f.control.dispose();
  },
);

test('external keys only repeat held codes and release on surface loss', () => {
  const f = fixture();
  f.activate();
  // Android ControllerInput includes a boolean even on the initial key down.
  const down = { type: 'key', code: 'KeyD', down: true, repeat: false };
  expect(f.control.fromSurface('session', { type: 'held', keys: [], buttons: 0 })).toBe(false);
  expect(f.control.fromSurface('session', { type: 'pointer', x: 1, y: 0, relative: 1 })).toBe(false);
  expect(f.control.fromSurface('old-session', down)).toBe(false);
  expect(f.control.fromSurface('session', down, true)).toBe(false);
  expect(f.control.fromSurface('session', { ...down, code: 'MetaLeft' })).toBe(true);
  expect(f.control.fromSurface('session', down)).toBe(true);
  expect(f.control.fromSurface('session', { ...down, repeat: true }, true)).toBe(true);
  f.control.fromSurface('session', null);
  expect(f.inputs().map(i => [i.code, i.down])).toEqual([
    ['MetaLeft', true], ['KeyD', true], ['KeyD', true], ['KeyD', false], ['MetaLeft', false],
  ]);
});

test('server rejection is visible and duplicate requests are blocked', () => {
  const f = fixture();
  expect(f.control.request()).toBe(true);
  expect(f.control.request()).toBe(false);
  f.emitted[0].ack!({ ok: false, error: 'legacy server rejects mobile' });
  expect(f.control.snapshot).toEqual({
    session: null,
    pending: null,
    error: 'legacy server rejects mobile',
  });
  f.control.dispose();
});

test('cancel before ACK cancels the delayed server request and rejects its start', () => {
  const f = fixture();
  f.control.request();
  f.control.cancel();
  f.ack();
  f.start();
  expect(f.control.snapshot.session).toBeNull();
  expect(f.emitted.map(e => e.event)).toEqual([
    'remote-control:request',
    'remote-control:cancel',
    'remote-control:stop',
  ]);
  f.control.dispose();
});

test('dispose before ACK still cancels the delayed server request', () => {
  const f = fixture();
  f.control.request();
  f.control.dispose();
  f.ack();
  expect(f.emitted.at(-1)).toMatchObject({
    event: 'remote-control:cancel',
    payload: { requestId: 'request' },
  });
  expect([...f.listeners.values()].every(s => !s.size)).toBe(true);
});

test('start before ACK cannot authorize input until request correlation is verified', () => {
  const f = fixture();
  f.control.request();
  f.start();
  expect(f.control.pointer({ x: 0, y: 0 })).toBe(false);
  f.ack();
  expect(f.control.snapshot.session?.sessionId).toBe('session');
  expect(f.control.pointer({ x: 0, y: 0 })).toBe(true);
  f.control.dispose();
});

test('an old start cannot attach to a retry for the same target', () => {
  const f = fixture();
  f.control.request();
  f.ack('old');
  f.control.cancel();
  f.control.request();
  f.start({ requestId: 'old', sessionId: 'old-session' });
  f.ack('new');
  expect(f.control.snapshot.session).toBeNull();
  expect(f.emitted).toContainEqual({
    event: 'remote-control:stop',
    payload: { sessionId: 'old-session' },
    ack: undefined,
  });
  f.start({ requestId: 'new' });
  expect(f.control.snapshot.session?.requestId).toBe('new');
  f.control.dispose();
});

test('mobile rejects a sharer role without activating a receiver', () => {
  const f = fixture();
  f.control.request();
  f.ack();
  f.start({ role: 'sharer' });
  expect(f.control.snapshot.session).toBeNull();
  expect(f.control.snapshot.pending).toBeNull();
  expect(f.control.pointer({ x: 0.5, y: 0.5 })).toBe(false);
  expect(f.emitted.some(e => e.event === 'remote-control:stop')).toBe(true);
  f.control.dispose();
});

test('target change and permission withdrawal cancel pending or active control', () => {
  const f = fixture();
  f.control.request();
  f.ack();
  f.control.setTarget('other', true);
  f.start();
  expect(f.control.snapshot.session).toBeNull();
  f.control.setTarget('desktop', true);
  f.activate();
  f.control.setTarget('desktop', false);
  expect(f.control.snapshot.session).toBeNull();
  expect(f.control.request()).toBe(false);
  f.control.dispose();
});

test('disconnect drops unsent moves and recovered starts cannot restore a session', () => {
  const f = fixture();
  f.activate();
  f.control.pointer({ x: 0, y: 0 });
  f.control.pointer({ x: 1, y: 1 });
  f.socket.connected = false;
  f.receive('disconnect');
  f.start();
  f.socket.connected = true;
  f.receive('connect');
  f.start();
  jest.advanceTimersByTime(16);
  expect(f.control.snapshot.session).toBeNull();
  expect(f.inputs()).toHaveLength(1);
  f.control.dispose();
});

test('pointer throttle sends the final tail and button edges are ordering barriers', () => {
  const f = fixture();
  f.activate();
  f.control.pointer({ x: 0, y: 0 });
  f.control.pointer({ x: 0.4, y: 0.1 });
  f.control.pointer({ x: 1, y: 0 });
  expect(f.inputs()).toEqual([{ type: 'pointer', x: 0, y: 0 }]);
  jest.advanceTimersByTime(16);
  expect(f.inputs().at(-1)).toEqual({ type: 'pointer', x: 1, y: 0 });
  f.control.pointer({ x: 0.5, y: 0.3 });
  f.control.click({ x: 0.5, y: 0.3 });
  expect(
    f
      .inputs()
      .slice(-3)
      .map(i => i.type),
  ).toEqual(['pointer', 'button', 'button']);
  expect(
    f
      .inputs()
      .slice(-2)
      .map(i => i.down),
  ).toEqual([true, false]);
  f.control.dispose();
});

test('transport backpressure coalesces moves and sends final move on drain', () => {
  const f = fixture();
  f.activate();
  const listeners = new Map<string, (...args: any[]) => void>();
  const engine = {
    transport: { writable: false },
    writeBuffer: [] as unknown[],
    on: (event: string, fn: any) => listeners.set(event, fn),
    off: (event: string) => listeners.delete(event),
  };
  f.socket.io = { engine };
  f.control.pointer({ x: 0, y: 0 });
  f.control.pointer({ x: 0.9, y: 1 });
  expect(f.inputs()).toEqual([]);
  engine.transport.writable = true;
  listeners.get('drain')!();
  expect(f.inputs()).toEqual([{ type: 'pointer', x: 0.9, y: 1 }]);
  f.control.dispose();
  expect(listeners.size).toBe(0);
});

test('shortcut order and held key/button releases precede stop', () => {
  const f = fixture();
  f.activate();
  f.control.shortcut(['ControlLeft', 'KeyC']);
  expect(f.inputs()).toEqual(remoteShortcut(['ControlLeft', 'KeyC']));
  f.control.key('ShiftLeft', true);
  f.control.button('left', true, { x: 0.1, y: 0 });
  expect(f.control.key('ShiftLeft', true)).toBe(false);
  f.control.stop();
  expect(f.inputs().slice(-2)).toEqual([
    { type: 'button', button: 'left', down: false, x: 0.1, y: 0 },
    { type: 'key', code: 'ShiftLeft', down: false },
  ]);
  expect(f.emitted.at(-1)?.event).toBe('remote-control:stop');
  expect(f.control.key('KeyA', true)).toBe(false);
  f.control.dispose();
});

test('top edge zero is preserved; invalid positions, arbitrary codes and release spam are refused', () => {
  const f = fixture();
  f.activate();
  expect(f.control.click({ x: 0, y: 0 })).toBe(true);
  expect(f.inputs()[0]).toMatchObject({ x: 0, y: 0 });
  expect(f.control.pointer({ x: NaN, y: 0 })).toBe(false);
  expect(f.control.pointer({ x: 0, y: -0.01 })).toBe(false);
  expect(f.control.key('LaunchMalware', true)).toBe(false);
  expect(f.control.key('KeyA', false)).toBe(false);
  expect(f.control.button('right', false, { x: 0, y: 0 })).toBe(false);
  f.control.dispose();
});

test('timeouts reclaim delayed request ACKs and expired requests', () => {
  const f = fixture();
  f.control.request();
  jest.advanceTimersByTime(8000);
  f.ack();
  expect(f.control.snapshot.pending).toBeNull();
  expect(f.emitted.at(-1)?.event).toBe('remote-control:cancel');
  f.control.request();
  f.ack('second');
  jest.advanceTimersByTime(30100);
  expect(f.control.snapshot.pending).toBeNull();
  f.control.dispose();
});

test('request result before ACK is retained and denied without a session', () => {
  const f = fixture();
  f.control.request();
  f.receive('remote-control:request-result', {
    requestId: 'request',
    accepted: false,
    error: 'denied',
  });
  f.ack();
  expect(f.control.snapshot).toEqual({
    session: null,
    pending: null,
    error: 'denied',
  });
  f.control.dispose();
});

test('wheel bounds and representable keyboard characters match existing desktop protocol', () => {
  expect(remoteWheel({ x: 0, y: 0 }, -5000, 5000)).toEqual({
    type: 'wheel',
    x: 0,
    y: 0,
    deltaX: -1200,
    deltaY: 1200,
  });
  expect(remoteWheel({ x: -1, y: 0 }, 0, 1)).toBeNull();
  expect(
    remoteShortcut(['ControlLeft', 'KeyA', 'ControlLeft']).map(
      i => i.type === 'key' && [i.code, i.down],
    ),
  ).toEqual([
    ['ControlLeft', true],
    ['KeyA', true],
    ['KeyA', false],
    ['ControlLeft', false],
  ]);
  expect(remoteCharacterKeys('A')).toEqual(['ShiftLeft', 'KeyA']);
  expect(remoteCharacterKeys('中')).toBeNull();
});

test('ASCII text maps all printable symbols and refuses Unicode atomically', () => {
  const printable = Array.from({ length: 95 }, (_, i) =>
    String.fromCharCode(i + 32),
  ).join('');
  expect(textToRemoteInputs(printable)).not.toBeNull();
  expect(textToRemoteInputs('hello中')).toBeNull();
  expect(textToRemoteInputs('a'.repeat(257))).toBeNull();
  expect(textToRemoteInputs('A!')).toEqual([
    ...remoteShortcut(['ShiftLeft', 'KeyA']),
    ...remoteShortcut(['ShiftLeft', 'Digit1']),
  ]);
});

test('typed text is paced and cancellation stops the remaining key sequence', async () => {
  const f = fixture();
  f.activate();
  const typing = f.control.typeText('A!');
  expect(f.inputs()).toEqual(remoteShortcut(['ShiftLeft', 'KeyA']));
  f.control.stop();
  await jest.advanceTimersByTimeAsync(32);
  expect(await typing).toBe(false);
  expect(f.inputs()).toEqual(remoteShortcut(['ShiftLeft', 'KeyA']));
  f.control.dispose();
});

test('stopping a drag releases at its latest position and malformed stop packets are ignored', () => {
  const f = fixture();
  f.receive('remote-control:stopped');
  f.activate();
  f.control.button('left', true, { x: 0, y: 0 });
  f.control.pointer({ x: 0.8, y: 0.2 });
  f.control.stop();
  expect(f.inputs().at(-1)).toEqual({
    type: 'button',
    button: 'left',
    down: false,
    x: 0.8,
    y: 0.2,
  });
  f.control.dispose();
});

test('pausing input drops pending moves and releases held edges in reverse order without stopping the session', () => {
  const f = fixture();
  f.activate();
  f.control.key('ControlLeft', true);
  f.control.key('KeyA', true);
  f.control.button('left', true, { x: 0, y: 0 });
  f.control.pointer({ x: 0.5, y: 0 });
  f.control.pointer({ x: 0.8, y: 0.4 });
  const session = f.control.snapshot.session;
  f.control.setInputEnabled(false);
  expect(f.inputs().slice(-3)).toEqual([
    { type: 'button', button: 'left', down: false, x: 0.8, y: 0.4 },
    { type: 'key', code: 'KeyA', down: false },
    { type: 'key', code: 'ControlLeft', down: false },
  ]);
  expect(f.control.snapshot.session).toBe(session);
  expect(f.emitted.some(e => e.event === 'remote-control:stop')).toBe(false);
  const count = f.inputs().length;
  jest.advanceTimersByTime(32);
  f.control.setInputEnabled(false);
  expect(f.inputs()).toHaveLength(count);
  f.control.dispose();
});

test('paused input refuses drag, buttons, wheel, shortcuts and typing until a new interaction', async () => {
  const f = fixture();
  f.activate();
  f.control.setInputEnabled(false);
  expect(f.control.pointer({ x: 0.5, y: 0 })).toBe(false);
  expect(f.control.button('left', true, { x: 0.5, y: 0 })).toBe(false);
  expect(f.control.wheel({ x: 0.5, y: 0 }, 0, 120)).toBe(false);
  expect(f.control.key('Enter', true)).toBe(false);
  expect(f.control.shortcut(['ControlLeft', 'KeyC'])).toBe(false);
  expect(await f.control.typeText('abc')).toBe(false);
  expect(f.inputs()).toEqual([]);
  f.control.setInputEnabled(true);
  expect(f.control.button('left', false, { x: 0.5, y: 0 })).toBe(false);
  expect(f.control.click({ x: 0.5, y: 0 })).toBe(true);
  f.control.dispose();
});

test('pausing and resuming cancels an async text sequence without continuing old characters', async () => {
  const f = fixture();
  f.activate();
  const oldTyping = f.control.typeText('AB');
  expect(f.inputs()).toEqual(remoteShortcut(['ShiftLeft', 'KeyA']));
  f.control.setInputEnabled(false);
  f.control.setInputEnabled(true);
  await jest.advanceTimersByTimeAsync(32);
  expect(await oldTyping).toBe(false);
  expect(f.inputs()).toEqual(remoteShortcut(['ShiftLeft', 'KeyA']));
  const newTyping = f.control.typeText('C');
  await jest.advanceTimersByTimeAsync(32);
  expect(await newTyping).toBe(true);
  expect(f.inputs()).toEqual([
    ...remoteShortcut(['ShiftLeft', 'KeyA']),
    ...remoteShortcut(['ShiftLeft', 'KeyC']),
  ]);
  f.control.dispose();
});
