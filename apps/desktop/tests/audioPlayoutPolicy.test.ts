import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioPlayoutConsumer,
  AudioPlayoutPolicy,
  resolveAudioPlayoutMode,
} from '../src/features/media/transport/audioPlayoutPolicy';

type Stats = {
  timestamp: number;
  packetsLost: number;
  packetsReceived: number;
  jitter: number;
  concealedSamples: number;
  concealmentEvents: number;
  totalSamplesReceived: number;
};

test('faster screen audio needs a live pair, clear audio and no burst of video repairs', async t => {
  const f = policyFixture({ synchronized: true });
  t.after(() => f.policy.dispose());
  const allowed = () => f.policy.screenOutputAvailable('peer-1-screen', 'audio-1');
  const video = f.videoConsumer!;
  const stats = { type: 'inbound-rtp', kind: 'video', packetsReceived: 3500,
    packetsLost: 0, nackCount: 5, jitter: .003 };
  f.setStats({ packetsReceived: 320 });
  assert.equal(await allowed(), false);
  video.getStats = async () => new Map([['video', stats]]);
  assert.equal(await allowed(), true);
  assert.equal(await f.policy.screenOutputAvailable('peer-1-screen', 'old'), false);
  stats.nackCount = 42;
  assert.equal(await allowed(), false);
  stats.nackCount = 0;
  stats.jitter = .028;
  assert.equal(await allowed(), false);
  stats.jitter = .008;
  f.setStats({ packetsLost: 3 });
  assert.equal(await allowed(), false);
  f.setStats({ packetsLost: 0, concealedSamples: 1_800 });
  assert.equal(await allowed(), false);
  f.setStats({ concealedSamples: 0 });
  video.getStats = async () => { throw new Error('closed'); };
  assert.equal(await allowed(), false);
  video.getStats = async () => { video.closed = true; return new Map([['video', stats]]); };
  assert.equal(await allowed(), false);
});

test('only a smooth layer that can follow the faster clock may move coupled playback forward', async t => {
  const f = policyFixture({ synchronized: true });
  t.after(() => f.policy.dispose());
  const group = 'peer-1-screen';
  const allowed = () => f.policy.screenOutputAvailable(group, 'audio-1');
  const follow = () => f.policy.canFollowScreenOutput(group, 'audio-1');
  f.videoConsumer!.getStats = async () => new Map([['picture', { type: 'inbound-rtp', kind: 'video',
    packetsReceived: 1200, packetsLost: 0, jitter: .001, nackCount: 0 }]]);
  f.setStats({ packetsReceived: 310 });
  assert.equal(await allowed(), true);
  f.setScreenPlayback(true);
  assert.equal(follow(), false, 'a native 30/60 FPS viewer cannot move its decoder clock');
  assert.equal(await allowed(), false);
  f.policy.setFramePacing(group, 'video-1', true);
  assert.equal(await allowed(), true);
  const probing = allowed();
  f.policy.setFramePacing(group, 'video-1', false);
  assert.equal(await probing, false, 'picture in picture during the stats request');
  f.setScreenPlayback(true, true);
  assert.equal(follow(), true);
  f.setScreenPlayback(true);
  assert.equal(follow(), false);
  f.policy.setRemoteControlGroup(group);
  assert.equal(follow(), true);
  f.policy.setRemoteControlGroup(null);
  assert.equal(follow(), false);
  f.setScreenPlayback(false);
  assert.equal(follow(), true);
  f.stop();
  assert.equal(follow(), false);
});

test('a stalled initial preroll needs two current clean windows before it stops vetoing the faster device', async t => {
  const f = policyFixture({ synchronized: true });
  t.after(() => f.policy.dispose());
  const allowed = () => f.policy.screenOutputAvailable('peer-1-screen', 'audio-1');
  f.videoConsumer!.getStats = async () => new Map([['picture', { type: 'inbound-rtp', kind: 'video',
    packetsReceived: 900, packetsLost: 0, jitter: .001, nackCount: 0 }]]);
  for (let i = 1; i <= 3; ++i) {
    f.setStats({ timestamp: i * 1000, packetsReceived: i * 100,
      totalSamplesReceived: i * 48000, concealedSamples: 6732, concealmentEvents: 1 });
    await f.policy.sampleNow();
    assert.equal(await allowed(), i === 3);
  }
  f.setStats({ timestamp: 3200, packetsReceived: 320, totalSamplesReceived: 153600 });
  assert.equal(await allowed(), true);
  f.setStats({ timestamp: 4700 });
  assert.equal(await allowed(), false, 'stale evidence');
  f.setStats({ timestamp: 3300, concealedSamples: 6852 });
  assert.equal(await allowed(), false, 'newly concealed sound');
  f.setStats({ concealedSamples: 6732, packetsLost: 1 });
  assert.equal(await allowed(), false, 'genuine transport loss');
});

test('a startup loss can qualify on new packets, never on stale counters or ongoing concealment', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = policyFixture({ synchronized: true });
  t.after(() => f.policy.dispose());
  const group = 'peer-1-screen';
  f.policy.setRemoteControlGroup(group);
  const video = { type: 'inbound-rtp', kind: 'video', packetsReceived: 1000, packetsLost: 5, jitter: .002, nackCount: 9 };
  f.videoConsumer!.getStats = async () => new Map([['picture', video]]);
  f.setStats({ packetsReceived: 310, timestamp: 3100, packetsLost: 2, totalSamplesReceived: 148800 });
  async function check(update: () => void) {
    const result = f.policy.screenOutputAvailable(group, 'audio-1', true);
    await new Promise(resolve => setImmediate(resolve));
    update();
    t.mock.timers.tick(1250);
    return result;
  }
  assert.equal(await check(() => {}), false);
  assert.equal(await check(() => {
    video.packetsReceived += 400;
    f.setStats({ packetsReceived: 435, timestamp: 4350, totalSamplesReceived: 208800, concealedSamples: 480 });
  }), false);
  assert.equal(await check(() => {
    video.packetsReceived += 400;
    f.setStats({ packetsReceived: 560, timestamp: 5600, totalSamplesReceived: 268800 });
  }), true);
  assert.equal(await check(() => { f.stop(); }), false);
});

test('a protected screen needs two loss-free windows to rejoin without lowering the network floor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = policyFixture({ synchronized: true });
  t.after(() => f.policy.dispose());
  const stats = { type: 'inbound-rtp', kind: 'video', packetsReceived: 3100, packetsLost: 3,
    jitter: .004, nackCount: 14 };
  f.videoConsumer!.getStats = async () => new Map([['video', stats]]);
  await f.baseline();
  await f.tick({ packetsReceived: 148, packetsLost: 2, totalSamplesReceived: 96_000 }, 2_500);
  assert.equal(f.receiver.jitterBufferTarget, 80);
  let available: boolean | undefined;
  const probe = f.policy.screenOutputAvailable('peer-1-screen', 'audio-1', true).then(v => { available = v; });
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 1; i <= 2; ++i) {
    assert.equal(available, undefined);
    stats.packetsReceived += 500;
    f.setStats({ timestamp: 3500 + i * 1250, packetsReceived: 148 + i * 125, totalSamplesReceived: 96000 + i * 60000 });
    t.mock.timers.tick(1250);
    await new Promise(resolve => setImmediate(resolve));
  }
  await probe;
  assert.equal(available, true);
  assert.equal(f.receiver.jitterBufferTarget, 80);
  assert.equal(f.videoConsumer!.rtpReceiver!.jitterBufferTarget, 80);
});

const cleanStats = (overrides: Partial<Stats> = {}): Stats => ({
  timestamp: 1_000,
  packetsLost: 0,
  packetsReceived: 50,
  jitter: 0.005,
  concealedSamples: 0,
  concealmentEvents: 0,
  totalSamplesReceived: 48_000,
  ...overrides,
});

function policyFixture(options: { synchronized?: boolean; videoReceiver?: Record<string, unknown> } = {}) {
  let now = 1_000;
  let playback = { smoothPlayback: false, remoteControlActive: false };
  let stats = cleanStats();
  let onGetStats: (() => Promise<Map<string, object>>) | null = null;
  const receiver: Record<string, unknown> = { jitterBufferTarget: null, playoutDelayHint: null };
  const listeners = new Map<string, Set<() => void>>();
  const observerCloseListeners = new Set<() => void>();
  const consumer: AudioPlayoutConsumer = {
    id: 'audio-1',
    kind: 'audio',
    closed: false,
    track: { readyState: 'live' },
    rtpReceiver: receiver,
    observer: {
      on(event, listener) { if (event === 'close') observerCloseListeners.add(listener); },
      off(event, listener) { if (event === 'close') observerCloseListeners.delete(listener); },
    },
    async getStats() {
      if (onGetStats) return onGetStats();
      return new Map([['audio', {
        type: 'inbound-rtp',
        kind: 'audio',
        ...stats,
      }]]);
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event, listener) { listeners.get(event)?.delete(listener); },
  };
  const policy = new AudioPlayoutPolicy('adaptive', {
    getScreenPlayback: () => playback,
    now: () => now,
    setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
    clearInterval: (() => {}) as typeof globalThis.clearInterval,
  });
  const stop = policy.watch(consumer, 'peer-1-screen', 'audio', options.synchronized ?? false);
  let videoConsumer: AudioPlayoutConsumer | undefined;
  if (options.synchronized) {
    videoConsumer = {
      id: 'video-1',
      kind: 'video',
      closed: false,
      track: { readyState: 'live' },
      rtpReceiver: (options.videoReceiver ?? { jitterBufferTarget: null }) as AudioPlayoutConsumer['rtpReceiver'],
      async getStats() { return new Map(); },
      on() {},
      off() {},
    };
    policy.watch(videoConsumer, 'peer-1-screen', 'video', true);
  }
  return {
    consumer,
    receiver,
    videoConsumer,
    listeners,
    observerCloseListeners,
    policy,
    setScreenPlayback(smoothPlayback: boolean, remoteControlActive = false) {
      playback = { smoothPlayback, remoteControlActive };
      policy.refreshScreenPlayback('peer-1-screen');
    },
    setStats(next: Partial<Stats>) { stats = { ...stats, ...next }; },
    setGetStats(callback: (() => Promise<Map<string, object>>) | null) { onGetStats = callback; },
    setNow(value: number) { now = value; },
    async tick(overrides: Partial<Stats> = {}, elapsedMs = 1_000) {
      now += elapsedMs;
      stats = {
        ...stats,
        ...overrides,
        timestamp: overrides.timestamp ?? stats.timestamp + elapsedMs,
      };
      await policy.sampleNow();
    },
    async baseline() { await policy.sampleNow(); },
    emitClose() {
      consumer.closed = true;
      for (const listener of [...observerCloseListeners]) listener();
    },
    stop,
  };
}

test('mode selection keeps browser-native opt-in and honors the explicit legacy A/B profile', () => {
  const storage = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });
  assert.equal(resolveAudioPlayoutMode(), 'adaptive');
  assert.equal(resolveAudioPlayoutMode('adaptive'), 'adaptive');
  assert.equal(resolveAudioPlayoutMode(undefined, storage({ 'cove:adaptive-audio-playout': '1' })), 'native');
  assert.equal(resolveAudioPlayoutMode(undefined, storage({ 'cove:legacy-audio-playout': '1' })), 'legacy');
  assert.equal(resolveAudioPlayoutMode('legacy', storage({ 'cove:adaptive-audio-playout': '1' })), 'legacy');
  assert.equal(resolveAudioPlayoutMode('legacy', { getItem() { throw new Error('denied'); } }), 'legacy');
});

test('managed mode prefers millisecond jitterBufferTarget and applies a conservative 40ms start', () => {
  const f = policyFixture();
  assert.equal(f.receiver.jitterBufferTarget, 40);
  assert.equal(f.receiver.playoutDelayHint, null);
  f.stop();
  assert.equal(f.receiver.jitterBufferTarget, null);
  f.policy.dispose();
});

test('playoutDelayHint fallback converts milliseconds to seconds', () => {
  const policy = new AudioPlayoutPolicy('adaptive', {
    setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
    clearInterval: (() => {}) as typeof globalThis.clearInterval,
  });
  const receiver = { playoutDelayHint: null };
  const consumer = {
    id: 'audio-fallback', kind: 'audio', track: { readyState: 'live' },
    rtpReceiver: receiver, async getStats() { return new Map(); }, on() {}, off() {},
  } as AudioPlayoutConsumer;
  const stop = policy.watch(consumer, 'mic-peer', 'audio');
  assert.equal(receiver.playoutDelayHint, 0.04);
  stop();
  assert.equal(receiver.playoutDelayHint, null);
  policy.dispose();
});

test('unsupported receivers retain browser defaults and do not start managed changes', async () => {
  const policy = new AudioPlayoutPolicy('adaptive', {
    setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
    clearInterval: (() => {}) as typeof globalThis.clearInterval,
  });
  const receiver = {};
  const consumer = {
    id: 'audio-unsupported', kind: 'audio', track: { readyState: 'live' }, rtpReceiver: receiver,
    async getStats() { return new Map(); }, on() {}, off() {},
  } as AudioPlayoutConsumer;
  const stop = policy.watch(consumer, 'mic-peer', 'audio');
  await policy.sampleNow();
  assert.deepEqual(receiver, {});
  stop();
  policy.dispose();
});

test('clean windows lower the target to 20ms only after the full stable window', async () => {
  const f = policyFixture();
  await f.baseline();
  for (let i = 0; i < 7; i++) await f.tick({
    packetsReceived: (i + 2) * 50,
    totalSamplesReceived: (i + 2) * 48_000,
  });
  assert.equal(f.receiver.jitterBufferTarget, 40);
  await f.tick({ packetsReceived: 450, totalSamplesReceived: 432_000 });
  assert.equal(f.receiver.jitterBufferTarget, 20);
  f.stop();
  f.policy.dispose();
});

test('jitter, interval loss, or concealment increases raise the target promptly', async t => {
  for (const degradation of ['jitter', 'loss', 'concealment'] as const) {
    await t.test(degradation, async () => {
      const f = policyFixture();
      await f.baseline();
      const update: Partial<Stats> = {
        packetsReceived: 98,
        totalSamplesReceived: 96_000,
        timestamp: 2_000,
      };
      if (degradation === 'jitter') update.jitter = 0.035;
      if (degradation === 'loss') update.packetsLost = 2;
      if (degradation === 'concealment') {
        update.concealedSamples = 600;
        update.concealmentEvents = 1;
      }
      await f.tick(update);
      assert.equal(f.receiver.jitterBufferTarget, 80);
      f.stop();
      f.policy.dispose();
    });
  }
});

test('severe impairment can raise the target to 120ms', async () => {
  const f = policyFixture();
  await f.baseline();
  await f.tick({
    timestamp: 2_000,
    packetsReceived: 95,
    packetsLost: 5,
    jitter: 0.09,
    concealedSamples: 3_000,
    concealmentEvents: 1,
    totalSamplesReceived: 96_000,
  });
  assert.equal(f.receiver.jitterBufferTarget, 120);
  f.stop();
  f.policy.dispose();
});

test('recovery requires clean windows and a long cooldown before stepping down', async () => {
  const f = policyFixture();
  await f.baseline();
  await f.tick({ packetsReceived: 98, packetsLost: 2, timestamp: 2_000 });
  assert.equal(f.receiver.jitterBufferTarget, 80);

  for (let i = 0; i < 7; i++) await f.tick({
    packetsReceived: 148 + i * 50,
    totalSamplesReceived: 144_000 + i * 48_000,
  });
  assert.equal(f.receiver.jitterBufferTarget, 80);
  for (let i = 0; i < 5; i++) await f.tick({
    packetsReceived: 498 + i * 50,
    totalSamplesReceived: 480_000 + i * 48_000,
  });
  assert.equal(f.receiver.jitterBufferTarget, 40);
  f.stop();
  f.policy.dispose();
});

test('missing counters, stale windows, resets, and stats errors never count as healthy', async () => {
  const f = policyFixture();
  await f.baseline();
  await f.tick({ packetsReceived: 98, packetsLost: 2, timestamp: 2_000 });
  assert.equal(f.receiver.jitterBufferTarget, 80);

  f.setGetStats(async () => new Map([['audio', {
    type: 'inbound-rtp', kind: 'audio', timestamp: 3_000,
    packetsLost: 0, packetsReceived: 150, jitter: 0.005,
    // Missing concealment counters invalidate the window instead of looking clean.
  }]]));
  await f.tick({ timestamp: 3_000 });
  assert.equal(f.receiver.jitterBufferTarget, 80);

  f.setGetStats(null);
  f.setStats(cleanStats({ timestamp: 4_000, packetsReceived: 150, packetsLost: 2 }));
  await f.tick({ timestamp: 4_000 }); // fresh baseline after missing stats
  await f.tick({ timestamp: 4_000 }); // stale timestamp
  assert.equal(f.receiver.jitterBufferTarget, 80);
  await f.tick({
    timestamp: 5_000,
    packetsReceived: 5,
    packetsLost: 0,
    totalSamplesReceived: 1_000,
  }); // counter reset: baseline only
  assert.equal(f.receiver.jitterBufferTarget, 80);

  f.setGetStats(async () => { throw new Error('stats unavailable'); });
  for (let i = 0; i < 12; i++) await f.tick({ timestamp: 6_000 + i * 1_000 });
  assert.equal(f.receiver.jitterBufferTarget, 80);
  f.stop();
  f.policy.dispose();
});

test('audio and video in a synchronized screen group receive the same target', async () => {
  const f = policyFixture({ synchronized: true });
  assert.equal(f.receiver.jitterBufferTarget, 0);
  assert.equal(f.videoConsumer?.rtpReceiver?.jitterBufferTarget, 0);
  await f.baseline();
  await f.tick({ packetsReceived: 98, packetsLost: 2, timestamp: 2_000 });
  assert.equal(f.receiver.jitterBufferTarget, 80);
  assert.equal(f.videoConsumer?.rtpReceiver?.jitterBufferTarget, 80);
  f.stop();
  assert.equal(f.videoConsumer?.rtpReceiver?.jitterBufferTarget, null);
  f.policy.dispose();
});

test('one local Opus concealment does not stall the video, repeated gaps still raise both floors', async () => {
  const f = policyFixture({ synchronized: true });
  const targets = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  await f.baseline();
  for (let i = 1; i <= 2; i++) {
    await f.tick({ packetsReceived: 50 + i * 100, totalSamplesReceived: (1 + i) * 48_000,
      concealedSamples: i * 480, concealmentEvents: i });
    assert.deepEqual(targets(), i === 1 ? [0, 0] : [20, 20]);
  }
  await f.tick({ packetsReceived: 350, totalSamplesReceived: 192_000, packetsLost: 16 }, 2_500);
  assert.deepEqual(targets(), [120, 120]);
  f.stop();
  f.policy.dispose();
});

test('a single lossless 55 ms stall does not pin the screen to 120 ms, but loss and repeated gaps still do', async () => {
  for (const [events, lost, target] of [[1, 0, 0], [2, 0, 120], [1, 1, 120]]) {
    const f = policyFixture({ synchronized: true });
    await f.baseline();
    await f.tick({ packetsReceived: 150, totalSamplesReceived: 96_000, packetsLost: lost,
      concealedSamples: 2640, concealmentEvents: events });
    assert.deepEqual([f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget], [target, target]);
    f.stop();
    f.policy.dispose();
  }
});

test('one missing packet raises the screen floor by a packet pair and real network loss still escalates', async () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  await f.baseline();
  await f.tick({ packetsReceived: 149, packetsLost: 1, totalSamplesReceived: 96_000,
    concealedSamples: 480, concealmentEvents: 1 });
  assert.deepEqual(read(), [20, 20]);
  await f.tick({ packetsReceived: 245, packetsLost: 5, totalSamplesReceived: 144_000,
    concealedSamples: 1_920, concealmentEvents: 3 }, 2500);
  assert.deepEqual(read(), [80, 80]);
  f.stop();
  f.policy.dispose();
});

test('screen video waits for paired audio before applying a target and returns to native when audio leaves', () => {
  const policy = new AudioPlayoutPolicy('adaptive', {
    setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
    clearInterval: (() => {}) as typeof globalThis.clearInterval,
  });
  const videoReceiver = { jitterBufferTarget: null };
  const videoConsumer: AudioPlayoutConsumer = {
    id: 'video-first', kind: 'video', track: { readyState: 'live' }, rtpReceiver: videoReceiver,
    async getStats() { return new Map(); },
  };
  const stopVideo = policy.watch(videoConsumer, 'paired-screen', 'video', true);
  assert.equal(videoReceiver.jitterBufferTarget, null);

  const audioReceiver = { jitterBufferTarget: null };
  const audioConsumer: AudioPlayoutConsumer = {
    id: 'audio-second', kind: 'audio', track: { readyState: 'live' }, rtpReceiver: audioReceiver,
    async getStats() { return new Map(); },
  };
  const stopAudio = policy.watch(audioConsumer, 'paired-screen', 'audio', true);
  assert.equal(videoReceiver.jitterBufferTarget, 0);
  assert.equal(audioReceiver.jitterBufferTarget, 0);
  stopAudio();
  assert.equal(videoReceiver.jitterBufferTarget, null);
  stopVideo();
  policy.dispose();
});

test('an unsupported receiver disables adjustment for the whole synchronized group', () => {
  const f = policyFixture({ synchronized: true, videoReceiver: {} });
  assert.equal(f.receiver.jitterBufferTarget, null);
  assert.deepEqual(f.videoConsumer?.rtpReceiver, {});
  f.stop();
  f.policy.dispose();
});

test('publisher smoothing applies the same floor to audio and video and still adapts to jitter', async () => {
  const f = policyFixture({ synchronized: true });
  const video = f.videoConsumer!;
  const read = () => [f.receiver.jitterBufferTarget, video.rtpReceiver?.jitterBufferTarget];
  await f.baseline();
  for (let i = 0; i < 8; i++) await f.tick({
    packetsReceived: (i + 2) * 50,
    totalSamplesReceived: (i + 2) * 48_000,
  });
  assert.deepEqual(read(), [0, 0]);
  f.setScreenPlayback(true);
  assert.deepEqual(read(), [35, 35]);
  await f.tick({ packetsReceived: 498, packetsLost: 2 }, 2_500);
  assert.deepEqual(read(), [80, 80], 'audio recovery may request more than the floor');
  f.stop();
  assert.deepEqual(read(), [null, 35], 'video keeps the floor when screen audio leaves');
  const stopLateAudio = f.policy.watch(f.consumer, 'peer-1-screen', 'audio', true);
  assert.deepEqual(read(), [35, 35]);
  f.setScreenPlayback(false);
  assert.deepEqual(read(), [0, 0]);
  stopLateAudio();
  assert.deepEqual(read(), [null, null]);
  f.policy.dispose();
});

test('a high-rate presentation shares one floor with its audio until control, recovery or retirement', async () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  const pace = (active: boolean) => f.policy.setFramePacing('peer-1-screen', 'video-1', active);
  f.setScreenPlayback(true);
  f.policy.setFramePacing('peer-1-screen', 'stale-video', true);
  assert.deepEqual(read(), [35, 35]);
  pace(true);
  assert.deepEqual(read(), [20, 20]);
  f.setScreenPlayback(true, true);
  assert.deepEqual(read(), [null, null]);
  pace(false);
  assert.deepEqual(read(), [null, null]);
  f.setScreenPlayback(true);
  assert.deepEqual(read(), [35, 35]);
  pace(true);
  await f.baseline();
  await f.tick({ packetsReceived: 97, packetsLost: 3, totalSamplesReceived: 96_000 });
  assert.deepEqual(read(), [80, 80]);
  pace(false);
  assert.deepEqual(read(), [80, 80]);
  f.stop();
  assert.deepEqual(read(), [null, 35]);
  f.policy.dispose();
  pace(true);
  assert.deepEqual(read(), [null, null]);
});

test('native 30/60 FPS playback follows the device clock without moving either receiver on a transient', () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  const observe = (age?: number, goal?: number) => f.policy.followNativeAudio('peer-1-screen', 'video-1', age, goal);
  observe(40, 80);
  assert.deepEqual(read(), [0, 0]);
  f.setScreenPlayback(true);
  f.policy.followNativeAudio('peer-1-screen', 'retired', 40, 80);
  observe(NaN, 80);
  observe(40, Infinity);
  observe(70, 80);
  assert.deepEqual(read(), [35, 35]);
  observe(36, 75);
  assert.deepEqual(read(), [70, 70]);
  observe(132, 75);
  assert.deepEqual(read(), [70, 70], 'let the receiver settle first');
  f.setNow(3_000);
  observe(132, 75);
  assert.deepEqual(read(), [35, 35]);
  f.setNow(6_000);
  observe(16, 100);
  assert.deepEqual(read(), [85, 85], 'limit extra buffering on slow devices');
  observe();
  assert.deepEqual(read(), [35, 35]);
  f.policy.dispose();
});

test('video-only pacing reuses the local reserve until it is detached or control starts', () => {
  const f = policyFixture({ synchronized: true });
  f.stop();
  const read = () => f.videoConsumer?.rtpReceiver?.jitterBufferTarget;
  f.setScreenPlayback(true);
  assert.equal(read(), 35);
  f.policy.setFramePacing('peer-1-screen', 'video-1', true);
  assert.equal(read(), 20);
  f.setScreenPlayback(true, true);
  assert.equal(read(), null);
  f.setScreenPlayback(true);
  assert.equal(read(), 20);
  f.policy.setFramePacing('peer-1-screen', 'video-1', false);
  assert.equal(read(), 35);
  f.policy.dispose();
});

test('fast paired output shares the playout budget only after sustained late video and yields to transport recovery', async () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  const observe = (ms: number, age = 66, target = 50) => {
    f.setNow(ms);
    f.policy.followNativeAudio('peer-1-screen', 'video-1', age, target);
  };
  f.setScreenPlayback(true);
  f.policy.setFramePacing('peer-1-screen', 'video-1', true);
  observe(1000);
  observe(1200);
  observe(1400, 52);
  observe(1600);
  observe(1800);
  observe(3300);
  assert.deepEqual(read(), [20, 20], 'a timely picture or a stale sample interrupts the run');
  observe(3500);
  observe(3700);
  assert.deepEqual(read(), [10, 10]);
  observe(3900, 48);
  assert.deepEqual(read(), [10, 10], 'do not oscillate after reaching the new clock');
  observe(4100, 51, 78);
  assert.deepEqual(read(), [20, 20], 'a slower device restores normal pacing');
  observe(4300);
  observe(4500);
  observe(4700);
  f.setScreenPlayback(true, true);
  assert.deepEqual(read(), [null, null]);
  f.setScreenPlayback(true);
  assert.deepEqual(read(), [20, 20]);
  observe(4900);
  observe(5100);
  observe(5300);
  assert.deepEqual(read(), [10, 10]);
  await f.baseline();
  await f.tick({ packetsReceived: 97, packetsLost: 3, totalSamplesReceived: 96_000 });
  assert.deepEqual(read(), [80, 80]);
  f.policy.followNativeAudio('peer-1-screen', 'video-1');
  assert.deepEqual(read(), [80, 80]);
  f.policy.dispose();
});

test('measured headset delay is bounded, follows the output device and is never applied in control mode', () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  const observe = (age: number, goal: number) =>
    f.policy.followNativeAudio('peer-1-screen', 'video-1', age, goal);
  f.setScreenPlayback(true);
  f.policy.setFramePacing('peer-1-screen', 'video-1', true);
  observe(65, 98);
  assert.deepEqual(read(), [20, 20]);
  observe(79, 168);
  assert.deepEqual(read(), [105, 105]);
  observe(79, 82);
  assert.deepEqual(read(), [20, 20]);
  observe(12, 200);
  assert.deepEqual(read(), [155, 155]);
  f.setNow(3_000);
  observe(125, 198);
  assert.deepEqual(read(), [155, 155], 'small changes in the measured ceiling do not retime the pair');
  observe(120, 189);
  assert.deepEqual(read(), [144, 144]);
  f.setScreenPlayback(true, true);
  observe(50, 170);
  assert.deepEqual(read(), [null, null]);
  f.setScreenPlayback(false);
  observe(50, 170);
  assert.deepEqual(read(), [0, 0]);
  f.policy.dispose();
});

test('picture-in-picture can follow the same output clock while its paced layer is detached', () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  f.setScreenPlayback(true);
  const pace = (enabled: boolean) => f.policy.setFramePacing('peer-1-screen', 'video-1', enabled);
  pace(true);
  assert.deepEqual(read(), [20, 20]);
  pace(false);
  f.policy.followNativeAudio('peer-1-screen', 'video-1', 47, 82);
  assert.deepEqual(read(), [66, 66]);
  pace(true);
  assert.deepEqual(read(), [20, 20]);
  f.policy.dispose();
});

test('native A/V correction retires on pacing, control or audio removal and respects loss recovery', async () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  const observe = () => f.policy.followNativeAudio('peer-1-screen', 'video-1', 36, 75);
  f.setScreenPlayback(true);
  observe();
  assert.deepEqual(read(), [70, 70]);
  f.policy.setFramePacing('peer-1-screen', 'video-1', true);
  observe();
  assert.deepEqual(read(), [20, 20]);
  f.policy.setFramePacing('peer-1-screen', 'video-1', false);
  assert.deepEqual(read(), [35, 35]);
  observe();
  f.setScreenPlayback(true, true);
  observe();
  assert.deepEqual(read(), [null, null]);
  f.setScreenPlayback(true);
  assert.deepEqual(read(), [35, 35]);
  await f.baseline();
  await f.tick({ packetsReceived: 97, packetsLost: 3, totalSamplesReceived: 96_000 });
  observe();
  assert.deepEqual(read(), [80, 80]);
  f.stop();
  observe();
  assert.deepEqual(read(), [null, 35]);
  const stop = f.policy.watch(f.consumer, 'peer-1-screen', 'audio', true);
  assert.deepEqual(read(), [35, 35]);
  stop();
  f.policy.dispose();
});

test('smooth playback leaves voice and application audio targets alone', () => {
  const f = policyFixture();
  f.setScreenPlayback(true, true);
  assert.equal(f.receiver.jitterBufferTarget, 40);
  f.stop();
  f.policy.dispose();
});

test('remote control suspends smooth playback only for its screen and restores the saved preference', () => {
  const settings = new Map([['screen-first', { smoothPlayback: true }]]);
  const policy = new AudioPlayoutPolicy('adaptive', { getScreenPlayback: id => settings.get(id) });
  const watchVideo = (id: string) => {
    const receiver = { jitterBufferTarget: null as number | null };
    const stop = policy.watch({
      id, rtpReceiver: receiver, getStats: async () => new Map(),
    }, id, 'video', true);
    return { receiver, stop };
  };
  const first = watchVideo('screen-first');
  policy.setRemoteControlGroup('screen-first');
  const second = watchVideo('screen-second');
  assert.equal(first.receiver.jitterBufferTarget, null);
  assert.equal(second.receiver.jitterBufferTarget, null);
  settings.set('screen-second', { smoothPlayback: true });
  policy.refreshScreenPlayback('screen-second');
  assert.equal(second.receiver.jitterBufferTarget, 35);
  policy.setRemoteControlGroup('screen-second');
  assert.equal(first.receiver.jitterBufferTarget, 35);
  assert.equal(second.receiver.jitterBufferTarget, null);
  second.stop();
  const replacement = watchVideo('screen-second');
  assert.equal(replacement.receiver.jitterBufferTarget, null);
  policy.setRemoteControlGroup(null);
  assert.equal(replacement.receiver.jitterBufferTarget, 35);
  policy.dispose();
});

test('a server remote-control update clears both targets while the publisher setting is enabled', async () => {
  const f = policyFixture({ synchronized: true });
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  await f.baseline();
  await f.tick({ packetsReceived: 98, packetsLost: 2, timestamp: 2_000 });
  assert.deepEqual(read(), [80, 80]);
  f.setScreenPlayback(true, true);
  assert.deepEqual(read(), [null, null]);
  await f.tick({ jitter: .09, timestamp: 5_000 });
  assert.deepEqual(read(), [null, null]);
  f.setScreenPlayback(true);
  assert.deepEqual(read(), [80, 80]);
  f.policy.dispose();
});

test('when the smoother target is rejected, the screen video returns to browser timing', () => {
  let target: number | null = null;
  const videoReceiver = {
    get jitterBufferTarget() { return target; },
    set jitterBufferTarget(value: number | null) {
      if (value === 35) throw new Error('receiver rejected the smoother target');
      target = value;
    },
  };
  const f = policyFixture({ synchronized: true, videoReceiver });
  f.stop();
  f.setScreenPlayback(true);
  assert.equal(target, null);
  f.policy.dispose();
});

test('a receiver setter failure during an update disables and resets the whole synchronized group', async () => {
  let videoTarget: number | null = null;
  const videoReceiver: Record<string, unknown> = {};
  Object.defineProperty(videoReceiver, 'jitterBufferTarget', {
    configurable: true,
    get() { return videoTarget; },
    set(value: number | null) {
      if (value === 80) throw new Error('receiver rejected target');
      videoTarget = value;
    },
  });
  const f = policyFixture({ synchronized: true, videoReceiver });
  assert.equal(f.receiver.jitterBufferTarget, 0);
  assert.equal(videoTarget, 0);
  await f.baseline();
  await f.tick({ packetsReceived: 98, packetsLost: 2, timestamp: 2_000 });
  assert.equal(f.receiver.jitterBufferTarget, null);
  assert.equal(videoTarget, null);
  f.stop();
  f.policy.dispose();
});

test('observer close, transport close, track end, explicit stop, and global dispose detach the watcher', async t => {
  for (const ending of ['observer-close', 'transportclose', 'trackended', 'stop', 'dispose'] as const) {
    await t.test(ending, async () => {
      const f = policyFixture();
      const values: number[] = [];
      Object.defineProperty(f.receiver, 'jitterBufferTarget', {
        configurable: true,
        get() { return values.at(-1) ?? null; },
        set(value: number | null) { values.push(value as number); },
      });
      // Re-register to exercise cleanup observation with the instrumented receiver.
      f.stop();
      const stop = f.policy.watch(f.consumer, 'peer-1-screen', 'audio');
      await f.baseline();
      if (ending === 'dispose') f.policy.dispose();
      else if (ending === 'observer-close') f.emitClose();
      else if (ending === 'stop') stop();
      else for (const listener of f.listeners.get(ending) ?? []) listener();
      if (ending !== 'dispose') stop();
      const writesAtStop = values.length;
      await f.tick({ timestamp: 2_000, jitter: 0.09 });
      assert.equal(values.length, writesAtStop);
      assert.ok(values.includes(40));
    });
  }
});

test('a stats request finishing after stop cannot write to the receiver', async () => {
  const f = policyFixture();
  await f.baseline();
  let finish!: (value: Map<string, object>) => void;
  f.setGetStats(() => new Promise((resolve) => { finish = resolve; }));
  f.setNow(2_000);
  const pending = f.policy.sampleNow();
  const writes: unknown[] = [];
  Object.defineProperty(f.receiver, 'jitterBufferTarget', {
    configurable: true,
    get() { return writes.at(-1) ?? null; },
    set(value) { writes.push(value); },
  });
  f.stop();
  const writesAtStop = writes.length;
  finish(new Map([['audio', {
    type: 'inbound-rtp', kind: 'audio', ...cleanStats({ timestamp: 2_000, jitter: 0.09 }),
  }]]));
  await pending;
  assert.equal(writes.length, writesAtStop);
  assert.equal(writes.at(-1), null);
  f.policy.dispose();
});

test('sporadic 10 ms screen losses with small sample-count drift have a bounded paired floor', async () => {
  const f = policyFixture({ synchronized: true });
  await f.baseline();
  const read = () => [f.receiver.jitterBufferTarget, f.videoConsumer?.rtpReceiver?.jitterBufferTarget];
  for (let i = 1; i <= 5; i++) {
    await f.tick({ packetsReceived: 50 + i * 199, packetsLost: i, totalSamplesReceived: 48_000 + i * 96_000,
      concealedSamples: 505 * i, concealmentEvents: i }, 2_500);
    const floor = i === 1 ? 20 : 40;
    assert.deepEqual(read(), [floor, floor]);
  }
  await f.tick({ jitter: .09, packetsReceived: 1144, totalSamplesReceived: 624_000 }, 2_500);
  assert.deepEqual(read(), [120, 120]);
  f.stop();
  f.policy.dispose();
});
