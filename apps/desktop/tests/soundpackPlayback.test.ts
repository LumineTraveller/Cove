import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SoundpackPlaybackCache } from '../src/features/soundpacks/soundpackPlayback';

const first = { id: 'clip', filename: 'clip-v1.mp3' };
const response = (data = 'clip', length = data.length) => new Response(data, {
  headers: { 'Content-Length': String(length), 'Content-Type': 'audio/mpeg' },
});

function observeAudio(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const routed: string[] = [];
  const instances: AudioStub[] = [];
  class AudioStub {
    constructor(public src: string | null) { instances.push(this); }
    paused = true;
    currentTime = 0;
    pause() { this.paused = true; }
    load() {}
    removeAttribute() { this.src = null; }
    async setSinkId(device: string) { routed.push(device); }
  }
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: AudioStub });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Audio', original);
    else Reflect.deleteProperty(globalThis, 'Audio');
  });
  return { instances, routed };
}

test('prefetch reuses downloads and prepared devices, with independent players for overlap', async t => {
  const playback = observeAudio(t);
  let downloads = 0;
  const cache = new SoundpackPlaybackCache(async () => { ++downloads; return response(); });
  cache.setSession('fixture-a');
  cache.changeOutput('speakers');
  cache.prefetch([first]);
  await setImmediate();
  assert.equal(downloads, 1);
  assert.equal(playback.instances.length, 1);
  assert.deepEqual(playback.routed, ['speakers']);
  const clip = await cache.request(first).ready;
  const a = clip.borrow();
  await a.setOutput('speakers');
  const overlapped = clip.borrow();
  assert.notEqual(overlapped.audio, a.audio);
  a.audio.currentTime = 1.25;
  a.release();
  const repeated = (await cache.request(first).ready).borrow();
  assert.equal(repeated.audio, a.audio);
  assert.equal(repeated.audio.currentTime, 0);
  assert.equal(downloads, 1);
  await repeated.setOutput('speakers');
  assert.deepEqual(playback.routed, ['speakers']);
  overlapped.release();
  repeated.release();
  cache.clear();
  assert(playback.instances.every(audio => audio.src === null));
});

test('an in-flight file is shared, and cancelling the last caller aborts the fetch', async () => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const cache = new SoundpackPlaybackCache((_, init) => {
    ++calls;
    signal = init.signal!;
    return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
  });
  cache.setSession('fixture-a');
  const a = cache.request(first);
  const b = cache.request(first);
  await setImmediate();
  assert.equal(calls, 1);
  a.cancel();
  a.cancel();
  assert.equal(signal?.aborted, false);
  b.cancel();
  assert.equal(signal?.aborted, true);
  await assert.rejects(b.ready, { name: 'AbortError' });
});

test('normalization and token changes discard old resources; a borrowed player is released safely', async t => {
  const playback = observeAudio(t);
  let downloads = 0;
  const cache = new SoundpackPlaybackCache(async () => response(String(++downloads)));
  cache.setSession('fixture-a');
  const asset = await cache.request(first).ready;
  const active = asset.borrow();
  cache.invalidate(first.id);
  assert.notEqual(playback.instances[0].src, null, 'held asset lives through eviction');
  const second = { ...first, filename: 'clip-v2.mp3' };
  assert.equal(await (await cache.request(second).ready).blob.text(), '2');
  active.release();
  assert.equal(playback.instances[0].src, null);
  cache.setSession('fixture-b');
  assert.equal(await (await cache.request(second).ready).blob.text(), '3');
  cache.clear();
});

test('background transfer skips oversized assets while foreground plays can still fetch them', async () => {
  const calls: { priority?: RequestPriority; signal: AbortSignal }[] = [];
  const cache = new SoundpackPlaybackCache(async (_, init) => {
    calls.push({ priority: init.priority, signal: init.signal! });
    return response('large', 650_000);
  });
  cache.setSession('fixture-a');
  cache.prefetch([first]);
  await setImmediate();
  assert.equal(calls[0].priority, 'low');
  assert(calls[0].signal.aborted);
  assert.equal(await (await cache.request(first).ready).blob.text(), 'large');
  assert.deepEqual(calls.map(item => item.priority), ['low', 'high']);
  cache.clear();
});
