import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as childProcess from 'node:child_process';
import * as util from 'node:util';
import * as path from 'node:path';
import { PcmChunkQueue, SCREEN_PCM_QUEUE_MAX_BYTES } from '../electron/pcmChunkQueue';
import { ScreenPcmReader } from '../electron/windowsScreenAudioCapture';

function harness(legacy = false, profile: 'application' | 'screen' = 'application') {
  const intervalDelays: number[] = [];
  let tick = () => {};
  let callback = (_: Buffer) => {};
  let silent = (_: number) => {};
  const callbacks: ((chunk: Buffer) => void)[] = [];
  let stops = 0;
  const sent: any[][] = [];
  let destroyed = false;
  const owner = { send(...args: any[]) { sent.push(args); }, isDestroyed: () => destroyed };
  const compiled = ts.transpileModule(readFileSync(new URL('../electron/application-audio.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const exports: any = {};
  runInNewContext(compiled, { exports, Buffer, Uint8Array, console, setTimeout, clearTimeout,
    __dirname: '/desktop/dist-electron',
    process: { platform: 'win32', env: legacy ? { COVE_AUDIO_LATENCY_PROFILE: 'legacy' } : {} },
    setInterval(fn: () => void, delay: number) { tick = fn; intervalDelays.push(delay); return 1; }, clearInterval() { tick = () => {}; },
    require(name: string) {
      if (name === 'child_process') return childProcess;
      if (name === 'util') return util;
      if (name === 'node:path') return path;
      if (name === 'electron') return { app: { isPackaged: false } };
      if (name === './pcmChunkQueue') return { PcmChunkQueue, SCREEN_PCM_QUEUE_MAX_BYTES };
      if (name === './windowsScreenAudioCapture') return { WindowsScreenAudioCapture: class {
        async start(_pid: number, cb: (chunk: Buffer) => void, onSilence: (frames: number) => void) {
          callback = cb;
          silent = onSilence;
          callbacks.push(cb);
        }
        stop() { stops++; }
      } };
      if (name === 'loopback-capture') return { LoopbackCapture: class {
        start(_pid: number, _include: boolean, cb: (chunk: Buffer) => void) { callback = cb; callbacks.push(cb); }
        stop() { stops++; }
      } };
      throw new Error(name);
    },
  });
  const controller = new exports.ApplicationAudioCaptureController('test:chunk', profile);
  const start = () => controller.startExcludingProcess(owner, 1234);
  start();
  return { controller, owner, sent, intervalDelays, start, callbacks, get stops() { return stops; },
    silence: (frames: number) => silent(frames),
    push: (frames: number, byte: number) => callback(Buffer.alloc(frames * 4, byte)),
    tick: () => tick(), destroy: () => { destroyed = true; },
  };
}

function screenPort() {
  const events = new EventEmitter();
  const sent: any[] = [];
  let closed = false;
  return Object.assign(events, {
    sent, start() {}, postMessage(data: unknown) { sent.push(data); },
    confirm(data: unknown) { events.emit('message', { data }); },
    close() { if (!closed) { closed = true; events.emit('close'); } },
    isClosed: () => closed,
  });
}

test('screen PCM hands off between packets without reordering or granting two credits', () => {
  const h = harness(false, 'screen'), p = screenPort();
  h.push(480, 2);
  h.controller.attachScreenPort(h.owner, h.controller.screenSession, p);
  h.push(480, 3);
  p.confirm('reading');
  assert.equal(p.sent.length, 0);
  h.controller.acknowledge(h.owner, h.sent[0][2]);
  assert.deepEqual(p.sent, ['ready']);
  h.push(480, 4);
  p.confirm('reading');
  const [pcm, id] = p.sent[1];
  assert.equal(pcm.length, 3840);
  assert.equal(pcm[0], 3);
  assert.equal(pcm[1920], 4);
  h.push(480, 5);
  h.controller.acknowledge(h.owner, id);
  p.confirm(id - 1);
  assert.equal(p.sent.length, 2);
  p.confirm(id);
  assert.equal(p.sent.length, 3);
  assert.equal(p.sent[2][0][0], 5);
  h.controller.stop();
  assert.ok(p.isClosed());
  assert.equal(h.sent.length, 1);
});

test('a closed screen port releases queued audio only to the same live publication', () => {
  const h = harness(false, 'screen'), p = screenPort();
  const session = h.controller.screenSession;
  h.controller.attachScreenPort(h.owner, session, p);
  p.confirm('reading');
  h.push(480, 1);
  h.push(480, 2);
  p.close();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][1][0], 2);
  h.controller.stop();
  h.start();
  assert.notEqual(session, h.controller.screenSession);
  const stale = screenPort();
  h.controller.attachScreenPort(h.owner, session, stale);
  assert.ok(stale.isClosed());
  h.push(480, 7);
  const seq = h.sent.at(-1)[2];
  p.confirm(seq);
  h.push(480, 8);
  assert.equal(h.sent.length, 2);
  h.controller.acknowledge(h.owner, seq);
  assert.equal(h.sent[2][1][0], 8);
  h.controller.stop();
});

test('only one live screen capture owner can attach a writer', () => {
  const voice = harness(), v = screenPort();
  voice.controller.attachScreenPort(voice.owner, voice.controller.screenSession, v);
  assert.ok(v.isClosed());
  const h = harness(false, 'screen'), p = screenPort();
  const id = h.controller.screenSession;
  for (const [owner, session] of [[{}, id], [h.owner, ''], [h.owner, undefined], [h.owner, id+1]]) {
    const stale = screenPort();
    h.controller.attachScreenPort(owner, session, stale);
    assert.ok(stale.isClosed());
  }
  h.controller.attachScreenPort(h.owner, id, p);
  const duplicate = screenPort();
  h.controller.attachScreenPort(h.owner, id, duplicate);
  assert.ok(duplicate.isClosed());
  h.push(480, 1);
  h.controller.stop();
  assert.ok(p.isClosed());
  p.confirm('reading');
  assert.equal(h.sent.length, 0);
});

test('a screen port closed before the last UI acknowledgement cannot cancel it', () => {
  const h = harness(false, 'screen'), p = screenPort();
  h.push(480, 1);
  h.controller.attachScreenPort(h.owner, h.controller.screenSession, p);
  h.push(480, 2);
  p.close();
  assert.equal(h.sent.length, 1);
  h.controller.acknowledge(h.owner, h.sent[0][2]);
  assert.equal(h.sent[1][1][0], 2);
  h.controller.stop();
});

test('a timed out or failed screen port routes untouched PCM to the existing callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const ready of [true, false]) {
    const h = harness(false, 'screen'), p = screenPort();
    h.controller.attachScreenPort(h.owner, h.controller.screenSession, p);
    if (ready) p.confirm('reading');
    p.postMessage = () => { throw Error('detached'); };
    h.push(480, 7);
    if (!ready) {
      assert.equal(h.sent.length, 0);
      t.mock.timers.tick(500);
    }
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0][1][0], 7);
    assert.ok(p.isClosed());
    h.controller.stop();
  }
});

test('adaptive capture flushes at 10 ms with one credit and drops stale pending PCM during UI stalls', () => {
  const h = harness();
  assert.deepEqual(h.intervalDelays, [10]);
  h.push(480, 1); h.tick();
  const firstSequence = h.sent[0][2];
  assert.equal(h.sent.length, 1);
  for (let i = 0; i < 100; i++) { h.push(480, i + 2); h.tick(); }
  assert.equal(h.sent.length, 1, 'a blocked renderer must not grow IPC messages');
  h.controller.acknowledge({}, firstSequence);
  h.controller.acknowledge(h.owner, firstSequence + 1);
  assert.equal(h.sent.length, 1);
  h.controller.acknowledge(h.owner, firstSequence);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1][1].byteLength, 5760 * 4);
  assert.ok(h.sent[1][1].slice(-1920).every((v: number) => v === 101));
});

test('late ACK and old native callback after stop/restart cannot mutate the new capture', () => {
  const h = harness();
  h.push(480, 1); h.tick();
  const old = h.sent[0][2];
  h.controller.stop(); h.start();
  h.callbacks[0](Buffer.alloc(480 * 4, 9)); h.tick();
  assert.equal(h.sent.length, 1, 'old native callbacks must not enter new capture');
  h.push(480, 2); h.tick();
  const current = h.sent[1][2];
  assert.notEqual(current, old);
  h.push(480, 3);
  h.controller.acknowledge(h.owner, old);
  assert.equal(h.sent.length, 2);
  h.controller.acknowledge(h.owner, current);
  assert.equal(h.sent.length, 3);
  h.destroy(); h.tick();
  assert.equal(h.stops, 2);
});

test('legacy profile preserves 40 ms transport and requires no ACK', () => {
  const h = harness(true);
  assert.deepEqual(h.intervalDelays, [40]);
  h.push(480, 1); h.tick(); h.push(480, 2); h.tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0].length, 2);
});

test('screen capture retains a 240 ms PCM burst behind the renderer ACK and includes silent frames', () => {
  const h = harness(false, 'screen');
  h.push(480, 1);
  h.tick();
  const sequence = h.sent[0][2];
  for (let i = 0; i < 23; i++) h.push(480, i + 2);
  h.silence(480);
  h.tick();
  assert.equal(h.sent.length, 1);
  h.controller.acknowledge(h.owner, sequence);
  const caughtUp = h.sent[1][1] as Uint8Array;
  assert.equal(caughtUp.byteLength, 24 * 480 * 4);
  assert.equal(caughtUp[0], 2);
  assert.equal(caughtUp[23 * 480 * 4 - 1], 24);
  assert.ok(caughtUp.subarray(-480 * 4).every(byte => byte === 0));
});

function nativePacket(position: bigint, frames: number, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(16);
  header.writeBigUInt64LE(position);
  header.writeUInt32LE(frames, 8);
  header.writeUInt32LE(payload.length, 12);
  return Buffer.concat([header, payload]);
}

test('Windows audio records can share a pipe read or be split across a 64-bit position and PCM', () => {
  const offset = 0x81234567ffffff80n;
  const first = Buffer.from(Array.from({ length: 480 * 4 }, (_, index) => (index * 23) & 255));
  const last = Buffer.from(first).reverse();
  const stream = Buffer.concat([Buffer.from('COVEPCM1'),
    nativePacket(offset, 480, first), nativePacket(offset + 480n, 960),
    nativePacket(offset + 1440n, 480, last)]);
  for (const width of [stream.length, 1936, 13]) {
    const events: (number | Buffer | string)[] = [];
    const reader = new ScreenPcmReader(() => events.push('ready'),
      chunk => events.push(Buffer.from(chunk)), frames => events.push(frames));
    for (let at = 0; at < stream.length; at += width) reader.write(stream.subarray(at, at + width));
    assert.deepEqual(events, ['ready', first, 960, last]);
  }
});

test('Windows packets retain quiet PCM and cover silent packets and gaps at their sample positions', () => {
  const queue = new PcmChunkQueue(96);
  let ready = 0;
  const reader = new ScreenPcmReader(() => { ready++; }, pcm => queue.push(pcm), frames => queue.pushSilence(frames));
  const quiet = Buffer.from([6, 0, 250, 255]);
  const audible = Buffer.from([32, 14, 32, 14]);
  const stream = Buffer.concat([Buffer.from('COVEPCM1'), nativePacket(100n, 1, quiet),
    nativePacket(101n, 2), nativePacket(105n, 1, audible)]);
  for (let offset = 0; offset < stream.length; offset += 7) reader.write(stream.subarray(offset, offset + 7));
  assert.equal(ready, 1);
  assert.deepEqual(Buffer.from(queue.drain()!), Buffer.concat([quiet, Buffer.alloc(16), audible]));
  assert.equal(queue.droppedFrames, 0);
  assert.throws(() => reader.write(nativePacket(105n, 1, audible)), /采样位置回退/);
});
