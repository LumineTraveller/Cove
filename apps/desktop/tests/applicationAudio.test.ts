import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ApplicationAudioPipeline } from '../src/features/media/application-audio/applicationAudio';

function audioHarness(t: TestContext, onReplacement?: (track: MediaStreamTrack) => Promise<void>) {
  const sources: any[] = [];
  const gains: any[] = [];
  const track = { stop: t.mock.fn() };
  const context = {
    currentTime: 0, sampleRate: 48_000, state: 'running',
    close: t.mock.fn(async () => {}),
    createGain() {
      const node = {
        gain: { value: 1, setValueAtTime: t.mock.fn(), linearRampToValueAtTime: t.mock.fn() },
        connect: t.mock.fn(), disconnect: t.mock.fn(),
      };
      gains.push(node);
      return node;
    },
    createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [track], getTracks: () => [track] } }),
    createBuffer(channels: number, frames: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(frames));
      return { duration: frames / sampleRate, length: frames, getChannelData: (channel: number) => data[channel] };
    },
    createBufferSource() {
      const node = {
        buffer: null as any, onended: null as null | (() => void),
        connect: t.mock.fn(), disconnect: t.mock.fn(), start: t.mock.fn(), stop: t.mock.fn(),
      };
      sources.push(node);
      return node;
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { constructor() { return context; } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'AudioContext', previous);
    else Reflect.deleteProperty(globalThis, 'AudioContext');
  });
  return { pipeline: new ApplicationAudioPipeline(0.7, onReplacement ? 'screen' : 'application', onReplacement),
    context, sources, gains, track };
}

const pcm = (seconds = 0.04) => new Uint8Array(Math.round(48_000 * seconds) * 4);

function directScreenHarness(t: TestContext) {
  const blocks: Array<{ timestamp: number; samples: Int16Array; closed: boolean }> = [];
  let rejectWrite = false;
  let pendingWrite: Promise<void> | undefined;
  const previous = ['MediaStreamTrackGenerator', 'AudioData'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  class Block {
    closed = false;
    timestamp: number;
    samples: Int16Array;
    constructor(options: AudioDataInit) {
      assert.equal(options.sampleRate, 48000);
      assert.equal(options.numberOfChannels, 2);
      assert.equal(options.format, 's16');
      this.timestamp = options.timestamp;
      const bytes = options.data as Uint8Array;
      this.samples = new Int16Array(bytes.buffer, bytes.byteOffset, options.numberOfFrames * 2).slice();
    }
    close() { this.closed = true; }
  }
  const aborted = t.mock.fn();
  class Generator extends EventTarget {
    stop = t.mock.fn();
    writable = new WritableStream<Block>({ abort: aborted, write(block) {
      if (rejectWrite) throw new Error('audio sink closed');
      blocks.push(block);
      return pendingWrite;
    } });
  }
  Object.defineProperty(globalThis, 'AudioData', { configurable: true, value: Block });
  Object.defineProperty(globalThis, 'MediaStreamTrackGenerator', { configurable: true, value: Generator });
  const replacement = t.mock.fn(async (_track: MediaStreamTrack) => {});
  const h = audioHarness(t, replacement);
  t.after(() => {
    h.pipeline.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { ...h, blocks, replacement, aborted, fail() { rejectWrite = true; },
    block(write: Promise<void>) { pendingWrite = write; } };
}

const settleAudio = () => new Promise<void>(resolve => setImmediate(resolve));

test('screen PCM uses the sample clock, preserves stereo and clips gain without rebuffering', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  assert.equal(h.pipeline.diagnostics.mode, 'direct');
  const bytes = pcm(.02);
  const input = new Int16Array(bytes.buffer);
  input.set([24000, -25000, 8100, -8100]);
  h.pipeline.setVolume(2);
  h.pipeline.pushPcm(bytes);
  await settleAudio();
  assert.equal(h.blocks.length, 2);
  assert.deepEqual([...h.blocks[0].samples.slice(0, 4)], [32767, -32768, 16200, -16200]);
  assert.equal(h.blocks[1].timestamp - h.blocks[0].timestamp, 10_000);
  assert.equal(h.blocks[1].samples.length, 960);
  assert.equal(input[0], 24000);
  h.pipeline.setVolume(0);
  h.pipeline.pushPcm(bytes);
  await settleAudio();
  assert.equal(h.blocks.length, 4);
  assert.ok(h.blocks[2].samples.every(value => !value));
  assert.ok(h.blocks.every(block => block.closed));
  assert.equal(h.sources.length, 0);
  h.pipeline.close();
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 0);
});

test('idle loopback keeps the screen track alive, pads a partial block only once and stops with its owner', async t => {
  const h = directScreenHarness(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  await h.pipeline.resume();
  h.pipeline.setVolume(1);
  h.pipeline.prime();
  h.pipeline.prime();
  await settleAudio();
  assert.equal(h.blocks.length, 1);
  const partial = pcm(.005);
  new Int16Array(partial.buffer).fill(123);
  h.pipeline.pushPcm(partial);
  now += 50;
  t.mock.timers.tick(50);
  await settleAudio();
  assert.equal(h.blocks.length, 2);
  assert.ok(h.blocks[1].samples.subarray(0, 480).every(value => value === 123));
  assert.ok(h.blocks[1].samples.subarray(480).every(value => value === 0));
  now += 10;
  t.mock.timers.tick(10);
  await settleAudio();
  assert.equal(h.blocks.length, 3);
  assert.ok(h.blocks[2].samples.every(value => value === 0));
  h.pipeline.close();
  now += 200;
  t.mock.timers.tick(200);
  await settleAudio();
  assert.equal(h.blocks.length, 3);
  assert.equal(h.replacement.mock.callCount(), 0);
});

test('fragmented WASAPI packets preserve the exact sample order across IPC boundaries', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  h.pipeline.setVolume(1);
  const input = Int16Array.from({ length: 1920 }, (_, i) => i - 700);
  const bytes = new Uint8Array(input.buffer);
  h.pipeline.pushPcm(bytes.subarray(0, 256 * 4));
  await settleAudio();
  assert.equal(h.blocks.length, 0);
  h.pipeline.pushPcm(bytes.subarray(256 * 4, 768 * 4));
  await settleAudio();
  assert.deepEqual(h.blocks[0].samples, input.slice(0, 960));
  h.pipeline.pushPcm(bytes.subarray(768 * 4));
  await settleAudio();
  assert.deepEqual(h.blocks[1].samples, input.slice(960));
  assert.equal(h.blocks[1].timestamp - h.blocks[0].timestamp, 10_000);
  assert.equal(h.pipeline.diagnostics.bufferedMs, 0);
});

test('a delayed IPC burst does not move subsequent sample timestamps into the future', async t => {
  const h = directScreenHarness(t);
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  await h.pipeline.resume();
  h.pipeline.pushPcm(pcm(.01));
  await settleAudio();
  now += 40;
  h.pipeline.pushPcm(pcm(.01));
  await settleAudio();
  h.pipeline.pushPcm(pcm(.03));
  await settleAudio();
  now += 10;
  h.pipeline.pushPcm(pcm(.01));
  await settleAudio();
  assert.deepEqual(h.blocks.map(x => x.timestamp), [90, 100, 110, 120, 130, 140].map(x => x * 1000));
  assert.equal(h.pipeline.diagnostics.underflows, 0);
});

test('idle PCM follows its sample clock despite repeated timer rounding and never replays a suspension', async t => {
  const h = directScreenHarness(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const advance = async (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
    await settleAudio();
  };
  await h.pipeline.resume();
  t.after(() => h.pipeline.close());
  h.pipeline.setVolume(1);
  h.pipeline.prime();
  await settleAudio();
  await advance(50);
  const first = h.blocks.length;
  assert.equal(first, 2);
  for (let i = 0; i < 1_000; ++i) {
    const before = h.blocks.length;
    await advance(3); // callbacks can only wake on multiples of three
    assert.ok(h.blocks.length - before <= 1);
  }
  assert.ok(Math.abs(h.blocks.length - first - 300) <= 1, 'one 480-frame packet per 10 ms');
  const fineEnd = h.blocks.length;
  for (let i = 0; i < 250; ++i) {
    const before = h.blocks.length;
    await advance(16);
    assert.ok(h.blocks.length - before <= 2, 'at most two silent periods on a coarse clock');
  }
  assert.ok(Math.abs(h.blocks.length - fineEnd - 400) <= 1);
  assert.ok(h.blocks.slice(first).every(block => block.samples.every(x => !x)));
  const last = h.blocks.length;
  assert.ok(h.blocks.slice(first).every((item, i) =>
    item.timestamp - h.blocks[first + i - 1].timestamp === 10000));
  await advance(1_300);
  assert.equal(h.blocks.length, last + 1);
  await advance(9);
  assert.equal(h.blocks.length, last + 1, 'no catch-up burst after suspension');
  const resumed = pcm(.01);
  new Int16Array(resumed.buffer).fill(135);
  h.pipeline.pushPcm(resumed);
  await settleAudio();
  await advance(1);
  assert.equal(h.blocks.length, last + 2);
  assert.ok(h.blocks.at(-1)!.samples.every(value => value === 135));
  assert.equal(h.pipeline.diagnostics.droppedFrames, 0);
  assert.equal(h.replacement.mock.callCount(), 0);
});

test('WASAPI silence already covered by idle packets is not played twice, and resumed audio is preserved', async t => {
  const h = directScreenHarness(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  await h.pipeline.resume();
  h.pipeline.setVolume(1);
  h.pipeline.prime();
  await settleAudio();
  for (const gap of [50, 10, 10, 10, 10]) {
    now += gap;
    t.mock.timers.tick(gap);
    await settleAudio();
  }
  now += 10;
  const packet = pcm(.10);
  new Int16Array(packet.buffer).fill(192, -960);
  const start = h.blocks.length;
  h.pipeline.pushPcm(packet);
  await settleAudio();
  assert.equal(h.blocks.length, start + 1);
  assert.ok(h.blocks.at(-1)!.samples.every(x => x === 192));
  assert.equal(h.blocks.at(-1)!.timestamp, 190_000);
  assert.equal(h.pipeline.diagnostics.droppedFrames, 0);
  h.pipeline.close();
});

test('a failed direct screen writer replaces the live track once and resumes compatible playback', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  const first = h.pipeline.track;
  h.fail();
  h.pipeline.pushPcm(pcm(.01));
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 1);
  assert.equal(h.replacement.mock.calls[0].arguments[0], h.track);
  assert.notEqual(first, h.pipeline.track);
  assert.equal(h.pipeline.track, h.track);
  assert.equal(h.pipeline.diagnostics.mode, 'legacy');
  h.pipeline.pushPcm(pcm(.01));
  assert.equal(h.sources.at(-1).start.mock.calls[0].arguments[0], .02);
});

test('an established screen writer restarts once without losing volume or replacing its producer', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  const first = h.pipeline.track;
  for (let i = 0; i < 20; i++) {
    h.pipeline.pushPcm(pcm(.05));
    await settleAudio();
  }
  h.pipeline.setVolume(0);
  first.dispatchEvent(new Event('ended'));
  await settleAudio();
  assert.equal(h.pipeline.diagnostics.mode, 'direct');
  assert.equal(h.replacement.mock.callCount(), 1);
  assert.notEqual(first, h.pipeline.track);
  assert.equal(h.replacement.mock.calls[0].arguments[0], h.pipeline.track);
  assert.equal(h.blocks.length, 100, 'a hot replacement must not prepend a silent packet');
  await h.pipeline.resume();
  const bytes = pcm(.01);
  new Int16Array(bytes.buffer).fill(900);
  h.pipeline.pushPcm(bytes);
  await settleAudio();
  assert.ok(h.blocks.at(-1)?.samples.every(value => value === 0));
  first.dispatchEvent(new Event('ended'));
  assert.equal(h.replacement.mock.callCount(), 1);
  h.pipeline.track.dispatchEvent(new Event('ended'));
  await settleAudio();
  assert.equal(h.pipeline.track, h.track);
  assert.equal(h.replacement.mock.callCount(), 2);
  assert.equal(h.pipeline.diagnostics.mode, 'legacy');
});

test('a rejected replacement during hot recovery falls back once and ignores the retired writer', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  for (let i = 0; i < 20; i++) {
    h.pipeline.pushPcm(pcm(.05));
    await settleAudio();
  }
  h.replacement.mock.mockImplementationOnce(async (track: MediaStreamTrack) => {
    track.dispatchEvent(new Event('ended'));
    throw new Error('device disconnected');
  });
  h.pipeline.track.dispatchEvent(new Event('ended'));
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 2);
  assert.equal(h.pipeline.track, h.track);
  assert.equal(h.pipeline.diagnostics.mode, 'legacy');
  h.replacement.mock.calls[0].arguments[0].dispatchEvent(new Event('ended'));
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 2);
});

test('a pending device write cannot leave a live screen silent forever', async t => {
  const h = directScreenHarness(t);
  let unblock!: () => void;
  h.block(new Promise<void>(resolve => { unblock = resolve; }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 500;
  t.mock.method(performance, 'now', () => now);
  await h.pipeline.resume();
  h.pipeline.prime();
  await settleAudio();
  now += 450;
  t.mock.timers.tick(450);
  assert.equal(h.replacement.mock.callCount(), 0);
  now += 60;
  t.mock.timers.tick(60);
  h.pipeline.pushPcm(pcm(.01));
  assert.equal(h.sources.length, 0);
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 1);
  assert.equal(h.sources.length, 2);
  assert.equal(h.pipeline.track, h.track);
  unblock();
  await settleAudio();
  assert.equal(h.blocks[0].closed, true);
  assert.equal(h.replacement.mock.callCount(), 1);
});

test('a failed writer stops its idle packets while the replacement is still negotiating', async t => {
  const h = directScreenHarness(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 500;
  t.mock.method(performance, 'now', () => now);
  let finish!: () => void;
  h.replacement.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await h.pipeline.resume();
  h.pipeline.prime();
  await settleAudio();
  h.pipeline.track.dispatchEvent(new Event('ended'));
  await settleAudio();
  assert.equal(h.replacement.mock.callCount(), 1);
  now += 100;
  t.mock.timers.tick(100);
  await settleAudio();
  assert.equal(h.blocks.length, 1);
  assert.equal(h.aborted.mock.callCount(), 0, 'the old track is owned until replacement settles');
  finish();
  await settleAudio();
  assert.equal(h.aborted.mock.callCount(), 1);
  assert.equal(h.pipeline.track, h.track);
});

test('a stalled screen writer keeps the most recent complete samples and never replays seconds of history', async t => {
  const h = directScreenHarness(t);
  await h.pipeline.resume();
  h.pipeline.setVolume(1);
  const bytes = pcm(1);
  new Int16Array(bytes.buffer).fill(512, -960);
  h.pipeline.pushPcm(bytes);
  await settleAudio();
  assert.equal(h.blocks.length, 6);
  assert.equal(h.blocks.at(-1)!.samples.at(-1), 512);
  assert.equal(h.pipeline.diagnostics.droppedFrames, 45_120);
});

test('shared PCM flows through the adjustable gain into the send track only', t => {
  const h = audioHarness(t);
  h.pipeline.pushPcm(pcm());
  assert.equal(h.sources[0].connect.mock.calls[0].arguments[0], h.gains[1]);
  assert.equal(h.gains[1].connect.mock.calls[0].arguments[0], h.pipeline.gain);
  assert.equal(h.pipeline.gain.connect.mock.callCount(), 1, 'do not add a second playback route');
  assert.equal(h.pipeline.gain.connect.mock.calls[0].arguments[0], h.pipeline.destination);
  assert.equal(h.pipeline.track, h.track);
  h.pipeline.setVolume(0);
  assert.equal(h.pipeline.gain.gain.value, 0);
  h.pipeline.setVolume(1.6);
  assert.equal(h.pipeline.gain.gain.value, 1.6);
  h.pipeline.close();
});

function workletHarness(t: TestContext, ready = true) {
  const h = audioHarness(t);
  const nodes: any[] = [];
  const context = h.context as any;
  context.audioWorklet = { addModule: t.mock.fn(async () => {}) };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode');
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: class {
    port = { onmessage: null as any, postMessage: t.mock.fn(), close: t.mock.fn() };
    onprocessorerror: any = null;
    connect = t.mock.fn(() => { if (ready) queueMicrotask(() => this.port.onmessage?.({ data: { type: 'ready' } })); });
    disconnect = t.mock.fn();
    constructor() { nodes.push(this); }
  } });
  t.after(() => {
    h.pipeline.close();
    if (previous) Object.defineProperty(globalThis, 'AudioWorkletNode', previous);
    else Reflect.deleteProperty(globalThis, 'AudioWorkletNode');
  });
  return { ...h, nodes };
}

test('worklet starts once, primes the same track and bounds MessagePort messages while ACK is delayed', async t => {
  const h = workletHarness(t);
  await Promise.all([h.pipeline.resume(), h.pipeline.resume()]);
  assert.equal(h.nodes.length, 1);
  assert.equal((h.context as any).audioWorklet.addModule.mock.callCount(), 1);
  h.pipeline.prime(); assert.equal(h.sources.length, 0);
  const input = pcm(0.01); input.fill(1);
  h.pipeline.pushPcm(input);
  assert.equal(input.byteLength, 1920, 'do not detach caller PCM');
  input.fill(9);
  const port = h.nodes[0].port;
  assert.equal(new Uint8Array(port.postMessage.mock.calls[0].arguments[0].buffer)[0], 1);
  for (let i = 0; i < 100; i++) h.pipeline.pushPcm(pcm(0.01));
  assert.equal(port.postMessage.mock.callCount(), 1);
  assert.equal(h.pipeline.diagnostics.pendingMs, 120);
  const sequence = port.postMessage.mock.calls[0].arguments[0].sequence;
  port.onmessage({ data: { type: 'accepted', sequence: sequence + 1 } });
  assert.equal(port.postMessage.mock.callCount(), 1);
  port.onmessage({ data: { type: 'accepted', sequence } });
  assert.equal(port.postMessage.mock.callCount(), 2);
  assert.equal(port.postMessage.mock.calls[1].arguments[0].buffer.byteLength, 23040);
  assert.equal(h.pipeline.gain.gain.value, 0.7);
});

test('closing while module loading prevents late worklet creation', async t => {
  const h = workletHarness(t);
  let loaded!: () => void;
  (h.context as any).audioWorklet.addModule = () => new Promise<void>(resolve => { loaded = resolve; });
  const pending = h.pipeline.resume();
  h.pipeline.close(); loaded(); await pending;
  assert.equal(h.nodes.length, 0);
  assert.equal(h.track.stop.mock.callCount(), 1);
});

test('closing while processor readiness is pending disconnects and closes its port once', async t => {
  const h = workletHarness(t, false);
  const pending = h.pipeline.resume();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.nodes.length, 1);
  h.pipeline.close(); await pending;
  assert.equal(h.nodes[0].disconnect.mock.callCount(), 1);
  assert.equal(h.nodes[0].port.close.mock.callCount(), 1);
  assert.equal(h.nodes[0].port.onmessage, null);
});

test('processor failure restores compatible audio without replacing track or user volume', async t => {
  const h = workletHarness(t);
  await h.pipeline.resume();
  const track = h.pipeline.track;
  h.pipeline.pushPcm(pcm());
  h.nodes[0].onprocessorerror();
  assert.equal(h.pipeline.diagnostics.mode, 'legacy');
  assert.equal(h.pipeline.track, track);
  h.pipeline.pushPcm(pcm());
  assert.equal(h.sources.length, 2, 'warmup plus compatible PCM source');
  assert.equal(h.pipeline.gain.gain.value, 0.7);
  assert.equal(h.nodes[0].disconnect.mock.callCount(), 1);
});

test('normal PCM scheduling preserves 80ms lead and does not cancel consecutive chunks', t => {
  const h = audioHarness(t);
  h.pipeline.pushPcm(pcm());
  h.context.currentTime = 0.04;
  h.pipeline.pushPcm(pcm());
  assert.equal(h.sources[0].start.mock.calls[0].arguments[0], 0.08);
  assert.equal(h.sources[1].start.mock.calls[0].arguments[0], 0.12);
  assert.ok(h.sources.every(source => source.stop.mock.callCount() === 0));
});

test('an overrun cancels the old scheduled sources before restarting the timeline', t => {
  const h = audioHarness(t);
  for (let i = 0; i < 9; i++) h.pipeline.pushPcm(pcm());
  const restarted = h.sources.findIndex((source, index) => index > 0 && source.start.mock.calls[0].arguments[0] === 0.08);
  assert.ok(restarted > 0);
  for (const source of h.sources.slice(0, restarted)) {
    assert.equal(source.stop.mock.callCount(), 1, 'rescheduling must cancel the real audio, not just nextStart');
    assert.equal(source.disconnect.mock.callCount(), 1);
  }
});

test('a large stale chunk keeps only its newest audio within the existing 350ms horizon', t => {
  const h = audioHarness(t);
  const chunk = pcm(1);
  new DataView(chunk.buffer).setInt16(chunk.byteLength - 4, 16384, true);
  h.pipeline.pushPcm(chunk);
  const source = h.sources[0];
  assert.ok(source.start.mock.calls[0].arguments[0] + source.buffer.duration <= 0.350001);
  assert.equal(source.buffer.getChannelData(0).at(-1), 0.5);
});

test('a late chunk fades interrupted playback and close also cleans the fading source', t => {
  const h = audioHarness(t);
  h.pipeline.pushPcm(pcm());
  h.context.currentTime = 0.10;
  h.pipeline.pushPcm(pcm());
  assert.deepEqual(h.sources[0].stop.mock.calls[0].arguments, [0.10500000000000001]);
  assert.deepEqual(h.gains[1].gain.linearRampToValueAtTime.mock.calls[0].arguments, [0, 0.10500000000000001]);
  assert.equal(h.sources[0].disconnect.mock.callCount(), 0, 'allow the 5ms fade to finish');
  assert.equal(h.sources[1].start.mock.calls[0].arguments[0], 0.18);
  assert.equal(h.pipeline.gain.gain.value, 0.7);
  h.pipeline.close();
  assert.equal(h.sources[0].disconnect.mock.callCount(), 1);
  assert.equal(h.sources[1].disconnect.mock.callCount(), 1);
});

test('ended and closed sources are disconnected, including warmup, without changing volume', t => {
  const h = audioHarness(t);
  h.pipeline.prime();
  h.pipeline.pushPcm(pcm());
  assert.equal(h.sources[0].stop.mock.callCount(), 0, 'PCM startup must not remove the SSRC warmup');
  assert.equal(h.pipeline.gain.gain.value, 0.7);
  h.sources[1].onended?.();
  assert.equal(h.sources[1].disconnect.mock.callCount(), 1);
  h.pipeline.close();
  h.pipeline.close();
  assert.equal(h.sources[0].stop.mock.callCount(), 1);
  assert.equal(h.track.stop.mock.callCount(), 1);
  assert.equal(h.context.close.mock.callCount(), 1);
  h.pipeline.pushPcm(pcm());
  assert.equal(h.sources.length, 2);
});
