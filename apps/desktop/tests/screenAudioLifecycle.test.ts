import assert from 'node:assert/strict';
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
