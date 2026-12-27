import assert from 'node:assert/strict';
import test from 'node:test';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { RemoteQuicHub } from '../src/features/remote-control/remoteQuicHub';
import { RemoteControlRegistry, sanitizeRemoteControlInput } from '../src/features/remote-control/remoteControl';

test('a missing or disabled WebTransport helper keeps the ordinary input path', () => {
  assert.equal(new RemoteQuicHub('127.0.0.1', 0).enabled, false);
  assert.equal(new RemoteQuicHub('127.0.0.1', 40300, 'absent-helper').enabled, false);
});

test('a compiled helper issues one private ticket per approved endpoint and no ticket after revocation',
  { timeout: 10000 }, async t => {
    const socket = createSocket('udp4');
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    socket.close();
    await once(socket, 'close');
    const hub = new RemoteQuicHub('127.0.0.1', port);
    if (!hub.enabled) {
      assert.notEqual(process.env.COVE_REQUIRE_REMOTE_QUIC, '1');
      return t.skip('optional native WebTransport helper not built');
    }
    t.after(() => hub.close());
    const registry = new RemoteControlRegistry();
    const request = registry.createRequest('room', 'viewer', 'sharer');
    assert.ok(request.ok);
    const approved = registry.respond(request.value.requestId, 'sharer', true);
    assert.ok(approved.ok && approved.value.session);
    const grant = approved.value.session;
    const hooks = {
      current: () => registry.getSession(grant.sessionId) === grant,
      signal() {}, deliver() { assert.fail('unexpected input'); }, unsafe() {},
    };
    assert.equal(await hub.offer(grant, 'other', hooks), undefined);
    const [a, b] = await Promise.all([hub.offer(grant, 'viewer', hooks, true), hub.offer(grant, 'sharer', hooks)]);
    assert.ok(a && b);
    assert.equal(a.probes, 1);
    assert.equal(b.probes, undefined);
    assert.equal(a.port, port);
    assert.match(a.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(b.fingerprint, a.fingerprint);
    assert.notEqual(a.ticket, b.ticket);
    assert.equal(await hub.offer(grant, 'viewer', hooks), undefined);
    registry.stop(grant.sessionId, 'sharer');
    hub.end(grant);
    assert.equal(await hub.offer(grant, 'viewer', hooks), undefined);
    assert.equal(hub.send(grant, { type: 'pointer', x: 0, y: 0 }), false);
  });

test('remote control requires the sharer to accept a short-lived request', () => {
  const ids = ['request-1', 'session-1'];
  const registry = new RemoteControlRegistry(() => ids.shift()!);
  const created = registry.createRequest('room', 'viewer', 'sharer', 1000);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.value.expiresAt, 31_000);
  assert.equal(registry.respond(created.value.requestId, 'viewer', true, 2000).ok, false);
  const accepted = registry.respond(created.value.requestId, 'sharer', true, 2000);
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.value.session?.sessionId, 'session-1');
  assert.equal(registry.authorizeInput('session-1', 'viewer', 2100)?.sharerSocketId, 'sharer');
  assert.equal(registry.authorizeInput('session-1', 'intruder', 2100), null);
  assert.equal(registry.createRequest('room', 'sharer', 'other-sharer', 2200).ok, false);
  assert.equal(registry.createRequest('room', 'other-viewer', 'viewer', 2200).ok, false);
});

test('requests expire, rejection creates no session, and disconnect clears state', () => {
  const ids = ['expired', 'rejected', 'session-request', 'session'];
  const registry = new RemoteControlRegistry(() => ids.shift()!);
  const expired = registry.createRequest('room', 'viewer-a', 'sharer-a', 0);
  assert.equal(expired.ok && registry.respond(expired.value.requestId, 'sharer-a', true, 30_001).ok, false);
  const rejected = registry.createRequest('room', 'viewer-b', 'sharer-b', 40_000);
  assert.equal(rejected.ok, true);
  if (rejected.ok) assert.deepEqual(registry.respond(rejected.value.requestId, 'sharer-b', false, 40_001), {
    ok: true, value: { request: rejected.value, session: null },
  });
  const pending = registry.createRequest('room', 'viewer-c', 'sharer-c', 50_000);
  assert.equal(pending.ok, true);
  if (!pending.ok) return;
  const accepted = registry.respond(pending.value.requestId, 'sharer-c', true, 50_001);
  assert.equal(accepted.ok, true);
  const cleared = registry.clearSocket('viewer-c');
  assert.equal(cleared.sessions.length, 1);
  assert.equal(registry.authorizeInput('session', 'viewer-c', 50_002), null);
});

test('remote input accepts bounded normalized events and rejects unsafe values', () => {
  assert.deepEqual(sanitizeRemoteControlInput({ type: 'pointer', x: 0.25, y: 1 }), { type: 'pointer', x: 0.25, y: 1 });
  assert.deepEqual(sanitizeRemoteControlInput({ type: 'button', button: 'left', down: true, x: 0, y: 0.5 }), { type: 'button', button: 'left', down: true, x: 0, y: 0.5 });
  assert.deepEqual(sanitizeRemoteControlInput({ type: 'wheel', deltaX: 0, deltaY: -120, x: 0.5, y: 0.5 }), { type: 'wheel', deltaX: 0, deltaY: -120, x: 0.5, y: 0.5 });
  assert.deepEqual(sanitizeRemoteControlInput({ type: 'key', code: 'ControlLeft', down: true }), { type: 'key', code: 'ControlLeft', down: true });
  assert.equal(sanitizeRemoteControlInput({ type: 'pointer', x: -1, y: 0 }), null);
  assert.equal(sanitizeRemoteControlInput({ type: 'wheel', deltaX: 0, deltaY: 5000, x: 0.5, y: 0.5 }), null);
  assert.equal(sanitizeRemoteControlInput({ type: 'key', code: 'LaunchMalware', down: true }), null);
});

test('remote input is rate limited per active session', () => {
  const ids = ['request', 'session'];
  const registry = new RemoteControlRegistry(() => ids.shift()!);
  const request = registry.createRequest('room', 'viewer', 'sharer', 0);
  assert.equal(request.ok, true);
  if (!request.ok) return;
  assert.equal(registry.respond(request.value.requestId, 'sharer', true, 1).ok, true);
  for (let index = 0; index < 240; index += 1)
    assert.ok(registry.authorizeInput('session', 'viewer', 100));
  assert.equal(registry.authorizeInput('session', 'viewer', 100), null);
  assert.ok(registry.authorizeInput('session', 'viewer', 1100));
});

test('matching releases survive exhausted input budget without creating an unlimited release bypass', () => {
  const ids = ['request', 'session'];
  const registry = new RemoteControlRegistry(() => ids.shift()!);
  registry.createRequest('room', 'viewer', 'sharer', 0);
  registry.respond('request', 'sharer', true, 1);
  assert.ok(registry.authorizeInput('session', 'viewer', 100, { type: 'key', code: 'ShiftLeft', down: true }));
  assert.ok(registry.authorizeInput('session', 'viewer', 100, { type: 'button', button: 'left', down: true, x: 0, y: 0 }));
  for (let i = 2; i < 240; i++) assert.ok(registry.authorizeInput('session', 'viewer', 100, { type: 'pointer', x: 0, y: 0 }));
  const up = { type: 'key' as const, code: 'ShiftLeft', down: false };
  assert.equal(registry.authorizeInput('session', 'intruder', 100, up), null);
  assert.ok(registry.authorizeInput('session', 'viewer', 100, up));
  assert.equal(registry.authorizeInput('session', 'viewer', 100, up), null);
  assert.ok(registry.authorizeInput('session', 'viewer', 100, { type: 'button', button: 'left', down: false, x: 1, y: 1 }));
  assert.equal(registry.authorizeInput('session', 'viewer', 100, { type: 'key', code: 'KeyA', down: true }), null);
  assert.equal(registry.authorizeInput('session', 'viewer', 100, { type: 'key', code: 'KeyA', down: false }), null);
  registry.stop('session', 'sharer');
  assert.equal(registry.authorizeInput('session', 'viewer', 1100, up), null);
});
