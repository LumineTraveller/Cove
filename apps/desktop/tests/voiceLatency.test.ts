import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { isMicrophone, isOpusMicrophone, microphoneCodecOptions } from '../src/features/media/voice/voiceLatency';
import { AudioPlayoutPolicy } from '../src/features/media/transport/audioPlayoutPolicy';
import { setMicrophoneGain } from '../src/features/media/microphone/microphoneProcessing';

const script = (file: string) => readFileSync(new URL('../src/features/media/' + file, import.meta.url), 'utf8');

test('only positively identified Opus microphone packets enter the short path', () => {
  const opus = { codecs: [{ mimeType: 'Audio/Opus' }] };
  for (const source of ['application-audio', 'screen-audio', 'screen', 'music', '', undefined]) {
    assert.equal(isMicrophone('audio', source), false);
    assert.equal(isOpusMicrophone('audio', source, opus), false);
  }
  assert.equal(isOpusMicrophone('video', 'mic', opus), false);
  assert.equal(isOpusMicrophone('audio', 'mic', {}), false);
  assert.equal(isOpusMicrophone('audio', 'mic', { codecs: [{ mimeType: 'audio/PCMU' }] }), false);
  assert.equal(isOpusMicrophone('audio', 'mic', opus), true);
  assert.deepEqual(microphoneCodecOptions, {
    opusPtime: 10, opusDtx: false, opusStereo: false, opusFec: true, opusNack: false,
  });
});

test('mic never accumulates application jitter floors or shares the screen feedback clock', async () => {
  let ticks = 0;
  const policy = new AudioPlayoutPolicy('adaptive', {
    getScreenPlayback: () => ({ smoothPlayback: true }),
    setInterval: (() => ++ticks) as unknown as typeof setInterval,
    clearInterval: (() => --ticks) as unknown as typeof clearInterval,
  });
  function endpoint(id: string) {
    return {
      id, calls: 0, rtpReceiver: { jitterBufferTarget: null as number | null },
      async getStats() {
        this.calls++;
        return new Map([['a', {
          kind: 'audio', type: 'inbound-rtp', timestamp: this.calls * 1000, packetsLost: 15 * this.calls,
          packetsReceived: 85 * this.calls, jitter: .095, totalSamplesReceived: 48000 * this.calls,
          concealedSamples: 7200 * this.calls, concealmentEvents: 3 * this.calls,
        }]]);
      },
    };
  }
  const mic = endpoint('voice'), app = endpoint('app'), sound = endpoint('sound'), video = endpoint('video');
  const stop = policy.watch(mic, 'mic-a', 'audio', false, true);
  assert.equal(mic.rtpReceiver.jitterBufferTarget, 0);
  assert.equal(ticks, 0);
  policy.watch(app, 'application-audio-a', 'audio');
  policy.watch(sound, 'screen-a', 'audio', true);
  policy.watch(video, 'screen-a', 'video', true);
  const targets = () => [mic, app, sound, video].map(item => item.rtpReceiver.jitterBufferTarget);
  assert.deepEqual(targets(), [0, 40, 35, 35]);
  await policy.sampleNow();
  await policy.sampleNow();
  assert.equal(mic.calls, 0);
  assert.deepEqual(targets(), [0, 120, 120, 120]);
  policy.setRemoteControlGroup('screen-a');
  assert.deepEqual(targets(), [0, 120, null, null]);
  stop();
  assert.equal(mic.rtpReceiver.jitterBufferTarget, null);
  policy.dispose();
  assert.equal(ticks, 0);
});

test('microphone volume sends bounded values to the current capture processor', () => {
  const seen: number[] = [];
  for (const volume of [2.8, -1, 1.4, NaN, 0]) setMicrophoneGain({ setVolume(value) { seen.push(value); } }, volume);
  assert.deepEqual(seen, [2, 0, 1.4, 1, 0]);
});

test('one capture block is published immediately with its timestamp, no look-ahead or clipping', async () => {
  let current = 0;
  const sent: Array<{timestamp: number; data: Float32Array}> = [];
  const closed: number[] = [];
  const self: any = { postMessage() {} };
  const input = {
    getReader() {
      return {
        async read() {
          const n = ++current;
          if (n > 2) return { done: true };
          assert.equal(sent.length, n - 1);
          return { done: false, value: {
            numberOfChannels: 1, sampleRate: 48000, numberOfFrames: 480, timestamp: n * 10000,
            copyTo(pcm: Float32Array) { pcm.fill(n === 1 ? .25 : 1); }, close() { closed.push(n); },
          }};
        },
        async cancel() {},
      };
    },
  };
  await new Promise<void>((done, fail) => {
    const output = { getWriter: () => ({
      async write(f: {timestamp: number; data: Float32Array}) { sent.push(f); },
      async close() { if (sent.length === 2) done(); else fail(new Error('missing output')); },
    })};
    runInNewContext(script('microphone/microphoneWorker.js'), {
      self, Float32Array,
      AudioData: class {
        constructor(options: { data: Float32Array }) { Object.assign(this, options, { data: options.data.slice() }); }
        close() {}
      },
    });
    self.onmessage({ data: { input, output, headroom: .88, volume: 2 } });
  });
  assert.deepEqual(closed, [1, 2]);
  assert.deepEqual(sent.map(s => s.timestamp), [10000, 20000]);
  assert.ok(sent[0].data.every(s => Math.abs(s - .44) < 1e-6));
  assert.ok(sent[1].data.every(s => Math.abs(s - .88) < 1e-6));
});

function voicePlayer() {
  let processor: any;
  runInNewContext(script('voice/voicePlayout.js'), {
    AudioWorkletProcessor: class { port = {}; },
    registerProcessor(_: string, Processor: new () => unknown) { processor = new Processor(); },
    Float32Array,
  });
  const port: any = {};
  processor.port.onmessage({ data: { port } });
  return {
    push(data: Float32Array | 'reset' | 'native') { port.onmessage({ data }); },
    play(count = 128) {
      const result = new Float32Array(count);
      processor.process([[new Float32Array(count).fill(-.25)]], [[result]]);
      return result;
    },
    processor,
  };
}

test('one audible microphone, immediate first block, no stale speech after reset or WebRTC handoff', () => {
  const { play, push } = voicePlayer();
  assert.ok(play().every(s => s === -.25));
  for (const level of [.125, .25, .75]) push(new Float32Array(480).fill(level));
  for (const level of [.125, .25, .75]) assert.equal(play(480)[479], level);
  push('reset');
  assert.ok(play().every(s => s === -.25));
  push(new Float32Array(960));
  assert.ok(play()[127] === 0);
  push('native');
  push(new Float32Array(480).fill(1));
  assert.ok(play().every(s => s === -.25));
});

test('a partial render can borrow one matching period without reading stale output', () => {
  const { play, push, processor } = voicePlayer();
  for (let i = 0; i < 3; ++i) push(new Float32Array(480).fill(.25));
  for (let i = 0; i < 11; ++i) play(128);
  assert.equal(processor.write - processor.read, 32);
  assert.ok(play(128).every(v => v === .25));
  assert.ok(processor.repairedSamples >= 96 && processor.underruns === 0);
  const recovered = processor.repairedSamples;
  for (let i = 0; i < 16; ++i) play(128);
  assert.equal(processor.repairedSamples, recovered);
  assert.ok(play(128).every(v => v === 0));
});

test('20 ms pairs keep both frames and a stalled callback cannot accumulate seconds of speech', () => {
  const { play, push, processor } = voicePlayer();
  push(new Float32Array(960).fill(.25));
  push(new Float32Array(960).fill(.5));
  assert.equal(play(960)[959], .25);
  assert.equal(play(960)[959], .5);
  for (let i = 0; i < 200; ++i) push(new Float32Array(960).fill(i >= 198 ? .125 : .75));
  assert.ok(processor.write - processor.read <= 3 * 960);
  for (let i = 0; i < 3; ++i) play(960);
  assert.ok(play().every(s => s < .2), 'no old queued speech survives the cap');
});

test('a shortage is concealed once, decays to silence and cannot feed its own history', () => {
  for (const count of [480, 960]) {
    const { play, push } = voicePlayer();
    const voice = Float32Array.from({length: count}, (_, i) => .5 * Math.sin(i * Math.PI / 80));
    push(voice);
    play(count);
    const bridge = play(480);
    assert.ok(bridge.some(s => Math.abs(s) > .2));
    assert.ok(bridge.every(s => Number.isFinite(s) && Math.abs(s) <= .501));
    play(960);
    assert.ok(play().every(s => s === 0));
    push(new Float32Array(count));
    play(count);
    assert.ok(play().every(s => s === 0), 'do not repeat a previous talk spurt');
    for (let i = 0; i < 42; ++i) play();
    assert.ok(play().every(s => s === -.25));
  }
});

test('only a verified voiced period can soften one more lost quantum without hiding a loss', () => {
  for (const periodic of [true, false]) {
    const { play, push, processor } = voicePlayer();
    for (let i = 0; i < 3; i++) {
      push(Float32Array.from({ length: 480 }, (_, k) => periodic ? .4 * Math.sin(k * Math.PI / 80) : .25));
    }
    // A late burst of three 10 ms packets, followed by a second gap.
    for (let i = 0; i < 3; i++) play(480);
    play(960);
    const tail = play(480);
    assert.equal(tail.some(s => Math.abs(s) > .02), periodic);
    assert.ok(tail.every(s => Math.abs(s) <= .08));
    assert.ok(play(128).every(s => s === 0));
    assert.equal(processor.missingSamples, 1568);
    assert.equal(processor.underruns, 1);
    assert.equal(processor.repairedSamples, 0);
    assert.equal(processor.silentSamples, periodic ? 128 : 608);
    push(new Float32Array(480));
    assert.ok(play(480).every(s => s === 0));
  }
});

test('jitter reserve decays on a steady stream and waveform joins stay bounded across packet sizes', () => {
  const { play, push, processor } = voicePlayer();
  let written = 0, peak = 0, peakStep = 0, last = 0;
  const feed = (n: number) => {
    push(Float32Array.from({length:n}, () => .4 * Math.sin(written++ * Math.PI / 96)));
  };
  for (let i = 0; i < 1200; i++) {
    const size = i < 300 ? 480 : 960;
    if (i === 50) { /* packet comes together with the following one */ }
    else if (i === 51) { feed(480); feed(480); }
    else if (size === 480 || i % 2 === 0) feed(size);
    const block = play(480);
    for (const s of block) {
      assert.ok(Number.isFinite(s) && Math.abs(s) <= .401);
      peakStep = Math.max(peakStep, Math.abs(last - s));
      last = s;
    }
    peak = Math.max(peak, processor.reserve);
  }
  assert.ok(peak > 0 && peak <= 768);
  assert.equal(processor.reserve, 0);
  assert.ok(processor.write - processor.read <= 192, 'clean connection returns to a short queue');
  assert.ok(peakStep < .06, 'do not splice two unaligned waveform segments');
});

test('a repeating late packet train retains its margin without adding a startup buffer', () => {
  const { push, play, processor } = voicePlayer();
  const tone = Float32Array.from({ length: 480 }, (_, i) => .4 * Math.sin(i * Math.PI / 80));
  const windows: { underruns: number; silentSamples: number; discardedSamples: number }[] = [];
  processor.port.postMessage = (event: any) => windows.push(event.voicePlayback);
  for (let i = 0; i < 1000; ++i) {
    if (i % 5 < 2) push(tone);
    if (i % 5 === 4) { push(tone); push(tone); push(tone); }
    const output = play(480);
    if (!i) assert.equal(output[110], tone[110]);
    assert.ok(processor.write - processor.read <= 960);
  }
  assert.equal(windows.length, 10);
  assert.ok(windows.reduce((n, v) => n + v.underruns, 0) <= 2);
  assert.ok(windows.every(v => !v.silentSamples && !v.discardedSamples));
  for (let i = 0; i < 800; ++i) { push(tone); play(480); }
  assert.ok(processor.write - processor.read <= 192);
  push('reset');
  assert.equal(processor.protect, 0);
  assert.equal(processor.spare, 0);
});

test('128-sample Web Audio callbacks retain a recovered pair of 10 ms packets', () => {
  const { push, play, processor } = voicePlayer();
  let packet = 0, misses = 0;
  const tone = Float32Array.from({ length: 480 }, (_, i) => .2 * Math.sin(i * Math.PI / 80));
  for (let at = 0; at < 48000 * 8; at += 128) {
    // One packet in five arrives 12 ms late. Delivery is ordered and
    // messages are picked up at the next 10 ms hardware callback.
    while ((packet + (packet % 5 === 2 ? 2 : 0)) * 480 <= at) {
      push(tone);
      ++packet;
    }
    play();
    if (at > 48000 && processor.starved) misses++;
  }
  assert.equal(misses, 0);
});

test('the voice decoder keeps mixed 10/20 ms Opus on one device, fragmentation and stalls stay bounded', () => {
  let transform: any;
  let decoder: any;
  let resets = 0, closed = 0;
  const control: string[] = [], sizes: number[] = [], original: number[] = [];
  let tick = 100;
  const worker: any = { postMessage: (v: string) => { if (typeof v === 'string') control.push(v); } };
  runInNewContext(script('voice/voiceDecoder.js'), {
    self: worker, Float32Array, performance: { now: () => tick },
    AudioDecoder: class {
      decodeQueueSize = 0;
      constructor(readonly hooks: any) { decoder = this; }
      configure() {}
      reset() { resets++; this.decodeQueueSize = 0; }
      decode() {}
    },
    EncodedAudioChunk: class {},
    TransformStream: class { constructor(api: any) { transform = api.transform; } },
  });
  worker.onrtctransform({transformer:{
    readable: { pipeThrough() { return {async pipeTo() {}}; } }, writable: {},
  }});
  worker.onmessage({data:{port:{postMessage() {},close() {}}}});
  const emit = (numberOfFrames: number) => decoder.hooks.output({
    numberOfFrames, sampleRate:48000, copyTo() {}, close() { closed++; },
  });
  for (let i=0;i<6;i++) emit(960);
  assert.deepEqual(control, ['device-ready']);
  worker.onmessage({data:{device:{postMessage(v:any) { sizes.push(v.pcm.length); },close() {}}}});
  emit(960); emit(480);
  assert.deepEqual(sizes,[960,480]);
  const send = (timestamp: number) => transform({timestamp, data:new ArrayBuffer(2)}, {
    enqueue(v: any) { original.push(v.timestamp); },
  });
  decoder.decodeQueueSize = 4;
  send(0xffffff00); send(224);
  assert.equal(resets,0);
  emit(960);
  send(704);
  assert.equal(resets,1);
  assert.deepEqual(control,['device-ready'], 'a burst does not reopen a healthy sink');
  tick += 1660;
  send(74624);
  emit(480);
  assert.equal(resets, 2);
  assert.deepEqual(control, ['device-ready'], 'a real transport gap does not reopen the speaker');
  assert.deepEqual(sizes, [960,480,960,480]);
  send(174624);
  assert.equal(resets, 3);
  assert.deepEqual(control,['device-ready','device-stop']);
  assert.deepEqual(original,[0xffffff00,224,704,74624,174624]);
  assert.equal(closed,10);
});

test('Opus replacement requires the same live capture timestamp and a non-silent packet', async () => {
  const worker: any = {};
  let transform: any;
  let input: any;
  let feed!: (v: unknown) => void;
  const stamps: number[] = [];
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const original = new Uint8Array([42]).buffer;
  const sent: ArrayBuffer[] = [];
  class Encoder {
    state = 'configured';
    constructor(readonly callbacks: any) {}
    static async isConfigSupported(config: unknown) { return { supported: true, config }; }
    configure() {}
    encode() { this.callbacks.output({ duration: 10000, byteLength: 1,
      copyTo(dst: Uint8Array) { dst[0] = 17; } }); }
    close() { this.state = 'closed'; }
  }
  runInNewContext(script('voice/voiceEncoder.js'), {
    self: worker, AudioEncoder: Encoder, Uint8Array, setTimeout, clearTimeout,
    TransformStream: class { constructor(api: any) { transform = api.transform; } },
  });
  worker.onrtctransform({ transformer: {
    readable: { pipeThrough() { return { async pipeTo() {} }; } }, writable: {},
  } });
  input = {
    getReader() {
      return {
        read: () => new Promise(resolve => { feed = resolve; }),
        async cancel() { feed({ done: true }); },
      };
    },
  };
  worker.onmessage({ data: { input } });
  await tick();
  const sample = async (time: number) => {
    feed({ value: { timestamp: time * 1000, sampleRate: 48000, numberOfChannels: 1,
      numberOfFrames: 480, close() { stamps.push(time); } } });
    await tick();
  };
  let timestamp = 0xffffff00;
  const send = (captureTime: number, audioLevel: number) => {
    const rtp = timestamp;
    timestamp = (timestamp + 480) >>> 0;
    return transform({
      timestamp: rtp, data: original,
      getMetadata: () => ({ captureTime, audioLevel, mimeType: 'audio/opus' }),
    }, { enqueue(frame: {data: ArrayBuffer}) { sent.push(frame.data); } });
  };
  await send(0, 1);
  await sample(10); await send(10.2, 1);
  await sample(20); await send(20, 0);
  await sample(30); await send(40, 1);
  await sample(50);
  worker.onmessage({ data: 'reset' });
  await send(50, 1);
  assert.deepEqual(sent.map(bytes => new Uint8Array(bytes)[0]), [42, 17, 42, 42, 42]);
  assert.deepEqual(stamps, [10, 20, 30, 50]);
});

test('decoder failure never swallows the original RTP packets', () => {
  const states: string[] = [];
  const worker: any = { postMessage(data: string) { states.push(data); } };
  let transform: any;
  runInNewContext(script('voice/voiceDecoder.js'), {
    self: worker,
    AudioDecoder: class { configure() { throw Error('unsupported'); } close() {} },
    TransformStream: class { constructor(api: any) { transform = api.transform; } },
  });
  worker.onrtctransform({transformer: {
    readable: { pipeThrough() { return { async pipeTo() {} }; } }, writable: {},
  }});
  worker.onmessage({data:{port:{postMessage() {},close() {}}}});
  const frames = [{timestamp: 101}, {timestamp: 581}];
  const forwarded: unknown[] = [];
  frames.forEach(frame => transform(frame, {enqueue(value: unknown) {forwarded.push(value);}}));
  assert.deepEqual(states, ['native']);
  assert.deepEqual(forwarded, frames);
});

test('variable capture quanta keep time, downmix once and never join two sides of a pause', async () => {
  const self: any = { postMessage() {} };
  const writes: { data: Float32Array; timestamp: number }[] = [];
  const input = [{ n: 128, at: 1_000, c: 2 }, { n: 352, at: 3_667, c: 2 },
    { n: 64, at: 11_000, c: 1 }, { n: 960, at: 81_000, c: 1 }];
  let closed = 0;
  await new Promise<void>((done, fail) => {
    const reader = { async read() {
      const next = input.shift();
      if (!next) return { done: true };
      return { done: false, value: {
        numberOfChannels: next.c, sampleRate: 48000, numberOfFrames: next.n, timestamp: next.at,
        copyTo(out: Float32Array, q: { planeIndex: number; frameOffset: number; frameCount: number }) {
          for (let i = 0; i < q.frameCount; ++i) out[i] = next.n === 64 ? .99 :
            next.c === 2 ? q.planeIndex === 1 ? .75 : .25 : (q.frameOffset + i) / 1000;
        },
        close() { ++closed; },
      }};
    }, async cancel() {} };
    runInNewContext(script('microphone/microphoneWorker.js'), {
      self, Float32Array, AudioData: class {
        constructor(opts: {data: Float32Array}) { Object.assign(this, opts, { data: opts.data.slice() }); }
        close() {}
      },
    });
    self.onmessage({ data: { input: { getReader: () => reader }, output: { getWriter: () => ({
      async write(x: typeof writes[number]) { writes.push(x); },
      async close() { if (writes.length === 3) done(); else fail(Error('wrong output count')); },
    }) }, headroom: 1, volume: 1 } });
  });
  assert.equal(closed, 4);
  assert.deepEqual(writes.map(w => w.timestamp), [1000, 81000, 91000]);
  assert.ok(writes[0].data.every(s => s === .5));
  assert.equal(writes[1].data[0], 0);
  assert.ok(Math.abs(writes[2].data[0] - .48) < 1e-6);
});
