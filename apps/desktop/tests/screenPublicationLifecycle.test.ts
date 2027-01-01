import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useScreenPublishing, type useScreenPublishingDependencies } from '../src/features/media/screen/useScreenPublishing';
import { Av1ScreenInitializationError, Av1SoftwareFallbackError, checkAv1ScreenPublication } from '../src/features/media/screen/createAv1ScreenSender';
import type { NativeScreenFrame, NativeScreenOptions } from '../electron/native-screen-capture-protocol';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function stream() {
  const track = {
    readyState: 'live', contentHint: '', onended: null as (() => void) | null, stops: 0,
    getSettings: () => ({ width: 1280, height: 720 }),
    getConstraints: () => ({}), getCapabilities: () => ({}),
    stop() { this.stops++; this.readyState = 'ended'; },
  };
  return { track, getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
}

function producer(id: string) {
  const observer = new EventEmitter();
  return { id, closed: false, closes: 0, appData: {}, observer,
    track: null as ReturnType<typeof stream>['track'] | null, pause() {},
    close() { this.closed = true; this.closes++; observer.emit('close'); },
    async replaceTrack({ track }: { track: ReturnType<typeof stream>['track'] }) { this.track = track; } };
}

function fixture(t: TestContext) {
  const replace = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  };
  const alerts: string[] = [], events: any[] = [], produced: any[] = [];
  const captureRequests: DisplayMediaStreamOptions[] = [];
  let sharing = false, captures = 0, sequence = 0;
  let localScreen: ReturnType<typeof stream> | null = null;
  let capture = async () => stream();
  let startAudio = async (_isCurrent?: () => boolean) => {};
  let closeAudio = () => {};
  let publish = async (options: any) => {
    const value = producer(`producer-${++sequence}`);
    value.track = options.track;
    return value;
  };
  replace('navigator', { mediaDevices: { getDisplayMedia: (options: DisplayMediaStreamOptions) => {
    captureRequests.push(options); captures++; return capture();
  } } });
  replace('window', { alert: (message: string) => alerts.push(message), coveScreenAudio: {} });
  replace('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  const ref = () => ({ current: null as any });
  const noop = () => {};
  const mediaGeneration = { current: 0 }, screenProducer = ref(), screenAudioProducer = ref(), localScreenRef = ref();
  const resetScreenPublishingRef = { current: null as (() => void) | null };
  const sendTransport = { current: { produce: async (options: any) => { produced.push(options); return publish(options); } } as any };
  const settings = { preset: '720p', fps: 30, gameMode: false, nativeResolution: false, audio: false };
  const signalEvents = new EventEmitter();
  const socket = { id: 'desktop' as string | undefined, connected: true,
    on: signalEvents.on.bind(signalEvents), off: signalEvents.off.bind(signalEvents),
    emit: (...args: any[]) => events.push(args) };
  const deps = {
    inVoice: true, get isSharing() { return sharing; }, mediaGeneration,
    screenPreset: '720p', fps: 30, screenGameMode: false, screenNativeResolution: false,
    screenCompatibilityMode: false, get shareAudio() { return settings.audio; },
    setScreenPreset: (value: string) => { settings.preset = value; },
    setFps: (value: number) => { settings.fps = value; }, setShareAudio: (value: boolean) => { settings.audio = value; },
    setScreenGameMode: (value: boolean) => { settings.gameMode = value; },
    setScreenNativeResolution: (value: boolean) => { settings.nativeResolution = value; }, setScreenCompatibilityMode: noop,
    setScreenGpuEncoding: noop, setScreenSmoothPlayback: noop,
    setLocalScreen: (value: ReturnType<typeof stream> | null) => { localScreen = value; },
    setScreenEncodingPlan: noop, setScreenViewerCount: noop, setScreenActivity: noop, setStats: noop,
    setIsSharing: (value: boolean) => { sharing = value; },
    localScreenRef, screenProducer, sendTransport, videoCounterPrev: ref(), remoteLossPrev: ref(),
    screenAudioProducer, screenAudioUnsubscribe: ref(), screenAudioPipeline: ref(),
    watchingScreenPeerRef: ref(), screenDemandActiveRef: { current: true }, screenActivityRef: { current: 'active' },
    socket, roomId: 'room',
    deviceRef: { current: { rtpCapabilities: { codecs: [] }, sendRtpCapabilities: { codecs: [] } } },
    armScreenRampGuard: noop, applyScreenActivity: noop, stopScreenAnalysis: noop, startScreenAnalysis: noop,
    startScreenAudio: (isCurrent?: () => boolean) => startAudio(isCurrent), clearScreenRampGuard: noop, closeScreenAudio: () => closeAudio(),
    clearAvailableScreens: noop, clearRemoteApplicationAudios: noop, resetScreenPublishingRef,
  } as unknown as useScreenPublishingDependencies;
  let api!: ReturnType<typeof useScreenPublishing>;
  function Probe() { api = useScreenPublishing(deps); return null; }
  renderToStaticMarkup(createElement(Probe));
  return { api, alerts, events, produced, captureRequests, settings, mediaGeneration, screenProducer, screenAudioProducer, localScreenRef, sendTransport, deviceRef: deps.deviceRef, socket, resetScreenPublishingRef,
    captures: () => captures, sharing: () => sharing, localScreen: () => localScreen,
    signalEvents, capture: (next: typeof capture) => { capture = next; }, publish: (next: typeof publish) => { publish = next; },
    startAudio: (next: typeof startAudio) => { startAudio = next; }, closeAudio: (next: typeof closeAudio) => { closeAudio = next; } };
}

function nativeCaptureFixture(t: TestContext) {
  function define(name: string, value: unknown) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  class Track extends EventTarget {
    readyState = 'live';
    contentHint = '';
    onended: (() => void) | null = null;
    width = 0;
    height = 0;
    writable = { getWriter: () => ({
      write: async (frame: VideoFrame) => { this.width = frame.displayWidth; this.height = frame.displayHeight; },
      abort: async () => {}, releaseLock() {},
    }) };
    getSettings() { return { width: this.width, height: this.height }; }
    stop() { this.readyState = 'ended'; }
    override dispatchEvent(event: Event) {
      const result = super.dispatchEvent(event);
      if (event.type === 'ended') this.onended?.();
      return result;
    }
  }
  define('MediaStreamTrackGenerator', Track);
  define('MediaStream', class {
    constructor(private tracks: Track[]) {}
    getVideoTracks() { return this.tracks; }
    getAudioTracks() { return []; }
    getTracks() { return this.tracks; }
  });
  const starts: { id: string; options: NativeScreenOptions; authorizationId: string }[] = [];
  const releases: string[] = [];
  const stopped: string[] = [];
  const end = new Map<string, (reason: string) => void>();
  const frame = new Map<string, (frame: VideoFrame, metadata: NativeScreenFrame) => Promise<void>>();
  const failures: string[] = [];
  const authorizationId = 'owned-primary-1';
  let holdStart: ReturnType<typeof deferred<void>> | null = null;
  window.coveNativeScreen = {
    supported: true,
    selectDisplay: async () => ({ authorizationId, width: 1920, height: 1080 }),
    releaseDisplay: async id => { releases.push(id); return true; },
    async start(id, options, authorization) {
      starts.push({ id, options, authorizationId: authorization! });
      const hold = holdStart; holdStart = null;
      if (hold) await hold.promise;
      const reason = failures.shift();
      if (reason) return { ok: false, reason };
      const width = Math.min(1920, options.maxWidth), height = Math.min(1080, options.maxHeight);
      const sessionId = id + '-helper';
      const delivery = options.cpuNv12 ? {
        pixelFormat: 'nv12' as const, storage: 'cpu' as const, colorSpace: 'bt709-limited' as const,
      } : {};
      setImmediate(() => {
        const timestamp = starts.length * 1_000_000;
        void frame.get(id)?.({ displayWidth: width, displayHeight: height, timestamp, close() {},
          format: options.cpuNv12 ? 'NV12' : 'BGRA',
          colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
        } as unknown as VideoFrame, { requestId: id, sessionId, width, height, timestamp,
          serial: 1, slot: 0, refresh: false, ...delivery });
      });
      return { ok: true, sessionId, width, height, ...delivery };
    },
    stop: async id => { stopped.push(id); return true; },
    onFrame: (id, fn) => { frame.set(id, fn); return () => { frame.delete(id); }; },
    onEnded: (id, fn) => { end.set(id, fn); return () => { end.delete(id); }; },
  };
  return { starts, releases, stopped, failures, authorizationId,
    failLatest: (reason: string) => { end.get(starts.at(-1)!.id)?.(reason); },
    holdNextStart() { return holdStart = deferred<void>(); } };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 60 && !predicate(); ++i) await flush();
  assert.equal(predicate(), true);
}

for (const [Failure, afterAck] of [
  [Av1ScreenInitializationError, false],
  [Av1SoftwareFallbackError, false],
  [Av1SoftwareFallbackError, true],
] as const) {
  test('GPU input retries native NV12 on the same display ' + Failure.name + (afterAck ? ' after ACK' : ''), async t => {
    const f = fixture(t), native = nativeCaptureFixture(t);
    const globals = ['Worker', 'RTCRtpScriptTransform'] as const;
    let worker!: EventTarget;
    for (const key of globals) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value: key === 'Worker' ?
        class extends EventTarget {
          constructor() {
            super();
            worker = this;
            setImmediate(() => this.dispatchEvent(new MessageEvent('message', { data: 'ready' })));
          }
          terminate() {}
        } : class {},
      });
      t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
    }
    Object.assign(window.coveNativeScreen!, { hardwareAv1Encoding: true, opaqueAv1Input: true });
    Object.assign(navigator, { mediaCapabilities: {
      encodingInfo: async () => ({ supported: true, powerEfficient: true }),
    } });
    (f.deviceRef.current as any).sendRtpCapabilities.codecs = [{ mimeType: 'video/AV1', kind: 'video', clockRate: 90000 }];
    const rejected = producer('rejected');
    f.publish(async options => {
      if (f.produced.length === 1) {
        if (!afterAck) throw new Failure();
        options.onRtpSender({ getStats: async () => new Map([['video', {
          type: 'outbound-rtp', kind: 'video', framesEncoded: 1, encoderImplementation: 'libaom',
        }]]) });
        worker.dispatchEvent(new MessageEvent('message', { data: 'keyframe-with-sequence' }));
        await assert.rejects(checkAv1ScreenPublication(options.appData)!, Av1SoftwareFallbackError);
        return rejected;
      }
      if (afterAck) {
        assert.equal(rejected.closes, 1);
        assert.ok(f.events.some(([name, data]) => name === 'ms:close-producer' && data.producerId === rejected.id));
      }
      const result = producer('hardware');
      result.track = options.track;
      return result;
    });
    assert.equal(await f.api.startScreenShare('1080p', 120, false, true, false, false, true), true);
    assert.equal(f.captures(), 0);
    assert.deepEqual(f.alerts, []);
    assert.equal(native.starts.length, 2);
    assert.equal(native.starts[0].authorizationId, native.starts[1].authorizationId);
    assert.equal(native.starts[0].options.conservativeDelivery, undefined);
    assert.equal(native.starts[0].options.colorSpace, undefined);
    assert.equal(native.starts[1].options.cpuNv12, true);
    assert.equal(f.produced[0].track.readyState, 'ended');
    assert.equal(f.produced[1].track, f.localScreenRef.current.getVideoTracks()[0]);
    for (const plan of f.produced) {
      assert.equal(plan.appData.gpuEncoding, true);
      assert.equal(plan.encodings[0].scalabilityMode, 'L1T1');
      assert.equal(plan.encodings[0].maxFramerate, 120);
      assert.equal(plan.encodings[0].maxBitrate, 35_700_000);
      assert.equal(plan.codecOptions.videoGoogleMaxBitrate, 35_700);
      assert.equal(plan.appData.outputHeight, 1080);
    }
    f.api.stopScreenShare();
    assert.deepEqual(native.releases, [native.authorizationId]);
  });
}

test('native starts before publication and retries without asking Chromium to capture', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  native.failures.push('start_timeout');
  assert.equal(await f.api.startScreenShare('720p', 30, false, true), true);
  assert.equal(f.captures(), 0);
  assert.equal(f.produced.length, 1);
  assert.deepEqual(native.starts.map(attempt => [attempt.options.fps, attempt.authorizationId]),
    [[30, native.authorizationId], [30, native.authorizationId]]);
  assert.equal(native.starts[1].options.conservativeDelivery, true);
  assert.equal(f.produced[0].track, f.localScreenRef.current.getVideoTracks()[0]);
  f.api.stopScreenShare();
  assert.deepEqual(native.releases, [native.authorizationId]);
});

test('native recovery keeps one producer and its screen audio through a sequence of helper and renderer failures', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  let audioStarts = 0, audioCloses = 0;
  const audio = { id: 'bound-audio' };
  f.startAudio(async () => { ++audioStarts; f.screenAudioProducer.current = audio; });
  f.closeAudio(() => { ++audioCloses; f.screenAudioProducer.current = null; });
  assert.equal(await f.api.startScreenShare('1080p', 60, true, true), true);
  const video = f.screenProducer.current;
  for (const reason of ['helper_failed', 'import_failed', 'renderer_failed', 'capture_stalled', 'display_changed', 'cpu_ack_timeout']) {
    const previous = video.track;
    native.failLatest(reason);
    await until(() => video.track !== previous);
    assert.equal(f.screenProducer.current, video);
    assert.equal(f.screenAudioProducer.current, audio);
    assert.equal(f.sharing(), true);
    assert.equal(native.starts.at(-1)?.options.fps, 60);
  }
  assert.equal(f.produced.length, 1);
  assert.equal(f.captures(), 0);
  assert.equal(audioStarts, 1);
  assert.equal(audioCloses, 0);
  assert.deepEqual(f.alerts, []);
  f.api.stopScreenShare();
  assert.equal(audioCloses, 1);
});

test('native reconfiguration and audio-only settings never open a browser capture', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  assert.equal(await f.api.startScreenShare('720p', 30), true);
  const video = f.screenProducer.current;
  const firstTrack = video.track;
  await f.api.updateScreenShare('720p', 30, false);
  assert.equal(native.starts.length, 1);
  assert.equal(video.track, firstTrack);
  const replaceTrack = video.replaceTrack.bind(video);
  video.replaceTrack = async () => { throw Error('injected replace failure'); };
  await f.api.updateScreenShare('1080p', 120, false, true);
  assert.equal(video.track, firstTrack);
  assert.equal(firstTrack.readyState, 'live');
  video.replaceTrack = replaceTrack;
  await f.api.updateScreenShare('1080p', 120, false, true);
  assert.equal(video.track.getSettings().width, 1920);
  assert.equal(firstTrack.readyState, 'ended');
  assert.equal(native.starts.at(-1)?.options.fps, 120);
  assert.equal(f.captures(), 0);
  f.api.stopScreenShare();
});

test('a native startup failure for an unsupported display closes the grant without publishing browser video', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  native.failures.push('unsupported_display_color');
  assert.equal(await f.api.startScreenShare('1080p', 60), false);
  assert.equal(native.starts.length, 1);
  assert.equal(f.captures(), 0);
  assert.equal(f.produced.length, 0);
  assert.deepEqual(native.releases, [native.authorizationId]);
  assert.match(f.alerts[0], /切换到标准动态范围（SDR）/);
});

test('stopping an in-flight native recovery retires the late helper and does not reopen capture', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  assert.equal(await f.api.startScreenShare(), true);
  const late = native.holdNextStart();
  native.failLatest('helper_failed');
  await until(() => native.starts.length === 2);
  f.api.stopScreenShare();
  late.resolve();
  await flush();
  assert.equal(f.screenProducer.current, null);
  assert.equal(f.localScreenRef.current, null);
  assert.equal(f.produced.length, 1);
  assert.equal(f.captures(), 0);
  assert.ok(native.stopped.includes(native.starts[1].id));
  assert.deepEqual(native.releases, [native.authorizationId]);
});

test('transient signal loss while the picker is pending waits for the same session and publishes once', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), captured = stream();
  f.capture(() => pending.promise);
  const start = f.api.startScreenShare();
  f.socket.connected = false; f.socket.id = undefined;
  pending.resolve(captured);
  await flush();
  assert.equal(captured.track.readyState, 'live');
  assert.equal(f.produced.length, 0);
  f.socket.id = 'desktop'; f.socket.connected = true; f.signalEvents.emit('connect');
  await start;
  assert.equal(f.produced.length, 1);
  assert.equal(f.produced[0].streamId, 'screen-desktop');
  assert.equal(f.sharing(), true);
  assert.deepEqual(f.alerts, []);
  assert.equal(f.signalEvents.listenerCount('connect'), 0);
  f.api.stopScreenShare();
});

test('transient signal loss after the video produce ACK does not silently discard a healthy publication', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof producer>>();
  f.publish(() => pending.promise);
  const start = f.api.startScreenShare();
  await flush();
  const published = producer('ack-before-signal-loss');
  f.socket.connected = false; f.socket.id = undefined;
  pending.resolve(published);
  await start;
  assert.equal(f.sharing(), true);
  assert.equal(f.screenProducer.current, published);
  assert.equal(published.closed, false);
  assert.deepEqual(f.alerts, []);
  f.api.stopScreenShare();
});

test('stopping during signal recovery releases the pending capture and its connection listener', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), captured = stream();
  f.capture(() => pending.promise);
  const start = f.api.startScreenShare();
  f.socket.connected = false; f.socket.id = undefined;
  pending.resolve(captured);
  await flush();
  assert.equal(f.signalEvents.listenerCount('connect'), 1);
  f.api.stopScreenShare();
  await start;
  assert.equal(captured.track.readyState, 'ended');
  assert.equal(f.signalEvents.listenerCount('connect'), 0);
  assert.equal(f.produced.length, 0);
  assert.deepEqual(f.alerts, []);
});

test('signal recovery timeout reports a retryable startup failure and releases capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), captured = stream();
  f.capture(() => pending.promise);
  const start = f.api.startScreenShare();
  f.socket.connected = false; f.socket.id = undefined;
  pending.resolve(captured);
  await flush();
  t.mock.timers.tick(5_000);
  assert.equal(await start, false);
  assert.equal(captured.track.readyState, 'ended');
  assert.equal(f.sharing(), false);
  assert.match(f.alerts[0], /连接恢复超时/);
  assert.equal(f.signalEvents.listenerCount('connect'), 0);
});

test('automatic display capture denial is reported instead of silently returning to the room', async t => {
  const f = fixture(t);
  f.capture(async () => { throw new DOMException('屏幕采集权限不可用', 'NotAllowedError'); });
  assert.equal(await f.api.startScreenShare(), false);
  assert.match(f.alerts[0], /屏幕采集权限不可用/);
  assert.equal(f.produced.length, 0);
});

test('canceling while the produce ACK is pending immediately releases the captured screen', async t => {
  const f = fixture(t), captured = stream(), pending = deferred<ReturnType<typeof producer>>();
  f.capture(async () => captured); f.publish(() => pending.promise);
  const start = f.api.startScreenShare();
  await flush();
  f.api.stopScreenShare();
  assert.equal(captured.track.readyState, 'ended', 'capture must stop before a late server ACK');
  const late = producer('cancelled-start'); pending.resolve(late);
  assert.equal(await start, false);
  assert.equal(late.closed, true);
  assert.equal(f.sharing(), false);
});

test('browser screen publication owns renderer activity through optional audio and releases it once', async t => {
  const f = fixture(t), audio = deferred<void>();
  let acquired = 0, released = 0;
  window.coveScreenShareActivity = { acquire: () => { acquired++; return () => { released++; }; } };
  f.startAudio(() => audio.promise);
  const start = f.api.startScreenShare('720p', 30, true);
  await flush();
  assert.equal(acquired, 1); assert.equal(released, 0);
  audio.resolve(); assert.equal(await start, true);
  assert.equal(released, 0, 'startup completion does not release an ongoing publication');
  f.api.stopScreenShare(); f.api.stopScreenShare();
  assert.equal(released, 1);
});

test('late canceled startup cannot release a newer screen publication activity lease', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof producer>>(), active = new Set<number>();
  let sequence = 0;
  window.coveScreenShareActivity = { acquire: () => {
    const id = ++sequence; active.add(id); return () => { active.delete(id); };
  } };
  f.publish(() => pending.promise);
  const old = f.api.startScreenShare(); await flush();
  f.api.stopScreenShare();
  assert.deepEqual([...active], []);
  f.publish(async options => { const p = producer('new'); p.track = options.track; return p; });
  await f.api.startScreenShare();
  pending.resolve(producer('old')); await old;
  assert.deepEqual([...active], [2]);
  assert.equal(f.sharing(), true);
  f.api.stopScreenShare(); assert.deepEqual([...active], []);
});

test('scheduling policy failures cannot cancel a healthy browser screen publication', async t => {
  const f = fixture(t);
  window.coveScreenShareActivity = { acquire: () => { throw new Error('policy unavailable'); } };
  assert.equal(await f.api.startScreenShare(), true);
  assert.equal(f.sharing(), true);
  assert.deepEqual(f.alerts, []);
  f.api.stopScreenShare();
});

test('changing screen source keeps audio ownership, while audio toggles and stop release the producer', async t => {
  const f = fixture(t);
  let starts = 0, closes = 0;
  f.startAudio(async () => { starts++; f.screenAudioProducer.current = producer(`audio-${starts}`); });
  f.closeAudio(() => { closes++; f.screenAudioProducer.current?.close(); f.screenAudioProducer.current = null; });
  await f.api.startScreenShare('720p', 30, true);
  const firstAudio = f.screenAudioProducer.current;
  assert.ok(firstAudio);
  assert.equal(f.settings.audio, true);
  await f.api.updateScreenShare('1080p', 30, true);
  assert.equal(f.screenAudioProducer.current, firstAudio, 'replacing video keeps the audio producer');
  assert.equal(starts, 1);
  assert.equal(closes, 0);
  await f.api.updateScreenShare('1080p', 30, false);
  assert.equal(firstAudio.closed, true);
  assert.equal(f.screenAudioProducer.current, null);
  assert.equal(f.settings.audio, false);
  await f.api.updateScreenShare('1080p', 30, true);
  assert.ok(f.screenAudioProducer.current);
  assert.equal(starts, 2);
  assert.equal(f.settings.audio, true);
  f.api.stopScreenShare();
  assert.equal(f.screenAudioProducer.current, null);
  assert.equal(closes, 2);
});

test('leaving while the picker is pending releases only the late captured track without publishing', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), late = stream();
  f.capture(() => pending.promise);
  const start = f.api.startScreenShare();
  f.mediaGeneration.current++;
  f.sendTransport.current = null;
  pending.resolve(late);
  await start;
  assert.equal(f.produced.length, 0);
  assert.equal(late.track.readyState, 'ended');
  assert.equal(f.sharing(), false);
  assert.deepEqual(f.alerts, []);
});

test('a picker result from an old voice generation cannot publish on the replacement transport', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), late = stream();
  f.capture(() => pending.promise);
  const start = f.api.startScreenShare();
  f.mediaGeneration.current++;
  let replacementPublishes = 0;
  f.sendTransport.current = { produce: async () => { replacementPublishes++; return producer('new-room'); } };
  pending.resolve(late);
  await start;
  assert.equal(replacementPublishes, 0);
  assert.equal(late.track.readyState, 'ended');
  assert.equal(f.screenProducer.current, null);
});

test('a new voice session can start sharing before its old picker returns', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), late = stream(), current = stream();
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenShare();
  f.mediaGeneration.current++;
  f.sendTransport.current = { produce: async () => producer('new-room') };
  f.capture(async () => current);
  await f.api.startScreenShare();
  const captures = f.captures(), active = f.screenProducer.current;
  pending.resolve(late);
  await oldStart;
  assert.equal(captures, 2);
  assert.equal(active?.id, 'new-room');
  assert.equal(f.screenProducer.current, active);
  assert.equal(current.track.readyState, 'live');
  assert.equal(late.track.readyState, 'ended');
});

test('stop then start wins over the old picker result and its cleanup cannot stop the new share', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>(), late = stream(), current = stream();
  f.capture(() => pending.promise);
  const oldStart = f.api.startScreenShare();
  f.api.stopScreenShare();
  f.capture(async () => current);
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  pending.resolve(late);
  await oldStart;
  assert.equal(f.produced.length, 1);
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.localScreenRef.current, current);
  assert.equal(current.track.readyState, 'live');
  assert.equal(active.closes, 0);
  assert.equal(late.track.readyState, 'ended');
  assert.equal(f.sharing(), true);
});

test('a late producer is closed as its own resource without replacing or closing a newer producer', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof producer>>(), oldProducer = producer('old');
  f.publish(() => pending.promise);
  const oldStart = f.api.startScreenShare();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.produced.length, 1);
  f.api.stopScreenShare();
  f.publish(async () => producer('current'));
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  pending.resolve(oldProducer);
  await oldStart;
  assert.equal(oldProducer.closed, true);
  assert.equal(active.closed, false);
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.sharing(), true);
});

test('late replaceTrack completion cannot restore the previous capture over a new share', async t => {
  const f = fixture(t), first = stream(), late = stream(), current = stream();
  f.capture(async () => first);
  await f.api.startScreenShare();
  const pending = deferred<void>();
  f.screenProducer.current.replaceTrack = () => pending.promise;
  f.capture(async () => late);
  const update = f.api.updateScreenShare();
  await new Promise(resolve => setImmediate(resolve));
  f.api.stopScreenShare();
  f.capture(async () => current);
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  pending.resolve();
  await update;
  assert.equal(f.localScreenRef.current, current);
  assert.equal(f.screenProducer.current, active);
  assert.equal(current.track.readyState, 'live');
  assert.equal(late.track.readyState, 'ended');
  assert.equal(f.sharing(), true);
});

test('a queued ended event for a previous track cannot stop the new share', async t => {
  const f = fixture(t), first = stream();
  f.capture(async () => first);
  await f.api.startScreenShare();
  const ended = first.track.onended!;
  f.api.stopScreenShare();
  f.capture(async () => stream());
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  ended();
  assert.equal(f.screenProducer.current, active);
  assert.equal(active.closed, false);
  assert.equal(f.sharing(), true);
});

test('repeated start while the same picker is pending does not request another capture', async t => {
  const f = fixture(t), pending = deferred<ReturnType<typeof stream>>();
  f.capture(() => pending.promise);
  const first = f.api.startScreenShare();
  const second = f.api.startScreenShare();
  assert.equal(f.captures(), 1);
  pending.resolve(stream());
  await Promise.all([first, second]);
  assert.equal(f.produced.length, 1);
});

test('updates acquire immediately but commit in call order when capture results arrive backwards', async t => {
  const f = fixture(t), original = stream(), first = stream(), last = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  const firstCapture = deferred<ReturnType<typeof stream>>(), lastCapture = deferred<ReturnType<typeof stream>>();
  let captures = 0;
  f.capture(() => ++captures === 1 ? firstCapture.promise : lastCapture.promise);
  const firstUpdate = f.api.updateScreenShare('540p', 120);
  const lastUpdate = f.api.updateScreenShare('1080p', 60);
  assert.equal(captures, 2, 'both capture requests retain the originating user activation');
  lastCapture.resolve(last);
  await flush();
  const beforeFirstCapture = f.localScreenRef.current;
  firstCapture.resolve(first);
  await Promise.all([firstUpdate, lastUpdate]);
  assert.equal(beforeFirstCapture, original, 'a later ready capture must not jump an earlier update');
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.localScreenRef.current, last);
  assert.equal(active.track, last.track);
  assert.equal(original.track.stops, 1);
  assert.equal(first.track.stops, 1);
  assert.equal(last.track.stops, 0);
  assert.equal(f.settings.preset, '1080p');
  assert.equal(f.settings.fps, 60);
  assert.deepEqual(f.alerts, []);
});

test('a ready update waits for an in-flight replacement without stopping the attached track', async t => {
  const f = fixture(t), original = stream(), first = stream(), last = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  const replacing = deferred<void>(), replacements: unknown[] = [];
  active.replaceTrack = async ({ track }: { track: typeof first.track }) => {
    replacements.push(track);
    active.track = track;
    if (track === first.track) await replacing.promise;
  };
  f.capture(async () => first);
  const firstUpdate = f.api.updateScreenShare('540p', 120);
  await flush();
  f.capture(async () => last);
  const lastUpdate = f.api.updateScreenShare('1080p', 60);
  await flush();
  const replacementsWhilePending = replacements.slice();
  const attachedWhilePending = active.track;
  const firstStopsWhilePending = first.track.stops;
  replacing.resolve();
  await Promise.all([firstUpdate, lastUpdate]);
  assert.deepEqual(replacementsWhilePending, [first.track]);
  assert.equal(attachedWhilePending, first.track);
  assert.equal(firstStopsWhilePending, 0);
  assert.deepEqual(replacements, [first.track, last.track]);
  assert.equal(f.localScreenRef.current, last);
  assert.equal(active.track, last.track);
  assert.equal(original.track.stops, 1);
  assert.equal(first.track.stops, 1);
  assert.equal(last.track.stops, 0);
});

test('stop releases ready queued candidates before a pending replacement completes and a new session can update', async t => {
  const f = fixture(t), original = stream(), pending = stream(), queued = stream(), current = stream(), newest = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const oldProducer = f.screenProducer.current, replacing = deferred<void>();
  oldProducer.replaceTrack = async ({ track }: { track: typeof pending.track }) => {
    oldProducer.track = track;
    await replacing.promise;
  };
  f.capture(async () => pending);
  const firstUpdate = f.api.updateScreenShare('540p', 120);
  await flush();
  f.capture(async () => queued);
  const queuedUpdate = f.api.updateScreenShare('1080p', 60);
  await flush();
  f.api.stopScreenShare();
  const candidateStopsAtStop = [pending.track.stops, queued.track.stops];
  f.capture(async () => current);
  await f.api.startScreenShare();
  const active = f.screenProducer.current;
  f.capture(async () => newest);
  let newUpdateFinished = false;
  const newUpdate = f.api.updateScreenShare('1440p', 120, false, true, true).then(() => { newUpdateFinished = true; });
  await flush();
  const finishedBeforeOldReplacement = newUpdateFinished;
  replacing.resolve();
  await Promise.all([firstUpdate, queuedUpdate, newUpdate]);
  assert.deepEqual(candidateStopsAtStop, [1, 1], 'stop owns every uncommitted candidate, even behind a pending replacement');
  assert.equal(finishedBeforeOldReplacement, true, 'new sessions do not share the old pending queue');
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.localScreenRef.current, newest);
  assert.equal(active.track, newest.track);
  assert.equal(newest.track.stops, 0);
  assert.equal(current.track.stops, 1);
  assert.equal(pending.track.stops, 1);
  assert.equal(queued.track.stops, 1);
  assert.equal(f.settings.preset, '1440p');
  assert.equal(f.settings.nativeResolution, true);
  assert.deepEqual(f.alerts, []);
});

test('leaving closes ready queued captures while a previous capture is still pending', async t => {
  const f = fixture(t), original = stream(), late = stream(), queued = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current, pendingCapture = deferred<ReturnType<typeof stream>>();
  f.capture(() => pendingCapture.promise);
  const firstUpdate = f.api.updateScreenShare('540p', 120);
  f.capture(async () => queued);
  const queuedUpdate = f.api.updateScreenShare('1080p', 60);
  await flush();
  f.mediaGeneration.current++;
  active.close();
  f.screenProducer.current = null;
  f.sendTransport.current = null;
  f.localScreenRef.current?.getTracks().forEach((track: typeof original.track) => track.stop());
  f.localScreenRef.current = null;
  const queuedStopsAtLeave = queued.track.stops;
  pendingCapture.resolve(late);
  await Promise.all([firstUpdate, queuedUpdate]);
  assert.equal(queuedStopsAtLeave, 1, 'producer close releases candidates without waiting for the old picker');
  assert.equal(late.track.stops, 1);
  assert.equal(queued.track.stops, 1);
  assert.equal(f.screenProducer.current, null);
  assert.equal(f.localScreenRef.current, null);
  assert.deepEqual(f.alerts, []);
});

test('canceling a later capture preserves the successful earlier update', async t => {
  const f = fixture(t), original = stream(), first = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current, firstCapture = deferred<ReturnType<typeof stream>>();
  f.capture(() => firstCapture.promise);
  const firstUpdate = f.api.updateScreenShare('540p', 120);
  f.capture(async () => { throw new DOMException('picker canceled', 'NotAllowedError'); });
  const canceledUpdate = f.api.updateScreenShare('1080p', 60);
  await flush();
  firstCapture.resolve(first);
  await Promise.all([firstUpdate, canceledUpdate]);
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.localScreenRef.current, first);
  assert.equal(active.track, first.track);
  assert.equal(original.track.stops, 1);
  assert.equal(first.track.stops, 0);
  assert.equal(f.settings.preset, '540p');
  assert.equal(f.settings.fps, 120);
  assert.deepEqual(f.alerts, []);
});

test('a failed replacement releases only its candidate and a later update can still commit', async t => {
  const f = fixture(t), original = stream(), failed = stream(), last = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current, lastCapture = deferred<ReturnType<typeof stream>>();
  active.replaceTrack = async ({ track }: { track: typeof failed.track }) => {
    if (track === failed.track) throw new Error('replace failed');
    active.track = track;
  };
  f.capture(async () => failed);
  const failedUpdate = f.api.updateScreenShare('540p', 120);
  f.capture(() => lastCapture.promise);
  const lastUpdate = f.api.updateScreenShare('1080p', 60);
  await failedUpdate;
  const beforeLast = f.localScreenRef.current;
  const originalStopsBeforeLast = original.track.stops;
  lastCapture.resolve(last);
  await lastUpdate;
  assert.equal(beforeLast, original);
  assert.equal(originalStopsBeforeLast, 0);
  assert.equal(failed.track.stops, 1);
  assert.equal(f.localScreenRef.current, last);
  assert.equal(active.track, last.track);
  assert.equal(original.track.stops, 1);
  assert.equal(last.track.stops, 0);
  assert.equal(f.alerts.length, 1);
});

test('the committed track ending during audio startup stops the share and releases a queued capture', async t => {
  const f = fixture(t), original = stream(), current = stream(), queued = stream();
  f.capture(async () => original);
  await f.api.startScreenShare();
  const active = f.screenProducer.current, pendingAudio = deferred<void>();
  f.startAudio(() => pendingAudio.promise);
  f.capture(async () => current);
  const firstUpdate = f.api.updateScreenShare('540p', 120, true);
  await flush();
  f.capture(async () => queued);
  const queuedUpdate = f.api.updateScreenShare('1080p', 60, false);
  await flush();
  current.track.readyState = 'ended';
  current.track.onended?.();
  const stoppedWhileAudioPending = !f.sharing();
  const queuedStopsWhileAudioPending = queued.track.stops;
  pendingAudio.resolve();
  await Promise.all([firstUpdate, queuedUpdate]);
  assert.equal(stoppedWhileAudioPending, true);
  assert.equal(queuedStopsWhileAudioPending, 1);
  assert.equal(active.closed, true);
  assert.equal(f.screenProducer.current, null);
  assert.equal(f.localScreenRef.current, null);
  assert.equal(current.track.stops, 1);
  assert.equal(queued.track.stops, 1);
  assert.deepEqual(f.alerts, []);
});

test('initial capture ending during audio startup closes its publication before a new share starts', async t => {
  const f = fixture(t), ended = stream(), current = stream(), pendingAudio = deferred<void>();
  f.startAudio(() => pendingAudio.promise);
  f.capture(async () => ended);
  const oldStart = f.api.startScreenShare('540p', 120, true);
  await flush();
  const oldProducer = f.screenProducer.current;
  ended.track.readyState = 'ended';
  ended.track.onended?.();
  const closedWhileAudioPending = oldProducer.closed;
  const publicationWhileAudioPending = f.screenProducer.current;
  const streamWhileAudioPending = f.localScreenRef.current;
  f.capture(async () => current);
  await f.api.startScreenShare('1080p', 60, false);
  const active = f.screenProducer.current;
  pendingAudio.resolve();
  await oldStart;
  assert.equal(closedWhileAudioPending, true);
  assert.equal(publicationWhileAudioPending, null);
  assert.equal(streamWhileAudioPending, null);
  assert.notEqual(active, oldProducer);
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.localScreenRef.current, current);
  assert.equal(active.closed, false);
  assert.equal(current.track.stops, 0);
  assert.equal(f.sharing(), true);
  assert.deepEqual(f.alerts, []);
});

test('a transient socket loss during audio startup preserves the first committed video', async t => {
  for (const outcome of ['resolve', 'reject'] as const) await t.test(outcome, async subtest => {
    const f = fixture(subtest), first = stream(), pendingAudio = deferred<void>();
    const audioGuard: { current?: () => boolean } = {};
    f.capture(async () => first);
    f.startAudio(isCurrent => { audioGuard.current = isCurrent; return pendingAudio.promise; });
    const firstStart = f.api.startScreenShare('720p', 30, true);
    await flush();
    const active = f.screenProducer.current;
    assert.ok(active);
    assert.ok(audioGuard.current);
    assert.equal(f.localScreenRef.current, first);
    assert.equal(f.localScreen(), first);
    assert.equal(f.sharing(), false, 'startup remains pending until audio settles');

    f.socket.id = undefined;
    assert.equal(audioGuard.current(), true, 'signal loss does not invalidate committed video');
    if (outcome === 'reject') pendingAudio.reject(new Error('audio startup canceled by signal loss'));
    else pendingAudio.resolve();
    await firstStart;
    assert.equal(f.screenProducer.current, active);
    assert.equal(active.closed, false);
    assert.equal(first.track.readyState, 'live');
    assert.equal(first.track.stops, 0);
    assert.equal(f.localScreenRef.current, first);
    assert.equal(f.localScreen(), first);
    assert.equal(f.sharing(), true);
    assert.equal(f.captures(), 1);
    assert.equal(f.produced.length, 1);
    assert.deepEqual(f.alerts, []);
  });
});

test('audio cancellation observed during signal loss remains silent after the same socket id returns', async t => {
  const f = fixture(t), first = stream(), pendingAudio = deferred<void>();
  const audioGuard: { current?: () => boolean } = {};
  f.capture(async () => first);
  f.startAudio(isCurrent => { audioGuard.current = isCurrent; return pendingAudio.promise; });
  const start = f.api.startScreenShare('720p', 30, true);
  await flush();
  const active = f.screenProducer.current;
  assert.ok(active);
  assert.ok(audioGuard.current);
  f.socket.id = undefined;
  assert.equal(audioGuard.current(), true);
  f.socket.id = 'desktop';
  pendingAudio.reject(new Error('delayed audio cancellation'));
  await start;
  assert.equal(f.screenProducer.current, active);
  assert.equal(active.closed, false);
  assert.equal(first.track.readyState, 'live');
  assert.equal(f.localScreen(), first);
  assert.equal(f.sharing(), true);
  assert.deepEqual(f.alerts, []);
});

test('a repeated start during transient signal loss cannot launch another capture', async t => {
  const f = fixture(t), pendingAudio = deferred<void>();
  f.startAudio(() => pendingAudio.promise);
  const firstStart = f.api.startScreenShare('720p', 30, true);
  await flush();
  const active = f.screenProducer.current;
  assert.ok(active);
  f.socket.id = undefined;
  await f.api.startScreenShare('1080p', 60, false);
  assert.equal(f.captures(), 1);
  assert.equal(f.produced.length, 1);
  assert.equal(f.screenProducer.current, active);
  pendingAudio.resolve();
  await firstStart;
  assert.equal(f.screenProducer.current, active);
  assert.equal(f.sharing(), true);
});

test('a socket change before video publication cancels and releases the old attempt', async t => {
  const f = fixture(t), first = stream(), pending = deferred<ReturnType<typeof producer>>();
  const oldProducer = producer('pending-video');
  f.capture(async () => first);
  f.publish(() => pending.promise);
  const start = f.api.startScreenShare('720p', 30, false);
  await flush();
  assert.equal(f.captures(), 1);
  assert.equal(f.produced.length, 1);
  assert.equal(f.localScreen(), null);
  f.socket.id = undefined;
  pending.resolve(oldProducer);
  await start;
  assert.equal(oldProducer.closed, true);
  assert.equal(first.track.readyState, 'ended');
  assert.equal(f.screenProducer.current, null);
  assert.equal(f.localScreenRef.current, null);
  assert.equal(f.localScreen(), null);
  assert.equal(f.sharing(), false);
  assert.deepEqual(f.alerts, []);
});

test('a media generation or transport change during audio startup cleans the old publication', async t => {
  for (const change of ['media-generation', 'transport'] as const) await t.test(change, async subtest => {
    const f = fixture(subtest), first = stream(), pendingAudio = deferred<void>();
    f.capture(async () => first);
    f.startAudio(() => pendingAudio.promise);
    const start = f.api.startScreenShare('720p', 30, true);
    await flush();
    const oldProducer = f.screenProducer.current;
    assert.ok(oldProducer);
    assert.equal(f.localScreen(), first);
    if (change === 'media-generation') f.mediaGeneration.current++;
    else f.sendTransport.current = { produce: async () => producer('replacement-transport') };
    pendingAudio.resolve();
    await start;
    assert.equal(oldProducer.closed, true);
    assert.equal(first.track.readyState, 'ended');
    assert.equal(f.screenProducer.current, null);
    assert.equal(f.localScreenRef.current, null);
    assert.equal(f.localScreen(), null);
    assert.equal(f.sharing(), false);
    assert.deepEqual(f.alerts, []);
  });
});

test('ordinary audio startup failure still alerts while preserving the video', async t => {
  const f = fixture(t), first = stream();
  f.capture(async () => first);
  f.startAudio(async () => { throw new Error('audio device failed'); });
  await f.api.startScreenShare('720p', 30, true);
  assert.equal(f.screenProducer.current.closed, false);
  assert.equal(first.track.readyState, 'live');
  assert.equal(f.localScreen(), first);
  assert.equal(f.sharing(), true);
  assert.equal(f.alerts.length, 1);
});

test('late initial audio after explicit stop cannot clear a newer video or audio publication', async t => {
  const f = fixture(t), first = stream(), next = stream(), pendingAudio = deferred<void>();
  const nextAudio = producer('new-audio');
  let audioStarts = 0, audioCloses = 0;
  f.startAudio(() => {
    if (++audioStarts === 1) return pendingAudio.promise;
    f.screenAudioProducer.current = nextAudio;
    return Promise.resolve();
  });
  f.closeAudio(() => {
    audioCloses++;
    f.screenAudioProducer.current?.close();
    f.screenAudioProducer.current = null;
  });
  f.capture(async () => first);
  const firstStart = f.api.startScreenShare('720p', 30, true);
  await flush();
  const firstProducer = f.screenProducer.current;
  assert.ok(firstProducer);
  assert.equal(f.localScreen(), first);

  f.api.stopScreenShare();
  assert.equal(firstProducer.closed, true);
  assert.equal(first.track.readyState, 'ended');
  assert.equal(f.localScreen(), null);
  assert.equal(audioCloses, 1);
  f.capture(async () => next);
  await f.api.startScreenShare('720p', 30, true);
  const active = f.screenProducer.current;
  assert.ok(active);
  assert.notEqual(active, firstProducer);
  assert.equal(f.localScreenRef.current, next);
  assert.equal(f.localScreen(), next);
  assert.equal(f.screenAudioProducer.current, nextAudio);
  assert.equal(f.sharing(), true);

  pendingAudio.reject(new Error('old audio canceled'));
  await firstStart;
  assert.equal(firstProducer.closed, true);
  assert.equal(first.track.readyState, 'ended');
  assert.equal(f.screenProducer.current, active);
  assert.equal(active.closed, false);
  assert.equal(f.localScreenRef.current, next);
  assert.equal(f.localScreen(), next);
  assert.equal(next.track.readyState, 'live');
  assert.equal(f.screenAudioProducer.current, nextAudio);
  assert.equal(nextAudio.closed, false);
  assert.equal(audioCloses, 1, 'old cleanup must not close the current audio');
  assert.equal(f.sharing(), true);
  assert.deepEqual(f.alerts, []);
});

test('publishing hooks bound preset capture dimensions and keep native capture unconstrained', async t => {
  const f = fixture(t);
  await f.api.startScreenShare('540p', 120, false, false, false);
  await f.api.updateScreenShare('1080p', 120, false, false, false);
  await f.api.updateScreenShare('1080p', 120, false, false, true);
  f.api.stopScreenShare();
  await f.api.startScreenShare('1080p', 60, false, false, false);
  assert.deepEqual(f.captureRequests, [
    { video: { frameRate: { ideal: 120, max: 120 }, width: { max: 960 }, height: { max: 540 } }, audio: false },
    { video: { frameRate: { ideal: 120, max: 120 }, width: { max: 1920 }, height: { max: 1080 } }, audio: false },
    { video: { frameRate: { ideal: 120, max: 120 } }, audio: false },
    { video: { frameRate: { ideal: 60, max: 60 }, width: { max: 1920 }, height: { max: 1080 } }, audio: false },
  ]);
  assert.deepEqual(f.alerts, []);
});

test('voice reset during active native share or recovery releases display cleanly without alert', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  assert.equal(await f.api.startScreenShare('1080p', 30, false, true), true);
  assert.equal(f.sharing(), true);

  // Trigger a native capture drop and immediately switch rooms (resetVoice path)
  // while recovery is in flight and would otherwise fail with authorization_expired.
  const hold = native.holdNextStart();
  native.failures.push('authorization_expired');
  native.failLatest('stopped');
  await until(() => native.starts.length === 2);

  f.mediaGeneration.current += 1;
  f.resetScreenPublishingRef.current?.();
  f.screenProducer.current?.close();
  f.screenProducer.current = null;
  f.localScreenRef.current?.getTracks().forEach((track: any) => { track.onended = null; track.stop(); });
  f.localScreenRef.current = null;
  hold.resolve();
  await flush();
  await flush();

  assert.deepEqual(native.releases, [native.authorizationId]);
  assert.deepEqual(f.alerts, []);
});

test('voice reset during pending native startup aborts capture without alerting', async t => {
  const f = fixture(t), native = nativeCaptureFixture(t);
  const hold = native.holdNextStart();
  const starting = f.api.startScreenShare('1080p', 30, false, true);
  await until(() => native.starts.length === 1);

  f.mediaGeneration.current += 1;
  f.resetScreenPublishingRef.current?.();
  hold.resolve();
  assert.equal(await starting, false);
  assert.deepEqual(native.releases, [native.authorizationId]);
  assert.deepEqual(f.alerts, []);
});
