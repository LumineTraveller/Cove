import test from 'node:test';
import assert from 'node:assert/strict';
import { udpMediaOptions, UdpMediaUnavailable } from '../src/udpMedia';

test('older servers can advertise TCP first, but only UDP enters media negotiation', () => {
  const v4 = { protocol: 'udp', address: '127.0.0.1', port: 41000 };
  const v6 = { protocol: 'udp', address: '::1', port: 41000 };
  const options = {
    id: 'screen', iceRestart: { version: 1 }, dtlsParameters: { role: 'auto' },
    iceCandidates: [{ protocol: 'tcp', priority: 99 }, v4, v6],
  };
  const next = udpMediaOptions(options);
  assert.deepEqual(next, { ...options, iceCandidates: [v4, v6] });
  assert.equal(options.iceCandidates.length, 3);
  assert.deepEqual(udpMediaOptions(next), next);
});

test('a missing UDP route fails before creating a peer connection', () => {
  for (const iceCandidates of [undefined, [], [{ protocol: 'tcp' }], [null, {}]])
    assert.throws(() => udpMediaOptions({ iceCandidates }), UdpMediaUnavailable);
});
