import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openScreenWorker, screenWorkerPath } from '../src/features/media/screenWorker';

test('only select the worker built for this runtime, and respect a configured executable', t => {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(path.join(temp, 'cove-screen-worker-'));
  t.after(() => {
    if (realpathSync(root) === root && path.dirname(root) === temp) rmSync(root, { recursive: true });
  });
  for (const packaged of [false, true]) {
    const server = path.join(root, packaged ? 'app.asar' : 'server');
    const dir = packaged ? server + '.unpacked' : server;
    const stock = path.join(dir, 'node_modules', 'mediasoup', 'worker', 'out', 'Release', 'mediasoup-worker.exe');
    const binary = path.join(dir, 'dist', 'screen-worker', '3.20.0', 'win32-x64', 'mediasoup-worker.exe');
    const resolve = (custom?: string, version = '3.20.0') =>
      screenWorkerPath(server, version, custom, 'win32', 'x64');
    assert.equal(resolve(), undefined);
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, 'fixture');
    assert.equal(resolve(), binary);
    assert.equal(resolve(stock), packaged ? binary : undefined);
    assert.equal(resolve('configured-worker'), undefined);
    assert.equal(resolve(undefined, '3.21.0'), undefined);
    assert.equal(screenWorkerPath(server, '3.20.0', undefined, 'linux', 'x64'), undefined);
    assert.equal(screenWorkerPath(server, '3.20.0', undefined, 'win32', 'arm64'), undefined);
  }
});

test('a quiet AV1 source can repair the last hole across RTP wrap even if its first retry was lost',
  { timeout: 5_000 }, async t => {
    const worker = await openScreenWorker({ logLevel: 'error' });
    t.after(() => worker.close());
    const router = await worker.createRouter({
      mediaCodecs: [{ kind: 'video', mimeType: 'video/AV1', clockRate: 90_000 }],
    });
    const transport = await router.createDirectTransport();
    const ssrc = 12001, rtx = 12002;
    const producer = await transport.produce({ kind: 'video', rtpParameters: {
      codecs: [
        { mimeType: 'video/AV1', payloadType: 45, clockRate: 90_000, rtcpFeedback: [{ type: 'nack' }] },
        { mimeType: 'video/rtx', payloadType: 46, clockRate: 90_000, parameters: { apt: 45 } },
      ],
      encodings: [{ ssrc, rtx: { ssrc: rtx }, scalabilityMode: 'L1T1' }],
    } });
    function packet(seq: number, timestamp: number, original?: number) {
      const repair = original !== undefined;
      const buffer = Buffer.alloc(repair ? 66 : 64);
      buffer.set([0x80, 0x80 | (repair ? 46 : 45)]);
      buffer.writeUInt16BE(seq, 2);
      buffer.writeUInt32BE(timestamp, 4);
      buffer.writeUInt32BE(repair ? rtx : ssrc, 8);
      if (repair) buffer.writeUInt16BE(original, 12);
      buffer.set([0x10, 0x78], repair ? 14 : 12); // One AV1 padding OBU.
      return buffer;
    }
    const repaired = new Promise<void>(resolve => {
      let requests = 0;
      transport.on('rtcp', message => {
        if (message.length < 16 || message[1] !== 205 || (message[0] & 31) !== 1 ||
            message.readUInt32BE(8) !== ssrc || message.readUInt16BE(12) !== 0xffff) return;
        if (++requests !== 2) return;
        producer.send(packet(100, 1750, 0xffff));
        resolve();
      });
    });
    producer.send(packet(0xfffe, 1000));
    producer.send(packet(0, 2500));
    await repaired;
    const [stats] = await producer.getStats();
    assert.equal(stats.packetsRepaired, 1);
    assert.ok(stats.nackPacketCount >= 2);
  });

test('a missing runtime library retries the stock worker once with the original settings', async t => {
  t.mock.method(console, 'warn', () => {});
  const attempts: unknown[] = [];
  const create = async (options: {workerBin?: string} = {}) => {
    attempts.push(options);
    if (options.workerBin === 'candidate') throw new Error('missing runtime');
    return 'started' as never;
  };
  const original = { rtcMinPort: 41001, rtcMaxPort: 41100 };
  assert.equal(await openScreenWorker(original, create, 'candidate'), 'started');
  assert.deepEqual(attempts, [{ ...original, workerBin: 'candidate' }, original]);
  attempts.length = 0;
  assert.equal(await openScreenWorker({ ...original, workerBin: 'manual' }, create, 'candidate'), 'started');
  assert.deepEqual(attempts, [{ ...original, workerBin: 'manual' }]);
  await assert.rejects(openScreenWorker(original, async () => { throw new Error('startup failed'); }, 'candidate'),
    /startup failed/);
});
