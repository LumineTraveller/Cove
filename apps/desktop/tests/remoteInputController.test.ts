import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { RemoteInputQueue } from '../electron/remote-input-queue';
import * as remoteKeys from '../electron/remote-control-keys';
import type { RemoteShortcutCapture } from '../electron/remote-shortcut-capture';
import * as remoteInput from '@cove/client-core';
import { HIGHER_INTEGRITY_NOTICE } from '../electron/remote-control-activation';
import type { RemoteInputController } from '../electron/remote-control';

// Run the production controller with fake process pipes: no Windows input is
// injected, and readiness/exit ordering can be controlled deterministically.
const compiled = ts.transpileModule(fs.readFileSync(new URL('../electron/remote-control.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children: ReturnType<typeof child>[] = [];
  const failures: string[] = [];
  function child() {
    const writes: any[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      writableLength: 0,
      write(line: string) { writes.push(JSON.parse(line)); return true; },
      end(line: string) { writes.push(JSON.parse(line)); },
    });
    const proc = Object.assign(new EventEmitter(), {
      stdin, stdout: new EventEmitter(), stderr: { resume() {} },
      exitCode: null as number | null, killed: false,
      kill() { proc.killed = true; },
      ready() { proc.stdout.emit('data', Buffer.from('{"ready":true}\n')); },
      ack(seq: number) { proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ seq })}\n`)); },
      close() { proc.exitCode = 0; proc.emit('exit', 0); proc.emit('close', 0); },
      writes,
    });
    children.push(proc);
    return proc;
  }
  const module = { exports: {} as { RemoteInputController: typeof RemoteInputController } };
  vm.runInNewContext(compiled, {
    exports: module.exports,
    require: (name: string) => {
      if (name === 'electron') return { app: { isPackaged: false, getAppPath: () => '/app' } };
      if (name === 'child_process') return { spawn: child };
      if (name === 'fs') return { existsSync: () => true };
      if (name === 'path') return path;
      if (name === './remote-input-queue') return { RemoteInputQueue };
      if (name === '@cove/client-core') return remoteInput;
      if (name === './remote-control-activation') return { HIGHER_INTEGRITY_NOTICE };
      throw new Error(`Unexpected dependency: ${name}`);
    },
    process: { platform: 'win32', pid: 123 }, Buffer,
    setTimeout, clearTimeout,
  });
  const modes: [string, boolean][] = [];
  const controller = new module.exports.RemoteInputController(reason => failures.push(reason),
    (id, relative) => modes.push([id, relative]));
  t.after(() => { controller.stop(); children.forEach(proc => proc.close()); });
  return { controller, children, failures, modes };
}

const key = { type: 'key' as const, code: 'KeyA', down: true };

test('a stalled, retired or blurred foreground checker cannot leave a press alive or release its successor', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const code = ts.transpileModule(fs.readFileSync(new URL('../electron/remote-shortcut-capture.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const writes: string[] = [];
  const child = () => Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { writable: true, write(line: string) { writes.push(line); }, end() {} }),
    stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stderr: { resume() {} }, exitCode: null, kill() {},
  });
  let proc = child();
  const module = { exports: {} as { RemoteShortcutCapture: typeof RemoteShortcutCapture } };
  vm.runInNewContext(code, {
    exports: module.exports, process: { platform: 'win32', pid: 123 },
    require: (id: string) => {
      if (id === 'electron') return { app: { isPackaged: false, getAppPath: () => '/app' } };
      if (id === 'node:child_process') return { spawn: () => proc };
      if (id === 'node:fs') return { existsSync: () => true };
      if (id === 'node:path') return path;
      if (id === './remote-control-keys') return remoteKeys;
      throw Error(id);
    }, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const capture = new module.exports.RemoteShortcutCapture();
  const released: string[] = [];
  const release = (id: string) => { released.push(id); };
  const start = () => {
    proc = child();
    capture.start(Buffer.alloc(8, 1), true, () => {}, release);
    proc.stdout.emit('data', 'ready\n');
    capture.observe({ code: 'KeyE', down: true, repeat: false });
    t.mock.timers.tick(60);
  };
  start();
  const old = proc;
  assert.deepEqual(writes, ['69\n']);
  t.mock.timers.tick(801);
  assert.deepEqual(released, ['KeyE']);
  start();
  old.stdout.emit('data', 'held 0\n');
  old.emit('exit', 1);
  proc.stdout.emit('data', 'held 1\n');
  assert.deepEqual(released, ['KeyE']);
  proc.emit('exit', 1);
  assert.deepEqual(released, ['KeyE', 'KeyE']);
  start();
  capture.stop(release);
  t.mock.timers.tick(1000);
  assert.deepEqual(released, ['KeyE', 'KeyE', 'KeyE']);
  assert.equal(writes.length, 3);
});
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

test('only the current desktop helper can change the mouse mode', async t => {
  const { children, controller, modes } = harness(t);
  const mode = (index: number, value: unknown) =>
    children[index].stdout.emit('data', Buffer.from(JSON.stringify({ relativeMouse: value }) + '\n'));
  const first = controller.setActive('session-one');
  children[0].ready(); await first;
  mode(0, true);
  controller.stop(); children[0].close();
  const second = controller.setActive('session-two', 1);
  children[1].ready(); await second;
  mode(0, true); mode(1, 'true'); mode(1, true); mode(1, false);
  controller.stop(); mode(1, true);
  assert.deepEqual(modes, [['session-two', true], ['session-two', false]]);
});

test('desktop input requires negotiation and only normalized fields reach the Windows pipe', async t => {
  const h = harness(t);
  const move = {type:'pointer',relative:1,x:-46,y:15} as const;
  const first = h.controller.setActive('session-one');
  h.children[0].ready(); await first;
  assert.equal(h.controller.send('session-one',move),false);
  h.controller.stop();
  h.children[0].close();
  const next = h.controller.setActive('session-two',1);
  const proc = h.children[1];
  proc.ready(); await next;
  assert.equal(h.controller.send('session-two',{...move,x:NaN}),false);
  assert.equal(h.controller.send('session-two',{...move,x:4.5}),false);
  assert.equal(h.controller.send('session-two',{...move,seq:999,button:'right'} as any),true);
  proc.ack(1);
  assert.equal(h.controller.send('session-two',{type:'held',keys:['KeyA','KeyA'],buttons:0}),false);
  assert.equal(h.controller.send('session-two',{type:'held',keys:['KeyA'],buttons:1}),true);
  assert.deepEqual(proc.writes,[{...move,seq:1},{type:'held',keys:['KeyA'],buttons:1,seq:2}]);
});

test('a protected desktop pauses the session and discards old inputs before resuming on the same helper', async t => {
  const h = harness(t);
  const ready = h.controller.setActive('session-one');
  const proc = h.children[0];
  proc.ready();
  assert.equal(await ready, true);
  assert.equal(h.controller.send('session-one', key), true);
  assert.equal(h.controller.send('session-one', { type: 'pointer', x: 1, y: 1 }), true);
  proc.stdout.emit('data', Buffer.from('{"desktopPaused":true}\n{"seq":1}\n'));
  assert.equal(h.controller.send('session-one', { ...key, code: 'KeyB' }), true);
  t.mock.timers.tick(4000);
  assert.equal(proc.writes.length, 1);
  assert.deepEqual(h.failures, []);
  proc.stdout.emit('data', Buffer.from('{"desktopPaused":false}\n'));
  assert.equal(h.controller.send('session-one', key), true, 'a held-key repeat is dropped');
  assert.equal(h.controller.send('session-one', { ...key, code: 'KeyB' }), true, 'a press made while paused is not replayed');
  h.controller.send('session-one', { ...key, down: false });
  h.controller.send('session-one', key);
  assert.deepEqual(proc.writes, [{ ...key, seq: 1 }, { ...key, seq: 2 }]);
  proc.ack(2);
  assert.equal(h.children.length, 1);
});

test('a confirmed higher-integrity window stops input with a local Windows authorization message', async t => {
  const h = harness(t);
  const ready = h.controller.setActive('session-one');
  const proc = h.children[0];
  proc.ready();
  assert.equal(await ready, true);
  assert.equal(h.controller.send('session-one', key), true);
  proc.stdout.emit('data', Buffer.from('{"error":true,"reason":"higher_integrity_window"}\n'));
  assert.match(h.failures[0], /被控方以管理员身份/);
  assert.equal(h.controller.send('session-one', key), false);
  assert.deepEqual(proc.writes.at(-1), { type: 'stop' });
});

test('controller buffers until ready and revocation discards pending input without restarting', async t => {
  const h = harness(t);
  const ready = h.controller.setActive('session-one');
  const proc = h.children[0];
  assert.equal(h.controller.send('session-one', key), true);
  assert.equal(proc.writes.length, 0);
  proc.ready();
  assert.equal(await ready, true);
  assert.equal(proc.writes[0].seq, 1);
  h.controller.send('session-one', { ...key, down: false });
  await h.controller.setActive(null);
  proc.ack(1);
  proc.stdin.emit('drain');
  assert.deepEqual(proc.writes, [{ ...key, seq: 1 }, { type: 'stop' }]);
  assert.equal(h.controller.send('session-one', key), false);
  proc.close();
  assert.equal(h.children.length, 1);
  assert.equal(h.failures.length, 0);
});

test('new helper cannot inject until the old helper has finished releasing its pressed state', async t => {
  const h = harness(t);
  const first = h.controller.setActive('session-one');
  h.children[0].ready();
  assert.equal(await first, true);
  h.controller.send('session-one', key);
  const second = h.controller.setActive('session-two');
  const next = h.children[1];
  h.controller.send('session-two', key);
  next.ready();
  await flush();
  assert.equal(next.writes.length, 0);
  assert.deepEqual(h.children[0].writes.at(-1), { type: 'stop' });
  h.children[0].close();
  assert.equal(await second, true);
  assert.equal(next.writes[0].seq, 1);
  assert.equal(h.failures.length, 0);
});

test('stop before ready rejects the pending activation and late ready cannot inject', async t => {
  const h = harness(t);
  const ready = h.controller.setActive('session-one');
  const proc = h.children[0];
  h.controller.send('session-one', key);
  h.controller.stop();
  proc.ready();
  assert.equal(await ready, false);
  assert.deepEqual(proc.writes, [{ type: 'stop' }]);
});

test('helper timeout, execution failure and late EPIPE fail closed exactly once', async t => {
  const h = harness(t);
  const first = h.controller.setActive('session-one');
  t.mock.timers.tick(2000);
  assert.equal(await first, false);
  assert.equal(h.failures.length, 1);
  h.children[0].stdin.emit('error', new Error('EPIPE'));
  h.children[0].close();
  const second = h.controller.setActive('session-two');
  h.children[1].ready();
  assert.equal(await second, true);
  h.children[1].stdout.emit('data', Buffer.from('{"error":true}\n'));
  assert.equal(h.controller.send('session-two', key), false);
  h.children[1].stdin.emit('error', new Error('EPIPE'));
  assert.equal(h.failures.length, 2);
});
