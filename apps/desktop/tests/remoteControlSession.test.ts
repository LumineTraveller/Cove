import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { RemoteControlLifecycle, type RemoteControlSession, type RemoteDesktopWait } from '../src/features/remote-control/remoteControlSession';
import type { RemoteDesktopState } from '@cove/client-core';
import { remoteInputEndpoint } from '../src/features/remote-control/remoteInputWire';

test('WebTransport uses the signed-in host, with no ticket in the URL and no cleartext public negotiation', () => {
  const offer = { port: 40300, ticket: 'a'.repeat(64), fingerprint: 'b'.repeat(64) };
  assert.equal(remoteInputEndpoint('https://cove.example:443/path', offer), 'https://cove.example:40300/cove-input-v1');
  assert.equal(remoteInputEndpoint('http://[::1]:3001', offer), 'https://[::1]:40300/cove-input-v1');
  assert.throws(() => remoteInputEndpoint('http://cove.example', offer));
  assert.throws(() => remoteInputEndpoint('https://cove.example', { ...offer, fingerprint: 'unknown' }));
  assert.throws(() => remoteInputEndpoint('https://cove.example', { ...offer, port: 65536 }));
});

const input = { type: 'key' as const, code: 'KeyA', down: true };
const approved = { requestId: 'request-one', controllerSocketId: 'member-one', controllerUserId: 'user-one' };
const session = (role: RemoteControlSession['role'], id = 'session-one'): RemoteControlSession =>
  ({ roomId: 'room', role, sessionId: id, ...(role === 'sharer' ? approved : {}) });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function harness(engine?: EventEmitter & { transport: { writable: boolean }; writeBuffer: unknown[] }) {
  const events = new EventEmitter();
  const sent: { event: string; args: any[] }[] = [];
  const active: (string | null)[] = [];
  const activeUac: (1 | undefined)[] = [];
  const secureStates: boolean[] = [];
  let secureDesktopListener: ((state: { sessionId: string; active: boolean; kind?: 'uac' }) => void) | undefined;
  const injected: { sessionId: string; input: unknown }[] = [];
  const sessions: (RemoteControlSession | null)[] = [];
  const playbackPeers: (string | null)[] = [];
  const notices: string[] = [];
  const mouseModes: boolean[] = [];
  const waits: (RemoteDesktopWait | null)[] = [];
  let desktop: ((state: RemoteDesktopState) => void) | undefined;
  let nativeMode: ((id: string, relative: boolean) => void) | undefined;
  let enable: (id: string) => Promise<boolean> = async () => true;
  let accept: () => Promise<boolean> = async () => true;
  let activationFailure = '本机远程输入组件不可用，控制已终止';
  let emergency: ((reason?: string) => void) | null = null;
  let onEmit: ((event: string, ...args: any[]) => void) | null = null;
  const socket = {
    connected: true,
    io: engine ? { engine } : undefined,
    on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener),
    off: (event: string, listener: (...args: any[]) => void) => events.off(event, listener),
    emit: (event: string, ...args: any[]) => { sent.push({ event, args }); onEmit?.(event, ...args); },
  };
  const lifecycle = new RemoteControlLifecycle({ roomId: 'room', socket,
    bridge: {
      onDesktopState: listener => { desktop = listener; return () => { desktop = undefined; }; },
      onSecureDesktopState: listener => { secureDesktopListener = listener; return () => { secureDesktopListener = undefined; }; },
      onMouseMode: listener => { nativeMode = listener; return () => { nativeMode = undefined; }; },
      setActive: (id, _desktopInput, _desktopSync, uacControl) => {
        active.push(id);
        activeUac.push(uacControl);
        if (!id) return Promise.resolve({ ok: true });
        return enable(id).then(ok => ok ? { ok: true } : { ok: false, reason: activationFailure });
      },
      sendInput: (sessionId, input) => { injected.push({ sessionId, input }); return accept(); },
      onEmergencyStop: listener => { emergency = listener; return () => { emergency = null; }; },
    },
    onSession: state => sessions.push(state), onNotice: reason => notices.push(reason),
    onMouseMode: relative => mouseModes.push(relative),
    onDesktopWait: wait => waits.push(wait),
    onSecureDesktop: state => secureStates.push(state),
    onPlaybackPeer: peer => playbackPeers.push(peer),
  });
  return { events, socket, sent, active, activeUac, secureStates, injected, sessions, notices, playbackPeers, lifecycle,
    waits, report: (state: RemoteDesktopState) => desktop?.(state),
    emitSecureDesktop: (state: { sessionId: string; active: boolean; kind?: 'uac' }) => secureDesktopListener?.(state),
    mouseModes, nativeMode: (id: string, relative: boolean) => nativeMode?.(id, relative),
    setOnEmit: (fn: typeof onEmit) => { onEmit = fn; },
    setEnable: (fn: typeof enable) => { enable = fn; },
    setActivationFailure: (reason: string) => { activationFailure = reason; },
    setAccept: (fn: typeof accept) => { accept = fn; },
    emergency: (reason?: string) => emergency?.(reason),
    disconnect() { socket.connected = false; events.emit('disconnect'); },
    async start(role: RemoteControlSession['role'], id?: string) {
      assert.equal(lifecycle.expectStart(role, role === 'sharer' ? approved : undefined), true);
      events.emit('remote-control:started', session(role, id));
      await flush();
    },
  };
}

test('desktop loss clears keys and backpressure, restores on the visible cycle only and preserves the grant', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = Object.assign(new EventEmitter(), { transport: { writable: true }, writeBuffer: [] });
  const h = harness(engine);
  const state = 'remote-control:desktop-state';
  const start = { ...session('controller'), desktopInput: 1, desktopSync: 1, sharerSocketId: 'screen' };
  const paused = { sessionId: start.sessionId, cycle: 1, phase: 'paused' };
  const restoring = { ...paused, phase: 'restoring' };
  assert.ok(h.lifecycle.expectStart('controller', 'screen'));
  h.events.emit('remote-control:started', start);
  const motion = { type: 'pointer', relative: 1, x: 75, y: -15 } as const;
  h.lifecycle.send(input);
  engine.transport.writable = false;
  h.lifecycle.send(motion);
  assert.equal(engine.listenerCount('drain'), 1);
  h.events.emit(state, restoring);
  h.events.emit(state, { ...paused, sessionId: 'old' });
  assert.equal(h.waits.length, 0);
  h.events.emit(state, paused);
  assert.equal(engine.listenerCount('drain'), 0);
  engine.transport.writable = true;
  engine.emit('drain');
  await flush();
  h.waits[0]?.onPresented();
  h.lifecycle.send(motion);
  h.lifecycle.send(input);
  t.mock.timers.tick(5_000);
  h.events.emit(state, restoring);
  h.lifecycle.send(input);
  h.events.emit(state, { ...paused, cycle: 2 });
  h.waits[1]?.onPresented();
  h.events.emit(state, restoring);
  assert.equal(h.sent.length, 1);
  h.events.emit(state, { ...restoring, cycle: 2 });
  const next = h.waits.at(-1)!;
  next.onPresented();
  next.onPresented();
  h.lifecycle.send(motion);
  assert.deepEqual(h.sent.map(m => m.args[0].input), [input, { type: 'held', keys: [], buttons: 0, desktopResume: 2 }, motion]);
  assert.deepEqual(h.waits.map(w => w?.phase), ['paused', 'restoring', 'paused', 'restoring', undefined]);
  assert.deepEqual(h.sessions, [start]);
  assert.deepEqual(h.playbackPeers, ['screen']);
  h.events.emit(state, { ...paused, cycle: 3 });
  h.events.emit(state, { ...restoring, cycle: 3 });
  const stale = h.waits.at(-1)!;
  h.disconnect();
  h.socket.connected = true;
  h.events.emit('connect');
  stale.onPresented();
  h.lifecycle.send(input);
  assert.equal(h.waits.at(-1), null);
  assert.equal(h.sent.length, 3);
  h.lifecycle.dispose();
  assert.equal(h.events.listenerCount(state), 0);
});

test('desktop switches during local activation are scoped to the approved peer, and canceled by emergency stop', async () => {
  const h = harness();
  const ready = deferred<boolean>();
  h.setEnable(() => ready.promise);
  assert.ok(h.lifecycle.expectStart('sharer', approved));
  h.events.emit('remote-control:started', { ...session('sharer'), desktopInput: 1, desktopSync: 1 });
  const paused = { sessionId: 'session-one', cycle: 1, phase: 'paused' } as const;
  h.report({ ...paused, sessionId: 'old' });
  h.report(paused);
  h.emergency();
  ready.resolve(true);
  await flush();
  h.report({ ...paused, phase: 'restoring' });
  assert.deepEqual(h.sent.map(m => m.event), ['remote-control:desktop-state', 'remote-control:stop']);
  assert.deepEqual(h.active, ['session-one', null]);
  assert.deepEqual(h.sessions, [null]);
  h.lifecycle.dispose();
});

test('mouse mode flows from the approved host only, including asynchronous startup and teardown', async () => {
  const key = 'remote-control:mouse-mode';
  const h = harness();
  const ready = deferred<boolean>();
  h.setEnable(() => ready.promise);
  assert.ok(h.lifecycle.expectStart('sharer', approved));
  h.events.emit('remote-control:started', { ...session('sharer'), desktopInput: 1 });
  h.nativeMode('old-session', true);
  h.nativeMode('session-one', true);
  assert.deepEqual(h.sent, []);
  ready.resolve(true);
  await flush();
  h.nativeMode('session-one', true);
  h.events.emit(key, { sessionId: 'session-one', relative: true });
  h.nativeMode('session-one', false);
  assert.deepEqual(h.mouseModes, []);
  assert.deepEqual(h.sent.map(row => [row.event, row.args[0].relative]), [[key, true], [key, false]]);
  h.disconnect();
  h.nativeMode('session-one', true);
  assert.equal(h.sent.length, 2);
  h.lifecycle.dispose();

  const c = harness();
  await c.start('controller');
  c.events.emit(key, { sessionId: 'session-one', relative: true });
  assert.deepEqual(c.mouseModes, []);
  c.lifecycle.stop(false);
  assert.ok(c.lifecycle.expectStart('controller'));
  c.events.emit('remote-control:started', { ...session('controller', 'second'), desktopInput: 1 });
  c.events.emit(key, { sessionId: 'session-one', relative: true });
  c.events.emit(key, { sessionId: 'second', relative: 1 });
  c.nativeMode('second', true);
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.mouseModes, []);
  c.events.emit(key, { sessionId: 'second', relative: true });
  c.events.emit(key, { sessionId: 'second', relative: true });
  c.disconnect();
  c.events.emit(key, { sessionId: 'second', relative: true });
  assert.deepEqual(c.mouseModes, [true, false]);
  c.lifecycle.dispose();
  assert.equal(c.events.listenerCount(key), 0);
});

test('the requested screen releases extra buffering while waiting for consent and restores on cancellation or stop', async () => {
  const h = harness();
  const target = 'screen-peer';
  assert.equal(h.lifecycle.expectStart('controller', target), true);
  assert.deepEqual(h.playbackPeers, [target]);
  h.lifecycle.send(input);
  assert.equal(h.sent.length, 0);
  h.lifecycle.cancelExpectedStart();
  assert.deepEqual(h.playbackPeers, [target, null]);

  assert.equal(h.lifecycle.expectStart('controller', target), true);
  h.events.emit('remote-control:started', { ...session('controller', 'stale-session'), sharerSocketId: 'another-peer' });
  assert.equal(h.sessions.length, 0);
  h.events.emit('remote-control:started', { ...session('controller'), sharerSocketId: target });
  await flush();
  assert.equal(h.sessions.at(-1)?.sharerSocketId, target);
  assert.deepEqual(h.playbackPeers, [target, null, target]);
  h.disconnect();
  assert.deepEqual(h.playbackPeers, [target, null, target, null]);
  h.lifecycle.dispose();
});

test('only negotiated desktop grants accept relative movement and state, and the next grant starts fresh', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const h = harness();
  const move = {type:'pointer',relative:1,x:7,y:-3} as const;
  const held = {type:'held',keys:[],buttons:0} as const;
  await h.start('controller');
  h.lifecycle.send(move);
  assert.deepEqual(h.sent,[]);
  h.lifecycle.stop(false);
  await h.start('sharer');
  h.events.emit('remote-control:input',{sessionId:'session-one',input:move});
  h.events.emit('remote-control:input',{sessionId:'session-one',input:held});
  assert.deepEqual(h.injected,[]);
  h.lifecycle.stop(false);
  for(const id of ['session-two','session-three']){
    assert.ok(h.lifecycle.expectStart('controller'));
    h.events.emit('remote-control:started',{...session('controller',id),desktopInput:1});
    h.lifecycle.send(move);h.lifecycle.send(move);h.lifecycle.send(input);
    assert.deepEqual(h.sent.at(-3)?.args[0].input,move);
    assert.deepEqual(h.sent.at(-2)?.args[0].input,{...move,x:14,y:-6});
    t.mock.timers.tick(150);
    assert.deepEqual(h.sent.at(-1)?.args[0].input,{...held,keys:['KeyA']});
    h.lifecycle.stop(false);
    const count=h.sent.length;
    t.mock.timers.tick(2000);
    assert.equal(h.sent.length,count);
  }
  h.lifecycle.dispose();
});

test('connected transport backpressure retains one newest move and drains a stopped-motion tail', async () => {
  const engine = Object.assign(new EventEmitter(), { transport: { writable: false }, writeBuffer: [] as unknown[] });
  const h = harness(engine);
  await h.start('controller');
  for (let i = 0; i < 100; i++) h.lifecycle.send({ type: 'pointer', x: i / 100, y: 0.5 });
  assert.equal(h.sent.length, 0, 'old positions must not enter the reliable transport buffer');
  assert.equal(engine.listenerCount('drain'), 1);
  engine.transport.writable = true;
  engine.emit('drain');
  await flush();
  assert.deepEqual(h.sent.map(item => item.args[0].input), [{ type: 'pointer', x: 0.99, y: 0.5 }]);
  assert.equal(engine.listenerCount('drain'), 0);
  engine.emit('drain');
  await flush();
  assert.equal(h.sent.length, 1, 'a tail is delivered exactly once without further input');
  h.lifecycle.dispose();
});

test('key/button/wheel edges preserve earlier movement during transport blockage', async () => {
  const engine = Object.assign(new EventEmitter(), { transport: { writable: false }, writeBuffer: [] as unknown[] });
  const h = harness(engine);
  await h.start('controller');
  h.lifecycle.send({ type: 'pointer', x: 0.1, y: 0.1 });
  h.lifecycle.send({ type: 'pointer', x: 0.2, y: 0.2 });
  h.lifecycle.send({ type: 'button', button: 'left', down: true, x: 0.2, y: 0.2 });
  h.lifecycle.send({ type: 'pointer', x: 0.3, y: 0.3 });
  h.lifecycle.send({ type: 'wheel', deltaX: 0, deltaY: 120, x: 0.3, y: 0.3 });
  h.lifecycle.send({ type: 'key', code: 'ShiftLeft', down: true });
  h.lifecycle.send({ type: 'pointer', x: 0.4, y: 0.4 });
  h.lifecycle.send({ type: 'button', button: 'left', down: false, x: 0.4, y: 0.4 });
  h.lifecycle.send({ type: 'key', code: 'ShiftLeft', down: false });
  const inputs = h.sent.map(item => item.args[0].input);
  assert.deepEqual(inputs.map(input => input.type), ['pointer', 'button', 'pointer', 'wheel', 'key', 'pointer', 'button', 'key']);
  assert.deepEqual(inputs.filter(input => input.type === 'pointer').map(input => input.x), [0.2, 0.3, 0.4]);
  assert.deepEqual(inputs.filter(input => input.type === 'button' || input.type === 'key').map(input => input.down),
    [true, true, false, false]);
  h.lifecycle.dispose();
});

test('a writable transport with buffered packets also waits; revocation removes pending moves and listeners', async () => {
  const engine = Object.assign(new EventEmitter(), { transport: { writable: true }, writeBuffer: [{}] as unknown[] });
  const h = harness(engine);
  await h.start('controller');
  h.lifecycle.send({ type: 'pointer', x: 0.6, y: 0.6 });
  assert.equal(h.sent.length, 0);
  engine.writeBuffer = [];
  engine.emit('upgrade');
  h.disconnect(); // wins over the queued upgrade microtask
  await flush();
  engine.emit('drain');
  await flush();
  assert.equal(h.sent.length, 0);
  assert.equal(engine.listenerCount('drain'), 0);
  assert.equal(engine.listenerCount('upgrade'), 0);
  h.socket.connected = true;
  h.events.emit('connect');
  await h.start('controller', 'session-two');
  h.lifecycle.send({ type: 'pointer', x: 0.7, y: 0.7 });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].args[0].sessionId, 'session-two');
  h.lifecycle.dispose();
});

test('revocation during a forced movement barrier prevents its subsequent button edge', async () => {
  const engine = Object.assign(new EventEmitter(), { transport: { writable: false }, writeBuffer: [] as unknown[] });
  const h = harness(engine);
  await h.start('controller');
  h.lifecycle.send({ type: 'pointer', x: 0.2, y: 0.2 });
  h.setOnEmit(event => { if (event === 'remote-control:input') h.lifecycle.stop(false); });
  h.lifecycle.send({ type: 'button', button: 'left', down: true, x: 0.2, y: 0.2 });
  assert.deepEqual(h.sent.map(item => item.args[0].input.type), ['pointer']);
  assert.equal(h.sessions.at(-1), null);
  assert.equal(engine.listenerCount('drain'), 0);
  h.lifecycle.dispose();
});

test('emergency stop cancels local approval before the start message arrives', async () => {
  const h = harness();
  assert.ok(h.lifecycle.expectStart('sharer', approved));
  h.emergency();
  h.events.emit('remote-control:started', session('sharer'));
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  await flush();
  assert.deepEqual(h.active, []);
  assert.equal(h.injected.length, 0);
  assert.ok(h.sessions.every(value => value === null));
  assert.deepEqual(h.sent.map(item => item.event), ['remote-control:stop']);
  h.lifecycle.dispose();
});

test('revocation wins over reentrant transport cleanup, queued input and duplicate stops', async () => {
  const h = harness();
  await h.start('sharer');
  const lateInput = () => h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  let helperOffAtClose = false;
  h.lifecycle['closeWire'] = () => {
    helperOffAtClose = h.active.at(-1) === null;
    lateInput();
  };
  h.setOnEmit(event => {
    if (event === 'remote-control:stop') lateInput();
  });
  h.emergency();
  h.emergency();
  lateInput();
  assert.equal(helperOffAtClose, true);
  assert.deepEqual(h.active, ['session-one', null]);
  assert.equal(h.sessions.at(-1), null);
  assert.deepEqual(h.sent, []);
  await flush();
  assert.deepEqual(h.sent.map(item => item.event), ['remote-control:stop']);
  assert.equal(h.injected.length, 0);
  h.lifecycle.dispose();
});

test('a failed stop notification cannot undo local revocation', async t => {
  const h = harness();
  await h.start('sharer');
  const warn = t.mock.method(console, 'warn', () => {});
  h.setOnEmit(event => {
    if (event === 'remote-control:stop') throw new Error('transport closed');
  });
  h.emergency();
  await flush();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(h.sessions.at(-1), null);
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  assert.equal(h.injected.length, 0);
  assert.deepEqual(h.active, ['session-one', null]);
  h.lifecycle.dispose();
});

test('a deferred stop cannot travel on the next connection', async () => {
  const h = harness();
  await h.start('sharer');
  h.lifecycle.stop();
  h.disconnect();
  h.socket.connected = true;
  h.events.emit('connect');
  await flush();
  assert.deepEqual(h.active, ['session-one', null]);
  assert.equal(h.sent.length, 0);
  await h.start('sharer', 'session-two');
  assert.equal(h.sessions.at(-1)?.sessionId, 'session-two');
  h.lifecycle.dispose();
  await flush();
  assert.deepEqual(h.sent[0]?.args, [{ sessionId: 'session-two' }]);
});

test('disconnect immediately revokes native control and replay cannot restore the session', async () => {
  const h = harness();
  await h.start('sharer');
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  assert.equal(h.injected.length, 1);
  h.disconnect();
  assert.deepEqual(h.active, ['session-one', null]);
  assert.equal(h.sessions.at(-1), null);
  // Socket.IO sets connected=true, replays recovered packets, then emits connect.
  h.socket.connected = true;
  h.events.emit('remote-control:started', session('sharer'));
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  h.events.emit('connect');
  h.events.emit('remote-control:started', session('sharer'));
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  await flush();
  assert.equal(h.injected.length, 1);
  assert.deepEqual(h.active, ['session-one', null]);
  await h.start('sharer', 'session-two');
  assert.equal(h.sessions.at(-1)?.sessionId, 'session-two');
  h.lifecycle.dispose();
});

test('controller sends no offline input and an explicit fresh request is required after reconnect', async () => {
  const h = harness();
  await h.start('controller');
  h.lifecycle.send(input);
  h.disconnect();
  h.lifecycle.send(input);
  h.socket.connected = true;
  h.events.emit('connect');
  h.lifecycle.send(input);
  assert.equal(h.sent.filter(item => item.event === 'remote-control:input').length, 1);
  assert.equal(h.active.length, 0);
  h.lifecycle.dispose();
});

test('stop during helper startup wins over a late ready response and discards subsequent input', async () => {
  const h = harness();
  const ready = deferred<boolean>();
  h.setEnable(() => ready.promise);
  await h.start('sharer');
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  assert.equal(h.injected.length, 1, 'startup input is handed to the bounded native ready queue');
  h.lifecycle.stop();
  ready.resolve(true);
  await flush();
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  assert.equal(h.injected.length, 1);
  assert.deepEqual(h.active, ['session-one', null]);
  assert.ok(h.sessions.every(state => state === null));
  h.lifecycle.dispose();
});

test('an old activation or input failure cannot terminate a newer session', async () => {
  const h = harness();
  const ready = deferred<boolean>();
  const accepted = deferred<boolean>();
  h.setEnable(id => id === 'session-one' ? ready.promise : Promise.resolve(true));
  h.setAccept(() => accepted.promise);
  await h.start('sharer');
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  h.lifecycle.stop();
  await h.start('sharer', 'session-two');
  ready.resolve(false);
  accepted.resolve(false);
  await flush();
  assert.equal(h.sessions.at(-1)?.sessionId, 'session-two');
  assert.deepEqual(h.active, ['session-one', null, 'session-two']);
  h.lifecycle.dispose();
});

test('cancellation, foreign rooms and foreign input cannot authorize native control', async () => {
  const h = harness();
  h.lifecycle.expectStart('sharer', approved);
  h.lifecycle.cancelExpectedStart();
  h.events.emit('remote-control:started', session('sharer'));
  assert.equal(h.active.length, 0);
  h.lifecycle.expectStart('sharer', approved);
  h.events.emit('remote-control:started', { ...session('sharer'), roomId: 'elsewhere' });
  assert.equal(h.active.length, 0);
  h.events.emit('remote-control:started', session('sharer', 'session-two'));
  await flush();
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  h.events.emit('remote-control:stopped', { sessionId: 'session-one' });
  assert.equal(h.injected.length, 0);
  assert.equal(h.sessions.at(-1)?.sessionId, 'session-two');
  h.lifecycle.dispose();
});

test('sharing requires the one approved request, connection and member, including after reconnect', async () => {
  const h = harness();
  assert.equal(h.lifecycle.expectStart('sharer'), false);
  assert.equal(h.lifecycle.expectStart('sharer', approved), true);
  const grant = session('sharer');
  for (const changed of [{ requestId: 'old' }, { requestId: undefined }, { controllerSocketId: 'other' },
      { controllerUserId: 'other' }, { controllerUserId: undefined }]) {
    h.events.emit('remote-control:started', { ...grant, ...changed });
    h.events.emit('remote-control:input', { sessionId: grant.sessionId, input });
    assert.equal(h.active.length, 0);
    assert.equal(h.injected.length, 0);
  }
  h.events.emit('remote-control:started', grant);
  await flush();
  assert.deepEqual(h.active, ['session-one']);
  h.disconnect();
  h.socket.connected = true;
  h.events.emit('connect');
  h.events.emit('remote-control:started', grant);
  await flush();
  assert.deepEqual(h.active, ['session-one', null]);
  h.lifecycle.dispose();
});

test('input rejection and emergency stop both revoke the helper and report the cause', async () => {
  const h = harness();
  await h.start('sharer');
  h.setAccept(async () => false);
  h.events.emit('remote-control:input', { sessionId: 'session-one', input });
  await flush();
  assert.deepEqual(h.active, ['session-one', null]);
  assert.match(h.notices.at(-1)!, /远程输入不可用/);
  await h.start('sharer', 'session-two');
  h.emergency('helper failure');
  assert.equal(h.active.at(-1), null);
  assert.equal(h.notices.at(-1), 'helper failure');
  h.lifecycle.dispose();
  assert.equal(h.events.eventNames().length, 0);
  h.emergency('ignored');
  assert.equal(h.notices.at(-1), 'helper failure');
});

test('an activation failure surfaces the reason reported by the main process', async () => {
  const h = harness();
  h.setEnable(async () => false);
  h.setActivationFailure('紧急停止快捷键已被其他程序占用');
  await h.start('sharer');
  // 授权失败时必须同时撤销本地组件（active 追加 null），不能留下半开的控制通道。
  assert.deepEqual(h.active, ['session-one', null]);
  assert.equal(h.sessions.at(-1), null);
  assert.equal(h.notices.at(-1), '紧急停止快捷键已被其他程序占用');
  h.lifecycle.dispose();
});

test('ordinary remote-control approval rejects an unsolicited uacControl upgrade and explicit UAC approval scopes secure-desktop state to that session', async () => {
  const h = harness();
  assert.equal(h.lifecycle.expectStart('sharer', approved), true);
  h.events.emit('remote-control:started', { ...session('sharer'), desktopInput: 1, desktopSync: 1, uacControl: 1 });
  await flush();
  assert.equal(h.active.length, 0, 'sharer must never activate UAC service when B did not approve UAC');
  assert.equal(h.sent.some(item => item.event === 'remote-control:stop'), true);

  h.sent.length = 0;
  assert.equal(h.lifecycle.expectStart('sharer', { ...approved, uacControl: 1 }), true);
  h.events.emit('remote-control:started', { ...session('sharer', 'session-uac'), desktopInput: 1, desktopSync: 1, uacControl: 1 });
  await flush();
  assert.deepEqual(h.active, ['session-uac']);
  assert.deepEqual(h.activeUac, [1]);

  h.emitSecureDesktop({ sessionId: 'session-uac', active: true, kind: 'uac' });
  assert.deepEqual(h.secureStates, [true]);
  assert.ok(h.sent.some(item => item.event === 'remote-control:secure-desktop' && item.args[0]?.active === true));
  h.lifecycle.stop();
  assert.deepEqual(h.secureStates, [true, false]);
  assert.deepEqual(h.active, ['session-uac', null]);
  h.lifecycle.dispose();
});
