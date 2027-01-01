import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { peers } from '../src/features/media/ms';
import { mobileReceiver } from '../src/features/remote-control/mobileReceiver';
import { registerRemoteControlSocketHandlers } from '../src/features/remote-control/socketHandlers';
import { RemoteControlRegistry } from '../src/features/remote-control/remoteControl';
import { registerAccountsSocketHandlers } from '../src/features/accounts/socketHandlers';

function fixture() {
  const userPlatforms = new Map<string, string>();
  const broadcasts: string[] = [];
  const messages: { to: string; event: string; payload: any }[] = [];
  const socket = (id: string) => ({
    id,
    connected: true,
    data: {} as any,
    handlers: new Map<string, (...args: any[]) => void>(),
    on(event: string, fn: (...args: any[]) => void) {
      // Socket.IO runs every listener, including independent disconnect
      // cleanups for pending motion, mobile grants and mouse mode.
      const previous = this.handlers.get(event);
      this.handlers.set(event, previous ? (...args) => {
        previous(...args);
        fn(...args);
      } : fn);
    },
    emit(event: string, payload: any) {
      messages.push({ to: id, event, payload });
    },
  });
  const mobile = socket('mobile');
  const desktop = socket('desktop');
  const stranger = socket('stranger');
  const sockets = new Map([
    [mobile.id, mobile],
    [desktop.id, desktop],
    [stranger.id, stranger],
  ]);
  const io: any = {
    sockets: { sockets },
    to: (id: string) => ({
      emit: (event: string, payload: any) => messages.push({ to: id, event, payload }),
    }),
  };
  const receiverCapabilities = new Set<string>(['desktop']);
  const ids = ['request', 'session'];
  const registry = new RemoteControlRegistry(() => ids.shift()!);
  const members = new Set(['mobile', 'desktop', 'stranger']);
  const allowed = { value: true };
  const sharing = { value: true };
  const cancelled: any[] = [];
  const stopped: any[] = [];
  const deps: any = {
    userPlatforms,
    broadcastRoomMembers: (roomId: string) => broadcasts.push(roomId),
    roomMembers: new Map([['room', members]]),
    remoteControlCapabilities: receiverCapabilities,
    isSharingScreen: () => sharing.value,
    isRemoteControlAllowed: () => allowed.value,
    remoteControls: registry,
    io,
    userNames: new Map(),
    publicUserId: (id: string) => id,
    emitRemoteRequestCancelled: (request: any, reason: string) =>
      cancelled.push({ request, reason }),
    emitRemoteControlStopped: (session: any, reason: string) => stopped.push({ session, reason }),
  };
  for (const peer of sockets.values())
    registerRemoteControlSocketHandlers({ ...deps, socket: peer });
  const call = (peer: typeof mobile, event: string, payload: any) => {
    let reply: any;
    peer.handlers.get(event)!(payload, (value: any) => {
      reply = value;
    });
    return reply;
  };
  const request = (peer = mobile, target = desktop.id) =>
    call(peer, 'remote-control:request', { roomId: 'room', sharerSocketId: target });
  const accept = () =>
    call(desktop, 'remote-control:respond', { requestId: 'request', accepted: true });
  const register = (
    peer: typeof mobile,
    platform: unknown,
    receiver: unknown,
    controller: unknown,
  ) => {
    const userNames = new Map<string, string>();
    const userAvatars = new Map<string, string | null>();
    const accountSockets = new Map<string, string>();
    registerAccountsSocketHandlers({
      socket: peer,
      io,
      accounts: { accountForToken: () => ({ id: peer.id, username: peer.id, avatarUrl: null }) },
      accountSockets,
      userNames,
      userAvatars,
      userClientIds: new Map(),
      userPlatforms,
      remoteControlCapabilities: receiverCapabilities,
      socketAvatarPayload: (_: any, payload: any) => payload,
      cleanupDisconnectedPeer: () => {},
      migrateLegacyIdentity: () => {},
      stmtMigrateLegacyOwnersByName: { run: () => ({ changes: 0 }) },
      stmtUpdateOwnerName: { run: () => ({ changes: 0 }) },
      stmtGetRooms: { all: () => [] },
      emitAvatarPayload: () => {},
      sanitizeProfileAvatar: () => null,
      refreshProfileViews: () => {},
      voiceCounts: () => ({}),
    } as any);
    return call(peer, 'user:register', {
      authToken: 'synthetic-token',
      platform,
      remoteControlSupported: receiver,
      remoteControlControllerSupported: controller,
    });
  };
  return {
    mobile,
    desktop,
    stranger,
    registry,
    userPlatforms,
    broadcasts,
    receiverCapabilities,
    members,
    allowed,
    sharing,
    cancelled,
    stopped,
    messages,
    call,
    request,
    accept,
    register,
  };
}

function desktopPair(request: number | undefined, accept: number | undefined, phone = false) {
  const f = fixture();
  f.register(f.mobile, phone ? 'mobile' : 'desktop', !phone, true);
  f.register(f.desktop, 'desktop', true, false);
  assert.ok(f.call(f.mobile, 'remote-control:request', {
    roomId: 'room', sharerSocketId: 'desktop', desktopInput: 1, desktopSync: request,
  }).ok);
  assert.ok(f.call(f.desktop, 'remote-control:respond', {
    requestId: 'request', accepted: true, desktopInput: 1, desktopSync: accept,
  }).ok);
  return f;
}

test('desktop pause is private, negotiated, scoped to the approved grant and drops queued motion', async () => {
  const event = 'remote-control:desktop-state';
  const paused = { sessionId: 'session', cycle: 1, phase: 'paused' };
  const restoring = { ...paused, phase: 'restoring' };
  const fence = { type: 'held', keys: [], buttons: 0, desktopResume: 1 };
  for (const f of [desktopPair(1, undefined), desktopPair(undefined, 1), desktopPair(1, 1, true)]) {
    assert.ok(f.messages.filter(m => m.event === 'remote-control:started').every(m => !m.payload.desktopSync));
    f.call(f.desktop, event, paused);
    f.call(f.mobile, 'remote-control:input', { sessionId: 'session', input: fence });
    assert.ok(!f.messages.some(m => m.event === event || m.event === 'remote-control:input'));
  }
  const f = desktopPair(1, 1);
  assert.deepEqual(f.messages.filter(m => m.event === 'remote-control:started').map(m => m.payload.desktopSync), [1, 1]);
  const conn = Object.assign(new EventEmitter(), { transport: Object.assign(new EventEmitter(), { writable: false }) });
  Object.assign(f.desktop, { conn });
  const report = (state: unknown) => f.call(f.desktop, event, state);
  const input = (input: unknown) => f.call(f.mobile, 'remote-control:input', { sessionId: 'session', input });
  const key = { type: 'key', code: 'KeyE', down: true };
  f.call(f.stranger, event, paused);
  f.call(f.mobile, event, paused);
  report(null);
  report(restoring);
  report({ ...paused, cycle: 2 });
  report({ ...paused, sessionId: 'old' });
  f.allowed.value = false;
  report(paused);
  f.allowed.value = true;
  assert.equal(f.messages.filter(m => m.event === event).length, 0);
  input(key);
  input({ type: 'pointer', x: .1, y: .2 });
  report({ ...paused, extra: 'discard' });
  report(paused);
  assert.equal(conn.listenerCount('drain'), 0);
  conn.transport.writable = true;
  conn.emit('drain');
  await Promise.resolve();
  input(key);
  input(fence);
  report(restoring);
  input({ ...fence, desktopResume: 2 });
  input({ ...fence, keys: ['KeyE'] });
  input(key);
  report({ ...paused, cycle: 2 });
  input(fence);
  report({ ...restoring, cycle: 2 });
  input(fence);
  input({ ...key, down: false });
  const resume = { ...fence, desktopResume: 2 };
  input(resume);
  input(resume);
  input({ ...key, repeatPress: 1 });
  input(key);
  f.registry.stop('session', 'desktop');
  report({ ...paused, cycle: 3 });
  assert.deepEqual(f.messages.filter(m => m.event === event), [
    paused, restoring, { ...paused, cycle: 2 }, { ...restoring, cycle: 2 },
  ].map(payload => ({ to: f.mobile.id, event, payload })));
  assert.deepEqual(f.messages.filter(m => m.event === 'remote-control:input').map(m => m.payload.input), [key, resume, key]);
});

test('the one recovery snapshot cannot be starved by the pre-pause input rate limit', () => {
  const f = desktopPair(1, 1);
  const accept = (input: any) => f.registry.authorizeInput('session', f.mobile.id, 5000, input);
  const motion = { type: 'pointer', x: 0, y: .1 };
  for (let i = 0; i < 240; ++i) assert.ok(accept(motion));
  assert.equal(accept(motion), null);
  for (const phase of ['paused', 'restoring']) f.call(f.desktop, 'remote-control:desktop-state',
    { sessionId: 'session', cycle: 1, phase });
  const fence = { type: 'held', keys: [], buttons: 0, desktopResume: 1 };
  assert.ok(accept(fence));
  assert.equal(accept(fence), null);
  assert.equal(accept(motion), null);
});

test('only the approved PC sharer can report mouse mode to the controller, with no extra fields', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 10);
  const f = fixture();
  const event = 'remote-control:mouse-mode';
  f.register(f.mobile, 'desktop', true, true);
  f.register(f.desktop, 'desktop', true, false);
  assert.ok(f.call(f.mobile, 'remote-control:request',
    { roomId: 'room', sharerSocketId: 'desktop', desktopInput: 1 }).ok);
  assert.ok(f.call(f.desktop, 'remote-control:respond',
    { requestId: 'request', accepted: true, desktopInput: 1 }).ok);
  const report = { sessionId: 'session', relative: true, name: 'ignored' };
  f.call(f.stranger, event, report);
  f.call(f.mobile, event, report);
  f.call(f.desktop, event, { ...report, sessionId: 'stale' });
  f.call(f.desktop, event, { ...report, relative: 1 });
  f.call(f.desktop, event, report);
  f.call(f.desktop, event, report);
  f.call(f.desktop, event, { ...report, relative: false });
  f.call(f.desktop, event, report);
  f.call(f.desktop, event, { ...report, relative: false });
  t.mock.timers.tick(100);
  f.registry.stop('session', 'desktop');
  f.call(f.desktop, event, report);
  assert.deepEqual(f.messages.filter(m => m.event === event), [true, false].map(relative => ({
    to: 'mobile', event, payload: { sessionId: 'session', relative },
  })));
});

test('game input requires an approved, mutually capable desktop pair and never admits orphan repeats', () => {
  for (const [controller, request, accept, enabled] of [
    ['desktop', 1, 1, true], ['desktop', undefined, 1, false],
    ['desktop', 1, true, false], ['mobile', 1, 1, false],
  ] as const) {
    const f = fixture();
    f.register(f.mobile, controller, controller === 'desktop', true);
    f.register(f.desktop, 'desktop', true, false);
    assert.equal(f.call(f.mobile, 'remote-control:request', {
      roomId: 'room', sharerSocketId: 'desktop', desktopInput: request,
    }).ok,true);
    assert.equal(f.call(f.desktop,'remote-control:respond',{
      requestId:'request',accepted:true,desktopInput:accept,
    }).ok,true);
    const announcements=f.messages.filter(m=>m.event==='remote-control:started');
    assert.deepEqual(announcements.map(m=>m.payload.desktopInput),enabled?[1,1]:[undefined,undefined]);
    const send=(input:unknown,who=f.mobile)=>f.call(who,'remote-control:input',{sessionId:'session',input});
    const move={type:'pointer',relative:1,x:-12,y:17}, held={type:'held',keys:[],buttons:0};
    const key={type:'key',code:'KeyW',down:true};
    send(move,f.stranger); send(move); send({...move,x:0.2}); send({...held,buttons:8});
    send({...key,repeatPress:1}); send(key); send({...key,repeatPress:1}); send(held); send({...key,repeatPress:1});
    send({...key,down:false});
    assert.deepEqual(f.messages.filter(m=>m.event==='remote-control:input').map(m=>m.payload.input),
      enabled?[move,key,{...key,repeatPress:1},held]:[key,{...key,down:false}]);
  }
});

test('touch requires negotiated phone to Windows control and a valid contact sequence', () => {
  const first = { id: 31, x: .1, y: .2 };
  const second = { id: 0, x: .8, y: .8 };
  for (const nativeTouch of [undefined, true, 1]) {
    const f = fixture();
    f.register(f.mobile, 'mobile', false, true);
    f.register(f.desktop, 'desktop', true, false);
    assert.equal(f.request().ok, true);
    assert.equal(f.call(f.desktop, 'remote-control:respond', {
      requestId: 'request', accepted: true, nativeTouch,
    }).ok, true);
    const started = f.messages.filter(m => m.event === 'remote-control:started');
    assert.deepEqual(started.map(m => m.payload.nativeTouch), nativeTouch === 1 ? [1, 1] : [undefined, undefined]);
    const send = (phase: string, contacts: any[], who = f.mobile) =>
      f.call(who, 'remote-control:input', { sessionId: 'session', input: { type: 'touch', phase, contacts } });
    send('move', [first]);
    send('start', [first], f.stranger);
    send('start', [first, first]);
    send('start', [{ ...first, x: NaN }]);
    send('start', [{ ...first, id: 32 }]);
    send('start', [{ ...first, ignored: true }]);
    send('start', [first, second]);
    send('move', [first]);
    send('move', [second, first]);
    send('end', [first]);
    send('cancel', [first]);
    send('cancel', []);
    send('move', [first]);
    const received = f.messages.filter(m => m.event === 'remote-control:input');
    assert.deepEqual(received.map(m => m.payload.input.phase),
      nativeTouch === 1 ? ['start', 'start', 'move', 'end', 'cancel'] : []);
    if (nativeTouch === 1) {
      assert.deepEqual(received[0].payload.input.contacts, [first]);
      const grant = f.registry.getSession('session')!;
      const accept = (phase: 'start' | 'move' | 'end', contacts: typeof first[]) =>
        f.registry.authorizeInput('session', 'mobile', Date.now() + 2000, { type: 'touch', phase, contacts });
      assert.equal(accept('start', [first]), grant);
      for (let i = 0; i < 239; i++) assert.equal(accept('move', [first]), grant);
      assert.equal(accept('move', [first]), null);
      assert.equal(accept('end', []), grant);
      assert.equal(accept('end', []), null);
    }
  }
});

test('a congested desktop receives the final drag position before finger-up, no stale motion on cancel', () => {
  const f = fixture();
  f.register(f.mobile, 'mobile', false, true);
  f.register(f.desktop, 'desktop', true, false);
  const conn = Object.assign(new EventEmitter(), {
    transport: Object.assign(new EventEmitter(), { writable: false }),
  });
  Object.assign(f.desktop, { conn });
  f.request();
  f.call(f.desktop, 'remote-control:respond', { requestId: 'request', accepted: true, nativeTouch: 1 });
  const send = (phase: string, x?: number) => f.call(f.mobile, 'remote-control:input', {
    sessionId: 'session', input: { type: 'touch', phase, contacts: x === undefined ? [] : [{ id: 0, x, y: .5 }] },
  });
  send('start', .1);
  send('move', .2);
  send('move', .3);
  send('end');
  send('start', .5);
  send('move', .6);
  send('cancel');
  assert.deepEqual(f.messages.filter(m => m.event === 'remote-control:input')
    .map(({ payload: { input } }) => [input.phase, input.contacts[0]?.x]), [
    ['start', .1], ['move', .3], ['end', undefined], ['start', .5], ['cancel', undefined],
  ]);
  assert.equal(conn.listenerCount('drain'), 0);
});

test('mobile controller registration is separate from desktop receiver registration', () => {
  const f = fixture();
  assert.equal(f.register(f.mobile, 'mobile', true, true).ok, true);
  assert.equal(f.mobile.data.remoteControlControllerSupported, true);
  assert.equal(f.receiverCapabilities.has('mobile'), false);
  f.register(f.desktop, 'desktop', true, undefined);
  assert.equal(f.receiverCapabilities.has('desktop'), true);
  assert.equal(f.desktop.data.remoteControlControllerSupported, false);
});

test('controller capability is strict boolean and a recognized platform', () => {
  for (const [platform, controller] of [
    ['mobile', 'true'],
    ['unknown', true],
    [null, true],
    ['desktop', false],
  ]) {
    const f = fixture();
    f.register(f.mobile, platform, false, controller);
    assert.equal(f.mobile.data.remoteControlControllerSupported, false);
  }
});

test('disconnect revokes controller capability and valid idempotent registration renegotiates it', () => {
  const f = fixture();
  f.register(f.mobile, 'mobile', false, true);
  f.mobile.handlers.get('disconnect')!();
  assert.equal(f.mobile.data.remoteControlControllerSupported, false);
  f.call(f.mobile, 'user:register', {
    authToken: 'synthetic-token',
    platform: 'mobile',
    remoteControlControllerSupported: true,
  });
  assert.equal(f.mobile.data.remoteControlControllerSupported, true);
});

test('legacy desktop controller still works without a new registration field', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.receiverCapabilities.add('mobile');
  assert.equal(f.request().ok, true);
  assert.equal(f.accept().ok, true);
  assert.equal(
    f.messages.find((m) => m.to === 'mobile' && m.event === 'remote-control:started')?.payload.role,
    'controller',
  );
});

test('controller-only mobile requests desktop control but must wait for desktop acceptance', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.mobile.data.remoteControlControllerSupported = true;
  const request = f.request();
  assert.equal(request.ok, true);
  f.call(f.mobile, 'remote-control:input', {
    sessionId: 'session',
    input: { type: 'pointer', x: 0, y: 0 },
  });
  assert.equal(
    f.messages.some((m) => m.event === 'remote-control:input'),
    false,
  );
  assert.equal(f.accept().ok, true);
  assert.equal(
    f.messages.find((m) => m.event === 'remote-control:started')?.payload.requestId,
    'request',
  );
  f.call(f.mobile, 'remote-control:input', {
    sessionId: 'session',
    input: { type: 'button', button: 'left', down: true, x: 0, y: 0 },
  });
  f.call(f.mobile, 'remote-control:input', {
    sessionId: 'session',
    input: { type: 'button', button: 'left', down: false, x: 0, y: 0 },
  });
  assert.deepEqual(
    f.messages.filter((m) => m.event === 'remote-control:input').map((m) => m.payload.input.down),
    [true, false],
  );
});

test('controller-only mobile cannot become a receiver and unsupported controllers are refused', () => {
  const f = fixture();
  f.mobile.data.remoteControlControllerSupported = true;
  assert.equal(f.request(f.desktop, 'mobile').ok, false);
  assert.equal(f.request(f.stranger).ok, false);
  f.members.delete('mobile');
  assert.equal(f.request().ok, false);
});

test('capability, sharing and permission are rechecked before acceptance', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const revoke of ['controller', 'receiver', 'sharing', 'permission']) {
    const f = fixture();
    f.mobile.data.remoteControlControllerSupported = true;
    assert.equal(f.request().ok, true);
    if (revoke === 'controller') f.mobile.data.remoteControlControllerSupported = false;
    if (revoke === 'receiver') f.receiverCapabilities.delete('desktop');
    if (revoke === 'sharing') f.sharing.value = false;
    if (revoke === 'permission') f.allowed.value = false;
    assert.equal(f.accept().ok, false);
    assert.equal(f.cancelled.length, 1);
    assert.equal(
      f.messages.some((m) => m.event === 'remote-control:started'),
      false,
    );
  }
});

test('input cannot cross participants and revoked controller/receiver stops a live session', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const revoke of ['controller', 'receiver']) {
    const f = fixture();
    f.mobile.data.remoteControlControllerSupported = true;
    f.request();
    f.accept();
    const payload = { sessionId: 'session', input: { type: 'pointer', x: 0.3, y: 0 } };
    f.call(f.stranger, 'remote-control:input', payload);
    assert.equal(
      f.messages.some((m) => m.event === 'remote-control:input'),
      false,
    );
    if (revoke === 'controller') f.mobile.data.remoteControlControllerSupported = false;
    else f.receiverCapabilities.delete('desktop');
    f.call(f.mobile, 'remote-control:input', payload);
    assert.equal(f.stopped.length, 1);
    assert.equal(
      f.messages.some((m) => m.event === 'remote-control:input'),
      false,
    );
  }
});

test('cancelled and declined requests never create sessions', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.mobile.data.remoteControlControllerSupported = true;
  f.request();
  assert.equal(f.call(f.mobile, 'remote-control:cancel', { requestId: 'request' }).ok, true);
  assert.equal(f.accept().ok, false);
  const g = fixture();
  g.mobile.data.remoteControlControllerSupported = true;
  g.request();
  assert.equal(
    g.call(g.desktop, 'remote-control:respond', { requestId: 'request', accepted: false }).ok,
    true,
  );
  assert.equal(
    g.messages.some((m) => m.event === 'remote-control:started'),
    false,
  );
});

test('idempotent capability changes revoke a legacy receiver without affecting independent controller support', () => {
  const f = fixture();
  f.register(f.desktop, 'desktop', true, true);
  f.call(f.desktop, 'user:register', {
    authToken: 'synthetic-token',
    platform: 'desktop',
    remoteControlSupported: false,
    remoteControlControllerSupported: true,
  });
  assert.equal(f.receiverCapabilities.has('desktop'), false);
  assert.equal(f.desktop.data.remoteControlControllerSupported, true);
  f.call(f.desktop, 'user:register', {
    authToken: 'synthetic-token',
    platform: 'desktop',
    remoteControlSupported: true,
    remoteControlControllerSupported: false,
  });
  assert.equal(f.receiverCapabilities.has('desktop'), true);
  assert.equal(f.desktop.data.remoteControlControllerSupported, false);
});

function phoneFixture(t: import('node:test').TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.userPlatforms.set('mobile', 'mobile');
  const producer = {
    id: 'p1', kind: 'video', closed: false, appData: { type: 'screen' }, observer: new EventEmitter(),
  };
  const peer = { roomId: 'room', producers: new Map([['p1', producer]]) };
  peers.set('mobile', peer as any);
  t.after(() => { peers.delete('mobile'); });
  const toggle = (enabled: boolean, producerId = 'p1', roomId = 'room') =>
    f.call(f.mobile, 'remote-control:mobile-receiver', { roomId, producerId, enabled });
  const ask = () => f.request(f.desktop, 'mobile');
  const agree = () => f.call(f.mobile, 'remote-control:respond', { requestId: 'request', accepted: true });
  const lease = () => f.call(f.mobile, 'remote-control:mobile-lease', { sessionId: 'session' });
  return { ...f, toggle, ask, agree, lease, peer, producer };
}

test('Android is discoverable only for its own live, explicitly enabled screen', t => {
  const f = phoneFixture(t);
  assert.equal(f.ask().ok, false);
  assert.equal(f.toggle(true, 'foreign').ok, false);
  assert.equal(f.toggle(true, 'p1', 'other-room').ok, false);
  f.producer.appData.type = 'screen-audio';
  assert.equal(f.toggle(true).ok, false);
  f.producer.appData.type = 'screen';
  f.allowed.value = false;
  assert.equal(f.toggle(true).ok, false);
  f.allowed.value = true;
  f.members.delete('mobile');
  assert.equal(f.toggle(true).ok, false);
  f.members.add('mobile');
  assert.equal(f.toggle(true).ok, true);
  assert.equal(f.toggle(true).ok, true);
  assert.deepEqual(f.broadcasts, ['room']);
  assert.equal(mobileReceiver(f.mobile as any, 'room')?.producerId, 'p1');
  assert.equal(mobileReceiver({ ...f.mobile } as any, 'room'), undefined);
  assert.equal(f.receiverCapabilities.has('mobile'), false);
  assert.equal(f.ask().ok, true);
  assert.equal(f.messages.at(-1)?.payload.producerId, 'p1');
  assert.equal(f.lease().ok, false);
  f.toggle(false, 'stale');
  assert.equal(f.cancelled.length, 0);
  f.toggle(false);
  assert.equal(f.cancelled.length, 1);
  assert.equal(f.agree().ok, false);
  assert.equal(f.broadcasts.length, 2);
  assert.equal(f.producer.observer.listenerCount('close'), 0);
});

test('only the approved desktop can commit bounded Unicode edits into an opted-in phone', t => {
  const f = phoneFixture(t);
  f.userPlatforms.set('desktop', 'desktop');
  f.toggle(true);
  assert.equal(f.ask().ok, true);
  const send = (text: string, controller = f.desktop) =>
    f.call(controller, 'remote-control:input', { sessionId: 'session', input: { type: 'text', text } });
  send('太早');
  f.call(f.mobile, 'remote-control:respond', { requestId: 'request', accepted: true, textInput: 1 });
  assert.deepEqual(f.messages.filter(m => m.event === 'remote-control:started').map(m => m.payload.textInput), [1, 1]);
  send('未经授权', f.stranger);
  for (const invalid of ['', '长'.repeat(257), '换行\n', '\ud800', '\u0000', '\u202e']) send(invalid);
  send('中文输入，测试🙂');
  f.toggle(false);
  send('太晚');
  assert.deepEqual(f.messages.filter(m => m.event === 'remote-control:input').map(m => m.payload.input), [
    { type: 'text', text: '中文输入，测试🙂' },
  ]);
});

test('desktop input reaches an approved Android receiver, with a bounded session lease', t => {
  const f = phoneFixture(t);
  const input = { sessionId: 'session', input: { type: 'button', button: 'left', x: .4, y: .5, down: true } };
  const press = () => f.call(f.desktop, 'remote-control:input', input);
  f.toggle(true);
  assert.equal(f.ask().ok, true);
  press();
  assert.equal(f.messages.some(m => m.event === 'remote-control:input'), false);
  assert.equal(f.agree().ok, true);
  assert.equal(f.messages.at(-1)?.payload.producerId, 'p1');
  assert.equal(f.messages.at(-1)?.payload.role, 'sharer');
  f.call(f.desktop, 'remote-control:input', { sessionId: 'session', input: { type: 'text', text: '旧版' } });
  assert.equal(f.messages.some(m => m.event === 'remote-control:input'), false);
  press();
  assert.deepEqual(f.messages.at(-1), { to: 'mobile', event: 'remote-control:input', payload: input });
  assert.equal(f.call(f.stranger, 'remote-control:mobile-lease', { sessionId: 'session' }).ok, false);
  t.mock.timers.tick(6000);
  assert.equal(f.lease().ok, true);
  t.mock.timers.tick(6000);
  assert.ok(f.registry.getSession('session'));
  t.mock.timers.tick(2200);
  assert.equal(f.registry.getSession('session'), undefined);
  assert.equal(f.stopped.length, 1);
  assert.equal(f.lease().ok, false);
  press();
  assert.equal(f.messages.filter(m => m.event === 'remote-control:input').length, 1);
});

test('a replacement screen does not inherit a phone grant or a pending gesture', t => {
  const f = phoneFixture(t);
  f.toggle(true);
  f.ask();
  f.agree();
  f.peer.producers.set('p2', { ...f.producer, id: 'p2', observer: new EventEmitter() });
  f.peer.producers.delete('p1');
  f.producer.observer.emit('close');
  assert.equal(f.stopped.length, 1);
  assert.equal(f.lease().ok, false);
  assert.equal(f.ask().ok, false);
  assert.equal(f.toggle(true, 'p2').ok, true);
  f.mobile.handlers.get('disconnect')!();
  assert.equal(mobileReceiver(f.mobile as any, 'room'), undefined);
  assert.equal(f.ask().ok, false);
});

test('server grants uacControl only on explicit sharer desktop approval and isolates secure-desktop reports to that session', () => {
  const f = fixture();
  f.userPlatforms.set('desktop', 'desktop');
  f.userPlatforms.set('stranger', 'desktop');
  f.receiverCapabilities.add('stranger');

  const req = f.call(f.stranger, 'remote-control:request', {
    roomId: 'room',
    sharerSocketId: 'desktop',
    desktopInput: 1,
    desktopSync: 1,
  });
  assert.equal(req.ok, true);

  // Ordinary approval without uacControl never grants uacControl.
  const ordinary = f.call(f.desktop, 'remote-control:respond', {
    requestId: 'request',
    accepted: true,
    desktopInput: 1,
    desktopSync: 1,
  });
  assert.equal(ordinary.ok, true);
  const ordinaryStart = f.messages.find(m => m.to === 'stranger' && m.event === 'remote-control:started');
  assert.equal(ordinaryStart?.payload.uacControl, undefined);
  f.desktop.handlers.get('remote-control:secure-desktop')!({ sessionId: 'session', active: true, kind: 'uac' });
  assert.equal(f.messages.some(m => m.event === 'remote-control:secure-desktop'), false);

  // Explicit UAC approval binds uacControl: 1 strictly to that session.
  const f2 = fixture();
  f2.userPlatforms.set('desktop', 'desktop');
  f2.userPlatforms.set('stranger', 'desktop');
  f2.receiverCapabilities.add('stranger');
  assert.equal(
    f2.call(f2.stranger, 'remote-control:request', {
      roomId: 'room',
      sharerSocketId: 'desktop',
      desktopInput: 1,
      desktopSync: 1,
    }).ok,
    true,
  );
  assert.equal(
    f2.call(f2.desktop, 'remote-control:respond', {
      requestId: 'request',
      accepted: true,
      desktopInput: 1,
      desktopSync: 1,
      uacControl: 1,
    }).ok,
    true,
  );
  assert.equal(f2.messages.find(m => m.to === 'stranger' && m.event === 'remote-control:started')?.payload.uacControl, 1);
  assert.equal(f2.messages.find(m => m.to === 'desktop' && m.event === 'remote-control:started')?.payload.uacControl, 1);

  // Other room members cannot report secure desktop or inject input.
  f2.mobile.handlers.get('remote-control:secure-desktop')!({ sessionId: 'session', active: true, kind: 'uac' });
  assert.equal(f2.messages.some(m => m.event === 'remote-control:secure-desktop'), false);
  f2.mobile.handlers.get('remote-control:input')!({
    sessionId: 'session',
    input: { type: 'button', button: 'left', down: true, x: 0.4, y: 0.6 },
  });
  assert.equal(f2.messages.some(m => m.event === 'remote-control:input'), false);

  // Approved sharer relays secure-desktop state to the approved controller.
  f2.desktop.handlers.get('remote-control:secure-desktop')!({ sessionId: 'session', active: true, kind: 'uac' });
  assert.deepEqual(
    f2.messages.find(m => m.to === 'stranger' && m.event === 'remote-control:secure-desktop')?.payload,
    { sessionId: 'session', active: true, kind: 'uac' },
  );

  // Stop immediately revokes further input.
  f2.call(f2.desktop, 'remote-control:stop', { sessionId: 'session' });
  f2.stranger.handlers.get('remote-control:input')!({
    sessionId: 'session',
    input: { type: 'button', button: 'left', down: true, x: 0.4, y: 0.6 },
  });
  assert.equal(f2.messages.some(m => m.event === 'remote-control:input'), false);
});
