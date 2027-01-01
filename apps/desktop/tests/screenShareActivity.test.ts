import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { registerScreenShareActivity } from '../electron/screen-share-activity';
import { acquireNativeScreenRendererActivity } from '../electron/native-screen-renderer-activity';

function fixture(previous = true) {
  let policy = previous, trusted = true;
  const writes: boolean[] = [];
  const target = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    getBackgroundThrottling: () => policy,
    setBackgroundThrottling: (value: boolean) => { policy = value; writes.push(value); } });
  const ipc = new EventEmitter();
  const dispose = registerScreenShareActivity(ipc as any, () => trusted);
  return { target, ipc, dispose, writes, policy: () => policy, untrust: () => { trusted = false; },
    send: (id: unknown, enabled: unknown) => ipc.emit('cove:screen-share:activity', { sender: target }, id, enabled) };
}

test('browser sharing disables throttling until its own release and leaves idle policy unchanged', () => {
  const f = fixture();
  assert.equal(f.policy(), true);
  f.send(1, true); f.send(1, true);
  assert.equal(f.policy(), false);
  f.send(1, false); f.send(1, false);
  assert.equal(f.policy(), true);
  assert.deepEqual(f.writes, [false, true]);
  f.dispose();
});

test('late release cannot undo the successor and native failure cannot undo browser ownership', () => {
  const f = fixture();
  f.send(1, true); f.send(2, true); f.send(1, false);
  assert.equal(f.policy(), false);
  const native = acquireNativeScreenRendererActivity(f.target)!;
  native();
  assert.equal(f.policy(), false, 'native retirement leaves the screen publication active');
  f.send(2, false);
  assert.equal(f.policy(), true);
  assert.deepEqual(f.writes, [false, true]);
  f.dispose();
});

test('navigation, renderer failure, destruction and app disposal release screen activity', () => {
  for (const event of ['did-start-navigation', 'render-process-gone', 'destroyed', 'dispose']) {
    const f = fixture(); f.send(1, true);
    f.target.emit('did-start-navigation', {}, '', false, false);
    assert.equal(f.policy(), false, 'subframe navigation does not end screen sharing');
    f.target.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true }, '#/room/2', true, true);
    f.target.emit('did-start-navigation', {}, '#/room/3', true, true);
    assert.equal(f.policy(), false, 'same-document hash navigation does not end screen sharing');
    if (event === 'dispose') f.dispose();
    else if (event === 'did-start-navigation') f.target.emit(event, {}, '', false, true);
    else f.target.emit(event);
    assert.equal(f.policy(), true);
    assert.equal(f.target.listenerCount('destroyed'), 0);
    assert.equal(f.target.listenerCount('render-process-gone'), 0);
    assert.equal(f.target.listenerCount('did-start-navigation'), 0);
    f.dispose();
  }
});

test('invalid or untrusted messages do not change renderer scheduling', () => {
  const f = fixture();
  for (const [id, enabled] of [[0, true], [-1, true], [1.5, true], ['1', true], [1, 'true'], [Infinity, true]])
    f.send(id, enabled);
  f.untrust(); f.send(1, true);
  assert.deepEqual(f.writes, []);
  f.dispose();
});

test('a pre-existing unthrottled renderer remains unchanged after sharing', () => {
  const f = fixture(false); f.send(1, true); f.send(1, false); f.dispose();
  assert.equal(f.policy(), false); assert.deepEqual(f.writes, []);
});

test('playback clock follows only the trusted renderer and survives a playback handover', () => {
  for (const end of ['closed', 'did-start-navigation', 'render-process-gone', 'destroyed', 'dispose']) {
    const ipc = new EventEmitter();
    const target = Object.assign(new EventEmitter(), { getOSProcessId: () => 301 });
    const calls: number[] = [];
    let trusted = false;
    const dispose = registerScreenShareActivity(ipc as any, () => trusted, id => {
      calls.push(id);
      return { close: () => calls.push(-id) };
    });
    const signal = (id: number, enabled: boolean) =>
      ipc.emit('cove:screen-share:audio-clock', { sender: target }, id, enabled, 5000);
    signal(27, true);
    trusted = true;
    signal(0, true);
    assert.deepEqual(calls, []);
    signal(42, true); signal(42, true); signal(43, true); signal(42, false);
    assert.deepEqual(calls, [301]);
    if (end === 'closed') signal(43, false);
    else if (end === 'dispose') dispose();
    else target.emit(end, {}, '', false, true);
    dispose(); signal(43, false);
    assert.deepEqual(calls, [301, -301]);
    assert.equal(ipc.listenerCount('cove:screen-share:audio-clock'), 0);
    assert.equal(target.listenerCount('destroyed'), 0);
  }
});

test('an unavailable native timing policy leaves rendering and input intact', () => {
  const ipc = new EventEmitter();
  const target = Object.assign(new EventEmitter(), { getOSProcessId: () => 301 });
  const dispose = registerScreenShareActivity(ipc as any, () => true, () => { throw new Error('unavailable'); });
  ipc.emit('cove:screen-share:audio-clock', { sender: target }, 11, true);
  assert.equal(target.listenerCount('render-process-gone'), 0);
  dispose();
});
