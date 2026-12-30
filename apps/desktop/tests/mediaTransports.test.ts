import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { EventEmitter } from 'node:events';
import { renderToString } from 'react-dom/server';
import { useScreenViewing } from '../src/features/media/screen/useScreenViewing';
import { beginScreenVideoRepair, repairingScreenVideo } from '../src/features/media/transport/screenPlayout';
import { useMediaTransports } from '../src/features/media/transport/useMediaTransports';
import { awaitingScreenVideo, screenDownlink, supportScreenDownlink } from '../src/features/media/transport/screenDownlink';

const ref = (current: any) => ({ current });
function fixture() {
  const events: string[] = [];
  const handlers = new Map<string, Set<Function>>();
  const consumer = {
    id: 'consumer-1', track: { kind: 'video', readyState: 'live' }, closed: false,
    close() {
      this.closed = true;
      for (const handler of handlers.get('close') ?? []) handler();
    },
    on(name: string, handler: Function) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(handler);
    },
    off(name: string, handler: Function) { handlers.get(name)?.delete(handler); },
    getStats: async () => new Map(),
    rtpReceiver: { playoutDelayHint: undefined },
  };
  let resumeReply: ((value?: unknown) => void) | undefined;
  const deps: any = {
    screen: null,
    deviceRef: ref({ rtpCapabilities: {} }),
    recvTransport: ref({ closed: false, consume: async () => consumer }),
    sendTransport: ref(null), mediaGeneration: ref(1),
    socket: {
      connected: true,
      emit(event: string, payload: any, reply: (value?: unknown) => void) {
        events.push(event);
        if (event === 'ms:consume') reply({ id: consumer.id });
        if (event === 'ms:resume-consumer') resumeReply = reply;
      },
    },
    consumerByProducer: ref(new Map()), pendingProducers: ref(new Set()),
    consumers: ref(new Map()), remoteAudioOutputs: ref(new Map()),
    audioEls: ref(new Map()), screenStreams: ref(new Map()),
    availableScreensRef: ref(new Map()),
    refreshScreenPlayback() {},
    setRemoteScreen(value: any) {
      deps.screen = typeof value === 'function' ? value(deps.screen) : value;
      events.push('screen-ready');
    },
    setScreenReceiveHasAudio() {},
    detachAnalyser() {},
    removeRemoteApplicationAudio() {},
  };
  let api!: ReturnType<typeof useMediaTransports>;
  function Harness() { api = useMediaTransports(deps); return null; }
  renderToString(React.createElement(Harness));
  return { api, deps, consumer, events, reply: (value?: unknown) => resumeReply!(value) };
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function installStream(t: any) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true, value: class {
      constructor(readonly tracks: any[] = []) {}
      addTrack(track: any) { if (!this.tracks.includes(track)) this.tracks.push(track); }
      removeTrack(track: any) { const index = this.tracks.indexOf(track); if (index >= 0) this.tracks.splice(index, 1); }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
      getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'MediaStream', previous);
    else delete (globalThis as any).MediaStream;
  });
}

test('desktop prepares screen before resume and still awaits the acknowledgement', async t => {
  installStream(t);
  const f = fixture();
  let finished = false;
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' })
    .then(value => { finished = true; return value; });
  await flush();
  assert.deepEqual(f.events, ['ms:consume', 'screen-ready', 'ms:resume-consumer']);
  assert.equal(finished, false);
  assert.ok(f.deps.screen.stream);
  f.reply({});
  assert.equal(await pending, true);
});

test('the current publisher controls smoothing and either remote-control override takes priority', async t => {
  installStream(t);
  const f = fixture();
  const screen = { socketId: 'peer-1', videoProducerId: 'producer-1', smoothPlayback: true, remoteControlActive: false };
  f.deps.availableScreensRef.current.set(screen.socketId, screen);
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' });
  await flush();
  f.reply({});
  assert.equal(await pending, true);
  assert.equal(f.consumer.rtpReceiver.playoutDelayHint, .035);
  f.api.setScreenRemoteControl(screen.socketId);
  assert.equal(f.consumer.rtpReceiver.playoutDelayHint, null);
  screen.remoteControlActive = true;
  f.api.setScreenRemoteControl(null);
  assert.equal(f.consumer.rtpReceiver.playoutDelayHint, null);
  screen.remoteControlActive = false;
  f.api.refreshScreenPlayback(screen.socketId);
  assert.equal(f.consumer.rtpReceiver.playoutDelayHint, .035);
  screen.smoothPlayback = false;
  f.api.refreshScreenPlayback(screen.socketId);
  assert.equal(f.consumer.rtpReceiver.playoutDelayHint, null);
  f.consumer.close();
});

for (const order of [['video', 'audio'], ['audio', 'video']]) {
  test(`screen sound and picture retain one stream with ${order.join('-first-')} arrival`, async t => {
    installStream(t);
    const oldAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
    Object.defineProperty(globalThis, 'Audio', { configurable: true, value: class {
      muted = false; volume = 1; srcObject = null; play() { return Promise.resolve(); } pause() {}
    } });
    t.after(() => oldAudio ? Object.defineProperty(globalThis, 'Audio', oldAudio) : Reflect.deleteProperty(globalThis, 'Audio'));
    const f = fixture();
    const consumers: any[] = [], options: any[] = [];
    f.deps.screenReceiveVolumeRef = ref(1);
    f.deps.masterOutputGain = ref(null);
    f.deps.socket.emit = (event: string, payload: any, ack: (value: any) => void) => {
      if (event === 'ms:consume') ack({ id: payload.producerId });
      else if (event === 'ms:resume-consumer') ack({});
    };
    f.deps.recvTransport.current.consume = async (value: any) => {
      options.push(value);
      const kind = value.id === 'video' ? 'video' : 'audio';
      const observer = new EventEmitter();
      const consumer = Object.assign(new EventEmitter(), { id: value.id, kind, closed: false,
        observer, track: { kind, readyState: 'live' }, getStats: async () => new Map(),
        close() { this.closed = true; observer.emit('close'); },
      });
      consumers.push(consumer); return consumer;
    };
    let sourceStream: any;
    const gain = { gain: { value: 1 }, connect() {}, disconnect() {} };
    f.deps.ensureAudioCtx = () => ({ destination: {}, resume: async () => {}, createGain: () => gain,
      createMediaStreamSource: (stream: any) => { sourceStream = stream; return { connect: () => gain, disconnect() {} }; },
    });
    for (const kind of order)
      assert.equal(await f.api.consumeProducer(kind, 'peer-1', kind, { type: kind === 'video' ? 'screen' : 'screen-audio' }), true);
    const stream = f.deps.screen.stream;
    assert.equal(sourceStream, stream);
    assert.equal(stream.getVideoTracks().length, 1);
    assert.equal(stream.getAudioTracks().length, 1);
    assert.deepEqual(options.map(value => value.streamId), ['screen-peer-1', 'screen-peer-1']);
    consumers.find(consumer => consumer.kind === 'audio').close();
    assert.equal(stream.getAudioTracks().length, 0);
    assert.equal(f.deps.screen.stream, stream);
    consumers.find(consumer => consumer.kind === 'video').close();
    assert.equal(f.deps.screen, null);
    for (const output of f.deps.remoteAudioOutputs.current.values()) output.close();
  });
}

test('a video-only repair keeps the live sound stream until a successor takes ownership', async t => {
  installStream(t);
  const f = fixture();
  const audio = { kind: 'audio', readyState: 'live' } as MediaStreamTrack;
  const video = { kind: 'video', readyState: 'live' } as MediaStreamTrack;
  const other = { kind: 'video', readyState: 'live' } as MediaStreamTrack;
  const stream = new MediaStream([audio]);
  f.deps.screenStreams.current.set('peer-1', stream);
  const observer = new EventEmitter();
  Object.assign(f.consumer, { kind: 'video', track: video, observer });
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' });
  await flush();
  f.reply({});
  assert.equal(await pending, true);
  assert.equal(f.deps.screen.stream, stream);
  assert.equal(beginScreenVideoRepair(stream, other), undefined);
  const release = beginScreenVideoRepair(stream, video)!;
  assert.equal(repairingScreenVideo(audio, video), true);
  assert.equal(repairingScreenVideo(audio, other), false);
  observer.emit('close');
  assert.deepEqual(stream.getTracks(), [audio]);
  assert.equal(f.deps.screen?.stream, stream);
  stream.addTrack(other);
  release(true);
  assert.equal(repairingScreenVideo(audio, other), false, 'a pending clock never masks the next detach');
  assert.equal(repairingScreenVideo(audio), true);
  const finish = beginScreenVideoRepair(stream, other)!;
  release();
  assert.equal(repairingScreenVideo(audio, other), true, 'a stale repair cannot release its successor');
  finish();
  assert.equal(repairingScreenVideo(audio), false);
});

test('resume rejection removes the early attached screen and permits retry', async t => {
  installStream(t);
  const f = fixture();
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' });
  await flush();
  f.reply({ error: 'resume failed' });
  assert.equal(await pending, false);
  assert.equal(f.consumer.closed, true);
  assert.equal(f.deps.screen, null);
  assert.equal(f.deps.consumers.current.size, 0);
  assert.equal(f.deps.consumerByProducer.current.size, 0);
  assert.equal(f.deps.pendingProducers.current.size, 0);
  assert.ok(f.events.includes('ms:close-consumer'));
});

test('stale resume cannot remove a newer screen for the same peer', async t => {
  installStream(t);
  const f = fixture();
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' });
  await flush();
  const newerStream = {};
  f.deps.mediaGeneration.current++;
  f.deps.screenStreams.current.set('peer-1', newerStream);
  f.deps.screen = { socketId: 'peer-1', stream: newerStream };
  f.deps.consumerByProducer.current.set('producer-1', 'new-consumer');
  f.reply({});
  assert.equal(await pending, false);
  assert.equal(f.deps.screen.stream, newerStream);
  assert.equal(f.deps.consumerByProducer.current.get('producer-1'), 'new-consumer');
});

test('failed local consume closes the already-created server consumer', async () => {
  const f = fixture();
  f.deps.recvTransport.current.consume = async () => { throw new Error('negotiation failed'); };
  assert.equal(await f.api.consumeProducer('producer-1', 'peer-1', 'video', { type: 'screen' }), false);
  assert.ok(f.events.includes('ms:close-consumer'));
  assert.equal(f.deps.pendingProducers.current.size, 0);
});

test('stale screen-audio resume preserves newer live audio state and detaches old analyser', async t => {
  installStream(t);
  const f = fixture();
  const detached: string[] = [];
  f.deps.detachAnalyser = (id: string) => detached.push(id);
  f.deps.ensureAudioCtx = () => { throw new Error('headless audio unavailable'); };
  f.deps.setScreenReceiveHasAudio = (value: boolean) => { f.deps.hasAudio = value; };
  const pending = f.api.consumeProducer('producer-1', 'peer-1', 'audio', { type: 'screen-audio' });
  await flush();
  f.deps.mediaGeneration.current++;
  f.deps.consumers.current.set('new-consumer', {
    consumer: { id: 'new-consumer', closed: false }, sourceType: 'screen-audio',
  });
  f.reply({});
  assert.equal(await pending, false);
  assert.equal(f.deps.hasAudio, true);
  assert.deepEqual(detached, ['consumer-1']);
});

function viewing(f: ReturnType<typeof fixture>) {
  Object.assign(f.deps, {
    availableScreensRef: ref(new Map([
      ['peer-1', { socketId: 'peer-1', videoProducerId: 'producer-1', audioProducerId: 'audio-1' }],
      ['peer-2', { socketId: 'peer-2', videoProducerId: 'producer-2' }],
    ])),
    watchingScreenPeerRef: ref(null), setWatchingScreenPeer() {},
    videoCounterPrev: ref(null), receiveLossPrev: ref(null), screenProducer: ref(null),
    setStats() {}, consumeProducer: f.api.consumeProducer,
  });
  let api!: ReturnType<typeof useScreenViewing>;
  function Harness() { api = useScreenViewing(f.deps); return null; }
  renderToString(React.createElement(Harness));
  return api;
}

function receiverFixture() {
  const f = fixture();
  const view = viewing(f);
  const voice = f.deps.recvTransport.current;
  voice.observer = new EventEmitter();
  const events: string[] = [];
  let retry = () => {};
  const channel = {
    id: 'pair', closed: false, connectionState: 'connected',
    consume: voice.consume,
    close() { this.closed = true; events.push('close-pair'); },
  };
  supportScreenDownlink(voice, async (_current, fail) => {
    retry = fail;
    events.push('open-pair');
    return channel as any;
  });
  f.deps.socket.emit = (event: string, payload: any, callback: Function) => {
    if (event === 'ms:consume') {
      events.push(payload.screenTransportId ?? 'voice');
      callback({ id: f.consumer.id });
    } else if (event === 'ms:resume-consumer') callback({});
  };
  return { ...f, view, voice, channel, routeEvents: events, disconnect: () => retry() };
}

test('screen transport setup gates late audio, retains the pair and closes without touching voice', async t => {
  installStream(t);
  const f = receiverFixture();
  const watch = f.view.watchScreen('peer-2');
  assert.equal(awaitingScreenVideo(f.voice, 'peer-2'), true);
  assert.equal(await f.api.consumeProducer('audio-2', 'peer-2', 'audio', { type: 'screen-audio' }), false);
  await watch;
  assert.equal(awaitingScreenVideo(f.voice, 'peer-2'), false);
  assert.equal(screenDownlink(f.voice, 'peer-2'), f.channel);
  assert.equal(screenDownlink(f.voice, 'another'), f.voice);
  f.view.stopWatchingScreen();
  f.disconnect();
  assert.deepEqual(f.routeEvents, ['open-pair', 'pair', 'close-pair']);
  assert.equal(f.voice.closed, false);
  assert.equal(f.voice.observer.listenerCount('close'), 0);
});

test('a failed screen handshake falls back once on the same voice session', async t => {
  installStream(t);
  const f = receiverFixture();
  f.channel.consume = async () => { throw new Error('dedicated signalling failed'); };
  await f.view.watchScreen('peer-2');
  assert.deepEqual(f.routeEvents, ['open-pair', 'pair', 'close-pair', 'voice']);
  assert.equal(f.deps.watchingScreenPeerRef.current, 'peer-2');
  assert.equal(f.voice.closed, false);
  f.view.stopWatchingScreen();
});

test('a screen reconnect uses the original receiver after ICE recovery is exhausted', async t => {
  installStream(t);
  const f = receiverFixture();
  f.channel.consume = async () => ({ ...f.consumer, id: 'dedicated', observer: new EventEmitter() });
  await f.view.watchScreen('peer-2');
  f.disconnect();
  f.disconnect();
  await flush();
  assert.deepEqual(f.routeEvents, ['open-pair', 'pair', 'close-pair', 'voice']);
  assert.equal(f.deps.watchingScreenPeerRef.current, 'peer-2');
  assert.equal(f.voice.closed, false);
  f.view.stopWatchingScreen();
});

test('leaving while an extra channel is opening retires the response without starting a consumer', async () => {
  const f = receiverFixture();
  let resolve!: (value: any) => void;
  supportScreenDownlink(f.voice, () => new Promise(done => { resolve = done; }));
  const pending = f.view.watchScreen('peer-2');
  f.view.stopWatchingScreen();
  resolve(f.channel);
  await pending;
  assert.deepEqual(f.routeEvents, ['close-pair']);
  assert.equal(f.voice.closed, false);
  assert.equal(f.deps.watchingScreenPeerRef.current, null);
});

test('stop watching during consume ACK prevents late screen resurrection and closes server orphan', async t => {
  installStream(t);
  const f = fixture();
  const view = viewing(f);
  let reply!: Function;
  f.deps.socket.emit = (event: string, payload: any, callback: Function) => {
    f.events.push(event);
    if (event === 'ms:consume') reply = callback;
  };
  const pending = view.watchScreen('peer-1');
  view.stopWatchingScreen();
  reply({ id: 'consumer-1' });
  await pending;
  assert.equal(f.deps.watchingScreenPeerRef.current, null);
  assert.equal(f.deps.screen, null);
  assert.equal(f.deps.consumers.current.size, 0);
  assert.equal(f.events.includes('ms:resume-consumer'), false);
  assert.equal(f.events.includes('ms:close-consumer'), true);
});

test('cancelled watch continuation cannot clear a newer selected peer or subscribe old audio', async () => {
  const f = fixture();
  const requests: { peer: string; current: () => boolean; reply: (ok: boolean) => void }[] = [];
  f.api.consumeProducer = ((_id: string, peer: string, _kind: string, _data: any, current: () => boolean) =>
    new Promise<boolean>(reply => requests.push({ peer, current, reply }))) as any;
  const view = viewing(f);
  const first = view.watchScreen('peer-1');
  const second = view.watchScreen('peer-2');
  assert.equal(requests[0].current(), false);
  assert.equal(requests[1].current(), true);
  requests[0].reply(false);
  await first;
  assert.equal(f.deps.watchingScreenPeerRef.current, 'peer-2');
  assert.equal(requests.length, 2);
  requests[1].reply(true);
  await second;
});

for (const mode of ['default', 'adaptive', 'legacy', 'profile-legacy', 'storage-denied']) {
  test(`audio playout ${mode} selects the expected receiver policy`, async t => {
    installStream(t);
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const storage = {
      getItem(key: string) {
        if (mode === 'storage-denied') throw new Error('denied');
        if (mode === 'legacy' && key === 'cove:legacy-audio-playout') return '1';
        if (mode === 'adaptive' && key === 'cove:adaptive-audio-playout') return '1';
        return null;
      },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: storage,
        ...(mode === 'profile-legacy' ? { coveAudioLatencyProfile: 'legacy' } : {}),
      },
    });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else delete (globalThis as any).localStorage;
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else delete (globalThis as any).window;
    });
    const f = fixture();
    f.consumer.track.kind = 'audio';
    f.deps.ensureAudioCtx = () => { throw new Error('headless audio unavailable'); };
    const pending = f.api.consumeProducer('producer-1', 'peer-1', 'audio', { type: 'screen-audio' });
    await flush();
    assert.equal(
      f.consumer.rtpReceiver.playoutDelayHint,
      mode === 'adaptive' ? undefined : mode === 'legacy' || mode === 'profile-legacy' ? 0.08 : 0,
    );
    f.reply({});
    assert.equal(await pending, true);
    f.consumer.close();
  });
}

test('late announced screen audio uses the same cancellation guard as the picture', async () => {
  const f = fixture();
  const view = viewing(f);
  f.deps.watchingScreenPeerRef.current = 'peer-1';
  let reply!: Function;
  f.deps.socket.emit = (event: string, payload: any, callback: Function) => {
    f.events.push(event);
    if (event === 'ms:consume') reply = callback;
  };
  const pending = f.api.consumeProducer('audio-1', 'peer-1', 'audio',
    { type: 'screen-audio' }, view.captureWatchGuard('peer-1'));
  view.stopWatchingScreen();
  reply({ id: 'consumer-1' });
  assert.equal(await pending, false);
  assert.equal(f.events.includes('ms:resume-consumer'), false);
  assert.equal(f.deps.remoteAudioOutputs.current.size, 0);
  assert.equal(f.events.includes('ms:close-consumer'), true);
});

test('closing an old screen consumer never clears the replacement picture for the same peer', () => {
  const f = fixture();
  const view = viewing(f);
  const replacementStream = {};
  f.deps.availableScreensRef.current.set('peer-1', { socketId: 'peer-1', videoProducerId: 'producer-new' });
  f.deps.screenStreams.current.set('peer-1', replacementStream);
  f.deps.screen = { socketId: 'peer-1', stream: replacementStream };
  f.deps.consumers.current.set('consumer-old', {
    consumer: f.consumer, socketId: 'peer-1', producerId: 'producer-old', kind: 'video', sourceType: 'screen',
  });
  view.closeLocalConsumer('consumer-old', false);
  assert.equal(f.deps.screen?.stream, replacementStream);
  assert.equal(f.deps.screenStreams.current.get('peer-1'), replacementStream);
});

for (const order of ['close-first', 'new-first']) test(`desktop viewer follows a publication replacement: ${order}`, async () => {
  const f = fixture();
  const requests: string[] = [];
  f.api.consumeProducer = (async (id: string) => { requests.push(id); return true; }) as any;
  const view = viewing(f);
  f.deps.setAvailableScreens = () => {};
  const original = { socketId: 'peer-1', videoProducerId: 'old-video', shareSessionId: 'share-1', publicationAttempt: 1 };
  const next = { ...original, videoProducerId: 'new-video', publicationAttempt: 2 };
  view.storeAvailableScreen(original);
  await view.watchScreen('peer-1');
  const closed = () => view.screenPublicationClosed({ peerId: 'peer-1', producerId: 'old-video', shareSessionId: 'share-1', replacing: true });
  if (order === 'close-first') closed();
  view.storeAvailableScreen(next);
  if (order === 'new-first') closed();
  await flush();
  view.storeAvailableScreen(original); // late previous-attempt announcement
  assert.equal(f.deps.availableScreensRef.current.get('peer-1').videoProducerId, 'new-video');
  assert.deepEqual(requests, ['old-video', 'new-video']);
  assert.equal(f.deps.watchingScreenPeerRef.current, 'peer-1');
  view.stopWatchingScreen();
});

test('cancelling a new-first replacement while consume is pending releases the retained old stream reference', async () => {
  const f = fixture();
  let release!: (value: boolean) => void;
  let calls = 0;
  f.api.consumeProducer = (async () => ++calls === 1 ? true :
    await new Promise<boolean>(resolve => { release = resolve; })) as any;
  const view = viewing(f);
  f.deps.setAvailableScreens = () => {};
  const original = { socketId: 'peer-1', videoProducerId: 'old-video', shareSessionId: 'share-1', publicationAttempt: 1 };
  view.storeAvailableScreen(original);
  await view.watchScreen('peer-1');
  const oldStream = {};
  f.deps.screenStreams.current.set('peer-1', oldStream);
  f.deps.screen = { socketId: 'peer-1', stream: oldStream };
  f.deps.consumers.current.set('consumer-old', {
    consumer: f.consumer, socketId: 'peer-1', producerId: 'old-video', kind: 'video', sourceType: 'screen',
  });
  view.storeAvailableScreen({ ...original, videoProducerId: 'new-video', publicationAttempt: 2 });
  assert.equal(f.deps.screenStreams.current.has('peer-1'), true);
  view.stopWatchingScreen();
  assert.equal(f.deps.screenStreams.current.has('peer-1'), false);
  assert.equal(f.deps.screen, null);
  release(false);
  await flush();
  assert.equal(f.deps.watchingScreenPeerRef.current, null);
});

for (const state of ['stalled', 'slow-codec', 'paused', 'data-arrives', 'replaced', 'cancelled', 'unsupported', 'stats-interrupted',
  'retry-failed', 'late-stall', 'brief-stall', 'packet-loss', 'retransmission', 'static', 'low-fps', 'new-ssrc'] as const)
test(`screen frame protection handles ${state} without disturbing the paired audio`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  let reads = 0;
  let release!: () => void;
  installStream(t);
  const audio = { kind: 'audio', readyState: 'live' } as MediaStreamTrack;
  const audioStream = new MediaStream([f.consumer.track as MediaStreamTrack, audio]);
  let held = false;
  const observer = new EventEmitter();
  Object.assign(f.consumer, {
    observer,
    rtpReceiver: {
      transform: {}, track: { id: 'track-1' },
      async getStats() {
        reads++;
        if (state === 'unsupported' || (state === 'stats-interrupted' && reads === 4)) throw new Error('Stats not available');
        if (reads === 2 && state === 'cancelled') await new Promise<void>(resolve => { release = resolve; });
        if (['late-stall', 'brief-stall', 'packet-loss', 'retransmission', 'static', 'low-fps', 'new-ssrc', 'stats-interrupted'].includes(state)) {
          const progressing = reads < 3 || (state === 'brief-stall' && reads > 3);
          return new Map([[0, {
            type: 'inbound-rtp', kind: 'video', ssrc: state === 'new-ssrc' ? reads : 44,
            trackIdentifier: 'track-1', codecId: 'video-av1', timestamp: reads * 1000,
            packetsReceived: reads * 240, pliCount: state === 'static' ? 1 : reads * 4,
            packetsLost: state === 'packet-loss' ? reads : 0,
            nackCount: state === 'retransmission' ? reads : 0,
            framesReceived: reads * 120,
            framesDecoded: progressing ? reads * 120 : 240 + (state === 'low-fps' ? reads * 10 : Math.floor(reads / 2)),
          }]]);
        }
        return new Map([[0, {
          type: 'inbound-rtp', kind: 'video', ssrc: 44, trackIdentifier: 'track-1',
          packetsReceived: state === 'paused' ? 100 : 100 * reads, pliCount: 2 * reads,
          framesReceived: state === 'slow-codec' || state === 'data-arrives' && reads === 2 ? 1 : 0,
          framesDecoded: 0,
        }]]);
      },
    },
  });
  f.consumer.on('close', () => observer.emit('close'));
  const requests: string[] = [];
  f.api.consumeProducer = (async (id, peer, kind, _options, current, mode) => {
    requests.push(mode ?? kind);
    if (kind === 'audio') return true;
    if (mode === 'native') {
      assert.equal(current?.(), true);
      assert.equal(f.deps.screenStreams.current.get(peer), audioStream);
      held = repairingScreenVideo(audio, f.consumer.track as MediaStreamTrack);
      assert.equal(f.consumer.closed, true);
      return state !== 'retry-failed';
    }
    f.deps.consumerByProducer.current.set(id, f.consumer.id);
    f.deps.screenStreams.current.set(peer, audioStream);
    f.deps.consumers.current.set(f.consumer.id, {
      consumer: f.consumer, kind, producerId: id, sourceType: 'screen', socketId: peer,
    });
    return true;
  });
  const view = viewing(f);
  await view.watchScreen('peer-1');
  t.mock.timers.tick(900);
  await flush();
  if (state === 'replaced') f.deps.consumerByProducer.current.set('producer-1', 'replacement');
  t.mock.timers.tick(750);
  if (state === 'cancelled') {
    view.stopWatchingScreen();
    release();
  }
  await flush();
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(1_000); await flush(); }
  if (state === 'stats-interrupted') assert.equal(reads, 7, 'two fresh intervals must follow the interruption');
  if (state === 'unsupported') assert.equal(reads, 5);
  assert.equal(held, requests.includes('native'));
  assert.equal(repairingScreenVideo(audio), false);
  assert.deepEqual(requests, state === 'retry-failed' ? ['video', 'audio', 'native', 'native', 'native']
    : state === 'stalled' || state === 'late-stall' || state === 'stats-interrupted'
    ? ['video', 'audio', 'native'] : ['video', 'audio']);
  assert.equal(f.deps.watchingScreenPeerRef.current,
    state === 'cancelled' || state === 'retry-failed' ? null : 'peer-1');
  if (state === 'replaced')
    assert.equal(f.deps.consumerByProducer.current.get('producer-1'), 'replacement');
  view.stopWatchingScreen();
});
