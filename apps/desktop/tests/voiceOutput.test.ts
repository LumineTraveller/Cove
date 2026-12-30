import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { voiceDeviceSession } from '../src/features/media/voice/voiceDevice';
import { registerVoiceOutput } from '../electron/voice-output';

test('WASAPI microphone queue stays bounded across jitter, packet changes, silence and reuse', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 45000,
}, t => {
  const compiler = process.env.COVE_VOICE_CXX || process.env.COVE_NATIVE_CAPTURE_CXX ||
    'C:\\Strawberry\\c\\bin\\g++.exe';
  const dir = mkdtempSync(join(tmpdir(), 'cove-voice-test-'));
  const file = join(dir, 'playout.exe');
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50}));
  const result = spawnSync(compiler, ['-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', '-static',
    fileURLToPath(new URL('./voicePlayoutNative.cpp', import.meta.url)), '-o', file],
  { timeout: 30000, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const run = spawnSync(file, [], { timeout: 10000, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});

const command = 'cove:voice:output';

function fixture() {
  const ipc = new EventEmitter();
  let muted = false;
  const reports: unknown[][] = [];
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isAudioMuted: () => muted,
    send(...args: unknown[]) { reports.push(args); },
  });
  function launch() {
    const packets: Buffer[] = [];
    const stdin = new PassThrough();
    stdin.on('data', (packet: Buffer) => packets.push(packet));
    return Object.assign(new EventEmitter(), {
      stdin, packets, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false, kill() { this.killed = true; },
    });
  }
  const children: ReturnType<typeof launch>[] = [];
  const close = registerVoiceOutput(ipc as never, e => (e as any).ok, 'fixed', () => 123, (file, pid) => {
    assert.equal(file, 'fixed');
    assert.equal(pid, 123);
    const child = launch();
    children.push(child);
    return child as never;
  });
  function open(id: number, label = '', ok = true) {
    const port = Object.assign(new EventEmitter(), {
      closed: false, start() {}, close() { this.closed = true; },
      metrics: [] as unknown[], postMessage(message: unknown) { this.metrics.push(message); },
      pcm(count = 480, age = 0) {
        this.emit('message', { data: { pcm: new Float32Array(count),
          at: performance.timeOrigin + performance.now() - age } });
      },
    });
    ipc.emit(command, { sender: owner, ok, ports: [port] }, { id, label });
    return port;
  }
  const send = (id: number, op: string, value?: number) =>
    ipc.emit(command, { sender: owner, ok: true, ports: [] }, id, op, value);
  return { children, owner, open, send, reports, close, mute() { muted = true; } };
}

test('only trusted voice subscriptions with bounded endpoint names can open the mixer', t => {
  const f = fixture(); t.after(f.close);
  assert.equal(f.open(1, '', false).closed, true);
  assert.equal(f.open(2, 'x'.repeat(257)).closed, true);
  assert.equal(f.open(3, 'a\0b').closed, true);
  f.mute();
  assert.equal(f.open(4).closed, true);
  assert.equal(f.children.length, 0);
});

test('member-specific device acknowledgement precedes playout and slots close independently', t => {
  const f = fixture(); t.after(f.close);
  const a = f.open(1), b = f.open(2);
  assert.equal(f.children.length, 1);
  const child = f.children[0];
  child.stdout.write('12.100 0\n');
  assert.equal(f.reports.length, 0);
  a.pcm();
  const packet = child.packets.at(-1)!;
  assert.equal(packet.readUInt32LE(0), 4);
  assert.equal(packet.readUInt32LE(4), 0);
  assert.equal(packet.length, 16 + 480*4);
  child.stdout.write('12.500 ');
  child.stdout.write('1\n');
  assert.deepEqual(f.reports, [[command, 1, 12.5]]);
  f.send(1, 'gain', .5);
  f.send(1, 'enable', Date.now() + 80);
  const n = child.packets.length;
  a.pcm(480, 40);
  assert.equal(child.packets.length, n, 'expired speech must not queue');
  f.send(1, 'close');
  assert.ok(a.closed && !b.closed && !child.killed);
  b.pcm();
  assert.equal(child.packets.at(-1)?.readUInt32LE(4), 1);
  const next = f.open(3);
  next.pcm();
  assert.equal(child.packets.at(-1)?.readUInt32LE(4), 0);
  const count = child.packets.length;
  a.pcm();
  assert.equal(child.packets.length, count);
  next.pcm(960);
  const longPacket = child.packets.at(-1)!;
  assert.equal(longPacket.readUInt32LE(0), 5);
  assert.equal(longPacket.length, 16 + 960 * 4);
  assert.ok(!next.closed);
  next.pcm(481);
  assert.ok(next.closed && !b.closed);
  f.mute();
  b.pcm();
  assert.ok(b.closed && child.killed);
});

test('native timing cannot activate an endpoint and reports expiry only to its active slot', t => {
  const f = fixture(); t.after(f.close);
  const a = f.open(5), b = f.open(8);
  const child = f.children[0];
  a.pcm(); b.pcm();
  child.stdout.write('v 0 2 480 0 0\n');
  assert.deepEqual(f.reports, []);
  assert.deepEqual(a.metrics, []);
  child.stdout.write('12.500 3\n');
  f.send(5, 'enable', Date.now() + 80);
  a.pcm(480, 45);
  child.stdout.write('v 0 2 960 ');
  child.stdout.write('120 480\nv 1 1 100 0 0\nv 0 0 0 0 0\n');
  assert.deepEqual(a.metrics, [
    { wasapi: { underruns: 2, missingSamples: 960, silentSamples: 120, discardedSamples: 480, expiredSamples: 480 } },
    { wasapi: { underruns: 0, missingSamples: 0, silentSamples: 0, discardedSamples: 0, expiredSamples: 0 } },
  ]);
  assert.deepEqual(b.metrics, []);
  assert.equal(f.reports.length, 2);
  child.stdout.write('v 0 1 120 12 0 228\n');
  assert.equal((a.metrics.at(-1) as any).wasapi.repairedSamples, 228);
  child.stdout.write('v 0 1 100 120 0\n');
  assert.ok(child.killed && a.closed && b.closed);
});

test('a batched mixer read keeps the active device and bounds unterminated lines', t => {
  const f = fixture(); t.after(f.close);
  const port = f.open(7);
  const child = f.children[0];
  port.pcm();
  child.stdout.write('12.000 1\n');
  f.send(7, 'enable', Date.now() + 80);
  const timing = Array.from({ length: 16 }, (_, i) => `v ${i} 10 2100 90 1200 1680\n`).join('');
  child.stdout.write((timing + '12.000 1\n').repeat(3) + 'v 0');
  child.stdout.write(' 0 0 0 0 0\n');
  assert.equal(port.metrics.length, 4);
  assert.equal(port.closed, false);
  child.stdout.write('1'.repeat(65));
  assert.ok(port.closed && child.killed);
});

test('switching endpoints, helper failures and renderer exits always return to the browser', t => {
  const f = fixture(); t.after(f.close);
  const old = f.open(1);
  const next = f.open(2, 'Selected speaker');
  assert.ok(old.closed && f.children[0].killed);
  assert.equal(f.children[1].packets[0].subarray(16).toString('utf16le'), 'Selected speaker');
  f.children[1].stdout.write('invalid\n');
  assert.ok(next.closed && f.children[1].killed);
  const third = f.open(3);
  f.children[2].emit('exit', 1);
  assert.equal(third.closed, true);
  const fourth = f.open(4);
  f.owner.emit('render-process-gone');
  assert.ok(fourth.closed && f.children[3].killed);
  assert.equal(f.owner.listenerCount('destroyed'), 0);
});

test('a single missing heartbeat cannot trigger a handoff or retire healthy voice indefinitely', t => {
  const f = fixture(); t.after(f.close);
  const port = f.open(12);
  const child = f.children[0];
  port.pcm();
  child.stdout.write('12.000 1\n');
  f.send(12, 'enable', Date.now() + 90);
  child.stdout.write('12.000 0\n');
  assert.equal(port.closed, false);
  port.pcm();
  child.stdout.write('12.000 1\n12.000 0\n');
  assert.equal(port.closed, false);
  child.stdout.write('12.000 0\n');
  assert.equal(port.closed, true);
  assert.equal(child.killed, true);
  const stale = f.open(13);
  stale.pcm();
  f.children[1].stdout.write('12.000 1\n12.000 0\n');
  f.send(13, 'enable', Date.now() + 90);
  assert.equal(stale.closed, true, 'an old confirmation cannot arm a new device');
});

test('a live endpoint survives a network gap without arming a silent slot or leaking an idle one', t => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const f = fixture(); t.after(f.close);
  const active = f.open(14);
  const child = f.children[0];
  active.pcm();
  child.stdout.write('12.000 1\n');
  f.send(14, 'enable', Date.now() + 70);
  for (let i = 0; i < 24; ++i) {
    now += 200;
    child.stdout.write('12.000 0\n');
    assert.equal(active.closed, false);
    assert.deepEqual(f.reports.at(-1), [command, 14, 12]);
  }
  active.pcm();
  child.stdout.write('11.000 1\n');
  assert.equal(f.children.length, 1);
  assert.deepEqual(f.reports.at(-1), [command, 14, 11]);
  now += 5050;
  child.stdout.write('12.000 0\n');
  assert.ok(active.closed && child.killed);
});

function fakeDevice(t: test.TestContext, latency = .08) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const reports: Array<(lead: number | null) => void> = [];
  const enabled: number[] = [];
  const gains: number[] = [];
  const context = Object.assign(new EventTarget(), {
    currentTime: 10, state: 'running', sinkId: '',
    getOutputTimestamp: () => ({ contextTime: 10 - latency, performanceTime: performance.now() }),
  });
  const track = Object.assign(new EventTarget(), { readyState: 'live', enabled: true, muted: false });
  const gate = { context, gain: { cancelScheduledValues() {}, setValueAtTime(x: number) { gains.push(x); } } };
  const dest = { gain: { value: 1 } };
  const output = { closed: false, gain: dest, destination: dest };
  const worker = { postMessage(_: unknown, ports?: MessagePort[]) { ports?.[0].close(); } };
  const win = {
    location: { protocol: 'file:' },
    postMessage(_: unknown, _target: string, ports: MessagePort[]) { ports[0].close(); },
    coveVoiceOutput: { open(_label: string, report: (lead: number | null) => void) {
      reports.push(report);
      return { close() {}, gain() {}, enable(at: number) { enabled.push(at); }, ticket: 'local' };
    } },
  };
  const previous = ['window', 'GainNode'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, { window: win, GainNode: class {} });
  const session = voiceDeviceSession(output as never, track as never, gate as never, worker as never, () => true);
  t.after(() => {
    session.dispose();
    for (const [key, value] of previous) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  session.ready();
  return { reports, enabled, gains, context, track, session };
}

test('voice retries a transient startup and restores the graph before retrying a lost mixer', t => {
  const { reports, enabled, gains, session } = fakeDevice(t);
  reports[0](null);
  assert.equal(gains.at(-1), 1);
  t.mock.timers.tick(160);
  assert.equal(reports.length, 2);
  reports[0](12);
  assert.equal(enabled.length, 0, 'obsolete callbacks cannot gate the new output');
  reports[1](12);
  assert.equal(gains.at(-1), 0);
  reports[1](null);
  assert.equal(gains.at(-1), 1);
  t.mock.timers.tick(500);
  reports[2](12);
  assert.equal(enabled.length, 2);
  session.dispose();
  reports[2](null);
  t.mock.timers.tick(6000);
  assert.equal(reports.length, 3);
  assert.equal(gains.at(-1), 1);
});

test('device recovery is bounded and respects format changes, muted tracks and slow endpoints', t => {
  const { reports, enabled, track, session } = fakeDevice(t, .012);
  for (let i = 0; i < 5; ++i) {
    reports[i](null);
    t.mock.timers.tick(5000);
  }
  assert.equal(reports.length, 5);
  track.dispatchEvent(new Event('unmute'));
  t.mock.timers.tick(250);
  reports[5](15);
  t.mock.timers.tick(5000);
  assert.equal(reports.length, 6, 'a slower endpoint is not a transient failure');
  assert.deepEqual(enabled, []);
  session.stop();
  session.ready();
  reports[6](null);
  session.stop();
  track.dispatchEvent(new Event('unmute'));
  t.mock.timers.tick(5000);
  assert.equal(reports.length, 7, 'unsupported audio cancels scheduled retries');
  track.muted = true;
  session.ready();
  assert.equal(reports.length, 7);
});

test('a suspended main thread discards its stale PCM without detaching a healthy member', t => {
  const f = fixture(); t.after(f.close);
  const port = f.open(19);
  const child = f.children[0];
  port.pcm();
  child.stdout.write('11.000 1\n');
  f.send(19, 'enable', Date.now() + 90);
  const n = child.packets.length;
  port.pcm(480, 870);
  assert.equal(child.packets.length, n);
  assert.equal(port.closed, false);
  port.pcm();
  assert.equal(child.packets.length, n + 1);
  child.stdout.write('v 0 0 0 0 0\n');
  assert.equal((port.metrics[0] as any).wasapi.expiredSamples, 480);
});

test('isolated stalls retain the selected device but a sustained clock jump returns to the graph', t => {
  const { reports, gains, session } = fakeDevice(t, .055);
  reports[0](12);
  reports[0](120); reports[0](140); reports[0](12);
  assert.equal(gains.at(-1), 0);
  reports[0](120); reports[0](135); reports[0](142);
  assert.equal(gains.at(-1), 1);
  t.mock.timers.tick(150);
  assert.equal(reports.length, 2);
  session.dispose();
});
