import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ScreenPcmSink, ScreenPcmWriter } from '../src/features/media/application-audio/screenPcmWriter';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useScreenAudio, type useScreenAudioDependencies } from '../src/features/media/screen/useScreenAudio';
import { useVolumeControls, type useVolumeControlsDependencies } from '../src/features/media/audio/useVolumeControls';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const producer = (id: string) => ({ id, closed: false, closes: 0, pauses: 0, pause() { this.pauses++; }, close() { this.closed = true; this.closes++; } });

function fixture(t: TestContext) {
  let api!: ReturnType<typeof useScreenAudio>;
  t.after(() => api.closeScreenAudio());
  const replace = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  };
  const contexts: any[] = [], subscriptions: any[] = [], produced: any[] = [], events: any[] = [], audioStatus: boolean[] = [];
  let bridgeStarts = 0, bridgeStops = 0, sequence = 0;
  let capture = async () => ({ ok: true, error: undefined as string | undefined });
  let publish = async (_: any) => producer(`audio-${++sequence}`);
  let suspend: (() => Promise<void>) | null = null;
  const ref = () => ({ current: null as any });
  const mediaGeneration = { current: 0 }, screenAudioProducer = ref(), screenAudioPipeline = ref(), screenAudioUnsubscribe = ref();
  const screenShareVolumeRef = { current: 1 }, forceMutedRef = { current: false };
  const sendTransport = { current: { produce: async (options: any) => { produced.push(options); return publish(options); } } as any };
  replace('AudioContext', class {
    constructor() {
      const resume = suspend;
      const track = { readyState: 'live', stops: 0, stop() { this.stops++; this.readyState = 'ended'; } };
      const gain = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
      const context = {
        state: resume ? 'suspended' : 'running', sampleRate: 48000, currentTime: 0, track, closes: 0,
        close: async () => { context.closes++; context.state = 'closed'; },
        resume: async () => { await resume?.(); if (context.state !== 'closed') context.state = 'running'; },
        createGain: gain,
        createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [track], getTracks: () => [track] } }),
        createBuffer: (_channels: number, length: number, rate: number) => ({ duration: length / rate }),
        createBufferSource: () => ({ buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }),
      };
      contexts.push(context);
      return context;
    }
  });
  replace('window', { coveScreenAudio: {
    start: () => { bridgeStarts++; return capture(); },
    stop: async () => { bridgeStops++; return true; },
    onChunk: (listener: (data: Uint8Array) => void) => {
      const subscription = { listener, removals: 0 }; subscriptions.push(subscription);
      return () => { subscription.removals++; };
    },
  } });
  replace('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  const deps = {
    mediaGeneration, screenAudioProducer, screenAudioPipeline, screenAudioUnsubscribe, sendTransport,
    socket: { id: 'desktop', connected: true, emit: (...args: any[]) => events.push(args) },
    screenShareVolumeRef, forceMutedRef, screenDemandActiveRef: { current: true },
    setScreenShareHasAudio: (value: boolean) => audioStatus.push(value),
  } as unknown as useScreenAudioDependencies;
  function Probe() { api = useScreenAudio(deps); return null; }
  renderToStaticMarkup(createElement(Probe));
  return { api, socket: deps.socket, contexts, subscriptions, produced, events, audioStatus, mediaGeneration, sendTransport, screenAudioProducer, screenAudioPipeline,
    screenShareVolumeRef, forceMutedRef, replace,
    bridgeStarts: () => bridgeStarts, bridgeStops: () => bridgeStops,
    capture: (next: typeof capture) => { capture = next; }, publish: (next: typeof publish) => { publish = next; },
    suspend: (next: typeof suspend) => { suspend = next; } };
}

test('transferring to a later worker does not add its global time origin to Opus capture time', async t => {
  const f = fixture(t);
  const times: number[] = [];
  f.replace('AudioData', class {
    constructor(data: AudioDataInit) { times.push(data.timestamp); }
    close() {}
  });
  const start = performance.now() * 1000;
  const skew = 4234.25;
  const fail = t.mock.fn();
  const source = new ScreenPcmSink(new WritableStream(), 1, fail, {
    origin: performance.timeOrigin - skew,
    nextUs: start + skew * 1000 - 10000, lastInputUs: start + skew * 1000,
    gain: 1, written: 48000, dropped: 15, underflows: 2,
  });
  t.after(() => source.close());
  source.push(new Uint8Array(3840));
  await settle();
  assert.deepEqual(times, [Math.round(start - 10000), Math.round(start)]);
  assert.equal(source.diagnostics.droppedFrames, 15);
  assert.equal(source.diagnostics.underflows, 2);
  assert.equal(source.established, true);
  assert.equal(fail.mock.callCount(), 0);
});

function pendingScreenInput(t: TestContext, write: (samples: Int16Array) => void | Promise<void>) {
  const f = fixture(t);
  f.replace('AudioData', class {
    samples: Int16Array;
    constructor(init: AudioDataInit) {
      this.samples = new Int16Array((init.data as Uint8Array).slice().buffer);
    }
    close() {}
  });
  f.replace('MediaStreamTrackGenerator', class extends EventTarget {
    readyState = 'live';
    writable = new WritableStream({ write: (block: { samples: Int16Array }) => write(block.samples) });
    stop() { this.readyState = 'ended'; }
  });
  const port = { onmessage: null as any, close() {} };
  f.replace('MessageChannel', class { port1 = port; port2 = {}; });
  Object.assign(window, { origin: 'file://', location: { protocol: 'file:' }, postMessage() {} });
  const hooks = { onmessage: null as any, postMessage: t.mock.fn(), terminate: t.mock.fn() };
  const failed = t.mock.fn();
  const writer = ScreenPcmWriter.open(1, failed)!;
  t.after(() => writer.close());
  const open = t.mock.fn(() => ({ ticket: 'test', close() {} }));
  const current = { live: true };
  const ready = () => {
    writer.attach(hooks as unknown as Worker, open, () => current.live);
    hooks.onmessage({ data: 'ready' });
  };
  return { writer, failed, open, hooks, port, current, ready };
}

test('quiet startup keeps the callback active until the first whole live packet is settled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 250;
  t.mock.method(performance, 'now', () => now);
  const heard: Int16Array[] = [];
  const h = pendingScreenInput(t, samples => { heard.push(samples); });
  h.writer.prime();
  await settle();
  h.ready();
  assert.equal(h.open.mock.callCount(), 0);
  now += 2_100;
  t.mock.timers.tick(2_100);
  await settle();
  assert.equal(h.open.mock.callCount(), 0, 'a keep-alive cannot transfer the clock');
  assert.equal(h.hooks.terminate.mock.callCount(), 0);
  assert.equal(heard.some(a => a.some(Boolean)), false);
  const samples = new Int16Array(960);
  for (let i = 0; i < samples.length; ++i) samples[i] = i % 2 ? -i : i;
  h.writer.push(new Uint8Array(samples.buffer, 0, 236));
  await settle();
  assert.equal(h.open.mock.callCount(), 0);
  h.writer.push(new Uint8Array(samples.buffer, 236));
  await settle();
  assert.deepEqual(heard.filter(a => a.some(Boolean)), [samples]);
  assert.equal(h.open.mock.callCount(), 1);
  h.port.onmessage({ data: 'ready' });
  assert.equal(h.hooks.postMessage.mock.callCount(), 1);
  const sent = h.hooks.postMessage.mock.calls[0].arguments[0] as any;
  assert.equal(sent.state.written, heard.length * 480);
  assert.equal(sent.state.dropped, 0);
  assert.equal(h.failed.mock.callCount(), 0);
});

for (const ending of ['continue', 'replaced', 'closed'] as const)
  test(`a pending screen write honors its publication at handoff (${ending})`, async t => {
    const held = deferred<void>();
    const h = pendingScreenInput(t, () => held.promise);
    h.writer.push(new Uint8Array(1920).fill(1));
    await settle();
    h.ready();
    assert.equal(h.open.mock.callCount(), 0);
    if (ending === 'replaced') h.current.live = false;
    if (ending === 'closed') h.writer.close();
    held.resolve();
    await settle();
    if (ending === 'continue') {
      assert.equal(h.open.mock.callCount(), 1);
      h.port.onmessage({ data: 'ready' });
      assert.equal(h.hooks.postMessage.mock.callCount(), 1);
    } else {
      assert.equal(h.open.mock.callCount(), 0);
      assert.equal(h.hooks.postMessage.mock.callCount(), 0);
      assert.equal(h.hooks.terminate.mock.callCount(), 1);
    }
    assert.equal(h.failed.mock.callCount(), 0);
  });

test('the first callback after a closed input port keeps the same PCM track and sample order', async t => {
  const f = fixture(t);
  const writable = new WritableStream();
  f.replace('MediaStreamTrackGenerator', class extends EventTarget {
    readyState = 'live';
    writable = writable;
    stop() { this.readyState = 'ended'; }
  });
  f.replace('AudioData', class { close() {} });
  const port = { onmessage: null as any, close() {} };
  f.replace('MessageChannel', class { port1 = port; port2 = {}; });
  Object.assign(window, { origin: 'file://', location: { protocol: 'file:' }, postMessage() {} });
  const hooks = { onmessage: null as any, postMessage: t.mock.fn(), terminate: t.mock.fn() };
  const failed = t.mock.fn();
  const writer = ScreenPcmWriter.open(.75, failed)!;
  t.after(() => writer.close());
  writer.prime();
  await settle();
  writer.push(new Uint8Array(1920));
  await settle();
  const track = writer.track;
  writer.attach(hooks as unknown as Worker, () => ({ ticket: 'test', close() {} }), () => true);
  hooks.onmessage({ data: 'ready' });
  port.onmessage({ data: 'ready' });
  assert.equal(hooks.postMessage.mock.callCount(), 1);
  writer.push(new Uint8Array(1920).fill(7));
  writer.push(new Uint8Array(1920).fill(9));
  writer.push(new Uint8Array(1920).fill(11));
  assert.equal(failed.mock.callCount(), 0);
  assert.equal(hooks.postMessage.mock.callCount(), 2);
  assert.equal((hooks.postMessage.mock.calls[1].arguments[0] as any).pcm[0], 7);
  hooks.onmessage({ data: 'received' });
  const queued = (hooks.postMessage.mock.calls[2].arguments[0] as any).pcm;
  assert.equal(queued.length, 3840);
  assert.equal(queued[0], 9);
  assert.equal(queued[1920], 11);
  assert.equal(track, writer.track);
  writer.setVolume(.5);
  assert.equal((hooks.postMessage.mock.calls[3].arguments[0] as any).gain, .5);
  writer.close();
  assert.equal(hooks.terminate.mock.callCount(), 1);
  assert.equal(track.readyState, 'ended');
});

test('screen PCM writer transfers only at a packet boundary and keeps both channels and the original clock', async t => {
  const f = fixture(t);
  const output: Array<{ timestamp: number; pcm: Int16Array }> = [];
  f.replace('AudioData', class {
    timestamp: number; pcm: Int16Array;
    constructor(data: AudioDataInit) {
      this.timestamp = data.timestamp;
      this.pcm = new Int16Array((data.data as Uint8Array).slice().buffer);
    }
    close() {}
  });
  const stream = new WritableStream<any>({ write(block) { output.push(block); } });
  const fail = t.mock.fn();
  const sink = new ScreenPcmSink(stream, .5, fail);
  t.after(() => sink.close());
  const pcm = new Int16Array(960);
  for (let i = 0; i < 960; i += 2) { pcm[i] = 500; pcm[i + 1] = -900; }
  sink.prime();
  assert.equal(sink.handoff(() => assert.fail()), false, 'in-flight write');
  await settle();
  sink.push(new Uint8Array(pcm.buffer, 0, 1000));
  await settle();
  assert.equal(sink.handoff(() => assert.fail()), false, 'half packet');
  sink.push(new Uint8Array(pcm.buffer, 1000));
  await settle();
  assert.equal(sink.handoff(() => { throw Error('transfer unsupported'); }), false);
  await settle();
  assert.equal(fail.mock.callCount(), 0);
  sink.push(new Uint8Array(pcm.buffer));
  await settle();
  let moved: ScreenPcmSink | undefined;
  assert.ok(sink.handoff((stream, state) => {
    moved = new ScreenPcmSink(stream, state.gain, fail, state);
  }));
  t.after(() => moved?.close());
  moved!.push(new Uint8Array(pcm.buffer));
  await settle();
  assert.equal(fail.mock.callCount(), 0);
  assert.equal(output.length, 4);
  assert.equal(output[3].timestamp - output[2].timestamp, 10000);
  assert.deepEqual(output[3].pcm, output[2].pcm);
  assert.deepEqual(Array.from(output[3].pcm.slice(0, 2)), [250, -450]);
});

for (const replacingSocket of [true, false]) test(
  `a worker handoff closes on ${replacingSocket ? 'session replacement' : 'producer close'} and survives transient signal loss`, async t => {
    const f = fixture(t);
    class Generator extends EventTarget {
      readyState = 'live';
      writable = new WritableStream();
      stop() { this.readyState = 'ended'; }
    }
    f.replace('MediaStreamTrackGenerator', Generator);
    f.replace('AudioData', class { close() {} });
    const stop = t.mock.fn();
    f.replace('Worker', class { terminate = stop; });
    const observer = new EventEmitter();
    const notices = new EventEmitter();
    Object.assign(f.socket, { on: notices.on.bind(notices), off: notices.off.bind(notices) });
    f.capture(async () => ({ ok: true, error: undefined, session: 41 }));
    window.coveScreenAudio!.openInput = () => ({ ticket: 'fake', close() {} });
    const active = { ...producer('first'), observer };
    f.publish(async () => active);
    await f.api.startScreenAudio();
    Object.assign(f.socket, { id: undefined, connected: false });
    notices.emit('connect');
    assert.equal(stop.mock.callCount(), 0);
    if (replacingSocket) {
      Object.assign(f.socket, { id: 'second', connected: true });
      notices.emit('connect');
    } else {
      active.closed = true;
      observer.emit('close');
    }
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(f.produced[0].track.readyState, 'ended');
    f.api.closeScreenAudio();
    assert.equal(observer.listenerCount('close'), 0);
    assert.equal(notices.listenerCount('connect'), 0);
  });

test('screen sound stays in the video RTP group with continuous stereo Opus', async t => {
  const f = fixture(t);
  await f.api.startScreenAudio();
  assert.equal(f.produced[0].streamId, 'screen-desktop');
  assert.deepEqual(f.produced[0].codecOptions, { opusStereo: true, opusDtx: false, opusFec: true, opusPtime: 10 });
});

for (const permanent of [false, true]) {
  test(`a stopped PCM generator ${permanent ? 'retires a silent producer' : 'keeps its producer after a retry'}`, async t => {
    const f = fixture(t);
    class Generator extends EventTarget {
      readyState = 'live';
      writable = new WritableStream();
      stop() { this.readyState = 'ended'; }
    }
    f.replace('MediaStreamTrackGenerator', Generator);
    f.replace('AudioData', class { close() {} });
    let attempts = 0;
    const active = { ...producer('first'), track: null as any, async replaceTrack({ track }: { track: any }) {
      attempts++;
      if (permanent || attempts === 1) throw new Error('temporary negotiation error');
      active.track = track;
    } };
    f.publish(async options => { active.track = options.track; return active; });
    await f.api.startScreenAudio();
    const direct = active.track;
    direct.dispatchEvent(new Event('ended'));
    await settle();
    assert.equal(attempts, 2);
    assert.equal(f.produced.length, 1);
    assert.equal(direct.readyState, 'ended');
    assert.equal(active.closed, permanent);
    assert.equal(f.audioStatus.at(-1), !permanent);
    if (permanent) {
      assert.equal(f.screenAudioProducer.current, null);
      assert.equal(f.bridgeStops(), 1);
      assert.equal(f.subscriptions[0].removals, 1);
    } else {
      assert.equal(f.screenAudioProducer.current, active);
      assert.equal(active.track, f.contexts[0].track);
      assert.equal(f.bridgeStops(), 0);
    }
    f.api.closeScreenAudio();
  });
}

test('live screen sound keeps feeding PCM through temporary signal loss and rejects a different socket', async t => {
  const f = fixture(t);
  await f.api.startScreenAudio(() => f.socket.id === 'desktop');
  const chunk = new Uint8Array([0, 0, 0, 0]);
  const feed = t.mock.fn();
  f.screenAudioPipeline.current.pushPcm = feed;
  const listener = f.subscriptions[0].listener;
  listener(chunk);
  Object.assign(f.socket, { id: undefined, connected: false });
  listener(chunk);
  assert.equal(feed.mock.callCount(), 2);
  Object.assign(f.socket, { id: 'desktop', connected: true });
  listener(chunk);
  assert.equal(feed.mock.callCount(), 3);
  Object.assign(f.socket, { id: 'other', connected: true });
  listener(chunk);
  assert.equal(feed.mock.callCount(), 3);
  Object.assign(f.socket, { id: 'desktop', connected: true });
  f.mediaGeneration.current++;
  listener(chunk);
  assert.equal(feed.mock.callCount(), 3);
  assert.equal(f.produced.length, 1);
});

test('closing while native start ACK is pending cannot publish or restore its pipeline', async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: undefined }>();
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenAudio().catch(error => error);
  await settle();
  f.api.closeScreenAudio();
  pending.resolve({ ok: true, error: undefined });
  await oldStart;
  assert.equal(f.produced.length, 0);
  assert.equal(f.screenAudioProducer.current, null);
  assert.equal(f.screenAudioPipeline.current, null);
  assert.equal(f.contexts[0].closes, 1);
  assert.equal(f.subscriptions[0].removals, 1);
});

for (const ok of [true, false]) test(`old native start ${ok ? 'success' : 'failure'} cannot overwrite or stop a newer audio pipeline`, async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: string | undefined }>();
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenAudio().catch(error => error);
  await settle();
  f.api.closeScreenAudio();
  f.capture(async () => ({ ok: true, error: undefined }));
  await f.api.startScreenAudio();
  const currentProducer = f.screenAudioProducer.current, currentPipeline = f.screenAudioPipeline.current;
  const stops = f.bridgeStops();
  pending.resolve({ ok, error: ok ? undefined : 'old native failure' });
  await oldStart;
  assert.equal(f.produced.length, 1);
  assert.equal(f.screenAudioProducer.current, currentProducer);
  assert.equal(f.screenAudioPipeline.current, currentPipeline);
  assert.equal(currentProducer.closed, false);
  assert.equal(f.audioStatus.at(-1), true, 'a stale start cannot hide the current producer');
  assert.equal(f.contexts[1].closes, 0);
  assert.equal(f.bridgeStops(), stops);
  assert.equal(f.contexts[0].closes, 1);
});

test('a producer returned after audio stop closes itself without replacing the newer producer', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof producer>>(), stale = producer('stale');
  f.publish(() => pending.promise);
  const oldStart = f.api.startScreenAudio().catch(error => error);
  await settle();
  assert.equal(f.produced.length, 1);
  f.api.closeScreenAudio();
  f.publish(async () => producer('current'));
  await f.api.startScreenAudio();
  const current = f.screenAudioProducer.current, stops = f.bridgeStops();
  pending.resolve(stale);
  await oldStart;
  assert.equal(stale.closed, true);
  assert.equal(current.closed, false);
  assert.equal(f.screenAudioProducer.current, current);
  assert.equal(f.bridgeStops(), stops);
});

test('voice generation and transport replacement invalidate a pending audio capture', async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: undefined }>();
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenAudio().catch(error => error);
  await settle();
  f.mediaGeneration.current++;
  let replacementPublishes = 0;
  f.sendTransport.current = { produce: async () => { replacementPublishes++; return producer('replacement'); } };
  pending.resolve({ ok: true, error: undefined });
  await oldStart;
  assert.equal(replacementPublishes, 0);
  assert.equal(f.screenAudioProducer.current, null);
  assert.equal(f.contexts[0].closes, 1);
});

test('repeated audio start while its native ACK is pending uses a single pipeline and request', async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: undefined }>();
  f.capture(() => pending.promise);
  const first = f.api.startScreenAudio(), second = f.api.startScreenAudio();
  await settle();
  const starts = f.bridgeStarts(), pipelines = f.contexts.length;
  pending.resolve({ ok: true, error: undefined });
  await Promise.all([first, second]);
  assert.equal(starts, 1);
  assert.equal(pipelines, 1);
  assert.equal(f.produced.length, 1);
});

test('closing while AudioContext resume is pending never starts native capture afterwards', async t => {
  const f = fixture(t), pending = deferred<void>();
  f.suspend(() => pending.promise);
  const oldStart = f.api.startScreenAudio().catch(error => error);
  f.api.closeScreenAudio();
  assert.equal(f.contexts[0].closes, 1);
  pending.resolve();
  await oldStart;
  assert.equal(f.bridgeStarts(), 0);
  assert.equal(f.produced.length, 0);
  assert.equal(f.screenAudioPipeline.current, null);
});

test('the owning video publication can invalidate native audio without reviving its producer', async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: undefined }>();
  let current = true;
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenAudio(() => current).catch(error => error);
  await settle();
  current = false;
  pending.resolve({ ok: true, error: undefined });
  await oldStart;
  assert.equal(f.produced.length, 0);
  assert.equal(f.contexts[0].closes, 1);
  assert.equal(f.screenAudioPipeline.current, null);
});

test('the share-volume control updates the outgoing pipeline, survives restart, and leaves muted producer ownership intact', async t => {
  const f = fixture(t), pending = deferred<{ ok: boolean; error: undefined }>();
  let stored = '', state = 1, storageUnavailable = false;
  f.replace('localStorage', {
    getItem: () => null,
    setItem: (_key: string, value: string) => { if (storageUnavailable) throw new Error('storage unavailable'); stored = value; },
  });
  const microphone = { current: 0.45 }, receiver = { current: 0.8 };
  let controls!: ReturnType<typeof useVolumeControls>;
  function Controls() {
    controls = useVolumeControls({
      screenShareVolumeRef: f.screenShareVolumeRef,
      setScreenShareVolumeState: (value: number) => { state = value; },
      screenAudioPipeline: f.screenAudioPipeline,
      microphoneVolumeRef: microphone,
      screenReceiveVolumeRef: receiver,
    } as unknown as useVolumeControlsDependencies);
    return null;
  }
  renderToStaticMarkup(createElement(Controls));
  f.forceMutedRef.current = true;
  f.capture(() => pending.promise);
  const start = f.api.startScreenAudio();
  await settle();
  controls.setScreenShareVolume(0.35);
  assert.equal(f.screenAudioPipeline.current.gain.gain.value, 0.35, 'even a pending capture uses the new gain');
  assert.notEqual(f.audioStatus.at(-1), true, 'do not expose an unpublished audio track');
  pending.resolve({ ok: true, error: undefined });
  await start;
  const firstPipeline = f.screenAudioPipeline.current, firstProducer = f.screenAudioProducer.current;
  assert.equal(f.produced[0].track, firstPipeline.track, 'the producer sends the gain pipeline destination');
  assert.equal(firstProducer.pauses, 1, 'force mute continues to pause the producer');
  assert.equal(f.audioStatus.at(-1), true, 'a paused producer still has an adjustable track');
  controls.setScreenShareVolume(0);
  assert.equal(firstPipeline.gain.gain.value, 0);
  assert.equal(f.audioStatus.at(-1), true, 'zero gain does not hide the control');
  storageUnavailable = true;
  controls.setScreenShareVolume(1.6);
  assert.equal(firstPipeline.gain.gain.value, 1.6, 'storage failure must not block live gain');
  assert.equal(state, 1.6);
  assert.equal(stored, '0');
  assert.equal(microphone.current, 0.45);
  assert.equal(receiver.current, 0.8);
  assert.equal(f.bridgeStarts(), 1);
  assert.equal(f.produced.length, 1);
  f.api.closeScreenAudio();
  assert.equal(f.audioStatus.at(-1), false);
  assert.equal(firstProducer.closed, true);
  assert.equal(f.contexts[0].closes, 1);
  assert.equal(f.subscriptions[0].removals, 1);
  f.capture(async () => ({ ok: true, error: undefined }));
  await f.api.startScreenAudio();
  assert.equal(f.audioStatus.at(-1), true);
  assert.equal(f.screenAudioPipeline.current.gain.gain.value, 1.6);
  assert.notEqual(f.screenAudioPipeline.current.track, firstPipeline.track);
  assert.equal(f.bridgeStarts(), 2);
  assert.equal(f.produced.length, 2);
});
