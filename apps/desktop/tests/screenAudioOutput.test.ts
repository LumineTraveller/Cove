import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { registerScreenAudioOutput } from '../electron/screen-audio-output';
import { openScreenSpeaker } from '../src/features/media/screen/screenAudioOutput';
import { beginScreenVideoRepair } from '../src/features/media/transport/screenPlayout';
import { applyAudioContextOutput, playbackOutputChanged } from '../src/features/media/audio/audioDevices';

const channel = 'cove:screen-audio:output';
function pipe(audioProcess: () => number | undefined = () => 25) {
  const ipc = new EventEmitter();
  const reports: unknown[][] = [];
  let muted = false;
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isAudioMuted: () => muted,
    send: (...args: unknown[]) => reports.push(args),
  });
  const children: Array<ReturnType<typeof launch>> = [];
  function launch() {
    const packets: Buffer[] = [];
    const stdin = new PassThrough();
    stdin.on('data', (packet: Buffer) => packets.push(packet));
    return Object.assign(new EventEmitter(), {
      stdin, packets, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false,
      kill() { this.killed = true; },
    });
  }
  const ports: string[] = [];
  const port = () => Object.assign(new EventEmitter(), {
    close: () => ports.push('closed'), start: () => ports.push('start'),
    postMessage: (m: string) => ports.push(m),
  });
  const open = (id: number, allowed = true) => {
    const wire = port();
    ipc.emit(channel, { sender: owner, allowed, ports: [wire] }, id);
    return wire;
  };
  const command = (id: number, cmd: string, value?: number, at?: number, reference?: unknown) =>
    ipc.emit(channel, { sender: owner, allowed: true, ports: [] }, id, cmd, value, at, reference);
  const close = registerScreenAudioOutput(ipc as never, e => (e as any).allowed, 'test-only', audioProcess, (helper, pid) => {
    assert.equal(helper, 'test-only');
    assert.equal(pid, 25);
    const child = launch();
    children.push(child);
    return child as never;
  });
  return { reports, children, ports, open, command, close, owner, mute: () => { muted = true; } };
}

test('a missing audio service or invalid PID leaves the web path intact', () => {
  for (const pid of [undefined, 0, -1, 1.25, 0xffffffff]) {
    const f = pipe(() => pid);
    try {
      f.open(1);
      assert.equal(f.children.length, 0);
      assert.deepEqual(f.reports, [[channel, 1, null]]);
      assert.deepEqual(f.ports, ['closed']);
    } finally { f.close(); }
  }
});

test('only the trusted owner can open a sink, and a stopped generation cannot feed or close its replacement', () => {
  const f = pipe();
  try {
    f.open(1, false);
    f.open(-1);
    assert.equal(f.children.length, 0);
    const port = f.open(1);
    const child = f.children[0];
    const samples = new Float32Array(980);
    samples[10] = .5;
    const data = { stereo: samples.subarray(10, 970), receivedAt: Date.now() };
    port.emit('message', { data });
    assert.equal(child.packets.length, 0);
    child.stdout.write('0 0.0');
    assert.deepEqual(f.ports, ['start']);
    child.stdout.write('00 0\r\n');
    assert.deepEqual(f.ports, ['start', 'ready']);
    port.emit('message', { data });
    const packet = child.packets[0];
    assert.equal(packet.length, 3856);
    assert.equal(packet.readUInt32LE(0), 1);
    assert.equal(packet.readUInt32LE(4), 0);
    assert.equal(packet.readDoubleLE(8), data.receivedAt);
    assert.equal(packet.readFloatLE(16), .5);
    child.stdout.write('1 34.250 0\n');
    assert.deepEqual(f.reports.at(-1), [channel, 1, { ready: true, age: 34.25, gaps: 0 }]);
    const playedAt = Date.now() + 30;
    f.command(1, 'enable', .5, Date.now() + 125, { packet: 0, playedAt });
    assert.equal(child.packets[1].byteLength, 24);
    assert.equal(child.packets[1].readDoubleLE(16), playedAt);
    f.command(1, 'gain', 0);
    f.command(1, 'retire', undefined, Date.now() + 130);
    assert.deepEqual(child.packets.map(p => [p.readUInt32LE(), p.readUInt32LE(4)]),
      [[1, 0], [2, 500], [3, 0], [4, 0]]);
    const next = f.open(2);
    assert.equal(child.killed, true);
    port.emit('message', { data });
    port.emit('close');
    child.emit('exit', 0);
    f.command(1, 'close');
    assert.equal(f.children[1].killed, false);
    next.emit('close');
    assert.equal(f.children[1].killed, true);
    assert.equal(f.owner.listenerCount('destroyed'), 0);
    assert.equal(f.owner.listenerCount('did-start-navigation'), 0);
  } finally { f.close(); }
});

test('only the selected session accepts fresh stereo standby blocks on the private port', () => {
  const f = pipe();
  try {
    const port = f.open(42);
    const child = f.children[0];
    const stereo = new Float32Array(960);
    const next = () => port.emit('message', { data: { cover: stereo, at: Date.now() + 40 } });
    child.stdout.write('0 0.000 0\n1 35.000 0\n');
    next();
    assert.equal(child.packets.length, 0);
    port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    f.command(42, 'enable', .8, Date.now() + 120, { packet: 0, playedAt: Date.now() + 30 });
    // Two device periods can arrive in the same Windows callback.
    // Count complete commands, including the sixteen-byte pipe header.
    let pending = child.packets[0].length;
    Object.defineProperty(child.stdin, 'writableLength', { get: () => pending });
    next();
    pending *= 3;
    next();
    pending = 0;
    port.emit('message', { data: { cover: stereo, at: Date.now() - 40 } });
    port.emit('message', { data: { cover: stereo.subarray(0, 480), at: Date.now() + 20 } });
    port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    assert.deepEqual(child.packets.map(b => b.readUInt32LE()), [1, 2, 5, 1]);
    assert.equal(child.packets.at(-1)?.readUInt32LE(4), 1);
    assert.equal(child.killed, false);
  } finally { f.close(); }
});

test('a cover cursor cannot advance beyond published PCM or cross into an old output generation', async t => {
  const f = pipe();
  t.after(f.close);
  const port = f.open(42);
  const child = f.children[0];
  const stereo = new Float32Array(960);
  child.stdout.write('0 0.000 0\n1 35.000 0\n');
  for (let i = 0; i < 40; ++i) {
    port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  f.command(42, 'enable', .8, Date.now() + 120, { packet: 30, playedAt: Date.now() + 30 });
  for (const through of [39 * 480 + 29, 1, -1, 41 * 480, 12345.6]) {
    port.emit('message', { data: { cover: stereo, at: Date.now() + 40, through } });
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.deepEqual(child.packets.filter(b => b.readUInt32LE() === 5).map(b => b.readUInt32LE(4)),
    [39 * 480 + 29, 0, 0, 0, 0]);
});

test('queued standby writes cannot displace a recovered primary packet in a Windows burst', async () => {
  const f = pipe();
  try {
    const port = f.open(42);
    const child = f.children[0];
    const stereo = new Float32Array(960);
    const next = () => port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    child.stdout.write('0 0.000 0\n1 35.000 0\n');
    next();
    f.command(42, 'enable', .8, Date.now() + 120, { packet: 0, playedAt: Date.now() + 30 });
    await new Promise<void>(resolve => setImmediate(resolve));
    child.stdin.cork();
    for (let i = 0; i < 2; ++i)
      port.emit('message', { data: { cover: stereo, at: Date.now() + 40 + i * 10 } });
    for (let i = 0; i < 4; ++i) next();
    assert.equal(child.killed, false);
    child.stdin.uncork();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(child.packets.map(b => b.readUInt32LE()), [1, 2, 5, 5, 1, 1, 1, 1]);
    assert.deepEqual(child.packets.slice(-4).map(b => b.readUInt32LE(4)), [1, 2, 3, 4]);
    // The two standby credits expire with their writes.
    child.stdin.cork();
    for (let i = 0; i < 4; ++i) next();
    assert.equal(child.killed, false);
    next();
    assert.equal(child.killed, true);
  } finally { f.close(); }
});

test('drained standby audio does not extend the pipe limit while its callbacks are pending', () => {
  const f = pipe();
  try {
    const port = f.open(37);
    const child = f.children[0];
    const stereo = new Float32Array(960);
    const next = () => port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    child.stdout.write('0 0.000 0\n1 35.000 0\n');
    next();
    f.command(37, 'enable', 1, Date.now() + 120, { packet: 0, playedAt: Date.now() + 30 });
    port.emit('message', { data: { cover: stereo, at: Date.now() + 40 } });
    assert.equal(child.stdin.writableLength, 0);
    child.stdin.cork();
    for (let i = 0; i < 5; ++i) next();
    assert.equal(child.killed, true);
  } finally { f.close(); }
});

test('a returning Opus burst has one bounded callback to pass a previously drained pipe', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = pipe();
  try {
    for (const id of [1, 2, 3]) {
      const port = f.open(id);
      const child = f.children[id - 1];
      const stereo = new Float32Array(960);
      const send = () => port.emit('message', { data: { stereo, receivedAt: now } });
      child.stdout.write('0 0.000 0\n1 35.000 0\n');
      for (let i = 0; i < 30; ++i) { now += 10; send(); }
      await new Promise<void>(r => setImmediate(r));
      child.stdin.cork();
      if (id === 3) { send(); send(); }
      now += 80;
      if (id === 3) {
        for (let i = 0; i < 3; ++i) send();
        assert.equal(child.killed, true, 'already blocked before the interruption');
        continue;
      }
      for (let i = 0; i < 8; ++i) send();
      assert.equal(child.killed, false);
      if (id === 1) {
        child.stdin.uncork();
        await new Promise<void>(r => setImmediate(r));
        assert.deepEqual(child.packets.slice(-8).map(p => p.readUInt32LE(4)), [30, 31, 32, 33, 34, 35, 36, 37]);
        child.stdin.cork();
        now += 10;
        for (let i = 0; i < 4; ++i) send();
        assert.equal(child.killed, false);
      } else {
        for (let i = 0; i < 3; ++i) send();
        assert.equal(child.killed, false);
      }
      send();
      assert.equal(child.killed, true, 'bounded even within the first task');
    }
  } finally { f.close(); }
});

test('a blocked pipe cannot accumulate primary blocks behind standby audio', async () => {
  const f = pipe();
  try {
    const port = f.open(40);
    const child = f.children[0];
    const stereo = new Float32Array(960);
    child.stdout.write('0 0.000 0\n1 35.000 0\n');
    port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    f.command(40, 'enable', 1, Date.now() + 120, { packet: 0, playedAt: Date.now() + 30 });
    await new Promise<void>(resolve => setImmediate(resolve));
    child.stdin.cork();
    for (let i = 0; i < 2; ++i) port.emit('message', { data: { cover: stereo, at: Date.now() + 40 } });
    for (let i = 0; i < 5; ++i) port.emit('message', { data: { stereo, receivedAt: Date.now() } });
    assert.equal(child.killed, true);
    assert.ok(child.stdin.writableLength <= 6 * (960 * 4 + 16));
  } finally { f.close(); }
});

test('arrival pressure warns once before starvation and keeps supplying every PCM packet', t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const f = pipe();
  try {
    for (const id of [1, 2, 3]) {
      const port = f.open(id);
      const child = f.children[id - 1];
      child.stdout.write('0 0.000 0\n1 35.000 0\n');
      const stereo = new Float32Array(960);
      let index = 0;
      const start = now;
      const send = (lag: number) => {
        const receivedAt = start + 10 * index++ + lag;
        now = Math.max(now, receivedAt);
        port.emit('message', { data: { stereo, receivedAt } });
      };
      const warnings = () => f.reports.filter(x => x[1] === id && x[2] === 'congestion').length;
      send(0);
      f.command(id, 'enable', 1, now + 125, { packet: 0, playedAt: now + 28 });
      for (let i = 1; i < 400; ++i) send(i % 80 === 27 ? 30 : 3 * (i % 3));
      assert.equal(warnings(), 0, 'an isolated scheduling or ordering spike has no effect');
      // Eight real 10 ms slots released together after a network stall.
      for (const lag of [74, 65, 55, 46, 37, 28, 19, 10, 1]) send(lag);
      assert.equal(warnings(), 0, 'a burst catching up must not evict a verified endpoint');
      for (let i = 0; i < 24; ++i) send(0);
      const ramp = [
        [6, 7, 9, 10, 14, 12, 19, 21, 26],
        [9, 10, 12, 13, 16, 17, 19, 20],
        [16, 17, 16, 20, 20],
      ][id - 1];
      ramp.forEach(send);
      assert.equal(warnings(), 1);
      for (let i = 0; i < 10; ++i) send(29);
      assert.equal(warnings(), 1);
      assert.equal(child.packets.filter(p => p.readUInt32LE() === 1).length, index);
      assert.equal(child.killed, false);
    }
  } finally { f.close(); }
});

test('malformed packets, cold or stale starts, a failed device, and losing the main frame retire only the optional sink', () => {
  const f = pipe();
  try {
    for (const [i, reason] of ['cold', 'corrupt', 'old', 'level', 'stalled', 'exit', 'navigation', 'mute'].entries()) {
      const id = i + 1;
      const port = f.open(id);
      const child = f.children[i];
      child.stdout.write('0 0.000 0\n');
      if (reason !== 'cold') child.stdout.write('1 37.500 0\n');
      if (reason === 'cold') f.command(id, 'enable', 1, Date.now() + 120);
      if (reason === 'corrupt') port.emit('message', { data: { stereo: new Uint8Array(960), receivedAt: Date.now() } });
      if (reason === 'old') port.emit('message', { data: { stereo: new Float32Array(960), receivedAt: Date.now() - 200 } });
      if (reason === 'level') f.command(id, 'gain', Infinity);
      if (reason === 'stalled') child.stdin.emit('error', new Error('broken pipe'));
      if (reason === 'exit') child.emit('exit', 1);
      if (reason === 'navigation') {
        f.owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
        f.owner.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
        assert.equal(child.killed, false);
        f.owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      }
      if (reason === 'mute') { f.mute(); f.command(id, 'enable', 1, Date.now() + 120); }
      assert.equal(child.killed, true, reason);
      assert.deepEqual(f.reports.at(-1), [channel, id, null]);
    }
  } finally { f.close(); }
});

function fakeOutput(t: import('node:test').TestContext) {
  const calls: Array<[string, ...number[]]> = [];
  const gates: number[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const param = {
    setValueAtTime(v: number) { gates.push(v); return this; },
    linearRampToValueAtTime(v: number) { gates.push(v); return this; },
    cancelScheduledValues() { gates.length = 0; },
  };
  const context = Object.assign(new EventTarget(), {
    state: 'running', currentTime: 5, sampleRate: 48_000, baseLatency: .01, outputLatency: .042, sinkId: '',
    createGain: () => ({ gain: param }), getOutputTimestamp: () => ({ contextTime: 4.95, performanceTime: performance.now() }),
    async setSinkId(id: string) { calls.push(['switch']); this.sinkId = id; },
  });
  const output = {
    source: { context }, gain: { gain: { value: .8 } }, destination: { gain: { value: .5 } },
    closed: false, deviceOutput: { allowed: () => true, verify: async () => true, canFollow: () => true },
  };
  const track = Object.assign(new EventTarget(), { enabled: true, muted: false, readyState: 'live' });
  let report!: (next: { ready: boolean; age: number; gaps: number } | 'congestion' | null) => void;
  let retireAt = 0;
  const page = {
    origin: 'file://', location: { protocol: 'file:' }, postMessage() {},
    coveScreenShareActivity: { openScreenOutput(callback: typeof report) {
      report = callback;
      return { ticket: 'example',
        enable(value: number) { calls.push(['enable', value]); },
        gain(value: number) { calls.push(['gain', value]); },
        retire(at: number) { retireAt = at; calls.push(['retire']); },
        close() { calls.push(['close']); },
      };
    } },
  };
  Object.defineProperty(globalThis, 'window', { value: page, configurable: true });
  const opened: Array<ReturnType<typeof openScreenSpeaker>> = [];
  t.after(() => {
    for (const speaker of opened) { speaker?.close(); speaker?.port.close(); }
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return { context, output, track, gates, calls,
    open(web: () => number | undefined = () => 78, lost?: (stable: boolean) => void) {
      const speaker = openScreenSpeaker(track as never, output as never, web, undefined, lost && { lost });
      opened.push(speaker);
      return speaker;
    },
    probe(age = 37, n = 5) { for (let i = 0; i < n; ++i) report({ ready: true, age, gaps: 0 }); },
    congest() { report('congestion'); return retireAt; },
    lose() { report(null); },
  };
}

test('an unverified clock, another output device, browser-only echo cancellation or a fast graph stays on Web Audio', t => {
  const f = fakeOutput(t);
  f.context.outputLatency = .01;
  assert.equal(f.open(), undefined);
  f.context.outputLatency = .042;
  f.context.sinkId = 'headphones';
  assert.equal(f.open(), undefined);
  f.context.sinkId = '';
  f.output.deviceOutput.allowed = () => false;
  assert.equal(f.open(), undefined);
  f.output.deviceOutput.allowed = () => true;
  assert.ok(f.open());
  assert.equal(f.open(), undefined);
  f.probe(66);
  assert.deepEqual(f.calls, []);
  f.context.getOutputTimestamp = () => ({ contextTime: 0, performanceTime: 0 });
  f.probe();
  assert.deepEqual(f.calls, []);
});

test('a measured handoff follows screen gain, master gain, and mute and restores the graph before switching device', async t => {
  const f = fakeOutput(t);
  const speaker = f.open()!;
  speaker.stamp(10, performance.timeOrigin + performance.now());
  f.probe(35, 4);
  await Promise.resolve();
  assert.deepEqual(f.calls, []);
  f.probe(35, 1);
  assert.deepEqual(f.gates, [1, 0]);
  assert.equal(speaker.targetAge(), undefined);
  f.output.gain.gain.value = 0;
  playbackOutputChanged(f.context as never);
  f.output.destination.gain.value = .8;
  f.output.gain.gain.value = 1.25;
  playbackOutputChanged(f.context as never);
  await applyAudioContextOutput(f.context as never, 'another-device');
  assert.deepEqual(f.calls, [['enable', .4], ['gain', 0], ['gain', 1], ['close'], ['switch']]);
  assert.deepEqual(f.gates, [1]);
  f.lose();
  assert.equal(speaker.targetAge(), undefined);
});

test('a long measured browser queue reserves a future fade instead of abandoning the faster device', async t => {
  const f = fakeOutput(t);
  f.context.outputLatency = .165;
  f.context.getOutputTimestamp = () => ({ contextTime: 4.82, performanceTime: performance.now() });
  const speaker = f.open(() => 196)!;
  speaker.stamp(75, performance.timeOrigin + performance.now() + 150);
  f.probe(26);
  await Promise.resolve();
  f.probe(26, 1);
  assert.deepEqual(f.calls, [['enable', .4]]);
  f.lose();
  assert.equal(f.gates.at(-1), 1);
});

test('a bursty screen subscription cannot switch output even if the device is faster', async t => {
  const f = fakeOutput(t);
  f.output.deviceOutput.verify = async () => false;
  const speaker = f.open()!;
  speaker.stamp(10, performance.timeOrigin + performance.now());
  f.probe();
  await Promise.resolve();
  f.probe();
  assert.deepEqual(f.calls, [['close']]);
  assert.deepEqual(f.gates, [1]);
});

test('a late video clock can qualify within the same silent probe without skipping verification', async t => {
  const f = fakeOutput(t);
  let checks = 0;
  f.output.deviceOutput.canFollow = () => false;
  f.output.deviceOutput.verify = async () => { ++checks; return true; };
  const speaker = f.open()!;
  speaker.stamp(10, performance.timeOrigin + performance.now());
  f.probe();
  await Promise.resolve();
  assert.equal(checks, 0);
  assert.deepEqual(f.calls, []);
  f.output.deviceOutput.canFollow = () => true;
  f.probe(35, 4);
  await Promise.resolve();
  assert.equal(checks, 1);
  assert.deepEqual(f.calls, []);
  f.probe(35, 1);
  assert.deepEqual(f.calls, [['enable', .4]]);
});

test('losing pacing before or after handoff keeps ordinary smooth audio with its video clock', async t => {
  const f = fakeOutput(t);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  for (const switched of [false, true]) {
    f.calls.length = 0;
    f.gates.length = 0;
    f.output.deviceOutput.canFollow = () => true;
    const speaker = f.open()!;
    speaker.stamp(10, performance.timeOrigin + now);
    f.probe(35, 4);
    await Promise.resolve();
    if (switched) f.probe(35, 1);
    now += 200;
    f.output.deviceOutput.canFollow = () => false;
    f.probe();
    assert.deepEqual(f.calls, switched ? [['enable', .4], ['retire']] : [['close']]);
    assert.deepEqual(f.gates, switched ? [1, 0, 0, 1] : [1]);
    speaker.close();
  }
});

test('retaining a selected clock during video repair is bounded and cannot hide a device failure', async t => {
  const f = fakeOutput(t);
  let now = 850;
  t.mock.method(performance, 'now', () => now);
  const video = { readyState: 'live', kind: 'video' } as MediaStreamTrack;
  const stream = { getVideoTracks: () => [video], getAudioTracks: () => [f.track] } as unknown as MediaStream;
  let ready = true;
  f.output.deviceOutput.canFollow = () => ready;
  for (const failed of [false, true]) {
    f.calls.length = 0;
    ready = true;
    const speaker = f.open()!;
    speaker.stamp(10, performance.timeOrigin + now);
    f.probe(35, 1);
    await Promise.resolve();
    f.probe(35, 4);
    now += 150;
    const release = beginScreenVideoRepair(stream, video)!;
    ready = false;
    for (let i = 0; i < 10; ++i) { now += 100; f.probe(34, 1); }
    assert.deepEqual(f.calls, [['enable', .4]]);
    if (failed) {
      f.lose();
      assert.deepEqual(f.calls, [['enable', .4], ['close']]);
      assert.deepEqual(f.gates, [1]);
    } else {
      now += 510;
      f.probe(34, 1);
      assert.deepEqual(f.calls, [['enable', .4], ['retire']]);
    }
    release();
    speaker.close();
  }
});

for (const condition of ['ready', 'failed', 'timeout', 'ended', 'closed'] as const)
test(`a smooth track replacement keeps its audio only until the replacement clock is ${condition}`, async t => {
  const f = fakeOutput(t);
  let now = 900;
  t.mock.method(performance, 'now', () => now);
  const video = { readyState: 'live', kind: 'video' } as MediaStreamTrack;
  const next = { readyState: 'live', kind: 'video' };
  let tracks: unknown[] = [video], follow = true;
  const stream = { getAudioTracks: () => [f.track], getVideoTracks: () => tracks } as unknown as MediaStream;
  f.output.deviceOutput.canFollow = () => follow;
  const speaker = f.open()!;
  speaker.stamp(10, performance.timeOrigin + now);
  f.probe(35, 1);
  await Promise.resolve();
  f.probe(35, 4);
  now += 150;
  const release = beginScreenVideoRepair(stream, video)!;
  tracks = [];
  follow = false;
  now += 200;
  f.probe(34, 1);
  tracks = condition === 'closed' ? [] : [next];
  release(condition !== 'failed');
  now += 1_850;
  f.probe(34, 1);
  if (condition !== 'failed' && condition !== 'closed') {
    assert.deepEqual(f.calls, [['enable', .4]]);
    if (condition === 'ready') {
      follow = true;
      f.probe(34, 1);
      follow = false;
    } else if (condition === 'ended') next.readyState = 'ended';
    else now += 410;
    f.probe(34, 1);
  }
  assert.deepEqual(f.calls, [['enable', .4], ['retire']]);
  speaker.close();
});

test('a queue rise schedules one early crossfade by output clock without closing the receiver', async t => {
  const f = fakeOutput(t);
  let now = performance.now() + 1_000;
  t.mock.method(performance, 'now', () => now);
  const speaker = f.open()!;
  speaker.stamp(10, performance.timeOrigin + now);
  f.probe(35, 4);
  await Promise.resolve();
  f.probe(35, 1);
  now += 150;
  const deadline = f.congest();
  assert.ok(Math.abs(deadline - (performance.timeOrigin + now) - 63) < .01);
  f.congest();
  assert.deepEqual(f.calls, [['enable', .4], ['retire']]);
  assert.deepEqual(f.gates, [1, 0, 0, 1]);
  speaker.close();
});

test('a warm worklet restart does not interrupt a healthy endpoint, and a simultaneous failure clears it', async t => {
  const f = fakeOutput(t);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  let loss = 0;
  const unavailable = () => { loss++; };
  for (const both of [false, true]) {
    f.gates.length = 0;
    const speaker = f.open()!;
    speaker.stamp(10, performance.timeOrigin + now);
    f.probe(35, 2);
    await Promise.resolve();
    f.probe(35, 3);
    now += 150;
    assert.equal(speaker.coverWebRecovery(unavailable), true);
    assert.deepEqual(f.gates, [1, 0]);
    if (!both) speaker.webReady();
    f.lose();
    assert.equal(loss, both ? 1 : 0);
    assert.deepEqual(f.gates, [1]);
  }
  const cold = f.open()!;
  assert.equal(cold.coverWebRecovery(unavailable), false);
  assert.equal(loss, 1);
});

test('a worklet re-prime during a silent device probe requires a fresh clock but keeps the probe', async t => {
  const f = fakeOutput(t);
  const speaker = f.open()!;
  const current = () => performance.timeOrigin + performance.now();
  speaker.stamp(2, current());
  assert.equal(speaker.coverWebRecovery(() => assert.fail()), false);
  assert.deepEqual(f.calls, []);
  assert.equal(speaker.targetAge(), undefined);
  speaker.webReady();
  f.probe(35, 1);
  await Promise.resolve();
  f.probe(35, 7);
  assert.deepEqual(f.calls, [], 'the pre-recovery reference was discarded');
  speaker.stamp(80, current());
  f.probe(35, 1);
  assert.deepEqual(f.calls, [['enable', .4]]);
});

test('a worklet re-prime after device verification keeps the silent sink and requires a fresh sample', async t => {
  const f = fakeOutput(t);
  const speaker = f.open()!;
  const now = () => performance.timeOrigin + performance.now();
  speaker.stamp(7, now());
  f.probe(35, 3);
  await Promise.resolve();
  assert.equal(speaker.coverWebRecovery(() => assert.fail()), false);
  speaker.webReady();
  f.probe(35, 5);
  assert.deepEqual(f.calls, []);
  speaker.stamp(88, now());
  f.probe(35, 1);
  assert.deepEqual(f.calls, [['enable', .4]]);
});

test('a measured eight millisecond saving is useful on a low latency endpoint', async t => {
  const f = fakeOutput(t);
  f.context.outputLatency = .024;
  const speaker = f.open(() => 55)!;
  assert.ok(speaker);
  speaker.stamp(3, performance.timeOrigin + performance.now());
  f.probe(38, 5);
  await Promise.resolve();
  f.probe(38, 2);
  assert.deepEqual(f.calls, []);
  f.probe(37, 3);
  assert.deepEqual(f.calls, [['enable', .4]]);
});

test('a verified silent probe can retry after an interrupted handoff, but not after a valid slow result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOutput(t);
  const lost: boolean[] = [];
  const first = f.open(() => 76, value => lost.push(value))!;
  first.stamp(3, performance.timeOrigin + performance.now());
  f.probe(35, 2);
  await Promise.resolve();
  first.coverWebRecovery(() => assert.fail());
  t.mock.timers.tick(6000);
  assert.deepEqual(lost, [false]);
  const second = f.open(() => 55, value => lost.push(value))!;
  second.stamp(3, performance.timeOrigin + performance.now());
  f.probe(45, 4);
  await Promise.resolve();
  f.probe(45, 1);
  t.mock.timers.tick(6000);
  assert.deepEqual(lost, [false]);
  assert.deepEqual(f.calls, [['close'], ['close']]);
});

test('a stalled cold helper can retry after timeout only on a slow eligible graph', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOutput(t);
  const loss: boolean[] = [];
  f.open(() => 155, stable => loss.push(stable));
  t.mock.timers.tick(6000);
  assert.deepEqual(loss, [false]);
  f.open(() => 58, stable => loss.push(stable));
  t.mock.timers.tick(6000);
  f.output.deviceOutput.canFollow = () => false;
  f.open(() => 155, stable => loss.push(stable));
  t.mock.timers.tick(6000);
  assert.deepEqual(loss, [false]);
});

test('a cold standby restart cannot extend the silent device probe deadline', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOutput(t);
  const speaker = f.open()!;
  t.mock.timers.tick(5_800);
  assert.equal(speaker.coverWebRecovery(() => assert.fail()), false);
  assert.deepEqual(f.calls, []);
  t.mock.timers.tick(250);
  assert.deepEqual(f.calls, [['close']]);
  speaker.webReady();
  f.probe();
  assert.deepEqual(f.calls, [['close']]);
});

test('a slow standby clock cannot evict healthy device audio, but a real failure still opens the gate', async t => {
  const f = fakeOutput(t);
  let now = 800, loss = 0;
  t.mock.method(performance, 'now', () => now);
  let web: number | undefined = 78;
  const speaker = f.open(() => web)!;
  speaker.stamp(10, performance.timeOrigin + now);
  f.probe(35, 2);
  await Promise.resolve();
  f.probe(35, 3);
  now += 150;
  assert.equal(speaker.coverWebRecovery(() => ++loss), true);
  web = undefined;
  for (let i = 0; i < 80; ++i) {
    now += 100;
    f.probe(36, 1);
  }
  assert.equal(speaker.targetAge(), 46);
  assert.deepEqual(f.calls, [['enable', .4]]);
  assert.deepEqual(f.gates, [1, 0]);
  f.lose();
  assert.equal(loss, 1);
  assert.deepEqual(f.gates, [1]);
});

test('after worklet recovery the timeout for a missing clock starts again', async t => {
  const f = fakeOutput(t);
  let now = 800;
  t.mock.method(performance, 'now', () => now);
  let web: number | undefined = 78;
  const speaker = f.open(() => web)!;
  speaker.stamp(10, performance.timeOrigin + now);
  f.probe(35, 2);
  await Promise.resolve();
  f.probe(35, 3);
  now += 150;
  assert.equal(speaker.coverWebRecovery(() => assert.fail()), true);
  web = undefined;
  for (let i = 0; i < 48; ++i) {
    now += 100;
    f.probe(37, 1);
  }
  speaker.webReady();
  f.probe();
  now += 1_000;
  f.probe();
  assert.deepEqual(f.calls, [['enable', .4]]);
  now += 1_100;
  f.probe();
  assert.deepEqual(f.calls, [['enable', .4], ['retire']]);
});

test('a device exit, muted track or closed consumer cannot leave Web Audio gated', async t => {
  const f = fakeOutput(t);
  for (const reason of ['exit', 'mute', 'close']) {
    const speaker = f.open()!;
    assert.ok(speaker);
    speaker.stamp(10, performance.timeOrigin + performance.now());
    f.probe(37, 1);
    await Promise.resolve();
    f.probe();
    assert.deepEqual(f.gates.slice(-2), [1, 0]);
    if (reason === 'exit') f.lose();
    if (reason === 'mute') f.track.dispatchEvent(new Event('mute'));
    if (reason === 'close') { f.output.closed = true; playbackOutputChanged(f.context as never); }
    assert.deepEqual(f.gates, [1]);
    assert.equal(f.calls.at(-1)?.[0], 'close');
  }
});
