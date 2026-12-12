import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { observeScreenVideoAge, screenAudioTargetMs, screenDeviceReserve, ScreenDelayRecovery, ScreenFrameCadence, ScreenOutputClock, ScreenTimedFrames, ScreenTransit } from '../src/features/media/screen/screenFrameCadence';
import { isScreenAudioPreroll, ScreenOpusContinuity, ScreenRtpFlow, ScreenRtpReorder, ScreenRtpTiming, ScreenVideoRefresh } from '../src/features/media/screen/screenRtpTiming';
import { confirmInteractiveDisplay, prepareScreenReceiver, screenOutputDelay, startInteractivePlayback, startScreenResync, startScreenSound, withScreenRecovery, type ScreenSound } from '../src/features/media/screen/screenInteractivePlayback';

class Frame {
  closed = 0;
  constructor(readonly id: number) {}
  close() { this.closed++; }
}

test('device timing is bounded and a slow device can prime two more real frames', () => {
  for (const value of [undefined, NaN, -10, Infinity, 0]) assert.equal(screenAudioTargetMs(value), undefined);
  assert.equal(screenAudioTargetMs(52), 77);
  assert.equal(screenAudioTargetMs(450), 100);
  const cadence = new ScreenFrameCadence<Frame>(screenAudioTargetMs(52));
  const first = new Frame(1);
  cadence.push(first, 0);
  assert.equal(cadence.take(50), undefined);
  assert.equal(cadence.take(58.34), first);
  first.close();
});

test('a live change from direct RTP to smoothing reserves only the measured slow-device gap within a pixel budget', () => {
  const pixels = 1920 * 1088;
  for (const ms of [undefined, NaN, 0, -1, 92, 100, Infinity])
    assert.equal(screenDeviceReserve(ms, pixels), 0);
  assert.equal(screenDeviceReserve(168, pixels), 10);
  assert.equal(screenDeviceReserve(200, pixels), 14);
  assert.equal(screenDeviceReserve(168, 3840 * 2160), 3);
  assert.equal(screenDeviceReserve(168, 0), 0);
  const cadence = new ScreenFrameCadence<Frame>(100);
  const frames = Array.from({ length: 20 }, (_, i) => new Frame(i));
  for (let i = 0; i < 18; i++) cadence.push(frames[i], i * 1000 / 120, screenDeviceReserve(168, pixels));
  assert.equal(cadence.take(138), undefined);
  assert.equal(cadence.take(142), frames[0]);
  frames[0].close();
  cadence.push(frames[18], 150, screenDeviceReserve(82, pixels));
  const next = cadence.take(151);
  assert.equal(next, frames[11], 'old headset backlog retired on speaker change');
  next?.close();
  cadence.push(frames[19], 158);
  cadence.reset();
  assert.ok(frames.every(f => f.closed === 1));
});

test('a missed refresh and the returning display cannot dequeue the same frame slot twice', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  const frames = Array.from({ length: 7 }, (_, i) => new Frame(i));
  assert.equal(cadence.checkIn(0), undefined);
  frames.forEach((frame, i) => cadence.push(frame, i * 6));
  assert.equal(cadence.take(42), frames[0]);
  assert.equal(cadence.checkIn(42), 10);
  assert.equal(cadence.takeOverdue(51, 46, 42), undefined, 'on-time compositor has priority');
  assert.equal(cadence.takeOverdue(52, 46, 42), frames[1]);
  assert.equal(cadence.take(50.33), undefined, 'late callback for a completed slot');
  assert.equal(cadence.take(54), undefined);
  assert.equal(cadence.take(58.67), frames[2]);
  assert.equal(cadence.takeOverdue(69, 68, 59), undefined, 'recent refresh');
  assert.equal(cadence.takeOverdue(70, 59, 66), undefined, 'recent write');
  assert.equal(cadence.takeOverdue(78, 59, 59), frames[3]);
  assert.equal(cadence.take(79), undefined, 'no burst after several missed ticks');
  assert.equal(cadence.takeOverdue(115, 79, 78), undefined, 'suspended display');
  for (const frame of frames.slice(0, 4)) frame.close();
  cadence.reset();
  assert.equal(cadence.checkIn(116), undefined);
  assert.equal(cadence.takeOverdue(117, 110, 78), undefined);
  assert.ok(frames.every(frame => frame.closed === 1));
});

test('screen playout follows a changed audio sink, then expires stale feedback without duplicating frames', () => {
  const cadence = new ScreenFrameCadence<Frame>(screenAudioTargetMs(52));
  const offsets: number[] = [];
  const frames = Array.from({ length: 2500 }, (_, i) => new Frame(i));
  for (let tick = 0; tick < 5040; ++tick) {
    const now = tick * 1000 / 240;
    if (tick < 5000 && tick % 2 === 0) cadence.push(frames[tick / 2], now);
    if (tick % 192 === 4 && tick < 2880) {
      cadence.followAudio((tick < 1440 ? 30 : 66) - (offsets.at(-1) ?? 58), now);
      cadence.followAudio(NaN, now);
    }
    const frame = cadence.take(now);
    if (frame) {
      assert.equal(frame.id, offsets.length);
      offsets.push(now - frame.id * 1000 / 120);
      frame.close();
    }
  }
  assert.equal(offsets.length, frames.length);
  assert.ok(offsets[650] <= 43, 'faster speaker');
  assert.ok(offsets[1340] >= 53, 'slower speaker');
  assert.ok(offsets.at(-1)! >= 30 && offsets.at(-1)! <= 50, 'local reserve');
  assert.ok(frames.every(f => f.closed === 1));
});

test('display timing uses a median, ignores stale samples and cancels a queued callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ages: number[] = [];
  let callback: VideoFrameRequestCallback | undefined;
  let cancellations = 0;
  const cancel = observeScreenVideoAge({
    requestVideoFrameCallback(next: VideoFrameRequestCallback) { callback = next; return 5; },
    cancelVideoFrameCallback(id: number) { assert.equal(id, 5); cancellations++; },
  } as HTMLVideoElement, age => ages.push(age))!;
  const sample = (at: number, age: number) => {
    callback!(at, { expectedDisplayTime: at, receiveTime: at - age } as VideoFrameCallbackMetadata);
    t.mock.timers.tick(170);
  };
  sample(200, 10);
  sample(400, NaN);
  for (const [i, age] of [50, 180, 54, 48, 52].entries()) sample(2_000 + i * 200, age);
  assert.deepEqual(ages, [52]);
  cancel();
  sample(3_000, 60);
  assert.equal(cancellations, 1);
  assert.deepEqual(ages, [52]);
});

test('a sudden loss of two frames of reserve is checked immediately and one outlier cannot steer playback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let callback: VideoFrameRequestCallback | undefined;
  const ages: number[] = [];
  const stop = observeScreenVideoAge({
    requestVideoFrameCallback(next: VideoFrameRequestCallback) { callback = next; return 10; },
    cancelVideoFrameCallback() {},
  } as HTMLVideoElement, age => ages.push(age), 'paced')!;
  t.after(stop);
  let now = 100;
  const emit = (age: number, advance = 0) => {
    t.mock.timers.tick(advance);
    now += advance + 8.33;
    assert.ok(callback);
    const ready = callback;
    callback = undefined;
    ready(now, { expectedDisplayTime: now, receiveTime: now - age } as VideoFrameCallbackMetadata);
  };
  for (let i = 0; i < 5; i++) emit(72, 165);
  emit(49, 165);
  for (const age of [71, 71, 72, 71]) emit(age);
  emit(52, 165);
  for (const age of [50, 53, 49, 50]) emit(age);
  assert.deepEqual(ages, [72, 71, 50]);
});

test('large clock offsets use bounded steps and stop correcting once the measured error is spent', () => {
  const cadence = new ScreenFrameCadence<Frame>(78);
  let held = 0;
  let first = 0;
  let recovered = 0;
  for (let tick = 0; tick < 450; tick++) {
    const now = tick * 1000 / 240;
    if (tick === 54) cadence.followAudio(25, now);
    if (tick % 2 === 0 && (tick < 30 || tick >= 36)) cadence.push(new Frame(tick), now);
    const frame = cadence.take(now);
    if (!frame) continue;
    held = now - frame.id * 1000 / 240;
    if (tick < 54) first = held;
    if (tick < 159) recovered = held;
    frame.close();
  }
  assert.ok(first < 35);
  assert.ok(recovered >= first + 12, 'three half-frame steps within 440 ms');
  assert.ok(held <= first + 20, 'stale feedback cannot fill the queue');
  cadence.reset();
});

test('120 Hz playout absorbs two-frame decode bursts without duplicates or missing source frames', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  const frames = Array.from({ length: 1200 }, (_, i) => new Frame(i));
  const shown: number[] = [];
  let previous = -1;
  for (let tick = 0; tick <= 2420; tick++) {
    const now = tick * 1000 / 240;
    if (tick % 4 === 0 && tick < 2400) {
      cadence.push(frames[tick / 2], now);
      cadence.push(frames[tick / 2 + 1], now);
    }
    const frame = cadence.take(now);
    if (!frame) continue;
    if (previous >= 0) assert.equal(tick - previous, 2);
    previous = tick;
    shown.push(frame.id);
    frame.close();
  }
  cadence.reset();
  assert.deepEqual(shown, frames.map(f => f.id));
  assert.ok(frames.every(f => f.closed === 1));
});

test('suspension releases old pictures; a resumed source prebuffers anew and cannot replay history', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  const frames = Array.from({ length: 60 }, (_, i) => new Frame(i));
  for (const f of frames) cadence.push(f, 100 + f.id * 8);
  assert.ok(frames.filter(f => !f.closed).length <= 10);
  const current = new Frame(60);
  cadence.push(current, 2_000);
  assert.ok(frames.every(f => f.closed === 1));
  assert.equal(cadence.take(2_000), undefined);
  assert.equal(cadence.take(2_042), current);
  assert.equal(cadence.take(2_051), undefined);
  cadence.reset();
  assert.equal(current.closed, 0);
  current.close();
});

test('a missing burst is absorbed and the screen regains its reserve without fabricating frames', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  const sent: number[] = [];
  const shown: number[] = [];
  const ages: number[] = [];
  for (let i = 0; i < 3030; i++) {
    const now = i * 1000 / 240;
    if (i % 2 === 0 && i < 3000 && (i < 600 || i >= 606)) {
      sent.push(i);
      cadence.push(new Frame(i), now);
    }
    const frame = cadence.take(now);
    if (!frame) continue;
    shown.push(frame.id);
    ages.push(now - frame.id * 1000 / 240);
    frame.close();
  }
  assert.deepEqual(shown, sent);
  assert.ok(ages.slice(-120).every(ms => ms >= 30 && ms <= 50));
  cadence.reset();
});

test('a decoder at the refresh boundary cannot introduce a one/three tick cadence', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  let last = 0;
  for (let tick = 0; tick < 1200; tick++) {
    const now = tick * 1_000 / 240;
    if (!(tick % 2)) cadence.push(new Frame(tick / 2), now + 1.6);
    const picture = cadence.take(now + .07 * Math.cos(tick));
    if (!picture) continue;
    if (last) assert.equal(tick - last, 2);
    last = tick;
    picture.close();
  }
  assert.ok(last >= 1198);
  cadence.reset();
});

test('fractional refresh rates keep all 120 unique frames per second, including 144 and 150 Hz', () => {
  for (const hz of [120, 134, 144, 150, 165, 180, 195, 200, 240, 270, 300, 360, 480]) {
    const cadence = new ScreenFrameCadence<Frame>();
    const frames = Array.from({ length: 3600 }, (_, i) => new Frame(i));
    let queued = 0;
    let shown = 0;
    for (let i = 0; i < 31 * hz; ++i) {
      const now = i * 1000 / hz + .08 * Math.sin(i * 5.473);
      while (queued < frames.length && queued * 1000 / 120 <= now) cadence.push(frames[queued++], now);
      const frame = cadence.take(now);
      if (!frame) continue;
      assert.equal(frame.id, shown++, `${hz} Hz`);
      frame.close();
    }
    assert.equal(shown, frames.length, `${hz} Hz`);
    assert.ok(frames.every(frame => frame.closed === 1));
  }
});

test('a timely 120 Hz refresh keeps the next slot protected, with no polling during a stall', () => {
  const cadence = new ScreenFrameCadence<Frame>();
  const frames = Array.from({ length: 7 }, (_, i) => new Frame(i));
  frames.forEach((frame, i) => cadence.push(frame, i * 6));
  assert.equal(cadence.take(42), frames[0]);
  const first = 42 + cadence.checkIn(42)!;
  assert.equal(cadence.take(50.33), frames[1]);
  assert.equal(cadence.takeOverdue(first, 50.33, 50.45), undefined);
  const second = first + cadence.checkIn(first)!;
  assert.equal(second, 60);
  assert.equal(cadence.takeOverdue(second, 50.33, 50.45), frames[2]);
  assert.equal(cadence.take(58.67), undefined);
  assert.equal(cadence.takeOverdue(100, 50.33, 60), undefined);
  assert.equal(cadence.checkIn(100), undefined);
  for (const frame of frames.slice(0, 3)) frame.close();
  cadence.reset();
  assert.ok(frames.every(frame => frame.closed === 1));
});

test('the refresh alarm preserves fractional display cadence and stops when the queue drains', () => {
  for (const hz of [120, 134, 144, 150, 165, 180, 195, 200, 240, 270, 300, 360, 480]) {
    const cadence = new ScreenFrameCadence<Frame>();
    let queued = 0;
    let shown = 0;
    let alarm = Infinity;
    let refreshed = 0;
    let written = 0;
    for (let i = 0; i < 11 * hz; ++i) {
      const now = i * 1000 / hz + .08 * Math.sin(i * 5.473);
      while (queued < 1200 && queued * 1000 / 120 <= now) {
        cadence.push(new Frame(queued), queued * 1000 / 120);
        queued++;
      }
      const early = alarm < now ? cadence.takeOverdue(alarm, refreshed, written) : undefined;
      if (early) written = alarm;
      if (alarm < now) alarm += cadence.checkIn(alarm) ?? Infinity;
      refreshed = now;
      const regular = cadence.take(now);
      assert.ok(!early || !regular, `${hz} Hz double submission`);
      if (regular) written = now;
      const frame = early ?? regular;
      if (frame) {
        assert.equal(frame.id, shown++, `${hz} Hz`);
        frame.close();
      }
      if (shown && !Number.isFinite(alarm)) alarm = now + (cadence.checkIn(now) ?? Infinity);
    }
    assert.equal(shown, 1200, `${hz} Hz`);
    assert.equal(alarm, Infinity);
  }
});

test('only a suspected hole waits, swapped video and audio packets keep their order across RTP wrap', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const audio of [true, false]) {
    const step = audio ? 480 : 720;
    const base = 2 ** 32 - 2 * step;
    let copies = 0;
    const received: number[] = [];
    const order = new ScreenRtpReorder<{ timestamp: number; id: number }>(audio,
      packet => { copies++; return { ...packet }; }, packet => received.push(packet.id));
    const push = (id: number) => {
      const packet = { id, timestamp: (base + id * step) >>> 0 };
      order.push(packet);
      packet.id = -1;
    };
    push(0); push(1);
    assert.deepEqual(received, [0, 1]);
    assert.equal(copies, 0);
    push(3); push(3);
    t.mock.timers.tick(4);
    assert.deepEqual(received, [0, 1]);
    push(2); push(4); push(2); push(3);
    assert.deepEqual(received, [0, 1, 2, 3, 4]);
    assert.equal(copies, 1);
    push(6);
    t.mock.timers.tick(audio ? 8 : 18);
    assert.deepEqual(received, [0, 1, 2, 3, 4, 6], 'the missing packet is never manufactured');
    push(7); push(9);
    order.close();
    t.mock.timers.tick(10);
    assert.equal(received.at(-1), 7);
  }
});

test('a short interval after a late capture does not stall the next AV1 frame', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: number[] = [];
  const queue = new ScreenRtpReorder<{ timestamp: number }>(false, frame => ({ ...frame }),
    frame => shown.push(frame.timestamp));
  let at = 0;
  for (const gap of [0, 8, 9, 8, 11, 6, 9, 8, 10, 6, 9, 8, 8]) {
    at += 90 * gap;
    queue.push({ timestamp: at });
    assert.equal(shown.at(-1), at, 'no timeout when the next picture is already in order');
  }
  queue.push({ timestamp: at + 1530 });
  assert.equal(shown.at(-1), at);
  queue.push({ timestamp: at + 810 });
  assert.deepEqual(shown.slice(-2), [at + 810, at + 1530]);
  queue.close();
});

test('a reverse three-frame burst keeps AV1 references in order without extending the timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: number[] = [];
  const queue = new ScreenRtpReorder<{ timestamp: number }>(false, frame => ({ ...frame }),
    frame => shown.push(frame.timestamp));
  const send = (timestamp: number) => queue.push({ timestamp });
  send(0); send(720); send(2970); send(2250);
  assert.deepEqual(shown, [0, 720]);
  t.mock.timers.tick(7);
  send(1530);
  assert.deepEqual(shown, [0, 720, 1530, 2250, 2970]);
  send(4500);
  t.mock.timers.tick(15);
  send(5220);
  t.mock.timers.tick(3);
  assert.deepEqual(shown.slice(-2), [4500, 5220]);
  queue.close();
});

test('a delayed retransmission cannot move the clock backwards, an unknown discontinuity still fails', () => {
  const samples: (number | null)[] = [];
  const clock = new ScreenRtpTiming(90);
  const order = new ScreenRtpReorder<{ timestamp: number }>(false, p => ({ ...p }),
    p => samples.push(clock.observe(p.timestamp, 10)?.ticks ?? null));
  for (const timestamp of [720, 1440, 2970, 2250, 3780, 2250, 4500])
    order.push({ timestamp });
  assert.deepEqual(samples, [0, 720, 810, 720, 810, 720]);
  order.push({ timestamp: 100 });
  assert.equal(samples.at(-1), null);
  order.close();
});

test('RTP wrap and clock drift do not change the sample sequence', () => {
  for (const rate of [48, 90]) {
    const clock = new ScreenRtpTiming(rate);
    const first = 0xfffffff0;
    for (let i = 0; i < 10_000; i++) {
      const ticks = rate * 10;
      const sample = clock.observe((first + i * ticks) >>> 0, 125 + i * 10.004 + (i % 3) * 2);
      assert.equal(sample?.timestampUs, i * 10_000);
      assert.equal(sample?.ticks, i ? ticks : 0);
    }
  }
});

test('a healthy video decoder stays live through upstream debt but not a discontinuous clock', () => {
  const clock = new ScreenRtpTiming(90);
  assert.ok(clock.observe(10, 0));
  assert.ok(clock.observe(910, 55));
  assert.ok(clock.observe(1810, 56));
  assert.ok(clock.observe(2710, 57));
  assert.ok(clock.observe(3610, 100));
  assert.ok(clock.observe(4510, 110));
  assert.ok(clock.observe(5410, 120));
  assert.ok(clock.observe(6310, 195));
  assert.equal(clock.observe(6310, 196), null);
  assert.equal(clock.observe(5000, 197), null);
});

test('missing codecs, unavailable browser APIs and other codecs leave the receiver untouched', async () => {
  assert.equal(await prepareScreenReceiver('audio', undefined), undefined);
  assert.equal(await prepareScreenReceiver('video', { codecs: [{ mimeType: 'video/VP8' }] }), undefined);
  assert.equal(await prepareScreenReceiver('video', { codecs: [{ mimeType: 'video/AV1' }] }), undefined);
});

test('a failed screen worker rebinds forwarding without retiring the WebRTC track', async t => {
  const workers: FakeWorker[] = [];
  class FakeWorker {
    terminated = false;
    onmessage?: (event: { data: any }) => void;
    onerror?: () => void;
    constructor() {
      workers.push(this);
      queueMicrotask(() => this.onmessage?.({ data: 'ready' }));
    }
    terminate() { this.terminated = true; }
    postMessage(message: { id: number }) {
      if (message.id) queueMicrotask(() => this.onmessage?.({ data: { id: message.id, type: 'video' } }));
    }
  }
  class FakeTrack extends EventTarget {
    readyState = 'live';
    writable = new WritableStream();
    stop() { this.readyState = 'ended'; }
  }
  class Transform {
    constructor(readonly worker: FakeWorker, readonly options: { forwardOnly?: boolean }) {}
  }
  const api = {
    Worker: FakeWorker, RTCRtpScriptTransform: Transform, MediaStreamTrackGenerator: FakeTrack,
    VideoDecoder: class { static async isConfigSupported() { return { supported: true }; } },
    MediaStream: class { constructor(readonly tracks: FakeTrack[]) {} },
  };
  for (const [name, value] of Object.entries(api)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  const input = new FakeTrack() as unknown as MediaStreamTrack;
  const target = { track: input, transform: null as Transform | null };
  const receiver = (await prepareScreenReceiver('video', { codecs: [{ mimeType: 'video/AV1' }] }))!;
  t.after(receiver.dispose);
  receiver.bind(target as unknown as RTCRtpReceiver);
  receiver.register(input);
  const bridge = new MessageChannel();
  t.after(() => { bridge.port1.close(); bridge.port2.close(); });
  const end = startScreenResync(input, bridge.port1, () => assert.fail('a retired source interrupted playback'))!;
  assert.equal(typeof end, 'function');
  assert.equal(startScreenResync(input, bridge.port2, () => {}), undefined);
  end();
  const frames: (MediaStream | null)[] = [];
  let failed = 0;
  const stop = startInteractivePlayback(input, s => frames.push(s), () => { failed++; })!;
  t.after(stop);
  assert.equal(frames.length, 0);
  await Promise.resolve();
  assert.equal(frames.length, 1);
  confirmInteractiveDisplay(frames[0]!);
  workers[0].onerror!();
  assert.equal(frames.at(-1), null);
  assert.equal(failed, 1);
  assert.equal(input.readyState, 'live');
  assert.equal(target.transform?.options.forwardOnly, true);
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  receiver.dispose();
  assert.equal(workers[1].terminated, true);
  assert.equal(input.readyState, 'live');
});

test('continuous RTP after repeated local output faults gets one delayed retry, not an endless loop', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const track = Object.assign(new EventTarget(), { readyState: 'live', muted: false }) as MediaStreamTrack;
  let next!: () => void;
  let calls = 0;
  const stop = withScreenRecovery([track], 450, (ready, interrupted) => {
    if (++calls === 1) ready();
    next = interrupted;
    return () => {};
  });
  t.after(stop);
  t.mock.timers.tick(450);
  now = 6_000;
  next();
  t.mock.timers.tick(250);
  next();
  t.mock.timers.tick(3_000);
  next();
  t.mock.timers.tick(3_999);
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  assert.equal(calls, 4);
  next();
  t.mock.timers.tick(25_000);
  assert.equal(calls, 4);
});

test('visible recovery replaces a pending probe and teardown cancels any late activation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const doc = Object.assign(new EventTarget(), { hidden: true });
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => old ? Object.defineProperty(globalThis, 'document', old) : Reflect.deleteProperty(globalThis, 'document'));
  let next!: () => void;
  let calls = 0;
  const stop = withScreenRecovery([], 100, (ready, interrupted) => {
    calls++;
    ready();
    next = interrupted;
    return () => {};
  });
  t.after(stop);
  t.mock.timers.tick(100);
  now = 3_000;
  next();
  t.mock.timers.tick(250);
  next();
  t.mock.timers.tick(700);
  next();
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(200);
  assert.equal(calls, 3);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(100);
  assert.equal(calls, 4);
  t.mock.timers.tick(5_000);
  assert.equal(calls, 4);
  next();
  stop();
  t.mock.timers.tick(8_000);
  assert.equal(calls, 4);
});

test('an unsupported decoder stays native after its initial retries', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const stop = withScreenRecovery([], 0, (_ready, interrupted) => {
    attempts++;
    interrupted();
    return () => {};
  });
  t.after(stop);
  for (const gap of [1, 1_500, 3_000, 4_000, 15_000]) t.mock.timers.tick(gap);
  assert.equal(attempts, 3);
});

test('smooth sound follows the selected output and restores the warm receiver exactly once on failure', async t => {
  const posted: string[] = [];
  let acquired = 0;
  let released = 0;
  const worklets: FakeProcessor[] = [];
  class FakeProcessor {
    constructor() { worklets.push(this); }
    disconnect() {}
    port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage(value: unknown) { if (typeof value === 'string') posted.push(value); },
      close() {},
    };
  }
  class Worker {
    onmessage?: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onmessage?.({ data: 'ready' })); }
    terminate() {}
    postMessage(data: { audio?: MessagePort }) { data.audio?.close(); }
  }
  const api = {
    window: { coveScreenShareActivity: { acquireAudioClock() {
      acquired++;
      return () => { released++; };
    } } },
    Worker, RTCRtpScriptTransform: class {}, MediaStreamTrackGenerator: class {},
    VideoDecoder: class {}, AudioDecoder: class {}, AudioWorkletNode: FakeProcessor,
  };
  for (const [key, value] of Object.entries(api)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key));
  }
  const receiver = (await prepareScreenReceiver('audio',
    { codecs: [{ mimeType: 'audio/opus', clockRate: 48_000 }] }))!;
  t.after(receiver.dispose);
  const input = Object.assign(new EventTarget(), { readyState: 'live' }) as MediaStreamTrack;
  receiver.bind({ track: input } as RTCRtpReceiver);
  let restored = 0, interrupted = 0;
  const context = { sampleRate: 44_100, state: 'running', baseLatency: .010, outputLatency: .042,
    audioWorklet: { async addModule() {} } };
  receiver.register(input, { source: { context }, insertProcessor: () => () => restored++ } as never);
  const failed = () => { interrupted++; };
  assert.equal(startScreenSound(input, () => assert.fail('unsupported sample rate'), failed), undefined);
  assert.equal(acquired, 0);
  context.sampleRate = 48_000;
  assert.ok(Math.abs(screenOutputDelay(input)! - 52) < .01);
  let active: ScreenSound | undefined;
  let holds = 0;
  const stop = startScreenSound(input, sound => { active = sound; sound.select(); }, failed, true, () => { holds++; })!;
  t.after(stop);
  await Promise.resolve();
  const onmessage = worklets[0].port.onmessage!;
  assert.equal(acquired, 1, 'clock ready before the first sample');
  assert.deepEqual(posted, []);
  onmessage({ data: 'ready' });
  assert.deepEqual(posted, ['select']);
  context.state = 'suspended';
  assert.equal(active!.outputDelay(), undefined);
  context.state = 'running';
  context.outputLatency = .020;
  assert.equal(active!.outputDelay(), 30);
  onmessage({ data: 'recovering' });
  assert.equal(holds, 1);
  assert.equal(interrupted, 0);
  assert.equal(restored, 0);
  onmessage({ data: 'ready' });
  onmessage({ data: 'native' });
  onmessage({ data: 'ready' });
  stop();
  assert.deepEqual(posted, ['select', 'select', 'stop']);
  assert.equal(acquired, 1, 'a temporary hold reuses the same device clock');
  assert.equal(released, 1);
  assert.equal(active!.outputDelay(), undefined);
  assert.equal(restored, 1);
  assert.equal(interrupted, 1);
  receiver.dispose();
  assert.equal(screenOutputDelay(input), undefined);
});

function soundFixture() {
  const source = readFileSync(new URL('../src/features/media/screen/screenAudioPlaybackProcessor.js',
    import.meta.url), 'utf8');
  let Processor: any;
  const messages: string[] = [];
  const scope = {
    currentFrame: 0, sampleRate: 48_000,
    AudioWorkletProcessor: class { port = { postMessage: (m: string) => messages.push(m) }; },
    registerProcessor(_name: string, ctor: unknown) { Processor = ctor; },
  };
  runInNewContext(source, scope);
  const processor = new Processor();
  const input = { onmessage: null as any, close() {} };
  processor.port.onmessage({ data: { input } });
  function send(value: number, frames = 480) {
    const pcm = new Float32Array(2 * frames);
    pcm.fill(value, 0, frames);
    pcm.fill(-value, frames);
    input.onmessage({ data: pcm });
  }
  function block() {
    const out = [new Float32Array(128), new Float32Array(128)];
    processor.process([[new Float32Array(128).fill(.25)]], [out]);
    scope.currentFrame += 128;
    return out;
  }
  return { processor, messages, send, block, select: () => processor.port.onmessage({ data: 'select' }) };
}

test('a single output plays native audio until video is ready, then follows current stereo samples', () => {
  const h = soundFixture();
  assert.equal(h.block()[0][0], .25);
  for (let i = 0; i < 8; i++) h.send(.125);
  h.send(.5);
  h.send(.75);
  assert.equal(h.block()[0][127], .25);
  assert.deepEqual(h.messages, ['ready']);
  h.select();
  const [left, right] = h.block();
  assert.equal(left[127], .5);
  assert.equal(right[127], -.5);
  h.block();
  assert.equal(h.block()[0][127], .75);
  for (let i = 0; i < 60; i++) h.block();
  assert.deepEqual(h.messages, ['ready', 'native']);
  assert.equal(h.block()[0][0], .25);
});

test('queue overflow or an unsupported packet length immediately returns to the WebRTC audio input', () => {
  for (const size of [240, 480, 960]) {
    const h = soundFixture();
    h.send(.5, 960);
    h.select();
    h.block();
    for (let n = 0; n < 8; n++) h.send(.75, size);
    assert.equal(h.block()[0][127], .25);
    assert.deepEqual(h.messages, ['ready', size === 240 ? 'native' : 'recovering']);
  }
});

test('a slow device uses native sound until rendered samples track the sender again', () => {
  for (const size of [480, 960]) {
    const h = soundFixture();
    h.send(.5, 960);
    h.block();
    h.select();
    h.block();
    for (let i = 0; i < 7; ++i) h.send(.75, size);
    assert.equal(h.block()[0][127], .25);
    assert.deepEqual(h.messages, ['ready', 'recovering']);
    // The Windows background timer can render just 64% of the packets.
    let rendered = 0;
    for (let n = 1; n <= 320; n++) {
      h.send(.75, size);
      assert.ok(h.processor.available <= 960);
      while (rendered < n * size * .64) {
        assert.equal(h.block()[0][127], .25);
        rendered += 128;
      }
    }
    assert.deepEqual(h.messages, ['ready', 'recovering']);
    rendered = 0;
    for (let n = 1; n <= 90 && !h.processor.ready; n++) {
      h.send(.375, size);
      while (rendered < n * size && !h.processor.ready) {
        assert.equal(h.block()[0][127], .25);
        rendered += 128;
      }
    }
    assert.deepEqual(h.messages, ['ready', 'recovering', 'ready']);
    h.select();
    const [left, right] = h.block();
    assert.equal(left[127], .375);
    assert.equal(right[127], -.375);
    assert.equal(h.processor.failed, false);
  }
});

test('a short scheduling delay does not interrupt a healthy screen audio track', () => {
  const h = soundFixture();
  h.send(.5, 960);
  h.select();
  for (let i = 0; i < 7; i++) h.block();
  const [bridge] = h.block();
  assert.ok(bridge[0] > .45 && bridge[127] === .25);
  for (let i = 0; i < 4; i++) assert.equal(h.block()[0][0], .25);
  h.send(.75);
  const [left, right] = h.block();
  assert.equal(left[127], .75);
  assert.equal(right[127], -.75);
  assert.deepEqual(h.messages, ['ready']);
});

test('overflow during a short starvation retires its pending cursor before the next render quantum', () => {
  const h = soundFixture();
  h.send(.5, 960);
  h.select();
  for (let i = 0; i < 8; i++) h.block();
  for (let i = 0; i < 6; i++) h.send(.5);
  assert.equal(h.block()[0][0], .25);
  assert.deepEqual(h.messages, ['ready', 'recovering']);
});

test('delayed Opus packets catch up to the audio device without a decoder restart or replay', () => {
  for (const size of [480, 960]) {
    const h = soundFixture();
    h.send(.5, 960);
    h.select();
    // 42.67 ms of output, including 24 ms over the native bridge.
    for (let i = 0; i < 16; ++i) h.block();
    assert.equal(h.block()[0][127], .25);
    // A partial delivery cannot move playback back to an old packet.
    h.send(.125, size);
    assert.equal(h.block()[0][127], .25);
    for (let n = size; n < 1920; n += size) h.send(.375, size);
    h.send(.75, 960);
    assert.ok(h.processor.available > 2400);
    const [left, right] = h.block();
    assert.equal(left[127], .375);
    assert.equal(right[127], -.375);
    assert.equal(h.processor.available, 2880 + 960 - 19 * 128);
    assert.deepEqual(h.messages, ['ready']);
  }
});

test('a late Opus burst resumes at the current position and a sustained outage uses native audio', () => {
  const h = soundFixture();
  h.send(.5, 960);
  h.select();
  for (let i = 0; i < 12; ++i) h.block();
  assert.deepEqual(h.messages, ['ready']);
  h.send(.125);
  h.send(.75);
  h.send(.375);
  const [left, right] = h.block();
  assert.equal(left[127], .75);
  assert.equal(right[127], -.75);
  for (let i = 0; i < 60; ++i) h.block();
  assert.deepEqual(h.messages, ['ready', 'native']);
});

test('a complete 90 ms batch rejoins the current sample, even when delivered in two parts', () => {
  const h = soundFixture();
  h.send(.5, 960);
  h.select();
  for (let i = 0; i < 33; i++) h.block();
  for (let i = 0; i < 4; i++) h.send(.125);
  assert.equal(h.block()[0][127], .25);
  for (let i = 0; i < 5; i++) h.send(.75);
  assert.equal(h.block()[0][127], .75);
  assert.equal(h.processor.available, 960 - 128, 'retain the normal 20 ms reserve minus this quantum');
  assert.deepEqual(h.messages, ['ready']);
  for (let i = 0; i < 54; ++i) h.block();
  assert.deepEqual(h.messages, ['ready', 'native']);
});

test('only sustained RTP flow re-arms a failed decoder after a real outage', () => {
  const flow = new ScreenRtpFlow();
  assert.deepEqual([0, 5, 15, 200, 250, 350, 430, 600].map(t => flow.observe(t)),
    [false, false, false, true, false, false, false, false]);
  assert.deepEqual([1_400, 2_400, 2_900, 3_200, 3_240, 3_360].map(t => flow.observe(t)),
    [false, false, false, false, true, false]);
});

for (const frames of [480, 960]) for (const ppm of [300, -300]) {
  test(`independent 48 kHz clocks keep ${frames}-sample stereo packets bounded at ${ppm} ppm`, () => {
    const { processor, messages, select } = soundFixture();
    select();
    const packet = new Float32Array(2 * frames);
    for (let i = 0; i < frames; i++) {
      packet[i] = .4 * Math.sin(2 * Math.PI * i / 48);
      packet[i + frames] = -.5 * packet[i];
    }
    const input = [[new Float32Array(128), new Float32Array(128)]];
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    const output = [[left, right]];
    let played = 0;
    let sent = 0;
    let short = 0;
    let adjusted = 0;
    // A 10 ms WASAPI callback consumes a varying number of 128-frame quanta.
    // With 300 ppm drift a fixed-depth 50 ms ring overflows in about 80 s.
    for (let device = 0; device < 120 * 48_000; device += 480) {
      while (device >= 192 + sent * frames / (1 + ppm / 1e6)) {
        processor.receive(packet);
        sent++;
      }
      while (played < device + 480) {
        const depth = processor.available;
        assert.equal(processor.process(input, output), true);
        played += 128;
        if (played < 48_000) continue;
        if (processor.dryFrames) { short++; continue; }
        const shift = depth - processor.available - 128;
        assert.ok(Math.abs(shift) <= 1);
        if (shift) {
          adjusted += shift;
          for (let i = 0; i < 128; i++) {
            assert.ok(Number.isFinite(left[i]) && Math.abs(left[i]) < .41);
            assert.ok(Math.abs(right[i] * 2 + left[i]) < 1e-6);
            if (i) assert.ok(Math.abs(left[i] - left[i - 1]) < .055);
          }
        }
      }
    }
    assert.deepEqual(messages, ['ready']);
    assert.ok(short <= 1, `empty quanta: ${short}`);
    assert.equal(Math.sign(adjusted), Math.sign(ppm));
  });
}

test('a late decoder joins at the live end of a pre-roll burst without blocking missing or incompatible clocks', () => {
  const received = Array.from({ length: 17 }, (_, i) => 1_000 + i * 10);
  assert.deepEqual(received.filter(t => !isScreenAudioPreroll(t, 1_160, 1_000)), [1_130, 1_140, 1_150, 1_160]);
  for (const at of [undefined, NaN, Infinity, -1_000, 1_175, 1_128])
    assert.equal(isScreenAudioPreroll(at, 1_160, 1_000), false);
  assert.equal(isScreenAudioPreroll(1_200, 1_350, 1_000), false, 'bounded startup');
});

test('one lost Opus packet is concealed only on matching RTP timestamps, sequence and format', () => {
  for (const [ticks, toc] of [[480, 244], [960, 252]]) {
    const clock = new ScreenOpusContinuity();
    assert.equal(clock.observe(0, toc, 65534, 0), 0);
    assert.equal(clock.observe(ticks, toc, 65535, 10), 0);
    assert.equal(clock.observe(2 * ticks, toc, 1, 30), ticks);
    assert.equal(clock.observe(ticks, toc, 2, 40), 0);
    assert.equal(clock.observe(2 * ticks, toc, 4, 60), ticks === 480 ? 480 : null);
    if (ticks === 480) assert.equal(clock.observe(960, toc, 6, 90), null);
  }
  for (const [ticks, toc, seq] of [
    [960, 244, 12], [960, 244, undefined], [960, 252, 13], [1920, 244, 15], [0, 244, 13], [1440, 244, 13],
  ] as const) {
    const clock = new ScreenOpusContinuity();
    clock.observe(0, 244, 10, 0);
    clock.observe(480, 244, 11, 10);
    assert.equal(clock.observe(ticks, toc, seq, 1_100), null);
  }
  const short = new ScreenOpusContinuity();
  short.observe(0, 244, 65534, 0);
  short.observe(480, 244, 65535, 10);
  assert.equal(short.observe(1440, 244, 2, 40), 960);
  assert.equal(short.observe(480, 244, 3, 50), 0);
  assert.equal(short.observe(960, 244, 5, 1_039), null);
  const long = new ScreenOpusContinuity();
  long.observe(0, 252, 40, 0);
  long.observe(960, 252, 41, 20);
  assert.equal(long.observe(2880, 252, 44, 80), null);
  const bundled = new ScreenOpusContinuity();
  bundled.observe(0, 245, 40, 0);
  bundled.observe(960, 245, 41, 20);
  assert.equal(bundled.observe(1920, 245, 43, 60), null);
});

test('a late original of a repaired audio packet cannot move the decoder clock back', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen: number[] = [];
  const order = new ScreenRtpReorder<{timestamp: number}>(true, frame => frame, frame => {
    seen.push(frame.timestamp);
    if (frame.timestamp === 480) order.repairedPrevious(480);
  });
  const push = (timestamp: number) => order.push({ timestamp: timestamp >>> 0 });
  push(-960);
  push(-480);
  push(480);
  t.mock.timers.tick(8);
  push(0);
  push(960);
  order.close();
  assert.deepEqual(seen, [-960 >>> 0, -480 >>> 0, 480, 960]);
});

test('short loss bursts can re-arm playback once, after a clean run, without waiting for mute', () => {
  const flow = new ScreenRtpFlow();
  const restarts: number[] = [];
  let stamp = 0xffff0000;
  for (let ms = 0; ms <= 13_000; ms += 10) {
    stamp = (stamp + (ms === 400 || ms === 4_000 ? 1_920 : 480)) >>> 0;
    if (flow.observe(ms, stamp)) restarts.push(ms);
  }
  assert.deepEqual(restarts, [200, 9_000]);
});

test('intact audio bursts after a long delivery stall re-arm an exhausted decoder once the path is stable', () => {
  for (const step of [10, 20]) {
    const flow = new ScreenRtpFlow();
    const restarts: number[] = [];
    for (let at = 0; at < 18_000; at += step) {
      let delivery = at;
      for (const start of [1_000, 4_000, 7_000])
        if (at >= start && at < start + 150) delivery = start + 150;
      if (flow.observe(delivery, at * 48)) restarts.push(delivery);
    }
    assert.deepEqual(restarts, [200, step === 10 ? 12_150 : 12_160]);
  }
});

test('concealment never spends more than 20 ms in a one-second window', () => {
  const clock = new ScreenOpusContinuity();
  clock.observe(0, 244, 1, 0);
  clock.observe(480, 244, 2, 10);
  assert.equal(clock.observe(960, 244, 4, 30), 480);
  assert.equal(clock.observe(960, 244, 6, 600), 480);
  assert.equal(clock.observe(1440, 244, 9, 1_200), null);
});

test('two isolated 10 ms Opus losses can be repaired without a half-second cooldown', () => {
  const clock = new ScreenOpusContinuity();
  clock.observe(0, 244, 1, 0);
  let recovered = 0;
  for (let seq = 2, previous = 1; seq <= 310; ++seq) {
    if ([10, 31, 110, 131, 210, 231].includes(seq)) continue;
    const filled = clock.observe((seq - previous) * 480, 244, seq, (seq - 1) * 10);
    assert.equal(filled, seq - previous === 2 ? 480 : 0);
    recovered += filled!;
    previous = seq;
  }
  assert.equal(recovered, 6 * 480);
});

test('Opus concealment requires a single frame matching the known packet duration', () => {
  for (const [toc, ticks, expected] of [[0, 480, 480], [8, 960, 960], [96, 480, 480],
    [104, 960, 960], [16, 480, null], [244, 960, null], [252, 480, null], [128, 480, null]] as const) {
    const clock = new ScreenOpusContinuity();
    clock.observe(0, toc, 18, 0);
    clock.observe(ticks, toc, 19, 10);
    assert.equal(clock.observe(2 * ticks, toc, 21, 30), expected);
  }
});

test('timing recovery needs sustained lateness, space for the normal queue and a cooldown', () => {
  const guard = new ScreenDelayRecovery();
  assert.equal(guard.needsCorrection(125, 75, 0), false);
  assert.equal(guard.needsCorrection(90, 75, 800), false);
  assert.equal(guard.needsCorrection(115, 75, 1600), false);
  assert.equal(guard.needsCorrection(130, 75, 2400), true);
  assert.deepEqual([34, 43, 60, 45, 47, 48, 40].map(age => guard.canReturn(age, 75)),
    [false, false, false, false, false, false, true]);
  guard.retired(8000);
  for (const now of [8200, 9000, 10000, 15999, 16000]) assert.equal(guard.needsCorrection(120, 75, now), false);
  assert.equal(guard.needsCorrection(120, 75, 16800), true);
});

test('an extreme play-out stall needs only one validated five-frame median', () => {
  const guard = new ScreenDelayRecovery();
  assert.equal(guard.needsCorrection(170, 75, 0), true);
  guard.retired(100);
  assert.equal(guard.needsCorrection(170, 75, 300), false);
});

test('the output clock follows played samples, rejecting stale, switched and suspended sinks', () => {
  const clock = new ScreenOutputClock();
  const device = {
    sinkId: 'first', state: 'running',
    getOutputTimestamp: () => ({ performanceTime: 2000, contextTime: 3 }),
  };
  const ctx = device as unknown as AudioContext;
  const sample = (age: number) => clock.observe({
    receivedAt: performance.timeOrigin + 2010 - age, sampleTime: 3.010, samples: 480,
  }, ctx, 52);
  assert.equal(clock.target(ctx, 52), 77);
  for (const age of [68, -1, 72, 230, 69, 71]) sample(age);
  assert.ok(Math.abs(clock.target(ctx, 52)! - 85) < .001);
  assert.equal(clock.target(ctx, 90), 100);
  device.sinkId = 'second';
  assert.equal(clock.target(ctx, 52), 77);
  sample(69);
  assert.equal(clock.target(ctx, 52), 77);
  device.state = 'suspended';
  assert.equal(clock.target(ctx, 52), undefined);
});

test('only a measured slow output can extend the initial screen delay estimate', () => {
  const clock = new ScreenOutputClock();
  const ctx = {
    sinkId: 'headset', state: 'running',
    getOutputTimestamp: () => ({ performanceTime: 2000, contextTime: 3 }),
  } as unknown as AudioContext;
  const sample = (delay: number, age: number) => clock.observe({
    receivedAt: performance.timeOrigin + 2000 - age, sampleTime: 3, samples: 480,
  }, ctx, delay);
  for (let i = 0; i < 4; i++) sample(138, 154);
  assert.equal(clock.target(ctx, 138), 100);
  sample(138, 230);
  assert.equal(clock.target(ctx, 138), 168);
  assert.equal(clock.target(ctx, 52), 77);
  for (let i = 0; i < 5; i++) sample(52, 185);
  assert.equal(clock.target(ctx, 52), 100);
  for (let i = 0; i < 5; i++) sample(250, 220);
  assert.equal(clock.target(ctx, 250), 200);
});

test('the worklet timestamps the first rendered sample of the marked packet, not its arrival', () => {
  const { processor, messages, select, send, block } = soundFixture();
  select();
  send(.5);
  processor.receive({ stereo: new Float32Array(960), receivedAt: 12345 });
  for (let i = 0; i < 3; i++) block();
  assert.deepEqual(messages, ['ready']);
  block();
  const mark = messages[1] as unknown as { type: string; sampleTime: number; samples: number; receivedAt: number };
  assert.equal(mark.type, 'played');
  assert.equal(mark.receivedAt, 12345);
  assert.equal(mark.samples, 480);
  assert.equal(mark.sampleTime, 480 / 48000);
  block();
  assert.equal(messages.length, 2);
});

test('an overdue picture is confirmed rapidly without moving the clock after a single stall', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ages: number[] = [];
  let next: VideoFrameRequestCallback | undefined;
  const end = observeScreenVideoAge({
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { next = cb; return 3; },
    cancelVideoFrameCallback() {},
  } as HTMLVideoElement, value => ages.push(value), 'paced')!;
  let at = 400;
  const display = (age: number) => {
    const fire = next!;
    next = undefined;
    at += 8;
    fire(at, { expectedDisplayTime: at, receiveTime: at - age } as VideoFrameCallbackMetadata);
  };
  for (const age of [210, 77, 73, 78, 75]) display(age);
  assert.deepEqual(ages, [77]);
  t.mock.timers.tick(180);
  for (const age of [177, 184, 180, 183, 185]) display(age);
  assert.deepEqual(ages, [77, 183]);
  end();
});

test('a delayed keyframe and an earlier retransmission keep the same RTP timing reference', () => {
  const transit = new ScreenTransit();
  assert.equal(transit.reference(99), undefined);
  transit.sample(1000, 100);
  transit.sample(2800, 154);
  assert.ok(Math.abs(transit.reference(2800)! - 120) < .01);
  assert.ok(Math.abs(transit.recentDelay(180) - 34) < .01);
  // The first picture on a newly paced layer can precede the last native
  // picture. Retain the original clock only through this short handover.
  transit.sample(1900, 144);
  assert.ok(Math.abs(transit.recentDelay(200) - 34) < .01);
  assert.equal(transit.recentDelay(1_155), 0);
  transit.sample(1900, 155);
  assert.ok(Math.abs(transit.reference(1900)! - 110) < .01);
  assert.equal(transit.reference(100_000), undefined);
  transit.sample(9_000_000, 2500);
  assert.equal(transit.reference(9_000_000), 2500);
});

test('timed recovery paces variable-rate pictures by source time, including a batch after a late frame', () => {
  const queue = new ScreenTimedFrames<Frame & { frame: { timestamp: number }; receivedAt: number }>(1_000);
  const at = (ts: number, delivered: number) => {
    const frame = Object.assign(new Frame(ts), { frame: { timestamp: ts * 1000 }, receivedAt: 1_000 + delivered });
    queue.push(frame, delivered + 1);
    return frame;
  };
  const first = at(0, 40);
  const late = at(33, 88);
  const next = at(50, 90);
  assert.equal(queue.take(87, 70, 8), undefined);
  assert.equal(queue.take(90, 70, 8), first);
  assert.equal(queue.take(110, 70, 8), undefined);
  assert.equal(queue.take(124, 70, 8), late);
  assert.equal(queue.take(140, 70, 8), next);
  const stale = at(75, 115);
  const fresh = at(108, 148);
  assert.equal(queue.take(220, 70, 8), fresh);
  assert.equal(stale.closed, 1);
  const abandoned = at(125, 165);
  const newKey = at(0, 510);
  assert.equal(abandoned.closed, 1);
  assert.equal(queue.take(512, 70, 8), undefined);
  queue.reset();
  assert.equal(newKey.closed, 1);
});

test('a blocked slow monitor keeps bounded frame ownership and returns to a healthy native player', () => {
  const frames = Array.from({ length: 80 }, (_, i) => Object.assign(new Frame(i), { frame: { timestamp: i * 16667 } }));
  const queue = new ScreenTimedFrames<(typeof frames)[number]>(0);
  frames.forEach((frame, i) => queue.push(frame, i * 1000 / 60));
  assert.equal(frames.filter(frame => !frame.closed).length, 14);
  queue.reset();
  assert.ok(frames.every(frame => frame.closed === 1));
  const guard = new ScreenDelayRecovery();
  assert.deepEqual([70, 72, 44, 74, 76, 78, 72].map(age => guard.canReturn(age, 75, true)),
    [false, false, false, false, false, false, true]);
});

test('repeated lead on ordinary displays is corrected only after native timing had time to adjust', () => {
  const guard = new ScreenDelayRecovery();
  const times = [750, 1500, 2250, 3000, 3750, 4500];
  assert.deepEqual([35, 30, 65, 33, 34, 36].map((age, i) => guard.needsCorrection(age, 75, times[i], true)),
    [false, false, false, false, false, true]);
  guard.retired(5_000);
  for (const time of times) assert.equal(guard.needsCorrection(35, 75, 5000 + time, true), false);
  for (const time of times) assert.equal(guard.needsCorrection(35, 75, 15000 + time), false);
});

test('native timing includes large-frame transit across RTP wrap and resets on suspension or missing metadata', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ages: number[] = [];
  let next: VideoFrameRequestCallback;
  const end = observeScreenVideoAge({
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { next = callback; return 1; },
    cancelVideoFrameCallback() {},
  } as HTMLVideoElement, value => ages.push(Math.round(value)), new ScreenTransit())!;
  const sample = (time: number, delay: number, timestamp?: number) => {
    const received = time + delay;
    next(received + 47, {
      expectedDisplayTime: received + 47, receiveTime: received, rtpTimestamp: timestamp,
    } as VideoFrameCallbackMetadata);
    t.mock.timers.tick(170);
  };
  for (let i = 0; i < 10; i++) sample(200 * i, i >= 5 ? 28 : 0, (-9000 + 18_000 * i) >>> 0);
  for (let i = 0; i < 5; i++) sample(4_000 + 200 * i, 28, 200_000 + i * 18_000);
  for (let i = 0; i < 5; i++) sample(5_000 + 200 * i, 50);
  end();
  assert.deepEqual(ages, [47, 75, 47, 47]);
});

test('a warm interruption cannot lock the viewer into a late native buffer for another eight seconds', () => {
  const guard = new ScreenDelayRecovery();
  assert.equal(guard.needsCorrection(170, 75, 100), true);
  guard.retired(700, 'interrupted');
  assert.equal(guard.needsCorrection(170, 75, 1000), false);
  assert.equal(guard.needsCorrection(170, 75, 8700), true);
  guard.retired(15000, 'interrupted');
  assert.equal(guard.needsCorrection(170, 75, 15100), false);
  assert.equal(guard.needsCorrection(170, 75, 15250), true);
});

test('a display-rate transition neither counts as a codec failure nor clears an outstanding failure', () => {
  const guard = new ScreenDelayRecovery();
  guard.retired(0, 'native');
  assert.equal(guard.needsCorrection(170, 75, 100), true);
  guard.retired(700, 'native');
  assert.equal(guard.needsCorrection(170, 75, 800), false);
  assert.equal(guard.needsCorrection(170, 75, 950), true);
  guard.retired(1100, 'failed');
  guard.retired(1200, 'native');
  assert.equal(guard.needsCorrection(170, 75, 2200), false);
  assert.equal(guard.needsCorrection(170, 75, 9100), true);
});

test('a transient upstream delay does not restart the video decoder while the audio clock stays strict', () => {
  const video = new ScreenRtpTiming(90);
  const audio = new ScreenRtpTiming(48);
  for (let i = 0; i <= 25; ++i) {
    const now = i * 10 + (i > 0 && i <= 12 ? 52 : 0);
    // After the delayed batch, frames catch up in one task.
    const arrival = i >= 13 ? Math.max(now, 172) : now;
    assert.ok(video.observe(i * 900, arrival));
    if (i <= 10) assert.equal(!!audio.observe(i * 480, arrival), i < 10);
  }
});

test('an upstream queue requests a fresh picture without a storm, including around timestamp wrap', () => {
  const probe = new ScreenVideoRefresh();
  const requests: number[] = [];
  let now = 0, timestamp = 0xffff0000;
  for (let i = 0; i < 850; i++) {
    timestamp = (timestamp + 900) >>> 0;
    now += i === 150 || i === 230 || i === 620 ? 170 : 10;
    if (probe.observe(timestamp, now, i === 0 || i === 162 || i === 302)) requests.push(i);
  }
  assert.deepEqual(requests, [157, 627]);
});

test('no video refresh for a single burst, normal rate switches, late retransmissions or new keyframes', () => {
  const probe = new ScreenVideoRefresh();
  let stamp = 0, now = 0;
  for (let i = 0; i < 900; i++) {
    const interval = i < 400 ? 8 : i < 500 ? 33 : 17;
    now += interval;
    stamp += 90 * interval;
    const arrival = i >= 217 && i < 232 ? Math.max(now, 1860) : now;
    if (i % 11 === 7) assert.equal(probe.observe(stamp - 3600, arrival, false), false);
    assert.equal(probe.observe(stamp, arrival, i % 110 === 0), false);
  }
  assert.equal(probe.observe(stamp + 180000, now + 2600, false), false);
  assert.equal(probe.observe(1200, now + 2900, true), false);
});

test('confirmed debt at startup waits for a keyframe opportunity and at least three advancing frames', () => {
  const probe = new ScreenVideoRefresh();
  assert.equal(probe.observe(100, 0, true), false);
  for (let i = 1; i <= 10; i++) assert.equal(probe.observe(100 + 9000 * i, 150 + i * 100, false), false);
  assert.equal(probe.observe(99100, 1250, false), true);
  assert.equal(probe.observe(108100, 1350, true), false);
  assert.equal(probe.observe(117100, 4550, false), false);
  assert.equal(probe.observe(126100, 4650, false), false);
  assert.equal(probe.observe(135100, 4750, false), true);
});

test('a duplicate older than the original eight-frame history is discarded at 120 fps', () => {
  const seen: number[] = [];
  const order = new ScreenRtpReorder<{ timestamp: number }>(false, value => value, frame => seen.push(frame.timestamp));
  for (let i = 0; i < 30; i++) order.push({ timestamp: 750 * i });
  order.push({ timestamp: 0 });
  order.push({ timestamp: 30 * 750 });
  assert.equal(seen.length, 31);
  assert.equal(seen.at(-1), 22_500);
  order.close();
});
