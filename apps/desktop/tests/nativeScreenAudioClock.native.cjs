// Run with node --expose-gc nativeScreenAudioClock.native.cjs ADDON.node.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');

test('a screen audio clock owns only its child and restores the prior policy', {
  skip: process.platform !== 'win32' || !process.argv[2],
}, async t => {
  const addon = require(path.resolve(process.argv[2]));
  assert.throws(() => addon.acquireAudioClock(process.pid), /invalid_child_pid/);
  assert.throws(() => addon.acquireAudioClock('renderer'), /invalid_child_pid/);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready")'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exited; });
  await once(child.stdout, 'data');
  const first = addon.acquireAudioClock(child.pid);
  if (!first) { t.skip('timer policy unavailable or explicitly managed'); return; }
  assert.equal(addon.acquireAudioClock(child.pid), undefined);
  assert.throws(() => first.close.call({}), /invalid_audio_clock/);
  first.close();
  assert.equal(addon.acquireAudioClock(child.pid) !== undefined, true);
  if (!global.gc) return;
  for (let i = 0; i < 4; i++) {
    global.gc();
    await new Promise(resolve => setImmediate(resolve));
  }
  const replacement = addon.acquireAudioClock(child.pid);
  assert.ok(replacement);
  first.close();
  assert.equal(addon.acquireAudioClock(child.pid), undefined);
  replacement.close();
});
