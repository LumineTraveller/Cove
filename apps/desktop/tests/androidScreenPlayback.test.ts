import assert from 'node:assert/strict';
import test from 'node:test';
import { readScreenPlaybackSettings } from '../src/features/media/desktopMediaSupport';
import { avcScreenCodec, screenVideoCodec, MobileFramePacer } from '../src/features/media/screen/screenVideoCodec';
import { prepareScreenReceiver, startInteractivePlayback } from '../src/features/media/screen/screenInteractivePlayback';

test('only phone publications enter additional receiver paths, including after remote policy changes', () => {
  const first = readScreenPlaybackSettings({ client: 'android', smoothPlayback: false });
  const update = readScreenPlaybackSettings({ remoteControlActive: true });
  assert.equal(({ ...first, ...update }).androidSender, true);
  assert.equal(readScreenPlaybackSettings({ client: 'desktop' }).androidSender, undefined);
  for (const mime of ['video/h264', 'video/vp8', 'video/vp9']) {
    assert.ok(screenVideoCodec(mime, true));
    assert.equal(screenVideoCodec(mime, false), undefined);
  }
  assert.equal(screenVideoCodec('video/av1', true), screenVideoCodec('video/av1', false));
  assert.equal(screenVideoCodec('video/rtx', true), undefined);
});

test('Annex B uses the actual SPS for high resolution and rejects missing and truncated headers', () => {
  const sps = (...bytes: number[]) => avcScreenCodec(Uint8Array.from(bytes).buffer);
  assert.equal(sps(0, 0, 1, 0x67, 0x42, 0xe0, 0x33), 'avc1.42e033');
  assert.equal(sps(0, 0, 1, 9, 2, 0, 0, 0, 1, 0x67, 0x64, 0x0c, 0x32), 'avc1.640c32');
  assert.equal(sps(0, 0, 1, 0x67, 0x42, 0xe0), undefined);
  assert.equal(sps(0, 0, 1, 0x65, 0x64, 0, 1), undefined);
  assert.equal(sps(0, 0, 0, 1, 0xe7, 0x4d, 0x80, 0x33), undefined);
});

test('mobile deadlines absorb paired arrivals without building a queue or delaying a steady source', () => {
  const pacer = new MobileFramePacer();
  for (let i = 0; i < 100; i++) assert.equal(pacer.wait(i * 33_000, i * 33), 0);
  const shown: number[] = [];
  for (let i = 100; i < 700; i++) {
    const arrival = i * 33 + (i % 2 ? 13 : -13);
    const delay = pacer.wait(i * 33_000, arrival);
    assert.ok(delay >= 0 && delay <= 30);
    shown.push(arrival + delay);
  }
  const intervals = shown.slice(1).map((x, i) => x - shown[i]);
  assert.ok(Math.min(...intervals) > 0);
  assert.ok(Math.max(...intervals.slice(-200)) < 47);
  assert.equal(pacer.wait(28_000_000, 28000), 0);
  assert.equal(pacer.wait(0, 28001), 0);
});

test('a mobile decoder is attached only after a successful probe and is torn down with its track', async t => {
  const caps: string[] = [];
  const started: any[] = [];
  let supported = true;
  let stopped = 0;
  class Worker {
    onmessage?: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onmessage?.({ data: 'ready' })); }
    postMessage(message: unknown) { started.push(message); }
    terminate() { ++stopped; }
  }
  const globals = {
    Worker,
    VideoDecoder: class {
      static async isConfigSupported(config: VideoDecoderConfig) {
        caps.push(config.codec);
        return { supported };
      }
    },
    RTCRtpScriptTransform: class {
      constructor(public worker: Worker, public options: unknown) {}
    },
    MediaStreamTrackGenerator: class extends EventTarget {
      writable = new WritableStream();
      stop() {}
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, name, prior) : Reflect.deleteProperty(globalThis, name));
  }
  const offer = { codecs: [{ mimeType: 'video/H264' }] };
  assert.equal(await prepareScreenReceiver('video', offer), undefined);
  const presentation = await prepareScreenReceiver('video', Promise.resolve(offer), true);
  assert.ok(presentation);
  const receiver = {} as any;
  const track = new EventTarget() as MediaStreamTrack;
  presentation.bind(receiver);
  presentation.register(track);
  assert.equal(receiver.transform.options.android, true);
  assert.deepEqual(caps, ['avc1.42e033']);
  const end = startInteractivePlayback(track, () => {}, () => {});
  assert.equal(started[0]?.mobileCodec, 'avc1.42e033');
  end?.();
  track.dispatchEvent(new Event('ended'));
  presentation.dispose();
  assert.equal(stopped, 1);
  supported = false;
  assert.equal(await prepareScreenReceiver('video', offer, true), undefined);
  assert.equal(stopped, 2);
});
