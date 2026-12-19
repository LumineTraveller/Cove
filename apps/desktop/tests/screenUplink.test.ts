import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Producer, RtpCapabilities, Transport } from '../src/features/media/desktopMediaSupport';
import { prepareScreenUplink, screenUplinkDevices, ScreenTransportUnavailable, screenUplink, supportScreenUplink, waitForScreenTransport } from '../src/features/media/transport/screenUplink';
import { immediateScreenAccepted, screenPlayoutOffer, supportsImmediateScreen } from '../src/features/media/transport/screenPlayout';

function stub<T extends Producer | Transport>() {
  const observer = new EventEmitter();
  const instance = {
    observer, closed: false, close() {
      if (instance.closed) return;
      instance.closed = true;
      observer.emit('close');
    },
  };
  return instance as unknown as T;
}

test('only the dedicated screen answer gives its Opus m-line the negotiated video ceiling', async () => {
  const caps: RtpCapabilities = { codecs: [
    { kind: 'audio', mimeType: 'audio/Opus', clockRate: 48_000, channels: 2,
      parameters: { maxaveragebitrate: 128_000, useinbandfec: 1 } },
    { kind: 'audio', mimeType: 'audio/PCMU', clockRate: 8000 },
    { kind: 'video', mimeType: 'video/AV1', clockRate: 90_000 },
  ] };
  const original = structuredClone(caps);
  const loaded: RtpCapabilities[] = [];
  const build = () => ({ async load({ routerRtpCapabilities }: { routerRtpCapabilities: RtpCapabilities }) {
    loaded.push(routerRtpCapabilities);
  } });
  const voice = build();
  const select = screenUplinkDevices(voice, caps, build);
  for (const value of [undefined, NaN, Infinity, 0, -1]) assert.equal(await select(value), voice);
  assert.equal(loaded.length, 0);
  const dedicated = await select(35_700_000);
  assert.notEqual(dedicated, voice);
  assert.equal(await select(35_700_000), dedicated);
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0].codecs![0].parameters,
    { maxaveragebitrate: 128_000, useinbandfec: 1, 'x-google-max-bitrate': 35_700 });
  assert.deepEqual(loaded[0].codecs!.slice(1), original.codecs!.slice(1));
  assert.notEqual(await select(71_500_000), dedicated);
  assert.equal(loaded[1].codecs![0].parameters?.['x-google-max-bitrate'], 71_500);
  assert.deepEqual(caps, original, 'microphone, receiving and compatibility capabilities stay intact');
  const fixed = screenUplinkDevices(voice, loaded[0], build);
  assert.equal(await fixed(200_000_000), voice, 'a server-defined bound takes precedence');
});

test('unavailable or stalled optional screen capabilities retain the existing connection factory', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const caps: RtpCapabilities = { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48_000 }] };
  const base = { async load() {} };
  const broken = screenUplinkDevices(base, caps, () => ({ async load() { throw Error('unsupported'); } }));
  assert.equal(await broken(35_700_000), base);
  const stuck = screenUplinkDevices(base, caps, () => ({ load: () => new Promise<void>(() => {}) }));
  const pending = stuck(35_700_000);
  t.mock.timers.tick(400);
  assert.equal(await pending, base);
});

test('the dedicated uplink receives the negotiated ceiling before the audio track is attached', async () => {
  const voice = stub<Transport>();
  const screen = stub<Transport>();
  const controller = new AbortController();
  supportScreenUplink(voice, async (_current, _fail, max) => {
    assert.equal(max, 35_700_000);
    return screen;
  });
  const prep = await prepareScreenUplink(voice, controller.signal, () => true, () => assert.fail(), 35_700_000);
  assert.ok(prep);
  assert.equal(screenUplink(voice), voice);
  prep.commit(stub<Producer>());
  assert.equal(screenUplink(voice), screen);
  controller.abort();
  assert.equal(screenUplink(voice), voice);
});

test('playout is negotiated only for a matching original GPU screen, never another viewer', t => {
  const delay = { uri: 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay', id: 9 };
  const mid = { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', id: 3 };
  const params = { headerExtensions: [mid, delay], codecs: [{ mimeType: 'video/AV1', clockRate: 90_000, payloadType: 101 }] };
  const data = { type: 'screen', smoothPlayback: false, gpuEncoding: true };
  const native = { signalPlayout: false };
  const bridge = { window: { coveNativeScreen: native }, RTCRtpScriptTransform: class {}, AudioDecoder: class {}, AudioWorkletNode: class {} };
  for (const [key, value] of Object.entries(bridge)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key));
  }
  assert.equal(screenPlayoutOffer(params, data, true).rtpParameters, params);
  assert.equal(supportsImmediateScreen(() => { throw Error('audio'); }), false);
  native.signalPlayout = true;
  const offer = screenPlayoutOffer(params, data, true);
  assert.equal(offer.rtpParameters, params);
  assert.equal(offer.appData.immediateScreen, 1);
  for (const options of [{ type: 'screen-mobile' }, { smoothPlayback: true }, { gpuEncoding: false }]) {
    const off = screenPlayoutOffer(params, { ...data, ...options }, true);
    assert.equal(off.appData.immediateScreen, undefined);
    assert.deepEqual(off.rtpParameters.headerExtensions, [mid]);
  }
  assert.deepEqual(screenPlayoutOffer(params, data).rtpParameters.headerExtensions, [mid]);
  assert.deepEqual(params.headerExtensions, [mid, delay]);
  const reply = { rtpParameters: params, kind: 'video', immediateScreen: 1 };
  assert.equal(immediateScreenAccepted(true, reply), true);
  assert.equal(immediateScreenAccepted(false, reply), false);
  assert.equal(immediateScreenAccepted(true, { ...reply, immediateScreen: undefined }), false);
  assert.equal(immediateScreenAccepted(true, { ...reply, rtpParameters: { ...params, headerExtensions: [mid] } }), false);
  assert.equal(immediateScreenAccepted(true, { ...reply, kind: 'audio' }), false);
  for (const sampleRate of [48_000, 44_100])
    assert.equal(supportsImmediateScreen(() => ({ audioWorklet: {}, sampleRate }) as AudioContext), sampleRate === 48_000);
});

test('screen audio and diagnostics follow the video only after commit; voice and mobile are independent', async () => {
  const voice = stub<Transport>(), upload = stub<Transport>(), publisher = stub<Producer>();
  const controller = new AbortController();
  const begin = () => prepareScreenUplink(voice, controller.signal, () => true, () => assert.fail('not failed'));
  assert.equal(begin(), undefined);
  assert.equal(screenUplink(voice), voice);
  supportScreenUplink(voice, async () => upload);
  const pending = await begin();
  assert.equal(pending?.transport, upload);
  assert.equal(screenUplink(voice), voice);
  pending!.commit(publisher);
  assert.equal(screenUplink(voice), upload);
  publisher.close();
  assert.equal(upload.closed, true);
  assert.equal(voice.closed, false);
  assert.equal(screenUplink(voice), voice);
  voice.close();
  assert.equal(begin(), undefined);
});

test('cancel or leave cleans up the dedicated upload on either side of its ACK', async () => {
  for (const order of ['cancel-pending', 'leave-pending', 'cancel-offer', 'leave-live']) {
    const voice = stub<Transport>(), upload = stub<Transport>();
    const controller = new AbortController();
    supportScreenUplink(voice, async () => upload);
    const starting = prepareScreenUplink(voice, controller.signal, () => true, () => assert.fail('no failure'));
    if (order === 'cancel-pending') controller.abort();
    if (order === 'leave-pending') voice.close();
    const pending = await starting;
    if (order === 'cancel-offer') {
      controller.abort();
      assert.throws(() => pending!.commit(stub<Producer>()));
    } else if (order === 'leave-live') {
      pending!.commit(stub<Producer>());
      voice.close();
    } else assert.equal(pending, undefined);
    assert.equal(upload.closed, true);
    assert.equal(screenUplink(voice), voice);
  }
});

test('a stale failure cannot retire a successor; a live failure closes the screen connection only once', async () => {
  const voice = stub<Transport>();
  const fail: Array<() => void> = [];
  let failures = 0;
  supportScreenUplink(voice, async (_, failed) => { fail.push(failed); return stub<Transport>(); });
  const begin = () => prepareScreenUplink(voice, new AbortController().signal, () => true, () => failures++);
  const first = await begin(), original = stub<Producer>();
  first!.commit(original);
  original.close();
  const second = await begin();
  second!.commit(stub<Producer>());
  fail[0]();
  assert.equal(failures, 0);
  assert.equal(screenUplink(voice), second!.transport);
  fail[1]();
  fail[1]();
  assert.equal(failures, 1);
  assert.equal(second!.transport.closed, true);
  assert.equal(voice.closed, false);
  voice.close();
});

test('the extra connection must complete ICE and DTLS before publishing a screen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const state of ['connected', 'disconnected', 'failed', 'close', 'timeout']) {
    const emitter = Object.assign(new EventEmitter(), {
      observer: new EventEmitter(), connectionState: 'new', closed: false,
    });
    let published = false;
    const waiting = waitForScreenTransport(emitter as unknown as Transport).then(() => { published = true; });
    emitter.emit('connectionstatechange', 'connecting');
    t.mock.timers.tick(3_499);
    await Promise.resolve();
    assert.equal(published, false);
    if (state === 'timeout') t.mock.timers.tick(1);
    else if (state === 'close') emitter.observer.emit('close');
    else emitter.emit('connectionstatechange', state);
    if (state === 'connected') await waiting;
    else await assert.rejects(waiting, ScreenTransportUnavailable);
    assert.equal(published, state === 'connected');
    assert.equal(emitter.listenerCount('connectionstatechange'), 0);
    assert.equal(emitter.observer.listenerCount('close'), 0);
  }
  await waitForScreenTransport({ connectionState: 'connected' } as unknown as Transport);
  await assert.rejects(waitForScreenTransport({ closed: true } as Transport), ScreenTransportUnavailable);
});
