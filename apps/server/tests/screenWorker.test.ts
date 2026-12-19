import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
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

test('two UDP viewers receive mixed AV1 and Opus across sequence wrap, including a tail without a marker',
  { timeout: 10_000 }, async t => {
    const worker = await openScreenWorker({ logLevel: 'error' });
    t.after(() => worker.close());
    const codecs = [
      { kind: 'video' as const, mimeType: 'video/AV1', clockRate: 90_000, payloadType: 45 },
      { kind: 'audio' as const, mimeType: 'audio/opus', clockRate: 48_000, channels: 2, payloadType: 111 },
    ];
    const router = await worker.createRouter({ mediaCodecs: codecs });
    async function endpoint() {
      const socket = createSocket({ type: 'udp4', recvBufferSize: 512 * 1024 });
      t.after(() => socket.close());
      socket.bind(0, '127.0.0.1');
      await once(socket, 'listening');
      const transport = await router.createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1', recvBufferSize: 1024 * 1024 },
        rtcpMux: true,
      });
      await transport.connect({ ip: '127.0.0.1', port: socket.address().port });
      return { socket, transport };
    }
    const { socket, transport: input } = await endpoint();
    const sources = await Promise.all(codecs.map(({ kind, ...codec }, index) => input.produce({
      kind, rtpParameters: { codecs: [codec], encodings: [{ ssrc: 12000 + index }] },
    })));
    const count = 67;
    const expected: Buffer[][] = [[], []];
    const viewers = await Promise.all([0, 1].map(async () => {
      const { socket: sink, transport } = await endpoint();
      const consumers = await Promise.all(sources.map(({ id }) => transport.consume({
        producerId: id, rtpCapabilities: router.rtpCapabilities,
      })));
      const received: Buffer[][] = [[], []];
      let complete!: () => void;
      const done = new Promise<void>(resolve => { complete = resolve; });
      sink.on('message', packet => {
        if (packet[1] >= 192 && packet[1] < 224) return; // RTCP
        const ssrc = packet.readUInt32BE(8);
        if (ssrc === 1234 && (packet[1] & 127) === 127) return; // mediasoup bandwidth probe
        const index = consumers.findIndex(c => c.rtpParameters.encodings?.[0].ssrc === ssrc);
        assert.notEqual(index, -1);
        // The router may rewrite the RTP header and add extensions.
        let start = 12 + 4 * (packet[0] & 0x0f);
        if (packet[0] & 0x10) start += 4 + 4 * packet.readUInt16BE(start + 2);
        const end = packet.length - ((packet[0] & 0x20) ? packet[packet.length - 1] : 0);
        received[index].push(Buffer.from(packet.subarray(start, end)));
        if (received[0].length + received[1].length === count) complete();
      });
      return { received, done };
    }));
    const sequences = [65520, 65534];
    for (let i = 0; i < count; i++) {
      const index = i % 23 === 12 ? 1 : 0;
      const packet = Buffer.alloc(12 + [80, 1199, 311, 960, 128][i % 5], i);
      const marker = !index && i % 20 === 19;
      packet.set([0x80, codecs[index].payloadType | (marker ? 128 : 0)]);
      packet.writeUInt16BE(sequences[index]++ & 0xffff, 2);
      packet.writeUInt32BE(9600 + (index ? expected[1].length * 480 : Math.floor(i / 20) * 750), 4);
      packet.writeUInt32BE(12000 + index, 8);
      packet.set(index ? [0xf4] : [0x10, 0x78], 12);
      expected[index].push(packet.subarray(12));
      socket.send(packet, input.tuple.localPort, '127.0.0.1');
    }
    await Promise.all(viewers.map(v => v.done));
    for (const viewer of viewers) assert.deepEqual(viewer.received, expected);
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
