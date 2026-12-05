import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Server, type Socket as ServerSocket } from 'socket.io';
import { io as connect } from 'socket.io-client';
import { createWorker, type types as T } from 'mediasoup';
import { createPeer, peers, removePeer } from '../src/features/media/ms';
import { registerMediaSocketHandlers } from '../src/features/media/socketHandlers';
import { createMediaService } from '../src/features/media/mediaService';
import { createVoiceService } from '../src/features/voice/voiceService';

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>(r => { resolve = r; });
  return { promise, resolve };
}

test('one screen can serve the primary stream and an independent phone stream', { timeout: 18_000 }, async t => {
  const worker = await createWorker({ logLevel: 'error' });
  const router = await worker.createRouter({ mediaCodecs: [
    { kind: 'video', mimeType: 'video/AV1', clockRate: 90000 },
    { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
  ] });
  const http = createServer();
  const io = new Server(http);
  const media = createMediaService({ io, isSocketMuted: () => false });
  const roomId = 'mobile-quality-room';
  const members = new Set<string>();
  const voiceRooms = new Map([[roomId, members]]);
  io.on('connection', socket => {
    const peer = createPeer(socket.id);
    peer.roomId = roomId;
    members.add(socket.id);
    socket.join(roomId);
    registerMediaSocketHandlers({
      socket, io, voiceRooms, ...media,
      mediaRouter: {
        canConsume: router.canConsume.bind(router),
        createWebRtcTransport: () => router.createWebRtcTransport({ listenInfos: [{ protocol: 'udp', ip: '127.0.0.1', port: 0 }] }),
      },
      endAnnotationSessionForSocket() {}, broadcastRoomMembers() {}, isSharingScreen: () => false,
      stopRemoteControlForSocket() {}, isSocketMuted: () => false,
    });
    socket.emit('test:ready');
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const [publisher, desktop, phone] = Array.from({ length: 3 }, () => connect(url, { transports: ['websocket'] }));
  t.after(async () => {
    for (const client of [publisher, desktop, phone]) {
      removePeer(client.id!);
      client.disconnect();
    }
    worker.close();
    await new Promise<void>(resolve => io.close(() => resolve()));
  });
  await Promise.all([publisher, desktop, phone].map(client => once(client, 'test:ready')));
  const request = async (client: typeof publisher, event: string, data: unknown) => {
    const reply = await client.timeout(8000).emitWithAck(event, data);
    assert.ok(!reply?.error, JSON.stringify(reply));
    return reply;
  };
  const publish = async (codec: 'av1' | 'vp8', transportId: string, ssrc: number, appData: object) => {
    const capability = router.rtpCapabilities.codecs!.find(entry => entry.mimeType.toLowerCase() === `video/${codec}`)!;
    return request(publisher, 'ms:produce', { transportId, kind: 'video', appData, rtpParameters: {
      codecs: [{ mimeType: capability.mimeType, payloadType: capability.preferredPayloadType, clockRate: 90000 }],
      encodings: [{ ssrc, scalabilityMode: 'L1T1' }],
    } });
  };
  const send = await request(publisher, 'ms:create-transport', { direction: 'send' });
  const primary = await publish('av1', send.id, 12112, {
    type: 'screen', outputWidth: 1920, outputHeight: 1080, maxFps: 120, mobilePlayback: true, smoothPlayback: true,
  });
  const parent = peers.get(publisher.id!)!.producers.get(primary.producerId)!;
  let phoneProducerId: string | undefined;
  let requests = 0;
  publisher.on('screen:mobile-track', async (selection, ack) => {
    requests += 1;
    try {
      assert.deepEqual(selection, { producerId: parent.id, codec: 'vp8' });
      const variantSend = await request(publisher, 'ms:create-transport', { direction: 'send', purpose: 'screen' });
      const variant = await publish('vp8', variantSend.id, 13113, { type: 'screen-mobile', parentProducerId: parent.id });
      phoneProducerId = variant.producerId;
      ack({ producerId: phoneProducerId });
    } catch (error) {
      ack({ error: String(error) });
    }
  });
  await Promise.all([desktop, phone].map(client => request(client, 'ms:create-transport', { direction: 'recv' })));
  const subscription = { producerId: parent.id, rtpCapabilities: router.rtpCapabilities };
  const desktopVideo = await request(desktop, 'ms:consume', subscription);
  assert.equal(desktopVideo.producerId, parent.id);
  assert.equal(requests, 0);
  const policy = once(phone, 'screen:playback-policy');
  const phoneVideo = await request(phone, 'ms:consume', { ...subscription, screenDecodeLimits: [
    { codec: 'vp8', shortSide: 540, longSide: 960, fps: 30, hardware: false },
  ] });
  assert.equal(requests, 1);
  assert.ok(phoneProducerId);
  assert.equal(phoneVideo.producerId, phoneProducerId);
  assert.deepEqual(phoneVideo.screenPlayback, { mode: 'mobile', codec: 'vp8' });
  assert.deepEqual((await policy)[0], { peerId: publisher.id, producerId: parent.id, smoothPlayback: true, remoteControlActive: false });
  const sources = await request(phone, 'ms:get-producers', {});
  assert.deepEqual(sources.map((source: { producerId: string }) => source.producerId), [parent.id]);
  await request(phone, 'ms:resume-consumer', { consumerId: phoneVideo.id });
  await request(desktop, 'ms:resume-consumer', { consumerId: desktopVideo.id });
  assert.equal(parent.paused, false);
  assert.equal(parent.appData.maxFps, 120);
  assert.equal(parent.appData.outputWidth, 1920);
  assert.equal(parent.rtpParameters.codecs[0].mimeType, 'video/AV1');
});

test('native SFU allocations remain isolated across reordered ACKs, voice leave and socket recovery', { timeout: 20_000 }, async t => {
  const worker = await createWorker({ logLevel: 'error' });
  const router = await worker.createRouter({ mediaCodecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] });
  const http = createServer();
  const io = new Server(http, { connectionStateRecovery: { maxDisconnectionDuration: 5000, skipMiddlewares: false } });
  const voiceRooms = new Map<string, Set<string>>([['room', new Set()]]);
  const media = createMediaService({ io, isSocketMuted: () => false });
  const voice = createVoiceService({ io, voiceRooms, publicUserId: id => id, userNames: new Map(), userAvatars: new Map(), isSocketMuted: () => false, selfMutedVoiceMembers: new Set(), emitAvatarPayload() {}, stopRemoteControlForSocket() {}, removeAnnotationMember() {}, closePeerConsumer: media.closePeerConsumer, broadcastRoomMembers() {} });
  let active!: ServerSocket;
  let delayAllocation: ((transport: T.WebRtcTransport) => Promise<void>) | undefined;
  const mediaRouter = {
    canConsume: router.canConsume.bind(router),
    async createWebRtcTransport() {
      const transport = await router.createWebRtcTransport({ listenInfos: [{ protocol: 'udp', ip: '127.0.0.1', port: 0 }] });
      await delayAllocation?.(transport);
      return transport;
    },
  };
  io.on('connection', socket => {
    active = socket;
    const peer = peers.get(socket.id) ?? createPeer(socket.id);
    peer.roomId = 'room';
    voiceRooms.get('room')!.add(socket.id);
    socket.join('room');
    registerMediaSocketHandlers({ socket, io, voiceRooms, ...media, mediaRouter, broadcastRoomMembers() {}, isSharingScreen: () => false, stopRemoteControlForSocket() {}, isSocketMuted: () => false });
    socket.on('test:leave', (cb: () => void) => { voice.handleVoiceLeave(socket.id, 'room'); cb(); });
    socket.on('test:checkpoint', (cb: () => void) => { socket.emit('session:checkpoint'); cb(); });
    socket.emit('session:checkpoint');
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${(http.address() as any).port}`, { transports: ['websocket'], reconnectionDelay: 10, reconnectionDelayMax: 10, randomizationFactor: 0 });
  t.after(async () => {
    client.disconnect();
    for (const id of [...peers.keys()]) removePeer(id);
    worker.close();
    await new Promise<void>(resolve => io.close(() => resolve()));
  });
  await once(client, 'session:checkpoint');
  const request = (event: string, data: unknown) => client.timeout(3000).emitWithAck(event, data);
  const id = client.id!;
  const peer = peers.get(id)!;

  await t.test('older native allocation cannot close a newer live send transport', async () => {
    const allocated = deferred<T.WebRtcTransport>();
    const release = deferred<void>();
    let calls = 0;
    delayAllocation = async transport => { if (++calls === 1) { allocated.resolve(transport); await release.promise; } };
    const oldRequest = request('ms:create-transport', { direction: 'send' });
    const oldTransport = await allocated.promise;
    const fresh = await request('ms:create-transport', { direction: 'send' });
    release.resolve();
    const stale = await oldRequest;
    assert.ok(stale.error);
    assert.equal(oldTransport.closed, true);
    assert.equal(peer.sendTransport?.id, fresh.id);
    assert.equal(peer.sendTransport?.closed, false);
    delayAllocation = undefined;
  });

  const codec = router.rtpCapabilities.codecs!.find(c => c.mimeType.toLowerCase() === 'audio/opus')!;
  const rtpParameters = { codecs: [{ mimeType: codec.mimeType, payloadType: codec.preferredPayloadType!, clockRate: codec.clockRate, channels: codec.channels }], encodings: [{ ssrc: 12345678 }] };

  await t.test('native producer completed after voice leave is closed and never announced', async () => {
    const transport = peer.sendTransport!;
    const allocated = deferred<T.Producer>();
    const release = deferred<void>();
    const produce = transport.produce.bind(transport);
    transport.produce = (async (options: any) => {
      const result = await produce(options);
      allocated.resolve(result);
      await release.promise;
      return result;
    }) as typeof transport.produce;
    const publishing = request('ms:produce', { transportId: transport.id, kind: 'audio', rtpParameters, appData: { type: 'mic' } });
    const producer = await allocated.promise;
    await client.timeout(3000).emitWithAck('test:leave');
    voiceRooms.get('room')!.add(id);
    release.resolve();
    const result = await publishing;
    assert.ok(result.error);
    assert.equal(producer.closed, true);
    assert.equal(peer.producers.size, 0);
    transport.produce = produce;
  });

  await t.test('pending native consumer cannot survive leave/rejoin', async () => {
    const owner = createPeer('native-source');
    owner.roomId = 'room';
    const sourceTransport = await mediaRouter.createWebRtcTransport();
    owner.sendTransport = sourceTransport;
    const producer = await sourceTransport.produce({ kind: 'audio', rtpParameters, appData: { type: 'mic' } });
    owner.producers.set(producer.id, producer);
    await request('ms:create-transport', { direction: 'recv' });
    const transport = peer.recvTransport!;
    const allocated = deferred<T.Consumer>();
    const release = deferred<void>();
    const consume = transport.consume.bind(transport);
    transport.consume = (async (options: any) => {
      const result = await consume(options);
      allocated.resolve(result);
      await release.promise;
      return result;
    }) as typeof transport.consume;
    const consuming = request('ms:consume', { producerId: producer.id, rtpCapabilities: router.rtpCapabilities });
    const consumer = await allocated.promise;
    await client.timeout(3000).emitWithAck('test:leave');
    voiceRooms.get('room')!.add(id);
    release.resolve();
    assert.ok((await consuming).error);
    assert.equal(consumer.closed, true);
    assert.equal(peer.consumers.size, 0);
    transport.consume = consume;
  });

  await t.test('allocation started on disconnected socket cannot overwrite its recovered session', async () => {
    await client.timeout(3000).emitWithAck('test:checkpoint');
    const current = peer.sendTransport;
    const allocated = deferred<T.WebRtcTransport>();
    const release = deferred<void>();
    delayAllocation = async transport => { allocated.resolve(transport); await release.promise; };
    client.emit('ms:create-transport', { direction: 'send' }, () => {});
    const stale = await allocated.promise;
    const closed = once(stale.observer, 'close');
    const disconnected = once(active, 'disconnect');
    const reconnected = once(client, 'connect');
    client.io.engine.close();
    await disconnected;
    await reconnected;
    assert.equal(client.recovered, true);
    release.resolve();
    await closed;
    assert.equal(peer.sendTransport, current);
    assert.equal(current?.closed, false);
    assert.equal(stale.closed, true);
    delayAllocation = undefined;
  });

  await t.test('short real Socket.IO outage recovers existing native transport and permits new publication', async () => {
    await client.timeout(3000).emitWithAck('test:checkpoint');
    const transport = peer.sendTransport!;
    const disconnected = once(active, 'disconnect');
    const reconnected = once(client, 'connect');
    client.io.engine.close();
    await disconnected;
    await reconnected;
    assert.equal(client.recovered, true);
    assert.equal(client.id, id);
    assert.equal(peers.get(id), peer);
    assert.equal(peer.sendTransport, transport);
    assert.equal(transport.closed, false);
    const result = await request('ms:produce', { transportId: transport.id, kind: 'audio', rtpParameters, appData: { type: 'mic' } });
    assert.equal(typeof result.producerId, 'string');
    assert.equal(peer.producers.get(result.producerId)?.closed, false);
  });
});
