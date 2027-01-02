import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { followPacedSound, observeScreenVideoAge, screenAudioTargetMs, screenDeviceReserve, ScreenDelayRecovery, ScreenFrameCadence, ScreenInputRate, ScreenOutputClock, ScreenRefreshQueue, ScreenTimedFrames, ScreenTransit } from '../src/features/media/screen/screenFrameCadence';
import { isScreenAudioPreroll, opusPacketSamples, ScreenOpusContinuity, ScreenRtpFlow, ScreenRtpReorder, ScreenRtpTiming, ScreenVideoDecodeBudget, ScreenVideoRefresh } from '../src/features/media/screen/screenRtpTiming';
import { ScreenSpeakerProbes, awaitingScreenRepair, confirmInteractiveDisplay, guardScreenVideo, prepareScreenReceiver, screenOutputDelay, startInteractivePlayback, startScreenResync, startScreenSound, withScreenRecovery, type ScreenSound } from '../src/features/media/screen/screenInteractivePlayback';

test('decoder recovery is limited to a sustained, local hardware-to-software overload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['overloaded', 'ordinary', 'software', 'capable', 'sparse', 'transient', 'loss',
    'rtx', 'changed-codec', 'resized', 'switched', 'wrong-model', 'unproven', 'invalid', 'stale', 'stopped']) {
    const hw = 'ExternalDecoder (D3D11VideoDecoder)';
    let count = 0;
    let current = true;
    const row = {
      type: 'inbound-rtp', kind: 'video', ssrc: 65, codecId: 'av1', frameHeight: 1080, frameWidth: 1920,
      timestamp: 850, framesReceived: 100, framesDecoded: mode === 'unproven' ? 8 : 100, totalDecodeTime: .08,
      packetsReceived: 2400, packetsLost: 0, nackCount: 0, pliCount: 0,
      decoderImplementation: mode === 'software' ? 'dav1d' : hw, powerEfficientDecoder: mode !== 'software',
    };
    const receiver = { track: {}, async getStats() { return new Map([['v', { ...row }]]); } };
    const stop = guardScreenVideo(receiver as never, () => current, () => assert.fail(mode),
      undefined, () => { ++count; });
    const tick = async (ms: number) => { t.mock.timers.tick(ms); await Promise.resolve(); };
    await tick(850);
    row.decoderImplementation = mode === 'wrong-model' ? 'dav1d (fallback from: unknown)' :
      `dav1d (fallback from: ${hw})`;
    row.powerEfficientDecoder = false;
    if (mode === 'resized') row.frameWidth = 1280;
    if (mode === 'changed-codec') row.codecId = 'other';
    if (mode === 'switched') row.ssrc++;
    for (let i = 0; i < 6; ++i) {
      if (mode !== 'stale') row.timestamp += i === 0 ? 1000 : 300;
      row.packetsReceived += 650;
      row.framesReceived += mode === 'ordinary' ? 18 : 36;
      const decoded = mode === 'ordinary' ? 10 : mode === 'capable' || (mode === 'transient' && i !== 1) ? 36 : 21;
      row.framesDecoded += decoded;
      row.totalDecodeTime += mode === 'invalid' ? NaN : decoded * (mode === 'sparse' ? .002 : mode === 'ordinary' ? .024 : .014);
      if (mode === 'loss') row.packetsLost++;
      if (mode === 'rtx') row.nackCount += 5;
      if (mode === 'stopped' && i === 2) current = false;
      await tick(i === 0 ? 1000 : 300);
      assert.equal(count, (mode === 'overloaded' && i >= 2) || (mode === 'ordinary' && i >= 4) ? 1 : 0, mode);
    }
    stop();
  }
});

test('a blocked reference packet needs fresh NACKs, no frame progress and no browser PLI', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const row = { type: 'inbound-rtp', kind: 'video', ssrc: 61, framesReceived: 40, framesDecoded: 38,
    packetsReceived: 600, packetsLost: 1, pliCount: 1, nackCount: 2, timestamp: 850 };
  let requests = 0;
  let reads = 0;
  const receiver = { track: {}, async getStats() { ++reads; return new Map([['v', { ...row }]]); } };
  const stop = guardScreenVideo(receiver as never, () => true,
    () => assert.fail('a repair must retain the consumer'), () => { ++requests; });
  const advance = async (ms: number) => {
    row.timestamp += ms;
    row.packetsReceived += 55;
    row.nackCount += 3;
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  await advance(850);
  row.framesDecoded++;
  row.framesReceived++;
  await advance(300);
  assert.equal(requests, 0);
  await advance(300);
  assert.equal(requests, 1);
  for (let i = 0; i < 4; ++i) await advance(1000);
  assert.equal(requests, 1, 'a single stuck frame is not retried indefinitely');
  row.framesReceived++;
  row.framesDecoded++;
  await advance(1000);
  row.pliCount++;
  await advance(300);
  assert.equal(requests, 1, 'the browser already requested a fresh picture');
  row.packetsLost = 0;
  await advance(1000);
  assert.equal(requests, 1);
  stop();
  const count = reads;
  await advance(3000);
  assert.equal(reads, count);
});

test('frozen RTP delivery advances one loss check and gives its repair time to arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let requests = 0;
  let reads = 0;
  const row = { type: 'inbound-rtp', kind: 'video', ssrc: 80, framesReceived: 81, framesDecoded: 81,
    packetsReceived: 850, packetsLost: 1, pliCount: 0, nackCount: 2 };
  const track = {} as MediaStreamTrack;
  const receiver = {
    track, getSynchronizationSources: () => [{ source: 80, rtpTimestamp: 42 }],
    async getStats() {
      reads++;
      return new Map([['v', { ...row, timestamp: now }]]);
    },
  };
  const stop = guardScreenVideo(receiver as never, () => true, () => assert.fail(), () => { ++requests; });
  const advance = async (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  await advance(150);
  assert.equal(reads, 0);
  await advance(150);
  assert.equal(reads, 1);
  row.packetsReceived += 50;
  row.nackCount += 3;
  await advance(300);
  assert.equal(requests, 1);
  assert.equal(awaitingScreenRepair(track), true);
  assert.equal(awaitingScreenRepair({} as MediaStreamTrack), false);
  for (const ms of [150, 150, 150, 150, 150, 150, 100]) await advance(ms);
  assert.equal(reads, 3, 'an idle screen cannot turn the fast check into polling');
  assert.equal(requests, 1);
  stop();
  await advance(2100);
  assert.equal(awaitingScreenRepair(track), false);
  assert.equal(reads, 3);
});

test('only an isolated startup key followed by sustained packet traffic can request a layer repair', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const scenario of ['partial', 'late', 'decoded', 'idle', 'pli', 'assembling', 'unsupported']) {
    const row = {
      type: 'inbound-rtp', kind: 'video', ssrc: 95, framesReceived: 1, framesDecoded: 1,
      packetsReceived: 80, packetsLost: 0, pliCount: 0, nackCount: 0, keyFramesDecoded: 1,
    };
    const reasons: string[] = [];
    const receiver = { track: {}, async getStats() {
      return new Map([['v', { ...row, timestamp: now }]]);
    } };
    const stop = guardScreenVideo(receiver as never, () => true, () => assert.fail(), why => reasons.push(why));
    const tick = async (ms: number) => {
      now += ms;
      t.mock.timers.tick(ms);
      await Promise.resolve();
    };
    await tick(850);
    row.packetsReceived += scenario === 'idle' ? 0 : 96;
    if (scenario === 'late') now += 3_000;
    if (scenario === 'decoded') row.framesDecoded++;
    if (scenario === 'assembling') row.framesReceived++;
    if (scenario === 'pli') row.pliCount++;
    if (scenario === 'unsupported') row.keyFramesDecoded = NaN;
    await tick(300);
    await tick(1_000);
    assert.deepEqual(reasons, scenario === 'partial' ? ['startup'] : [], scenario);
    stop();
  }
});

class Frame {
  closed = 0;
  constructor(readonly id: number) {}
  close() { this.closed++; }
}

test('repeated speaker failures share one cold retry across decoder generations', () => {
  const history = new ScreenSpeakerProbes();
  assert.equal(history.needsCheck(0), false);
  history.opened(200);
  assert.equal(history.wait(950), 0);
  assert.equal(history.needsCheck(950), false);
  history.opened(950);
  assert.equal(history.wait(1_200), 3_750);
  assert.equal(history.wait(4_950), 0);
  assert.equal(history.needsCheck(4_950), true);
  history.opened(5_000);
  assert.equal(history.wait(5_500), 3_500);
  assert.equal(history.needsCheck(16_000), false);
  assert.equal(new ScreenSpeakerProbes().needsCheck(1_200), false);
});

test('one late 120 Hz burst retains the reference chain without extending steady decoding', () => {
  function warm() {
    const budget = new ScreenVideoDecodeBudget();
    for (let i = 0; i <= 10; ++i) assert.ok(budget.accepts(i * 8, 0, 750));
    return budget;
  }
  const fast = warm();
  for (let i = 0; i < 27; ++i) assert.ok(fast.accepts(303 + i * .1, i, 750));
  assert.equal(fast.accepts(308, 31, 750), false, 'the burst remains bounded');
  assert.equal(fast.accepts(335, 21, 750), false, 'persistent backlog still retires the decoder');
  for (const [pause, queue, ticks] of [[120, 0, 750], [330, 0, 750], [230, 6, 750], [230, 0, 21000]]) {
    const other = warm();
    assert.ok(other.accepts(80 + pause, queue, ticks));
    assert.equal(other.accepts(81 + pause, 21, 750), false);
  }
  const cold = new ScreenVideoDecodeBudget();
  cold.accepts(8, 0, 750);
  cold.accepts(242, 0, 750);
  assert.equal(cold.accepts(243, 21, 750), false);
});

test('one delayed frame train keeps a healthy high-rate display active without forcing slower sources to 120 Hz', () => {
  const signal = new ScreenInputRate();
  let now = 0;
  const window = (count: number, fps: number, gap: number, active = true, display = true) => {
    now += gap;
    for (let i = 0; i < count; ++i) signal.observe(now += 1000 / fps);
    return signal.highRate(count, count * 1000 / fps + gap, display, active);
  };
  assert.equal(window(60, 120, 0, false), true);
  assert.equal(window(35, 120, 210), true, 'one late keyframe');
  assert.equal(window(35, 120, 210), false, 'sustained slowdown');
  assert.equal(window(35, 120, 210, false), false, 'cannot activate on a slow stream');
  assert.equal(window(60, 120, 0, false), true);
  assert.equal(window(30, 60, 0), false);
  assert.equal(window(25, 60, 100), false, 'genuine 60 fps after a gap');
  assert.equal(window(35, 120, 210, true, false), false, 'display stalled');
  assert.equal(window(60, 120, 0, true, false), false);
  assert.equal(window(60, 120, 500), false, 'suspension');
});

test('a primed high-rate decoder keeps its clock through audio recovery and stops on teardown', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let measured: number | undefined = 58;
  const updates: number[] = [];
  const end = followPacedSound(80, () => measured, () => 75, value => updates.push(value));
  t.mock.timers.tick(200);
  measured = undefined;
  for (let i = 0; i < 4; ++i) t.mock.timers.tick(200);
  assert.deepEqual(updates, [58]);
  t.mock.timers.tick(200);
  measured = 43;
  t.mock.timers.tick(200);
  measured = Infinity;
  t.mock.timers.tick(200);
  end();
  measured = 66;
  t.mock.timers.tick(1000);
  assert.deepEqual(updates, [58, 75, 43]);
});

test('a shared outage cannot force a warm decoder swap on the empty original', () => {
  const rate = new ScreenInputRate();
  assert.equal(rate.shouldRestore(2000, 1800, 1802, false), false);
  assert.equal(rate.shouldRestore(2000, 1800, 1985, false), true);
  assert.equal(rate.shouldRestore(2000, 1900, 1985, false), false);
  assert.equal(rate.shouldRestore(2300, 1800, 1802, false), true);
  assert.equal(rate.shouldRestore(2110, 1800, 2100, true), false);
  assert.equal(rate.shouldRestore(2140, 1800, 2100, true), true);
});

test('a hardware pacing path yields only to a consistently faster live primary decoder', () => {
  const rate = new ScreenInputRate();
  assert.equal(rate.preferPrimary(60, 30, 500, true), false);
  assert.equal(rate.preferPrimary(60, 59, 500, true), false);
  assert.equal(rate.preferPrimary(60, 10, 500, true), false);
  assert.equal(rate.preferPrimary(60, 8, 500, false), false);
  assert.equal(rate.preferPrimary(20, 10, 500, true), false);
  assert.equal(rate.preferPrimary(60, 40, 500, true), false);
  assert.equal(rate.preferPrimary(60, 45, 500, true), true);
  assert.equal(rate.preferPrimary(60, 45, 500, true), false);
});

test('regular pacing needs matching input windows and surplus display ticks', () => {
  const rate = new ScreenInputRate();
  assert.equal(rate.regular(15, 500, 89), undefined, 'first incomplete 120 FPS window');
  assert.equal(rate.regular(30, 500, 89), undefined);
  assert.equal(rate.regular(31, 510, 88), 60);
  assert.equal(rate.regular(26, 500, 40, 60), 60, 'brief delivery jitter');
  assert.equal(rate.regular(29, 500, 31, 60), undefined, 'display cannot keep up');
  assert.equal(rate.regular(60, 500, 88), undefined);
  assert.equal(rate.regular(16, 512, 31), undefined);
  assert.equal(rate.regular(15, 502, 31), 30);
  assert.equal(rate.regular(15, 500, 0, 30), undefined);
  assert.equal(rate.regular(20, 500, 70), undefined);
  assert.equal(rate.regular(15, 500, 32), undefined);
  assert.equal(rate.regular(15, 500, 32), 30);
});

test('regular pacing presents each decoded picture once across independent source and display clocks', () => {
  for (const fps of [30, 60] as const) for (const display of [90, 120, 144, 174, 240]) {
    const queue = new ScreenRefreshQueue<Frame>(fps);
    const source: Frame[] = [];
    const intervals: number[] = [];
    const tick = 1000 / display, step = 1000 / fps;
    let previous = 0, seen = 0, goal = 44;
    for (let i = 0; i <= display * 12; ++i) {
      const now = tick * i + .42 * Math.sin(i * .65);
      while (source.length * step + (source.length % 11 === 7 ? 8 : 0) <= now) {
        const frame = new Frame(source.length);
        source.push(frame);
        assert.equal(queue.push(frame, now), true);
      }
      if (i % 31 === 0) goal = queue.followAudio(goal, 12 * Math.sin(now / 1800));
      const frame = queue.take(now, goal, tick);
      if (!frame) continue;
      if (seen) intervals.push(now - previous);
      assert.equal(frame.id, seen++);
      frame.close();
      assert.equal(queue.take(now, goal, tick), undefined);
      previous = now;
    }
    assert.ok(seen >= fps * 12 - 4);
    assert.ok(Math.max(...intervals) <= step + tick * 1.6);
    queue.reset();
    assert.ok(source.every(f => f.closed === 1));
  }
});

test('a burst hands back to the live element without leaking queued pictures', () => {
  const queue = new ScreenRefreshQueue<Frame>(60);
  const frames = Array.from({ length: 7 }, (_, n) => new Frame(n));
  for (let n = 0; n < frames.length; n++) assert.equal(queue.push(frames[n], n), n < 6);
  assert.ok(frames.every(f => f.closed === 1));
  assert.equal(queue.take(30, 30, 6), undefined);
  assert.equal(queue.followAudio(35, NaN), 35);
  assert.equal(queue.followAudio(35, 180), 35);
  assert.equal(queue.followAudio(35, 32), 39);
  assert.equal(queue.followAudio(15, -17), 14);
  const first = new Frame(7);
  const fresh = new Frame(8);
  queue.push(first, 36);
  queue.push(fresh, 290);
  assert.equal(first.closed, 1);
  assert.equal(queue.take(290, 30, 6), fresh);
  fresh.close();
  queue.reset();
  assert.equal(fresh.closed, 1);
});

test('the paced native reserve counts once and a slow sink retains its full prefill', () => {
  for (const [goal, budget, fast] of [[78, 20, true], [100, 20, false], [78, 0, false]] as const) {
    const cadence = new ScreenFrameCadence<Frame>(goal, budget);
    const first = new Frame(1);
    cadence.push(first, 0);
    const shown = cadence.take(42);
    if (fast) assert.equal(shown, first);
    else {
      assert.equal(shown, undefined);
      assert.equal(cadence.take(58.4), first);
    }
    first.close();
  }
});

test('a shrinking output clock can prewarm a correction while the original still has a burst reserve', () => {
  const run = (goals: number[], held = 32) => {
    const delay = new ScreenDelayRecovery();
    return goals.map((goal, i) => {
      delay.observeQueue(held, i * 200);
      return delay.needsCorrection(69, goal, i * 200);
    });
  };
  assert.deepEqual(run([61, 60, 59, 58]), [false, false, false, true]);
  assert.deepEqual(run([61, 60, 60, 60]), [false, false, false, false]);
  assert.deepEqual(run([61, 60, 59, 58], 5), [false, false, false, false]);
  assert.deepEqual(run([61, 60, 59, 58], 55), [false, false, false, false]);
});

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

test('a quiet interval does not exhaust the reserve for sparse 29 ms bursts, with or without sound', () => {
  const period = 1000 / 120;
  for (const paired of [false, true]) {
    const cadence = new ScreenFrameCadence<Frame>(paired ? 78 : undefined);
    const input = Array.from({ length: 2500 }, (_, i) => new Frame(i));
    const intervals: number[] = [];
    let last = 0, next = 0, played = 0;
    for (let tick = 0; tick < 5040; ++tick) {
      const now = tick * period / 2;
      while (next < input.length) {
        const delayed = next > 0 && next % 530 === 0;
        if (next * period + (delayed ? 29 : 0) > now) break;
        cadence.push(input[next++], now);
      }
      if (paired && tick % 48 === 0 && played > 0) {
        // The speaker has a short path. It cannot authorize skipping or
        // exhausting the last few frames of network protection.
        cadence.followAudio(10 - (last - (played - 1) * period), now);
      }
      const frame = cadence.take(now);
      if (!frame) continue;
      assert.equal(frame.id, played++);
      if (played >= 455) intervals.push(now - last);
      last = now;
      frame.close();
    }
    assert.equal(played, input.length);
    assert.ok(Math.max(...intervals) <= period + .01, 'each sparse burst fits the protected reserve');
    assert.ok(input.every(f => f.closed === 1));
    cadence.reset();
  }
});

test('a drained cadence shows the first recovered picture without pre-filling twice; suspension starts a new timeline', () => {
  const cadence = new ScreenFrameCadence<Frame>(78);
  const initial = new Frame(1);
  cadence.push(initial, 0);
  assert.equal(cadence.take(50), undefined);
  assert.equal(cadence.take(58.34), initial);
  const next = new Frame(2);
  cadence.push(next, 200);
  assert.equal(cadence.take(200), next);
  assert.equal(cadence.take(201), undefined);
  const afterPause = new Frame(3);
  cadence.push(afterPause, 900);
  assert.equal(cadence.take(900), undefined);
  assert.equal(cadence.take(958.34), afterPause);
  for (const frame of [initial, next, afterPause]) frame.close();
  cadence.reset();
  assert.deepEqual([initial.closed, next.closed, afterPause.closed], [1, 1, 1]);
});

test('software recovery waits for sustained local delay before asking for a key frame', () => {
  const guard = new ScreenDelayRecovery();
  const check = (at: number, age?: number, goal = 50) => guard.needsSoftwareCorrection(age, goal, at);
  for (let i = 0; i < 20; i++) assert.equal(check(i * 100, 99, 30), false);
  assert.equal(check(2000, 180), false);
  assert.equal(check(2200, 180), false);
  assert.equal(check(2300, undefined), false);
  assert.equal(check(2400, 160), false);
  assert.equal(check(3400, 160), false);
  assert.equal(check(3500, 160, 135), false);
  assert.equal(check(3600, 160), false);
  assert.equal(check(3700, 160), false);
  assert.equal(check(3800, 160), true);
  guard.retired(3900, 'failed');
  for (let i = 0; i < 30; i++) assert.equal(check(4000 + i * 200, 220), false);
  assert.equal(check(12500, 140), false);
  assert.equal(check(12600, 140), false);
  assert.equal(check(12700, 140), true);
});

test('a fresh presentation backlog is not decoder delay and cannot hide an actual decoder stall', () => {
  const guard = new ScreenDelayRecovery();
  guard.observeQueue(54, 100);
  assert.equal(guard.needsCorrection(94, 50, 104), false);
  assert.equal(guard.needsCorrection(94, 50, 305), false);
  assert.equal(guard.needsCorrection(94, 50, 600), false);
  assert.equal(guard.needsCorrection(94, 50, 820), true, 'expire a stale queue sample');
  const late = new ScreenDelayRecovery();
  late.observeQueue(26, 100);
  assert.equal(late.needsCorrection(140, 50, 105), true, 'severe native backlog still recovers');
  const regular = new ScreenDelayRecovery();
  regular.observeQueue(60, 100);
  assert.equal(regular.needsCorrection(140, 50, 105, true), true, 'ordinary playback has no local layer');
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

test('a paced clock groups fresh frames together and waits between groups', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let callback: VideoFrameRequestCallback | undefined;
  const ages: number[] = [];
  const stop = observeScreenVideoAge({
    requestVideoFrameCallback(next: VideoFrameRequestCallback) { callback = next; return 1; },
    cancelVideoFrameCallback() {},
  } as HTMLVideoElement, age => ages.push(age), 'paced')!;
  t.after(stop);
  let at = 200;
  for (const age of [50, 60, 48, 54, 53]) {
    const deliver = callback!;
    callback = undefined;
    deliver(at, { expectedDisplayTime: at, receiveTime: at - age } as VideoFrameCallbackMetadata);
    at += 8.33;
  }
  assert.deepEqual(ages, [53]);
  assert.equal(callback, undefined);
  t.mock.timers.tick(160);
  assert.equal(typeof callback, 'function');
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

test('an Opus restart sorts the first 10 ms pair within existing preroll and starts a 20 ms stream immediately', () => {
  const base = 0x1_0000_0000 - 480;
  for (const ids of [[1, 1, 0, 2], [0, 1, 2], [0, 2, 1], [0, 0, 1, 2]]) {
    const received: number[] = [];
    const clock = new ScreenRtpTiming(48);
    const order = new ScreenRtpReorder<{timestamp: number; id: number}>(true, frame => ({ ...frame }), frame => {
      assert.equal(clock.observe(frame.timestamp, 50 + frame.id * 10)?.timestampUs, frame.id * 10_000);
      received.push(frame.id);
    }, () => opusPacketSamples(244) === 480);
    for (const id of ids) {
      const frame = { timestamp: (base + 480 * id) >>> 0, id };
      order.push(frame);
      frame.id = -1;
    }
    assert.deepEqual(received, [0, 1, 2]);
    order.close();
  }
  const long: number[] = [];
  const opus = new ScreenRtpReorder<{timestamp: number}>(true, f => f, f => long.push(f.timestamp),
    () => opusPacketSamples(252) === 480);
  opus.push({ timestamp: 48 });
  assert.deepEqual(long, [48]);
  opus.close();
  const closed = new ScreenRtpReorder<{timestamp: number}>(true, f => f, () => assert.fail(), () => true);
  closed.push({ timestamp: 100 });
  closed.close();
  closed.push({ timestamp: 580 });
});

test('the native pre-roll clock admits the complete first burst without delaying an ordered packet', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const part of [[1, 2, 3, 4], [3, 1, 2, 4], [4, 3, 2, 1], [4, 2, 1, 3]]) {
    const base = 0x1_0000_0000 - 480;
    const delivered: number[] = [];
    const pair = new ScreenRtpReorder<{timestamp: number; id: number}>(true, f => ({ ...f }),
      f => delivered.push(f.id), () => true);
    pair.resumeAfter(base);
    for (const id of [-1, 0, ...part, 5, 6]) {
      pair.push({ timestamp: (base + id * 480) >>> 0, id });
      if (id === 1 && part[0] === 1) assert.deepEqual(delivered, [1]);
    }
    assert.deepEqual(delivered, [1, 2, 3, 4, 5, 6]);
    pair.close();
  }
});

test('an old 160 ms pre-roll released after the current audio packet cannot rewind the new clock', () => {
  const base = 0x1_0000_0000 - 480;
  for (const prior of [false, true]) {
    const output: number[] = [];
    const clock = new ScreenRtpTiming(48);
    const order = new ScreenRtpReorder<{timestamp: number; id: number}>(true, f => ({ ...f }), f => {
      assert.equal(clock.observe(f.timestamp, f.id * 10)?.timestampUs, f.id * 10_000);
      output.push(f.id);
    }, () => true);
    if (prior) order.resumeAfter(base - 480);
    for (const id of [0, ...Array.from({length: 16}, (_, i) => i - 16), 1, 2, 3])
      order.push({ timestamp: (base + id * 480) >>> 0, id });
    assert.deepEqual(output, [0, 1, 2, 3]);
    order.close();
  }
});

test('a burst of 10 ms Opus packets at a video boundary restores every original without waiting on the next batch', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = 0x1_0000_0000 - 3 * 480;
  function* permutations(ids: number[]): Generator<number[]> {
    if (!ids.length) { yield []; return; }
    for (const first of ids)
      for (const tail of permutations(ids.filter(i => i !== first))) yield [first, ...tail];
  }
  const cases = [...permutations([2, 3, 4, 5]), [9, 7, 8, 6, 5, 4, 3, 2]];
  for (const part of cases) {
    const output: number[] = [];
    const order = new ScreenRtpReorder<{timestamp: number; id: number}>(true, f => ({ ...f }), f => {
      output.push(f.id);
    }, () => true);
    for (const id of [0, 1, ...part]) {
      const frame = { id, timestamp: (base + 480 * id) >>> 0 };
      order.push(frame);
      frame.id = -1;
    }
    const expected = Array.from({ length: 2 + part.length }, (_, i) => i);
    assert.deepEqual(output, expected, part.join(','));
    t.mock.timers.tick(20);
    assert.deepEqual(output, expected);
    order.close();
  }
  const received: number[] = [];
  const order = new ScreenRtpReorder<{timestamp: number}>(true, f => f, f => received.push(f.timestamp));
  for (const id of [0, 1, 5, 4, 3]) order.push({ timestamp: id * 480 });
  t.mock.timers.tick(3);
  assert.deepEqual(received, [0, 480]);
  t.mock.timers.tick(1);
  assert.deepEqual(received, [0, 480, 1440, 1920, 2400], 'a lost packet cannot extend the first deadline');
  order.close();

  // The two interior packets in a 30 ms step arrived 6.4 ms behind
  // their successor. Neither slot should be concealed or replayed.
  const repaired: number[] = [];
  const pair = new ScreenRtpReorder<{timestamp: number}>(true, f => f, f => repaired.push(f.timestamp));
  for (const id of [0, 1, 4]) pair.push({ timestamp: id * 480 });
  t.mock.timers.tick(7);
  assert.deepEqual(repaired, [0, 480]);
  pair.push({ timestamp: 960 });
  pair.push({ timestamp: 1440 });
  assert.deepEqual(repaired, [0, 480, 960, 1440, 1920]);
  pair.close();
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

test('codec probe and worker start during negotiation and a late incompatible reply cannot intercept RTP', async t => {
  let created = 0;
  let stopped = 0;
  let probed = 0;
  class Worker {
    onmessage?: (event: { data: string }) => void;
    constructor() { ++created; queueMicrotask(() => this.onmessage?.({ data: 'ready' })); }
    terminate() { ++stopped; }
  }
  class Decoder {
    static async isConfigSupported() { ++probed; return { supported: true }; }
  }
  for (const [name, value] of Object.entries({
    Worker, RTCRtpScriptTransform: class {}, MediaStreamTrackGenerator: class {}, VideoDecoder: Decoder,
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  let reply!: (params: unknown) => void;
  const pending = prepareScreenReceiver('video', new Promise(resolve => { reply = resolve; }));
  assert.equal(created, 1);
  assert.equal(probed, 1);
  assert.equal(stopped, 0);
  reply({ codecs: [{ mimeType: 'video/VP8' }] });
  assert.equal(await pending, undefined);
  assert.equal(stopped, 1);
  assert.equal(await prepareScreenReceiver('video', Promise.resolve(undefined)), undefined);
  assert.equal(stopped, 2);
  const active = await prepareScreenReceiver('video', Promise.resolve({ codecs: [{ mimeType: 'video/AV1' }] }));
  assert.ok(active);
  assert.equal(stopped, 2);
  active.dispose();
  assert.equal(stopped, 3);
});

test('software AV1 stays on the original track until a paired screen requests timed repair', async t => {
  const probes: unknown[] = [];
  const messages: Array<{ softwareVideo?: boolean; paced?: MessagePort } | string> = [];
  let supported = true;
  const api = {
    Worker: class {
      onmessage?: (event: { data: string }) => void;
      constructor() { queueMicrotask(() => this.onmessage?.({ data: 'ready' })); }
      terminate() {}
      postMessage(message: string) { messages.push(message); }
    },
    RTCRtpScriptTransform: class {},
    VideoDecoder: class {
      static async isConfigSupported(config: VideoDecoderConfig) {
        probes.push(config.hardwareAcceleration);
        return { supported: supported && config.hardwareAcceleration === 'prefer-software' };
      }
    },
    MediaStreamTrackGenerator: class {},
  };
  for (const [name, value] of Object.entries(api)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }

  const params = { codecs: [{ mimeType: 'video/AV1' }] };
  const track = Object.assign(new EventTarget(), { readyState: 'live' }) as MediaStreamTrack;
  const receiver = await prepareScreenReceiver('video', params);
  assert.ok(receiver);
  t.after(receiver.dispose);
  assert.deepEqual(probes, ['prefer-hardware', 'prefer-software']);
  receiver.bind({ track } as RTCRtpReceiver);
  receiver.register(track);
  const channel = new MessageChannel();
  t.after(() => { channel.port1.close(); channel.port2.close(); });
  assert.equal(startInteractivePlayback(track, () => {}, () => {}), undefined);
  assert.equal(startScreenResync(track, channel.port1, () => {}), undefined);
  assert.equal(messages.length, 0);
  const stop = startScreenResync(track, channel.port1, () => {}, true);
  assert.ok(stop);
  const start = messages[0];
  assert.ok(typeof start === 'object' && start.softwareVideo && start.paced === channel.port1);
  stop();
  assert.equal(messages.at(-1), 'stop');
  receiver.dispose();
  assert.equal(startScreenResync(track, channel.port1, () => {}, true), undefined);
  supported = false;
  assert.equal(await prepareScreenReceiver('video', params), undefined);
  assert.equal(track.readyState, 'live');
});

test('a failed screen worker rebinds forwarding without retiring the WebRTC track', async t => {
  let now = performance.now();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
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
  let repairs = 0;
  const guard = guardScreenVideo({ track: input, async getStats() {
    return new Map([['v', { kind: 'video', type: 'inbound-rtp', ssrc: 42, timestamp: now,
      framesDecoded: 120, framesReceived: 120, packetsReceived: Math.round(now),
      packetsLost: 0, pliCount: 0, nackCount: 0 }]]);
  } } as never, () => true, () => { ++repairs; });
  t.after(guard);
  for (let tick = 0; tick < 11; ++tick) {
    now += 1_000;
    // startScreenResync used generation 1, stop invalidated it, interactive
    // playback owns generation 3. A late message must not refresh that lease.
    workers[0].onmessage?.({ data: { type: 'progress', id: tick < 5 ? 3 : 1, at: performance.timeOrigin + now } });
    t.mock.timers.tick(1_000);
    await Promise.resolve();
    if (tick < 6) assert.equal(repairs, 0);
  }
  assert.equal(repairs, 1);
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

test('a verified RTP flow expedites only the first activation and cannot defeat decoder backoff', async t => {
  let signal!: () => void;
  class Worker {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      signal = () => this.onmessage?.({ data: 'flow' });
      queueMicrotask(() => this.onmessage?.({ data: 'ready' }));
    }
    postMessage() {}
    terminate() {}
  }
  for (const [name, value] of Object.entries({ Worker, RTCRtpScriptTransform: class {},
    MediaStreamTrackGenerator: class {}, VideoDecoder: class { static async isConfigSupported() { return { supported: true }; } } })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  const input = Object.assign(new EventTarget(), { readyState: 'live', muted: false });
  const track = input as MediaStreamTrack;
  const rx = (await prepareScreenReceiver('video', { codecs: [{ mimeType: 'video/AV1' }] }))!;
  t.after(rx.dispose);
  rx.bind({ track } as RTCRtpReceiver);
  rx.register(track);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let interrupt!: () => void;
  const stop = withScreenRecovery([track], 850, (_ready, fail) => { ++calls; interrupt = fail; return () => {}; });
  t.after(stop);
  input.dispatchEvent(new Event('unmute'));
  t.mock.timers.tick(201);
  assert.equal(calls, 0);
  signal();
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  interrupt();
  signal();
  t.mock.timers.tick(1499);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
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

test('standby copies follow the rendered stereo clock and never consume additional media', () => {
  const { processor, send, block, select } = soundFixture();
  const sent: Array<{ cover: Float32Array; at: number }> = [];
  processor.input.postMessage = (data: any) => { if (data?.cover) sent.push(structuredClone(data)); };
  send(.25); send(.5);
  select();
  block();
  assert.equal(sent.length, 0);
  processor.port.onmessage({ data: { webClock: 10_000 } });
  const rendered = Array.from({ length: 4 }, () => block());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].at, 10_000 + 128 / 48);
  const expected = [0, 1].flatMap(ch => rendered.flatMap(output => Array.from(output[ch])).slice(0, 480));
  assert.deepEqual(Array.from(sent[0].cover), expected);
  assert.equal(processor.available, 960 - 5 * 128);
  send(.75);
  for (let i = 0; i < 4; ++i) block();
  assert.equal(sent[1].at, sent[0].at + 10);
  processor.port.onmessage({ data: { webClock: 0 } });
  send(.5);
  for (let i = 0; i < 4; ++i) block();
  assert.equal(sent.length, 2);
});

test('standby positions identify the exact unplayed sample and cannot survive starvation', () => {
  const { processor, send, block, select } = soundFixture();
  const through: number[] = [];
  processor.input.postMessage = (data: any) => { if (data?.cover) through.push(data.through); };
  processor.port.onmessage({ data: { webClock: 10_000 } });
  processor.input.onmessage({ data: {
    stereo: new Float32Array(960).fill(.125), packet: 100, receivedAt: 9876,
  } });
  processor.input.onmessage({ data: { stereo: new Float32Array(960).fill(.5), packet: 101 } });
  select();
  for (let i = 0; i < 4; ++i) block();
  assert.deepEqual(through, [101 * 480]);
  for (let i = 0; i < 4; ++i) block();
  assert.equal(through.at(-1), 0);
  send(.25); send(.25);
  for (let i = 0; i < 4; ++i) block();
  assert.equal(through.at(-1), 0, 'no new decoder stamp');
});

test('an unavailable standby port cannot interrupt the live worklet', () => {
  const h = soundFixture();
  h.processor.input.postMessage = () => { throw new Error('closed'); };
  h.send(.5); h.send(.75);
  h.select();
  h.processor.port.onmessage({ data: { webClock: 10_000 } });
  for (let i = 0; i < 4; ++i) h.block();
  assert.equal(h.processor.cover, null);
  const [left, right] = h.block();
  assert.equal(left[0], .75);
  assert.equal(right[0], -.75);
  assert.equal(h.processor.available, 320);
  assert.deepEqual(h.messages, ['ready']);
});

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

test('a verified screen audio clock recovers a late packet train earlier but a slowing device stays native', () => {
  for (const slow of [false, true]) {
    const h = soundFixture();
    let rendered = 0;
    const transitions: [number, string][] = [];
    function record(packet: number) {
      while (transitions.length < h.messages.length) {
        const event = h.messages[transitions.length];
        transitions.push([packet, event]);
        if (event === 'ready') h.select();
      }
    }
    for (let n = 0; n < 320; ++n) {
      // The upstream queue grows by 40 ms and drains at once. A real
      // output slowdown at that boundary must still fail the fresh test.
      const wait = n >= 130 && n < 220 ? Math.min((n - 129) * 2, 40) : 0;
      const due = slow && n >= 224 ? 2232 + (n - 223) * 6.4 : n * 10 + wait;
      while (rendered < due * 48) {
        h.block();
        record(n);
        rendered += 128;
      }
      h.send(.5);
      record(n);
    }
    assert.deepEqual(transitions.slice(0, 2), [[2, 'ready'], [223, 'recovering']]);
    assert.deepEqual(transitions.slice(2), slow ? [] : [[248, 'ready']]);
    assert.equal(h.processor.failed, false);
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

test('only a verified warm audio interruption advances the next proof of flow', () => {
  function run(arm: boolean, fault: 'normal' | 'gap' | 'stall' | 'burst') {
    const flow = new ScreenRtpFlow();
    let stamp = 0xffffc400;
    const hits: number[] = [];
    for (let k = 0; k <= 550; k++) {
      const arrived = k * 10;
      const lost = k === 45 || (fault === 'gap' && k === 52);
      stamp = (stamp + (lost ? 1920 : 480)) >>> 0;
      const time = fault === 'stall' && k > 48 ? arrived + 80 :
        fault === 'burst' && k >= 49 && k <= 57 ? 570 : arrived;
      const seq = (65533 + k - 45) & 0xffff;
      if (flow.observe(time, stamp, seq, 244)) hits.push(k);
      if (arm && k === 45) flow.afterAudioGap(stamp, seq, 244);
    }
    return hits;
  }
  assert.deepEqual(run(true, 'normal'), [20, 55]);
  assert.deepEqual(run(false, 'normal'), [20, 545]);
  assert.deepEqual(run(true, 'gap'), [20]);
  assert.deepEqual(run(true, 'stall'), [20, 537]);
  assert.deepEqual(run(true, 'burst'), [20, 545]);
  const stream = new ScreenOpusContinuity();
  stream.observe(0, 244, 65533, 0);
  stream.observe(480, 244, 65534, 10);
  assert.equal(stream.matchesGap(1920, 244, 2), true);
  assert.equal(stream.matchesGap(1920, 244, 1), false);
  assert.equal(stream.matchesGap(1920, 244, undefined), false);
  assert.equal(stream.matchesGap(1920, 252, 2), false);
  assert.equal(stream.matchesGap(3360, 244, 5), false);
});

test('sequence, packet duration and the original RTP clock must still agree on warm recovery', () => {
  for (const fault of ['none', 'sequence', 'duration', 'timestamp', 'source', 'empty', 'long']) {
    const flow = new ScreenRtpFlow();
    for (let i = 0; i <= 35; ++i) flow.observe(i * 10, i * 480);
    const start = fault === 'long' ? 42 : 39;
    flow.observe(start * 10, start * 480);
    flow.afterAudioGap(start * 480 + Number(fault === 'source'), 65530, 244);
    const results: number[] = [];
    for (let n = 1; n <= 90; ++n) {
      const seq = (65530 + n) & 65535;
      const r = flow.observe((start + n) * 10,
        (start + n) * 480 + Number(fault === 'timestamp' && n === 3) * 20,
        fault === 'empty' && n === 5 ? undefined : seq + Number(fault === 'sequence' && n === 7),
        fault === 'duration' && n === 6 ? 252 : 244);
      if (r === 'audio-running') results.push(n);
    }
    assert.deepEqual(results, fault === 'none' ? [10] : [], fault);
  }
});

test('only an interrupted warm audio receiver can advance its own pending retry', async t => {
  const controls: Array<(message: string) => void> = [];
  class Probe {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      const push = (data: string) => this.onmessage?.({ data });
      controls.push(push);
      queueMicrotask(() => push('ready'));
    }
    terminate() {}
    postMessage() {}
  }
  for (const [name, value] of Object.entries({
    Worker: Probe, RTCRtpScriptTransform: class {}, MediaStreamTrackGenerator: class {},
    VideoDecoder: class {}, AudioDecoder: class {}, AudioWorkletNode: class {},
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  const source = Object.assign(new EventTarget(), { kind: 'audio', readyState: 'live', muted: false });
  const track = source as unknown as MediaStreamTrack;
  const rx = (await prepareScreenReceiver('audio', { codecs: [{ mimeType: 'audio/opus', clockRate: 48_000 }] }))!;
  t.after(rx.dispose);
  rx.bind({ track } as RTCRtpReceiver);
  rx.register(track);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0, starts = 0;
  let interrupt!: () => void;
  t.mock.method(performance, 'now', () => now);
  const wait = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
  const stop = withScreenRecovery([track], 450, (ready, failed) => {
    interrupt = failed;
    if (++starts < 3) ready();
    return () => {};
  });
  t.after(stop);
  const resume = () => controls[0]('audio-running');
  resume(); wait(449);
  assert.equal(starts, 0, 'no start without a valid initial media clock');
  wait(1); wait(2010);
  interrupt(); wait(110);
  controls[0]('flow'); wait(1);
  assert.equal(starts, 1, 'ordinary flow cannot replace a pending retry');
  resume(); resume(); wait(1);
  assert.equal(starts, 2, 'claim exactly one pending audio retry');
  wait(2000);
  interrupt(); source.muted = true;
  resume(); wait(120);
  assert.equal(starts, 2);
  source.muted = false;
  resume(); wait(1);
  assert.equal(starts, 3);
  interrupt();
  resume(); wait(300);
  assert.equal(starts, 3, 'a cold failure does not inherit earlier playback proof');
  stop();
  resume(); wait(10_000);
  assert.equal(starts, 3);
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

test('late network delivery cannot keep restarting the decoder or make an on-time picture look early', () => {
  const r = new ScreenDelayRecovery();
  for (let t = 0; t <= 4000; t += 200) {
    assert.equal(r.needsCorrection(112, 77, t, true, 36), false);
    assert.equal(r.needsCorrection(106, 77, t + 50, true, 88), false);
  }
  assert.equal(r.needsCorrection(148, 77, 4250, true, 119), false);
  assert.equal(r.needsCorrection(151, 77, 4500, true, 116), true);
  r.retired(4800, 'failed');
  assert.equal(r.needsCorrection(180, 77, 5050, true, 164), false);
  for (const t of [13_000, 13_300, 13_600])
    assert.equal(r.needsCorrection(31, 77, t, true, 25), t === 13_600);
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
  const confirmations: unknown[] = [];
  processor.input.postMessage = (stamp: unknown) => confirmations.push(stamp);
  select();
  send(.5);
  processor.receive({ stereo: new Float32Array(960), receivedAt: 12345, packet: 19 });
  for (let i = 0; i < 3; i++) block();
  assert.deepEqual(messages, ['ready']);
  block();
  const mark = messages[1] as unknown as { type: string; sampleTime: number; samples: number; receivedAt: number; packet: number };
  assert.equal(mark.packet, 19);
  assert.equal(mark.type, 'played');
  assert.equal(mark.receivedAt, 12345);
  assert.equal(mark.samples, 480);
  assert.equal(mark.sampleTime, 480 / 48000);
  assert.deepEqual(confirmations, [12345]);
  block();
  assert.equal(messages.length, 2);
  for (let n = 0; n < 5; ++n) send(.25);
  assert.deepEqual(confirmations, [12345, null]);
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

test('small 60 Hz timestamp errors do not consume a whole display refresh', () => {
  const q = new ScreenTimedFrames<Frame & { frame: { timestamp: number } }>(0);
  const push = (stamp: number, at: number) => {
    const f = Object.assign(new Frame(stamp), { frame: { timestamp: stamp * 1000 } });
    q.push(f, at);
    return f;
  };
  const first = push(0, 0);
  const second = push(18, 18);
  const third = push(33, 33);
  const interval = 1000 / 60;
  assert.equal(q.take(20, 55, interval), undefined, 'never advance the first picture');
  assert.equal(q.take(23, 55, interval), first);
  assert.equal(q.take(23 + interval, 55, interval), second);
  assert.equal(q.take(23 + interval * 2, 55, interval), third);
  const slow = push(66, 66);
  assert.equal(q.take(23 + interval * 3, 55, interval), undefined);
  assert.equal(q.take(23 + interval * 4, 55, interval), slow);
  q.reset();
  const rotated = push(0, 100);
  assert.equal(q.take(120, 55, interval), undefined, 'no cadence survives a clock change');
  q.reset();
  assert.equal(rotated.closed, 1);
});

test('timed repair smooths bunched 60 fps timestamps on a fast display within the existing audio budget', () => {
  const q = new ScreenTimedFrames<Frame & { frame: { timestamp: number } }>(0);
  const frames: Frame[] = [];
  const output: number[] = [];
  const delay: number[] = [];
  const period = 1_000 / 120;
  let i = 0;
  const at = (n: number) => n * (1_000 / 60) + (n % 2 ? 12 : 0);
  for (let tick = 0; tick < 4_100; tick += period) {
    while (i < 240 && at(i) <= tick) {
      const stamp = at(i++);
      const frame = Object.assign(new Frame(stamp), { frame: { timestamp: stamp * 1_000 } });
      frames.push(frame);
      q.push(frame, stamp);
    }
    const selected = q.take(tick, 55, period);
    if (selected) {
      output.push(tick);
      delay.push(tick - selected.frame.timestamp / 1_000);
      selected.close();
    }
  }
  assert.ok(output.length >= 229);
  assert.ok(output.slice(24).every((time, i) => time - output[i + 23] <= 25.1));
  assert.ok(delay.every(d => d >= 0 && d < 52));
  q.reset();
  assert.ok(frames.every(f => f.closed === 1));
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

test('a playing audio clock drains a single delayed train, while stale feedback, large debt and bad clocks stay strict', () => {
  const burst = new ScreenRtpTiming(48);
  const expired = new ScreenRtpTiming(48);
  const severe = new ScreenRtpTiming(48);
  const sustained = new ScreenRtpTiming(48);
  let arrival = 0;
  for (let i = 0; i < 45; ++i) {
    arrival = Math.max(arrival, i * 10 + (i > 0 && i <= 18 ? 50 : 0));
    assert.equal(burst.observe(i * 480, arrival, true)?.timestampUs, i * 10_000);
    if (i <= 12) assert.equal(!!expired.observe(i * 480, arrival, i < 12), i < 12);
    if (i <= 10) assert.equal(!!severe.observe(i * 480, i ? i * 10 + 100 : 0, true), i < 10);
    if (i <= 33) assert.equal(!!sustained.observe(i * 480, i ? i * 10 + 50 : 0, true), i < 33);
  }
  assert.equal(burst.observe(43 * 480, 450, true), null);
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

test('a coalesced video burst cannot retire a decoder when its fourth callback supplies the missing reference', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = 0xffffef00;
  for (const step of [750, 1500]) {
    for (const ids of [[2, 3, 4, 1], [4, 3, 2, 1], [3, 2, 4, 1]]) {
      const seen: number[] = [];
      const queue = new ScreenRtpReorder<{ timestamp: number; id: number }>(false, p => ({ ...p }),
        p => seen.push(p.id));
      const send = (id: number) => {
        const p = { id, timestamp: (base + id * step) >>> 0 };
        queue.push(p);
        p.id = -1; // The transform releases frame storage immediately after the call.
      };
      for (const id of [-3, -2, -1, 0, ...ids, 5]) send(id);
      assert.deepEqual(seen, [-3, -2, -1, 0, 1, 2, 3, 4, 5]);
      // A timer from the first batch must not flush a subsequent hole.
      send(7);
      t.mock.timers.tick(17);
      assert.equal(seen.at(-1), 5);
      t.mock.timers.tick(1);
      assert.equal(seen.at(-1), 7);
      for (const id of [9, 10, 11]) send(id);
      queue.close();
      t.mock.timers.tick(50);
      assert.equal(seen.at(-1), 7);
    }
  }
});

test('an actual idle video source advances immediately and a late head cannot extend an existing deadline', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const seen: number[] = [];
  const queue = new ScreenRtpReorder<{ timestamp: number }>(false, p => ({ ...p }),
    p => seen.push(p.timestamp));
  const frame = (id: number) => queue.push({ timestamp: id * 1_500 });
  for (const id of [0, 1, 2, 3, 7]) {
    now = id * 1_000 / 60;
    frame(id);
    assert.equal(seen.at(-1), id * 1_500);
  }
  frame(9);
  t.mock.timers.tick(17);
  frame(10);
  assert.equal(seen.length, 5);
  t.mock.timers.tick(1);
  assert.deepEqual(seen.slice(-2), [13_500, 15_000]);
  queue.close();
});

test('only media time gained by a verified Opus burst is available for reordering', () => {
  const clock = new ScreenOpusContinuity();
  assert.equal(clock.reorderHeadroom(960, 244, 0, 112, true), 0);
  clock.observe(0, 244, 65533, 100);
  clock.observe(480, 244, 65534, 110);
  // The normal loss deadlines remain 8 ms and 4 ms respectively.
  assert.equal(clock.reorderHeadroom(960, 244, 0, 130, false), 0);
  assert.equal(clock.reorderHeadroom(1920, 244, 2, 150, false), 0);
  assert.equal(clock.reorderHeadroom(960, 244, 0, 125, false), 0);
  assert.equal(clock.reorderHeadroom(960, 244, 0, 114, false), 16);
  assert.equal(clock.reorderHeadroom(1920, 244, 2, 150, true), 10);
  assert.equal(clock.reorderHeadroom(1440, 244, 1, 131, false), 9);
  assert.equal(clock.reorderHeadroom(960, 244, undefined, 114, true), 0);
  assert.equal(clock.reorderHeadroom(960, 252, 0, 114, true), 0);
  assert.equal(clock.reorderHeadroom(960, 244, 1, 114, true), 0);
  assert.equal(clock.reorderHeadroom(2400, 244, 3, 116, true), 0);
  assert.equal(clock.reorderHeadroom(960, 244, 0, NaN, true), 0);
  assert.equal(clock.reorderHeadroom(960, 244, 0, 109, true), 0);
});

test('a warm Opus batch does not repay the same native playout time twice', () => {
  for (const frames of [480, 960]) {
    const h = soundFixture();
    let played = 0;
    for (let n = 0; n < 182; ++n) {
      while (played < n * frames) { h.block(); played += 128; }
      h.send(.5, frames);
      if (n === 1) h.select();
    }
    while (h.processor.available >= 128) h.block();
    for (let n = 0; n < 4; ++n) h.block();
    assert.equal(h.processor.dryFrames, 512);
    const available = h.processor.available + 960;
    h.send(.75, frames);
    if (frames === 480) h.send(.75, 480);
    const [left, right] = h.block();
    assert.equal(left[127], .75);
    assert.equal(right[127], -.75);
    const elapsed = available - h.processor.available - 128;
    assert.ok(elapsed <= 512);
    assert.ok(Math.abs(elapsed - (available - (frames === 480 ? 640 : 960))) <= 1);
    assert.deepEqual(h.messages, ['ready']);
  }
});

test('a lasting change in network delay is not mistaken for an unfinished batch', () => {
  for (const step of [16, 18, 20]) {
    const h = soundFixture();
    let played = 0;
    for (let n = 0; n < 320; ++n) {
      const due = n * 480 + (n < 201 ? 0 : step * 48);
      while (played < due) { h.block(); played += 128; }
      h.send(.5);
      if (n === 1) h.select();
    }
    assert.equal(h.processor.failed, false);
    assert.deepEqual(h.messages, ['ready']);
  }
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

test('reassemble a collapsed-rate stream even while fresh loss and PLIs continue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const variant of ['loss', 'startup', 'static', 'transient', 'active', 'bad-stats', 'decoder']) {
    let repairs = 0;
    const row = { type: 'inbound-rtp', kind: 'video', ssrc: 56, codecId: 'av1', framesReceived: 30, framesDecoded: 30,
      packetsReceived: 1_002, packetsLost: 2, pliCount: 2, nackCount: 10, timestamp: 100 };
    if (variant === 'startup') row.framesReceived = row.framesDecoded = 0;
    let skipped = variant === 'bad-stats' ? 6 : 0;
    const receiver = { track: {}, async getStats() {
      if (skipped-- > 0) throw Error('transient sample error');
      return new Map([['v', { ...row }]]);
    } };
    const stop = guardScreenVideo(receiver as never, () => true, () => { repairs++; });
    for (let i = 0; i < 12; ++i) {
      row.timestamp += 1_000;
      if (variant !== 'static') {
        row.packetsReceived += 10;
        row.packetsLost += 10;
        row.nackCount += 26;
        if (i % 3 === 0) row.pliCount++;
        if (variant === 'active' || (variant === 'transient' && i > 1)) {
          row.framesDecoded += 2;
          row.framesReceived += 2;
        }
        if (variant === 'decoder') row.framesReceived += 7;
      }
      t.mock.timers.tick(3_000);
      await Promise.resolve();
      if (i === 3 && variant === 'loss') assert.equal(repairs, 1);
    }
    assert.equal(repairs, ['static', 'active', 'transient'].includes(variant) ? 0 : 1, variant);
    stop();
  }
});

test('an idle viewer requires live upstream evidence and rechecks traffic after the probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const mode of ['active', 'idle', 'late', 'no-row', 'rejected']) {
    let probes = 0, repairs = 0;
    const row = { type: 'inbound-rtp', kind: 'video', ssrc: 3, framesReceived: 20, framesDecoded: 20,
      packetsReceived: 50, packetsLost: 0, pliCount: 0, nackCount: 0 };
    const receiver = { track: {}, async getStats() {
      return mode === 'no-row' ? new Map() : new Map([['v', { ...row, timestamp: now }]]);
    } };
    const stop = guardScreenVideo(receiver as never, () => true, why => {
      assert.equal(why, 'silent');
      ++repairs;
    }, undefined, undefined, async () => {
      probes++;
      if (mode === 'late') { row.framesDecoded++; row.framesReceived++; row.packetsReceived++; }
      if (mode === 'rejected') throw Error('older server');
      return mode !== 'idle';
    });
    for (let i = 0; i < 9; i++) {
      now += 1000; t.mock.timers.tick(1_000);
      for (let j = 0; j < 5; j++) await Promise.resolve();
    }
    assert.equal(repairs, mode === 'active' || mode === 'no-row' ? 1 : 0, mode);
    assert.ok(probes > 0 && probes <= 2);
    stop();
  }
});

test('a changing video sync source vetoes repair with missing or rejected stats', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const mode of ['empty', 'rejected', 'lost', 'resumed', 'neither']) {
    let probes = 0, repairs = 0, timestamp = 442;
    const receiver = {
      track: {},
      async getStats() {
        if (mode === 'empty') return new Map();
        throw Error('stats temporarily unavailable');
      },
      getSynchronizationSources() {
        if (mode === 'neither') throw Error('receiver is unavailable');
        return [{ source: 42, rtpTimestamp: timestamp }];
      },
    };
    const stop = guardScreenVideo(receiver as never, () => true, reason => {
      assert.equal(reason, 'silent');
      repairs++;
    }, undefined, undefined, async () => {
      probes++;
      if (mode === 'resumed') timestamp++;
      return true;
    });
    for (let i = 0; i < 10; i++) {
      if (mode === 'empty' || mode === 'rejected' || (mode === 'resumed' && probes)) timestamp++;
      now += 1_000;
      t.mock.timers.tick(1_000);
      for (let j = 0; j < 5; j++) await Promise.resolve();
    }
    stop();
    assert.equal(repairs, mode === 'lost' ? 1 : 0, mode);
    assert.equal(probes, mode === 'lost' || mode === 'resumed' ? 1 : 0, mode);
  }
});

test('a live native screen avoids full stats on every tick and still catches a later outage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0, timestamp = 100, reads = 0, probes = 0, repairs = 0, sources = 0;
  t.mock.method(performance, 'now', () => now);
  const receiver = {
    track: {},
    async getStats() {
      reads++;
      const row = { type: 'inbound-rtp', kind: 'video', ssrc: 91, timestamp: now, framesReceived: timestamp,
        framesDecoded: timestamp, packetsReceived: 10 * timestamp, packetsLost: 0, nackCount: 0, pliCount: 0 };
      return new Map([['v', row]]);
    },
    getSynchronizationSources() { sources++; return [{ source: 91, rtpTimestamp: timestamp * 1500 }]; },
  };
  const stop = guardScreenVideo(receiver as never, () => true, reason => {
    assert.equal(reason, 'silent');
    ++repairs;
  }, () => assert.fail('unexpected keyframe'), undefined, async () => { ++probes; return true; }, true);
  const advance = async (ticks: number, active: boolean) => {
    for (let i = 0; i < ticks; i++) {
      if (active) timestamp += 3;
      now += 50;
      t.mock.timers.tick(50);
      for (let j = 0; j < 5; j++) await Promise.resolve();
    }
  };
  await advance(240, true);
  assert.ok(reads > 1 && reads <= 4, 'occasional decoder health checks: ' + reads);
  assert.ok(sources < 50, 'source checks: ' + sources);
  assert.equal(probes, 0);
  await advance(70, false);
  assert.equal(probes, 1);
  assert.equal(repairs, 1);
  stop();
  const final = [reads, sources];
  await advance(120, true);
  assert.deepEqual([reads, sources], final);
});

test('a locally ended track cannot display the frames still counted by a live receiver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const mode of ['packets', 'missing', 'stopped', 'idle', 'replaced']) {
    let count = 100, live = true, probes = 0, repairs = 0;
    const track = { readyState: 'live' };
    const receiver = {
      track,
      getSynchronizationSources: () => [{ source: 14, rtpTimestamp: count * 1500 }],
      async getStats() {
        if (track.readyState === 'ended' && mode === 'missing') throw Error('statistics unavailable');
        return new Map([['v', { type: 'inbound-rtp', kind: 'video', ssrc: 14, packetsReceived: 3 * count,
          framesReceived: count, framesDecoded: count, timestamp: now, packetsLost: 0, nackCount: 0, pliCount: 0 }]]);
      },
    };
    const stop = guardScreenVideo(receiver as never, () => live, reason => {
      assert.equal(reason, 'silent');
      repairs++;
    }, () => assert.fail('no keyframe request for an ended track'), undefined, async () => {
      ++probes;
      if (mode === 'replaced') live = false;
      return mode !== 'idle';
    }, true);
    for (let i = 0; i < 136; i++) {
      if (i === 60) {
        track.readyState = 'ended';
        if (mode === 'stopped') live = false;
      }
      if (i < 60 || !['idle', 'replaced'].includes(mode)) count += 3;
      now += 50;
      t.mock.timers.tick(50);
      for (let j = 0; j < 4; j++) await Promise.resolve();
    }
    stop();
    assert.equal(repairs, mode === 'packets' || mode === 'missing' ? 1 : 0, mode);
    if (mode === 'stopped') assert.equal(probes, 0);
    if (mode === 'replaced') assert.equal(probes, 1);
  }
});

test('sustained zero-loss keyframe-only decode starvation triggers decoder recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['starved', 'starved-minor-nack', 'retransmission', 'healthy', 'slight-drop', 'static', 'slow-15fps', 'loss']) {
    const reasons: string[] = [];
    const row = {
      type: 'inbound-rtp', kind: 'video', ssrc: 77, codecId: 'av1',
      framesReceived: 60, framesDecoded: 60, keyFramesDecoded: 1,
      packetsReceived: 1_200, packetsLost: 0, pliCount: 0, nackCount: 0, timestamp: 1_000,
    };
    const receiver = { track: {}, async getStats() { return new Map([['v', { ...row }]]); } };
    const stop = guardScreenVideo(receiver as never, () => true, reason => {
      reasons.push(reason ?? 'unknown');
    });
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      for (let j = 0; j < 4; j++) await Promise.resolve();
    };
    await tick(850);
    for (let i = 0; i < 6; i++) {
      row.timestamp += 1_000;
      if (mode === 'starved' || mode === 'starved-minor-nack') {
        row.packetsReceived += 400;
        row.framesReceived += 60;
        if (mode === 'starved-minor-nack') row.nackCount += [2, 1, 1, 0, 0, 0][i];
        if (i % 2 === 0) {
          row.framesDecoded += 1;
          row.keyFramesDecoded += 1;
          row.pliCount += 1;
        } else if (i === 1) {
          row.framesDecoded += 2;
          row.keyFramesDecoded += 1;
          row.pliCount += 1;
        }
      } else if (mode === 'retransmission') {
        row.packetsReceived += 400;
        row.framesReceived += 60;
        row.nackCount += 1;
        if (i % 2 === 0) {
          row.framesDecoded += 1;
          row.keyFramesDecoded += 1;
          row.pliCount += 1;
        }
      } else if (mode === 'healthy') {
        row.packetsReceived += 600;
        row.framesReceived += 60;
        row.framesDecoded += 60;
      } else if (mode === 'slight-drop') {
        row.packetsReceived += 600;
        row.framesReceived += 60;
        row.framesDecoded += 54;
      } else if (mode === 'slow-15fps') {
        row.packetsReceived += 150;
        row.framesReceived += 15;
        row.framesDecoded += 15;
      } else if (mode === 'loss') {
        row.packetsReceived += 400;
        row.packetsLost += 25;
        row.framesReceived += 60;
        if (i % 2 === 0) {
          row.framesDecoded += 1;
          row.keyFramesDecoded += 1;
          row.pliCount += 1;
        }
      }
      await tick(1_000);
      if (mode === 'starved' && i === 2) {
        assert.deepEqual(reasons, ['decoder'], 'should recover around 3s instead of stalling for 10-26s');
      }
      if (mode === 'starved-minor-nack' && i === 3) {
        assert.deepEqual(reasons, ['decoder'], 'should recover once a clean zero-NACK window arrives');
      }
    }
    assert.deepEqual(reasons, mode === 'starved' || mode === 'starved-minor-nack' ? ['decoder'] : [], mode);
    stop();
  }
});
