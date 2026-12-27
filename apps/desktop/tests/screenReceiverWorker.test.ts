import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as yieldTask } from 'node:timers/promises';

test('the screen worker re-primes only untouched Opus pre-roll and always forwards the original RTP stream', async t => {
  const events: unknown[] = [];
  const forwarded: number[] = [];
  const blocks: unknown[] = [];
  const host = globalThis as any;
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let decoder!: Decoder;
  class Decoder {
    state = 'unconfigured';
    decodeQueueSize = 0;
    resets = 0;
    samples: number[] = [];
    constructor(readonly callbacks: { output: (s: unknown) => void }) { decoder = this; }
    configure() { this.state = 'configured'; }
    reset() {
      this.resets++;
      this.decodeQueueSize = 0;
      this.samples.length = 0;
      this.state = 'unconfigured';
    }
    close() { this.state = 'closed'; }
    decode(s: { timestamp: number }) {
      assert.equal(this.state, 'configured');
      this.samples.push(s.timestamp);
      ++this.decodeQueueSize;
    }
    play() {
      --this.decodeQueueSize;
      this.callbacks.output({
        timestamp: this.samples.shift(), numberOfFrames: 480, numberOfChannels: 2,
        copyTo() {}, close() {},
      });
    }
  }
  class Chunk {
    timestamp: number;
    constructor(s: { timestamp: number }) { this.timestamp = s.timestamp; }
  }
  const api = {
    onmessage: undefined, onrtctransform: undefined,
    AudioDecoder: Decoder, EncodedAudioChunk: Chunk, postMessage: (data: unknown) => events.push(data),
  };
  const descriptors = Object.keys(api).map(key => [key, Object.getOwnPropertyDescriptor(host, key)] as const);
  for (const [key, value] of Object.entries(api))
    Object.defineProperty(host, key, { configurable: true, writable: true, value });
  t.after(() => {
    host.onmessage?.({ data: 'stop' });
    for (const [key, previous] of descriptors) {
      if (previous) Object.defineProperty(host, key, previous);
      else Reflect.deleteProperty(host, key);
    }
  });

  await import('../src/features/media/screen/screenReceiverWorker');
  let send!: ReadableStreamDefaultController;
  const readable = new ReadableStream({ start(source) { send = source; } });
  const writable = new WritableStream({ write(frame) { forwarded.push(frame.sequenceNumber); } });
  host.onrtctransform({ transformer: { readable, writable, options: { kind: 'audio' } } });
  const start = (id: number) => host.onmessage({ data: {
    id, audio: { postMessage(block: unknown) { blocks.push(block); }, close() {} }, measure: true,
  } });
  let next = 0;
  async function burst(count: number) {
    for (let i = 0; i < count; ++i) {
      send.enqueue({ sequenceNumber: next, timestamp: next * 480, data: Uint8Array.of(244, 1).buffer });
      ++next;
    }
    await yieldTask();
    assert.equal(forwarded.length, next);
  }
  const failures = () => events.filter((e: any) => e?.type === 'unavailable');
  start(1);
  now = 10;
  await burst(16);
  assert.equal(decoder.resets, 1);
  assert.deepEqual(decoder.samples, [0, 10_000, 20_000, 30_000]);
  assert.deepEqual(failures(), []);
  decoder.play();
  assert.equal(blocks.length, 1);
  await burst(10);
  assert.equal(decoder.state, 'closed');
  assert.equal(decoder.resets, 1);
  assert.deepEqual(failures(), [{ id: 1, type: 'unavailable' }]);

  start(2);
  await burst(1);
  decoder.play();
  await burst(13);
  assert.equal(decoder.resets, 0, 'an active decoder keeps its original overload guard');
  assert.equal(decoder.state, 'closed');
  start(3);
  now += 220;
  await burst(13);
  assert.equal(decoder.resets, 0, 'a stalled decoder cannot extend its own startup timeout');
  assert.equal(decoder.state, 'closed');
  // The wire was idle for 160 ms when this receiver was attached. The
  // OS timestamps the released batch on delivery, including its old head.
  now += 140;
  start(4);
  now += 20;
  await burst(16);
  assert.equal(decoder.resets, 0, 'only the live tail enters the new decoder');
  assert.deepEqual(decoder.samples, [0, 10_000, 20_000, 30_000]);
  decoder.play();
  now += 90;
  await burst(9);
  assert.equal(decoder.samples.length, 12, 'once playing, every real packet is decoded');
  assert.equal(decoder.state, 'configured');
  // MessagePortMain accepts inline structured clones. It cannot reconstruct
  // a transferred ArrayBuffer from the worker's separate transfer list.
  const standby: unknown[] = [];
  const audio: any = { postMessage(block: unknown) { blocks.push(block); }, close() {} };
  const speaker: any = {
    postMessage(...args: unknown[]) { standby.push(args); },
    close() {},
  };
  host.onmessage({ data: { id: 5, audio, speaker, measure: true } });
  const data = { cover: new Float32Array(960), at: 1005 };
  audio.onmessage({ data });
  assert.equal(standby.length, 0);
  speaker.onmessage({ data: 'ready' });
  audio.onmessage({ data });
  assert.deepEqual(standby, [[data]]);
  speaker.postMessage = () => { throw new Error('closed'); };
  audio.onmessage({ data });
  const count = blocks.length;
  await burst(1);
  decoder.play();
  assert.equal(blocks.length, count + 1);
  assert.equal(decoder.state, 'configured');
  assert.deepEqual(forwarded, Array.from({ length: next }, (_, i) => i));
  const stale: any = { close() { this.closed = true; } };
  host.onmessage({ data: { id: 4, replaceSpeaker: stale } });
  assert.equal(stale.closed, true);
  const second: any = { postMessage(block: unknown) { standby.push(block); }, close() {} };
  host.onmessage({ data: { id: 5, replaceSpeaker: second } });
  second.onmessage({ data: 'ready' });
  speaker.onmessage({ data: 'stop' });
  audio.onmessage({ data });
  assert.equal(standby.at(-1), data);
  assert.equal(decoder.state, 'configured', 'device recovery leaves the decoder alone');
  // Replay two trains observed after a queued AV1 key frame. Even the
  // delayed packets reach native WebRTC immediately in their wire order.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
  for (let i = 0; i < 2; ++i) {
    advance(10);
    await burst(1);
    decoder.play();
  }
  const first = next;
  async function packet(id: number) {
    const n = first + id;
    send.enqueue({ sequenceNumber: n, timestamp: n * 480, receiveTime: now, data: Uint8Array.of(244, 1).buffer });
    await yieldTask();
    assert.equal(forwarded.at(-1), n);
  }
  const play = (n: number) => {
    assert.equal(decoder.samples.length, n);
    for (let i = 0; i < n; ++i) decoder.play();
  };
  advance(4);
  await packet(1);
  advance(10);
  play(0);
  await packet(0);
  play(2);
  advance(20);
  await packet(4);
  advance(11);
  play(0);
  await packet(2);
  await packet(3);
  play(3);
  advance(40);
  await packet(8);
  await packet(9);
  advance(10);
  assert.equal(decoder.state, 'configured');
  await packet(5);
  await packet(6);
  await packet(7);
  play(5);
  assert.deepEqual(forwarded.slice(first).map(n => n - first), [1, 0, 4, 2, 3, 8, 9, 5, 6, 7]);

  // Ordinary loss must expire on its first deadline. A real triplet
  // cannot silently spend more than the original 20 ms PLC allowance.
  advance(20);
  await packet(11);
  advance(7);
  play(0);
  advance(1);
  play(2);
  advance(40);
  await packet(15);
  advance(3);
  assert.equal(decoder.state, 'configured');
  advance(1);
  assert.equal(decoder.state, 'closed');
  // A real loss still closes the decoder and leaves WebRTC running.
  // Only proven output plus 100 ms of fresh input can expedite re-probing.
  const flows = () => events.filter(item => item === 'audio-running').length;
  for (const verified of [false, true]) {
    const port = { postMessage() {}, close() {}, onmessage: undefined as any };
    host.onmessage({ data: { id: verified ? 9 : 8, audio: port, measure: true } });
    const startId = verified ? 328 : 16;
    for (let i = 0; i < 230; ++i) {
      advance(10);
      await packet(startId + i);
      play(1);
      if (verified && i > 200) port.onmessage({ data: performance.timeOrigin + now - 10 });
    }
    const prior = flows();
    advance(40);
    await packet(startId + 233);
    advance(4);
    assert.equal(decoder.state, 'closed');
    for (let j = 1; j <= 50; ++j) {
      advance(j === 1 ? 6 : 10);
      await packet(startId + 233 + j);
      assert.equal(flows(), prior + Number(verified && j >= 10));
    }
    for (let j = 51; j <= 78; ++j) {
      advance(10);
      await packet(startId + 233 + j);
    }
  }
  send.close();
  await yieldTask();
});
