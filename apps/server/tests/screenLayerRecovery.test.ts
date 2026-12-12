import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { type TestContext } from 'node:test';
import { watchScreenLayers } from '../src/features/media/screenLayerRecovery';

function fixture(t: TestContext, type = 'svc') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5_000 });
  const changes: number[] = [];
  const link = {
    availableOutgoingBitrate: 2_000_000, minOutgoingBitrate: 0, maxOutgoingBitrate: 0, rtpPacketLossSent: 0,
  };
  const send = { fractionLost: 0, packetCount: 90, score: 10, roundTripTime: 15 };
  const source = { bitrateByLayer: { '0.0': 3_000_000, '0.1': 5_800_000 } };
  const receiver = {
    closed: false, paused: false, producerPaused: false, type, observer: new EventEmitter(),
    preferredLayers: { temporalLayer: 0 },
    currentLayers: undefined as { temporalLayer: number } | undefined,
    async getStats() { return [send]; },
  };
  const transport = {
    closed: false,
    async getStats() { return [link]; },
    async setMinOutgoingBitrate(value: number) {
      changes.push(value);
      link.minOutgoingBitrate = value;
    },
  };
  const producer = {
    appData: { type: 'screen' }, paused: false, closed: false,
    rtpParameters: { codecs: [{ mimeType: 'video/AV1' }], encodings: [{ scalabilityMode: 'L1T2' }] },
    async getStats() { return [source]; },
  };
  const soleVideo = { current: true };
  watchScreenLayers(transport as never, producer as never, receiver as never, () => soleVideo.current);
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { link, send, source, receiver, transport, producer, changes, soleVideo, tick };
}

test('missing AV1 layers borrow only the base layer and release it after the short probe', async t => {
  const s = fixture(t);
  s.receiver.currentLayers = { temporalLayer: 1 };
  await s.tick(500);
  s.receiver.currentLayers = undefined;
  s.receiver.observer.emit('layerschange');
  await s.tick(499);
  assert.deepEqual(s.changes, []);
  await s.tick(1);
  assert.deepEqual(s.changes, [3_460_000]);
  s.receiver.currentLayers = { temporalLayer: 0 };
  s.receiver.observer.emit('layerschange', s.receiver.currentLayers);
  await s.tick(1_800);
  assert.deepEqual(s.changes, [3_460_000, 0]);
  await s.tick(10_000);
  assert.equal(s.changes.length, 2);
});

test('an explicit cap remains authoritative and its removal lets the base layer recover', async t => {
  const s = fixture(t);
  s.link.maxOutgoingBitrate = 2_000_000;
  await s.tick(1_500);
  assert.deepEqual(s.changes, []);
  s.link.maxOutgoingBitrate = 5_000_000;
  await s.tick(500);
  assert.ok(s.changes[0] > 0 && s.changes[0] <= s.link.maxOutgoingBitrate);
  s.link.rtpPacketLossSent = .1;
  await s.tick(300);
  assert.equal(s.changes.at(-1), 0);
  await s.tick(7_000);
  assert.equal(s.changes.length, 2);
});

test('a desktop wanting both temporal layers can resume without splitting a reference group', async t => {
  const s = fixture(t);
  s.receiver.preferredLayers.temporalLayer = 1;
  await s.tick(500);
  assert.deepEqual(s.changes, [6_596_000]);
  s.receiver.paused = true;
  s.receiver.observer.emit('pause');
  await s.tick(0);
  assert.deepEqual(s.changes, [6_596_000, 0]);
});

test('a missing layer is rechecked after stats resolve and cannot disturb recovered video', async t => {
  const s = fixture(t);
  let resume!: () => void;
  s.producer.getStats = async () => {
    await new Promise<void>(resolve => { resume = resolve; });
    return [s.source];
  };
  await s.tick(500);
  s.receiver.currentLayers = { temporalLayer: 1 };
  s.receiver.observer.emit('layerschange', s.receiver.currentLayers);
  resume();
  await s.tick(0);
  assert.deepEqual(s.changes, []);
});

test('no change for a shared transport, unproven path, loss, high RTT or an oversized layer', async t => {
  const s = fixture(t);
  const cases = [
    [s.soleVideo, 'current', false], [s.link, 'minOutgoingBitrate', 100_000],
    [s.link, 'availableOutgoingBitrate', 5_000_000], [s.link, 'rtpPacketLossSent', .03],
    [s.send, 'packetCount', 0], [s.send, 'fractionLost', 12], [s.send, 'score', 6],
    [s.send, 'roundTripTime', 250], [s.source.bitrateByLayer, '0.0', 15_000_000],
  ] as const;
  for (const [obj, key, value] of cases) {
    const prior = Reflect.get(obj, key);
    Reflect.set(obj, key, value);
    await s.tick(1_000);
    Reflect.set(obj, key, prior);
  }
  assert.deepEqual(s.changes, []);
});

test('closing during an asynchronous probe cannot leave a reservation behind', async t => {
  const s = fixture(t);
  let complete!: () => void;
  const original = s.transport.setMinOutgoingBitrate;
  s.transport.setMinOutgoingBitrate = async value => {
    if (value) await new Promise<void>(resolve => { complete = resolve; });
    await original(value);
  };
  await s.tick(500);
  s.receiver.closed = true;
  s.receiver.observer.emit('close');
  complete();
  await s.tick(0);
  assert.equal(s.changes.length, 2);
  assert.equal(s.changes[1], 0);
  await s.tick(10_000);
  assert.equal(s.changes.length, 2);
});

test('closing does not clear another owner’s bandwidth floor', async t => {
  const s = fixture(t);
  await s.tick(500);
  s.link.minOutgoingBitrate = 500_000;
  s.receiver.closed = true;
  s.receiver.observer.emit('close');
  await s.tick(0);
  assert.equal(s.changes.length, 1);
  assert.equal(s.link.minOutgoingBitrate, 500_000);
});

test('ordinary non-layered screen consumers do not request a minimum', async t => {
  const s = fixture(t, 'simple');
  await s.tick(1_000);
  assert.deepEqual(s.changes, []);
});

test('a failed status read retries release without resetting a newer reservation', async t => {
  const s = fixture(t);
  await s.tick(500);
  const stats = s.transport.getStats;
  s.transport.getStats = async () => { throw new Error('temporary failure'); };
  s.receiver.closed = true;
  s.receiver.observer.emit('close');
  await s.tick(0);
  assert.deepEqual(s.changes, [3_460_000]);
  s.link.minOutgoingBitrate = 500_000;
  s.transport.getStats = stats;
  await s.tick(500);
  assert.deepEqual(s.changes, [3_460_000]);
  assert.equal(s.link.minOutgoingBitrate, 500_000);
});

test('a temporary failure to clear a probe does not leave a bitrate floor behind', async t => {
  const s = fixture(t);
  await s.tick(500);
  const set = s.transport.setMinOutgoingBitrate;
  s.transport.setMinOutgoingBitrate = async () => { throw new Error('worker busy'); };
  s.receiver.paused = true;
  s.receiver.observer.emit('pause');
  await s.tick(0);
  s.transport.setMinOutgoingBitrate = set;
  await s.tick(500);
  assert.deepEqual(s.changes, [3_460_000, 0]);
});
