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

test('the voice worklet plays one source, discards old bursts, and restores WebRTC on failure', () => {
  let processor: any;
  runInNewContext(script('voice/voicePlayout.js'), {
    AudioWorkletProcessor: class { port = {}; },
    registerProcessor(_: string, Processor: new () => unknown) { processor = new Processor(); },
    Float32Array,
  });
  const port: any = {};
  processor.port.onmessage({data: {port}});
  function play() {
    const result = new Float32Array(128);
    processor.process([[new Float32Array(128).fill(-.25)]], [[result]]);
    return result;
  }
  assert.ok(play().every(s => s === -.25));
  for (const level of [.1, .3, .75]) port.onmessage({data:new Float32Array(480).fill(level)});
  assert.equal(play()[127], .75);
  for (let i=0; i<5; ++i) play();
  assert.ok(play().every(s => s === 0), 'missing microphone packets must not echo buffered speech');
  port.onmessage({data:'native'});
  assert.ok(play().every(s => s === -.25));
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
