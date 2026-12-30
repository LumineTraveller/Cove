import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createPeer, peers } from '../src/features/media/ms';
import { registerMediaSocketHandlers, type RegisterMediaSocketHandlersDependencies } from '../src/features/media/socketHandlers';
import { createVoiceService, type CreateVoiceServiceDependencies } from '../src/features/voice/voiceService';
import { markScreenReplacement } from '../src/features/media/screenPublication';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function setup(t: any, overrides: Partial<RegisterMediaSocketHandlersDependencies> = {}) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const socket = { id: 'media-lifecycle', connected: true, on: (event: string, fn: any) => handlers.set(event, fn), emit() {} };
  const peer = createPeer(socket.id);
  peer.roomId = 'room';
  const events: string[] = [];
  const payloads: Array<{ event: string; payload: any }> = [];
  const io = { to: () => ({ emit: (event: string, payload: any) => { events.push(event); payloads.push({ event, payload }); } }), emit() {} };
  const voiceRooms = new Map([['room', new Set([socket.id, 'listener'])]]);
  const shared = { socket, io, voiceRooms, broadcastRoomMembers() {}, isSocketMuted: () => false, stopRemoteControlForSocket() {}, removeAnnotationMember() {}, endAnnotationSessionForSocket() {}, closePeerConsumer() {} };
  registerMediaSocketHandlers({ ...shared, onDemandMediaType: () => null, syncOnDemandProducer() {}, findProducerOwner: () => null, ...overrides } as unknown as RegisterMediaSocketHandlersDependencies);
  const voice = createVoiceService({ ...shared, selfMutedVoiceMembers: new Set(), userNames: new Map(), userAvatars: new Map(), publicUserId: (id: string) => id, emitAvatarPayload() {} } as unknown as CreateVoiceServiceDependencies);
  t.after(() => peers.delete(socket.id));
  return { handlers, socket, peer, events, payloads, voice, voiceRooms };
}

function producer(id = 'producer') {
  const result = Object.assign(new EventEmitter(), { id, kind: 'audio', appData: { type: 'mic' }, closed: false, observer: new EventEmitter(), pause: async () => {}, close() { result.closed = true; result.observer.emit('close'); } });
  return result;
}

test('a screen repair needs fresh NACKs, a current subscription and the publisher cooldown', async t => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const origin = createPeer('repair-source');
  origin.roomId = 'room';
  const screen = producer('repair-video');
  screen.kind = 'video';
  screen.appData.type = 'screen';
  origin.producers.set(screen.id, screen as never);
  const s = setup(t, {
    findProducerOwner: id => id === screen.id
      ? { peer: origin, producer: screen as never, socketId: 'repair-source' } : null,
  });
  t.after(() => peers.delete('repair-source'));
  let calls = 0;
  let nacks = 1;
  const viewer = {
    id: 'mine', kind: 'video', producerId: screen.id, closed: false, paused: false, producerPaused: false,
    getStats: async () => [{ nackCount: nacks }],
    requestKeyFrame: async () => { ++calls; },
  };
  s.peer.consumers.set(viewer.id, viewer as never);
  const repair = (consumerId = viewer.id) => s.handlers.get('ms:request-screen-keyframe')!({ consumerId });
  await repair('other');
  viewer.paused = true;
  await repair();
  viewer.paused = false;
  origin.roomId = 'another';
  await repair();
  origin.roomId = 'room';
  await repair();
  assert.equal(calls, 0);
  now += 3001;
  nacks = 4;
  await Promise.all([repair(), repair()]);
  assert.equal(calls, 1);
  const second = { ...viewer, id: 'second' };
  s.peer.consumers.set(second.id, second as never);
  await repair(second.id);
  assert.equal(calls, 1, 'two consumers cannot double the publication rate');
  now += 3001;
  await repair();
  assert.equal(calls, 1, 'cannot reuse old loss evidence');
  now += 3001;
  const pending = deferred<{ nackCount: number }[]>();
  viewer.getStats = () => pending.promise;
  const stale = repair();
  s.peer.consumers.delete(viewer.id);
  pending.resolve([{ nackCount: 12 }]);
  await stale;
  assert.equal(calls, 1);
  await repair(second.id);
  assert.equal(calls, 2);
});

test('startup repair is limited to a recent AV1 enhancement layer transition on the current desktop', async t => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const origin = createPeer('svc-origin');
  origin.roomId = 'room';
  t.after(() => peers.delete('svc-origin'));
  const screen = Object.assign(producer('layered'), { kind: 'video',
    rtpParameters: { codecs: [{ mimeType: 'video/AV1' }], encodings: [{ scalabilityMode: 'L1T2' }] } });
  screen.appData.type = 'screen';
  origin.producers.set(screen.id, screen as never);
  const s = setup(t, {
    mediaRouter: { canConsume: () => true } as any,
    findProducerOwner: () => ({ peer: origin, producer: screen as never, socketId: 'svc-origin' }),
  });
  let calls = 0;
  const viewer = Object.assign(new EventEmitter(), {
    id: 'first', kind: 'video', type: 'svc', producerId: screen.id, appData: {}, rtpParameters: {},
    observer: new EventEmitter(), closed: false, paused: false, producerPaused: false, close() {},
    currentLayers: { spatialLayer: 0, temporalLayer: 1 },
    getStats: async () => [{ packetCount: 120, packetsLost: 0, nackCount: 0, score: 10 }],
    requestKeyFrame: async () => { ++calls; },
  });
  s.peer.recvTransport = { closed: false, consume: async () => viewer } as any;
  await s.handlers.get('ms:consume')!({ producerId: screen.id, rtpCapabilities: {} },
    (r: any) => assert.equal(r.id, viewer.id));
  const repair = () => s.handlers.get('ms:request-screen-keyframe')!({ consumerId: viewer.id, reason: 'startup' });
  await repair();
  viewer.observer.emit('layerschange', { spatialLayer: 0, temporalLayer: 0 });
  await repair();
  assert.equal(calls, 0);
  viewer.observer.emit('layerschange', viewer.currentLayers);
  now += 300;
  await Promise.all([repair(), repair()]);
  assert.equal(calls, 1);
  now += 3_100;
  viewer.observer.emit('layerschange', viewer.currentLayers);
  await repair();
  assert.equal(calls, 1, 'later switches never re-arm the startup allowance');
});

test('screen closure only forwards replacement intent matching its registered publication', async t => {
  const s = setup(t, { onDemandMediaType: () => 'screen', isSharingScreen: () => false });
  const screen = producer('screen');
  screen.kind = 'video';
  Object.assign(screen.appData, { type: 'screen', shareSessionId: 'share-1', publicationAttempt: 1 });
  s.peer.sendTransport = { id: 'send', closed: false, produce: async () => screen } as any;
  await s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'video', rtpParameters: {}, appData: screen.appData }, () => {});
  s.handlers.get('ms:close-producer')!({ producerId: screen.id, shareSessionId: 'share-1', replacing: true });
  assert.deepEqual(s.payloads.find(item => item.event === 'ms:producer-closed')?.payload,
    { producerId: screen.id, peerId: s.socket.id, sourceType: 'screen', shareSessionId: 'share-1', replacing: true });
});

test('a wrong replacement session cannot turn an explicit producer close into automatic viewing', async t => {
  const s = setup(t, { onDemandMediaType: () => 'screen', isSharingScreen: () => false });
  const screen = producer('screen');
  Object.assign(screen.appData, { type: 'screen', shareSessionId: 'share-1' });
  s.peer.sendTransport = { id: 'send', closed: false, produce: async () => screen } as any;
  await s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'video', rtpParameters: {}, appData: screen.appData }, () => {});
  s.handlers.get('ms:close-producer')!({ producerId: screen.id, shareSessionId: 'different', replacing: true });
  assert.equal(s.payloads.find(item => item.event === 'ms:producer-closed')?.payload.replacing, false);
});

test('consumer close carries replacement metadata even when it precedes the producer notice', async t => {
  const owner = createPeer('screen-owner'); owner.roomId = 'room';
  t.after(() => peers.delete('screen-owner'));
  const screen = producer('screen');
  Object.assign(screen.appData, { type: 'screen', shareSessionId: 'share-1' });
  owner.producers.set(screen.id, screen as any);
  const consumer = Object.assign(new EventEmitter(), { id: 'consumer', closed: false, kind: 'video', rtpParameters: {}, appData: {}, close() {} });
  const s = setup(t, { mediaRouter: { canConsume: () => true } as any,
    findProducerOwner: () => ({ socketId: 'screen-owner', peer: owner, producer: screen as any }) });
  let closed: any;
  s.socket.emit = ((event: string, payload: any) => { if (event === 'ms:consumer-closed') closed = payload; }) as any;
  s.peer.recvTransport = { closed: false, consume: async () => consumer } as any;
  await s.handlers.get('ms:consume')!({ producerId: screen.id, rtpCapabilities: {} }, () => {});
  markScreenReplacement(screen, 'share-1');
  consumer.emit('producerclose');
  assert.equal(closed?.shareSessionId, 'share-1');
  assert.equal(closed?.replacing, true);
  assert.equal(closed?.producerId, screen.id);
});

test('a pending produce cannot resurrect media after leaving and rejoining voice', async t => {
  const s = setup(t);
  const pending = deferred<any>();
  s.peer.sendTransport = { id: 'send', closed: false, produce: () => pending.promise } as any;
  let result: any;
  const operation = s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'audio', rtpParameters: {}, appData: { type: 'mic' } }, (r: any) => { result = r; });
  s.voice.handleVoiceLeave(s.socket.id, 'room');
  s.voiceRooms.get('room')!.add(s.socket.id);
  const stale = producer();
  pending.resolve(stale);
  await operation;
  assert.equal(stale.closed, true);
  assert.equal(s.peer.producers.size, 0);
  assert.ok(result.error);
  assert.equal(s.events.includes('ms:new-producer'), false);
});

test('produce paused for on-demand viewing cannot announce after voice leave', async t => {
  const s = setup(t);
  const pending = deferred<void>();
  const stale = producer();
  // A screen producer is paused asynchronously before it is announced.
  stale.appData.type = 'screen';
  stale.pause = () => pending.promise;
  registerMediaSocketHandlers({ socket: s.socket, io: { to: () => ({ emit: (event: string) => s.events.push(event) }) }, voiceRooms: s.voiceRooms, onDemandMediaType: () => 'screen', broadcastRoomMembers() {}, isSocketMuted: () => false, isSharingScreen: () => false, stopRemoteControlForSocket() {}, endAnnotationSessionForSocket() {}, syncOnDemandProducer() {} } as unknown as RegisterMediaSocketHandlersDependencies);
  s.peer.sendTransport = { id: 'send', closed: false, produce: async () => stale } as any;
  let result: any;
  const operation = s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'video', rtpParameters: {}, appData: { type: 'screen' } }, (r: any) => { result = r; });
  await Promise.resolve();
  s.voice.handleVoiceLeave(s.socket.id, 'room');
  pending.resolve();
  await operation;
  assert.ok(result.error);
  assert.equal(s.events.includes('ms:new-producer'), false);
});

test('late consume/close requests after peer cleanup are safe', async t => {
  const s = setup(t);
  peers.delete(s.socket.id);
  let result: any;
  await s.handlers.get('ms:consume')!({ producerId: 'gone', rtpCapabilities: {} }, (r: any) => { result = r; });
  assert.ok(result.error);
  assert.doesNotThrow(() => s.handlers.get('ms:close-producer')!({ producerId: 'gone' }));
});

test('DTLS connection failure is reported to the requesting client', async t => {
  const s = setup(t);
  s.peer.sendTransport = { id: 'send', closed: false, connect: async () => { throw new Error('DTLS failed'); } } as any;
  let result: any;
  await s.handlers.get('ms:connect-transport')!({ transportId: 'send', dtlsParameters: {} }, (r: any) => { result = r; });
  assert.match(result?.error ?? '', /DTLS failed/);
});

test('successful publication still supports legacy produce before voice join', async t => {
  const s = setup(t);
  s.voiceRooms.get('room')!.delete(s.socket.id);
  const live = producer();
  s.peer.sendTransport = { id: 'send', closed: false, produce: async () => live } as any;
  let result: any;
  await s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'audio', rtpParameters: {}, appData: { type: 'mic' } }, (r: any) => { result = r; });
  assert.deepEqual(result, { producerId: live.id });
  assert.equal(s.peer.producers.get(live.id), live);
  assert.equal(s.events.includes('ms:new-producer'), true);
});

test('disconnect while publish is pending discards the old socket operation', async t => {
  const s = setup(t);
  const pending = deferred<any>();
  s.peer.sendTransport = { id: 'send', closed: false, produce: () => pending.promise } as any;
  let result: any;
  const operation = s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'audio', rtpParameters: {}, appData: { type: 'mic' } }, (r: any) => { result = r; });
  s.socket.connected = false;
  const stale = producer();
  pending.resolve(stale);
  await operation;
  assert.equal(stale.closed, true);
  assert.ok(result.error);
  assert.equal(s.peer.producers.size, 0);
});

test('failed initial screen pause cleans up the unacknowledged producer', async t => {
  const s = setup(t);
  const stale = producer();
  stale.appData.type = 'screen';
  stale.pause = async () => { throw new Error('worker pause failed'); };
  registerMediaSocketHandlers({ socket: s.socket, io: { to: () => ({ emit: (event: string) => s.events.push(event) }) }, voiceRooms: s.voiceRooms, onDemandMediaType: () => 'screen', broadcastRoomMembers() {}, isSocketMuted: () => false, isSharingScreen: () => false, stopRemoteControlForSocket() {}, endAnnotationSessionForSocket() {}, syncOnDemandProducer() {} } as unknown as RegisterMediaSocketHandlersDependencies);
  s.peer.sendTransport = { id: 'send', closed: false, produce: async () => stale } as any;
  let result: any;
  await s.handlers.get('ms:produce')!({ transportId: 'send', kind: 'video', rtpParameters: {}, appData: { type: 'screen' } }, (r: any) => { result = r; });
  assert.match(result.error, /worker pause failed/);
  assert.equal(stale.closed, true);
  assert.equal(s.peer.producers.size, 0);
  assert.equal(s.events.includes('ms:new-producer'), false);
});

function transport(id: string) {
  return Object.assign(new EventEmitter(), { id, closed: false, close() { this.closed = true; } });
}

test('out-of-order transport allocation never replaces the newest request', async t => {
  const first = deferred<any>();
  const second = deferred<any>();
  let calls = 0;
  const s = setup(t, { mediaRouter: { createWebRtcTransport: () => (++calls === 1 ? first.promise : second.promise) } as any });
  let oldResult: any;
  let newResult: any;
  const oldOperation = s.handlers.get('ms:create-transport')!({ direction: 'send' }, (r: any) => { oldResult = r; });
  const newOperation = s.handlers.get('ms:create-transport')!({ direction: 'send' }, (r: any) => { newResult = r; });
  const fresh = transport('new');
  second.resolve(fresh);
  await newOperation;
  const stale = transport('old');
  first.resolve(stale);
  await oldOperation;
  assert.equal(s.peer.sendTransport, fresh);
  assert.equal(fresh.closed, false);
  assert.equal(stale.closed, true);
  assert.ok(oldResult.error);
  assert.equal(newResult.id, 'new');
});

test('pending transport allocation is discarded after voice leave/rejoin', async t => {
  const pending = deferred<any>();
  const s = setup(t, { mediaRouter: { createWebRtcTransport: () => pending.promise } as any });
  let result: any;
  const operation = s.handlers.get('ms:create-transport')!({ direction: 'recv' }, (r: any) => { result = r; });
  s.voice.handleVoiceLeave(s.socket.id, 'room');
  s.voiceRooms.get('room')!.add(s.socket.id);
  const stale = transport('old');
  pending.resolve(stale);
  await operation;
  assert.equal(stale.closed, true);
  assert.equal(s.peer.recvTransport, null);
  assert.ok(result.error);
});

for (const action of ['leave', 'switch-room', 'replace-transport', 'owner-switch-room'] as const) {
  test(`pending consume is discarded after ${action}`, async t => {
    const pending = deferred<any>();
    const owner = createPeer('owner');
    owner.roomId = 'room';
    const source = producer();
    owner.producers.set(source.id, source as any);
    t.after(() => peers.delete('owner'));
    const s = setup(t, { mediaRouter: { canConsume: () => true } as any, findProducerOwner: () => ({ socketId: 'owner', peer: owner, producer: source as any }) });
    s.peer.recvTransport = { id: 'recv', closed: false, consume: () => pending.promise } as any;
    let result: any;
    const operation = s.handlers.get('ms:consume')!({ producerId: source.id, rtpCapabilities: {} }, (r: any) => { result = r; });
    if (action === 'leave') s.voice.handleVoiceLeave(s.socket.id, 'room');
    if (action === 'switch-room') s.peer.roomId = 'other';
    if (action === 'replace-transport') s.peer.recvTransport = transport('new-recv') as any;
    if (action === 'owner-switch-room') owner.roomId = 'other';
    const stale = Object.assign(transport('consumer'), { producerId: source.id });
    pending.resolve(stale);
    await operation;
    assert.equal(stale.closed, true);
    assert.equal(s.peer.consumers.size, 0);
    assert.ok(result.error);
  });
}

test('resume errors and missing consumer return failure ACKs', async t => {
  const s = setup(t);
  let result: any;
  await s.handlers.get('ms:resume-consumer')!({ consumerId: 'gone' }, (r: any) => { result = r; });
  assert.match(result.error, /consumer not found/);
  s.peer.consumers.set('consumer', { closed: false, resume: async () => { throw new Error('resume failed'); } } as any);
  await s.handlers.get('ms:resume-consumer')!({ consumerId: 'consumer' }, (r: any) => { result = r; });
  assert.match(result.error, /resume failed/);
});

test('resume cannot ACK success after voice leave', async t => {
  const s = setup(t);
  const pending = deferred<void>();
  s.peer.consumers.set('consumer', { closed: false, resume: () => pending.promise } as any);
  let result: any;
  const operation = s.handlers.get('ms:resume-consumer')!({ consumerId: 'consumer' }, (r: any) => { result = r; });
  s.voice.handleVoiceLeave(s.socket.id, 'room');
  pending.resolve();
  await operation;
  assert.ok(result.error);
});

async function restartFixture(t: any, restartIce?: () => Promise<any>, direction = 'send', purpose?: string) {
  let rotations = 0;
  const transport = Object.assign(new EventEmitter(), {
    id: `ice-${direction}-${purpose ?? 'voice'}`, closed: false, iceState: 'connected', dtlsState: 'connected',
    iceParameters: { usernameFragment: 'initial-user', password: 'initial-password', iceLite: true },
    iceCandidates: [], dtlsParameters: {}, sctpParameters: {},
    close() { this.closed = true; },
    async restartIce() { rotations++; return restartIce ? restartIce() : { usernameFragment: `rotation-${rotations}`, password: 'test-secret', iceLite: true }; },
  });
  const s = setup(t, { mediaRouter: { createWebRtcTransport: async () => transport } as any });
  let created: any;
  await s.handlers.get('ms:create-transport')!({ direction, purpose }, (value: any) => { created = value; });
  assert.equal(created?.iceRestart?.version, 1);
  assert.match(created.iceRestart.sessionId, /^[a-f\d-]{36}$/i);
  const request = { transportId: transport.id, roomId: 'room', sessionId: created.iceRestart.sessionId, sequence: 1 };
  const restart = async (changes: Record<string, unknown> = {}) => {
    let result: any;
    await s.handlers.get('ms:restart-ice')!({ ...request, ...changes }, (value: any) => { result = value; });
    return result;
  };
  return { ...s, transport, created, request, restart, rotations: () => rotations };
}

for (const [direction, purpose] of [['send', undefined], ['recv', undefined], ['send', 'screen']])
  test(`ICE restart advertises an opaque session for its exact ${purpose ?? direction} transport`, async t => {
    const f = await restartFixture(t, undefined, direction, purpose);
    const result = await f.restart();
    assert.equal(result.ok, true);
    assert.equal(result.transportId, f.transport.id);
    assert.equal(result.sessionId, f.created.iceRestart.sessionId);
    assert.equal(result.sequence, 1);
    assert.equal(result.iceParameters.usernameFragment, 'rotation-1');
    assert.equal(f.rotations(), 1);
    assert.equal(result.error, undefined);
  });

test('ICE restart duplicate sequence reuses one pending rotation and its completed result', async t => {
  const pending = deferred<any>();
  const f = await restartFixture(t, () => pending.promise);
  const first = f.restart();
  const duplicate = f.restart();
  assert.equal(f.rotations(), 1);
  assert.deepEqual(await f.restart({ sequence: 2 }), { ok: false, code: 'BUSY' });
  pending.resolve({ usernameFragment: 'rotated', password: 'test-secret', iceLite: true });
  assert.deepEqual(await first, await duplicate);
  assert.deepEqual(await f.restart(), await first);
  assert.equal(f.rotations(), 1);
});

test('ICE restart cannot reuse a main transport retained across voice leave/rejoin', async t => {
  const f = await restartFixture(t);
  f.voice.handleVoiceLeave(f.socket.id, 'room');
  f.voiceRooms.get('room')!.add(f.socket.id);
  assert.equal(f.peer.sendTransport, f.transport);
  assert.equal(f.transport.closed, false);
  assert.deepEqual(await f.restart(), { ok: false, code: 'SESSION_EXPIRED' });
  assert.equal(f.rotations(), 0);
});

for (const change of ['leave', 'replace', 'disconnect'])
  test(`ICE restart rejects a late worker result after ${change}`, async t => {
    const pending = deferred<any>();
    const f = await restartFixture(t, () => pending.promise);
    const operation = f.restart();
    if (change === 'leave') f.voice.handleVoiceLeave(f.socket.id, 'room');
    else if (change === 'replace') f.peer.sendTransport = { id: 'replacement', closed: false } as any;
    else f.socket.connected = false;
    pending.resolve({ usernameFragment: 'rotated', password: 'test-secret', iceLite: true });
    const result = await operation;
    assert.equal(result.ok, false);
    assert.equal(result.iceParameters, undefined);
    assert.equal(f.rotations(), 1);
  });

test('ICE restart rejects malformed requests and missing callbacks without throwing or rotating', async t => {
  const f = await restartFixture(t);
  assert.doesNotThrow(() => f.handlers.get('ms:restart-ice')!(null));
  assert.doesNotThrow(() => f.handlers.get('ms:restart-ice')!({}));
  assert.deepEqual(await f.restart({ sequence: 0 }), { ok: false, code: 'BAD_REQUEST' });
  assert.deepEqual(await f.restart({ sequence: 1.5 }), { ok: false, code: 'BAD_REQUEST' });
  assert.deepEqual(await f.restart({ roomId: 'other-room' }), { ok: false, code: 'SESSION_MISMATCH' });
  assert.equal(f.rotations(), 0);
});

test('a silent screen needs current producer progress; stale ownership cannot authorize a reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1_000, packets = 5, polls = 0;
  t.mock.method(performance, 'now', () => now);
  const origin = createPeer('flow-test');
  origin.roomId = 'room';
  const screen = Object.assign(producer('screen'), { kind: 'video', getStats: async () => {
    polls++;
    return [{ ssrc: 123, packetCount: packets }];
  } });
  screen.appData.type = 'screen';
  origin.producers.set(screen.id, screen as never);
  const s = setup(t, {
    findProducerOwner: id => id === screen.id
      ? { peer: origin, producer: screen as never, socketId: 'flow-test' } : null,
  });
  t.after(() => peers.delete('flow-test'));
  const viewer = { id: 'mine', kind: 'video', producerId: screen.id, closed: false, paused: false, producerPaused: false };
  s.peer.consumers.set(viewer.id, viewer as never);
  const probe = async (id: string, step?: () => void) => {
    const replies: boolean[] = [];
    const pending = s.handlers.get('ms:check-screen-flow')!({ consumerId: id },
      (r: { active: boolean }) => replies.push(r.active));
    await Promise.resolve();
    step?.();
    t.mock.timers.tick(440);
    await pending;
    assert.equal(replies.length, 1);
    return replies[0];
  };
  assert.equal(await probe('unknown'), false);
  assert.equal(polls, 0);
  assert.equal(await probe('mine'), false);
  assert.equal(await probe('mine'), false);
  assert.equal(polls, 2);
  now += 5_000;
  assert.equal(await probe('mine', () => { packets += 4; }), true);
  now += 5_000;
  assert.equal(await probe('mine', () => { packets += 14; origin.roomId = 'another'; }), false);
  assert.equal(polls, 5);
});
