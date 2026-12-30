import { Server, type Socket } from 'socket.io';

import { router, webRtcServer, peers, getRoomProducers } from './ms';

import { OnDemandMediaType } from '../../models';
import { mediaGeneration, beginTransportRequest } from './mediaLifecycle';
import { markScreenReplacement, screenPlaybackPolicy, screenProducerClosure } from './screenPublication';
import { bindTransportIceRestart, restartTransportIce } from './transportIceRestart';
import { chooseMobileScreenQuality, parseScreenDecodeLimits } from './mobileScreenQuality';
import { INITIAL_OUTGOING_BITRATE, watchScreenLayers } from './screenLayerRecovery';
import { mediaCodec, mobileParent, MOBILE_SCREEN_SOURCE, requestMobileScreenVariant } from './mobileScreenVariant';
import type { ScreenPlaybackSelection } from '@cove/contracts';

const PLAYOUT_DELAY = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

export interface RegisterMediaSocketHandlersDependencies {
  readonly mediaRouter?: Pick<import('mediasoup').types.Router, 'createWebRtcTransport' | 'canConsume'>;
  readonly socket: Socket<
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    any
  >;
  readonly mediaDiagnosticsForPeer: (
    socketId: string,
  ) => Promise<
    | {
        timestamp: number;
        role: string;
        transports: { send?: undefined; receive?: undefined };
        producers: never[];
        consumers: never[];
      }
    | {
        timestamp: number;
        role: string;
        transports: {
          send: import('./mediaDiagnostics').TransportDiagnostic | null;
          receive: import('./mediaDiagnostics').TransportDiagnostic | null;
        };
        producers: {
          id: string;
          kind: import('mediasoup/node/lib/rtpParametersTypes').MediaKind;
          sourceType: string;
          paused: boolean;
          score: import('mediasoup/node/lib/ProducerTypes').ProducerScore[];
          stats: import('./mediaDiagnostics').RtpStreamDiagnostic[];
        }[];
        consumers: {
          id: string;
          producerId: string;
          kind: import('mediasoup/node/lib/rtpParametersTypes').MediaKind;
          paused: boolean;
          producerPaused: boolean;
          score: import('mediasoup/node/lib/ConsumerTypes').ConsumerScore;
          stats: import('./mediaDiagnostics').RtpStreamDiagnostic[];
        }[];
      }
  >;
  readonly voiceRooms: Map<string, Set<string>>;
  readonly onDemandMediaType: (value: unknown) => OnDemandMediaType | null;
  readonly broadcastRoomMembers: (roomId: string) => void;
  readonly io: Server<
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    any
  >;
  readonly isSharingScreen: (socketId: string, roomId: string) => boolean;
  readonly stopRemoteControlForSocket: (socketId: string, reason: string) => void;
  readonly endAnnotationSessionForSocket: (
    socketId: string,
    roomId?: string,
    sessionId?: string,
  ) => void;
  readonly isSocketMuted: (roomId: string, socketId: string) => boolean;
  readonly syncOnDemandProducer: (producerId: string) => void;
  readonly findProducerOwner: (
    producerId: string,
  ) => {
    socketId: string;
    peer: import('./ms').PeerInfo;
    producer: import('mediasoup/node/lib/ProducerTypes').Producer<
      import('mediasoup/node/lib/types').AppData
    >;
  } | null;
  readonly closePeerConsumer: (socketId: string, consumerId: string) => void;
}

// One key frame can repair the stream for several viewers. Share the
// cooldown across sockets and forget it together with the publisher.
const screenRefreshAt = new WeakMap<import('mediasoup').types.Producer, number>();

export function registerMediaSocketHandlers(deps: RegisterMediaSocketHandlersDependencies) {
  // Only the first successful resume of a primary video subscription
  // should wake the publisher. A closed or abandoned offer owns no demand.
  const waitingForScreen = new WeakSet<import('mediasoup').types.Consumer>();
  const firstLayerRise = new WeakMap<import('mediasoup').types.Consumer, number>();
  function sessionIsCurrent(peer: import('./ms').PeerInfo, roomId: string, generation: number) {
    return deps.socket.connected && peers.get(deps.socket.id) === peer &&
      peer.roomId === roomId && mediaGeneration(peer) === generation;
  }

  // ── mediasoup 信令 ────────────────────────────────────────────────────────
  // 所有 ms:* 事件都带回调（callback），客户端用 socket.emitWithAck() 接收结果

  /** 1. 客户端请求 router 的编解码能力 */
  // 注意：客户端 emitAsync 不带 data 时，Socket.io 会把 ack 回调放在参数列表里，
  // 位置不固定。必须从 args 中找出函数本身，不能假定它是第一个参数。
  deps.socket.on('ms:capabilities', (...args: unknown[]) => {
    const cb = args.find((a) => typeof a === 'function') as ((caps: unknown) => void) | undefined;
    if (!cb) return;
    if (!router) {
      cb({ error: 'mediasoup 未就绪' });
      return;
    }
    cb(router.rtpCapabilities);
  });

  /** 媒体诊断快照：只返回当前连接自己的传输及屏幕流统计。 */
  deps.socket.on('ms:media-diagnostics', async (...args: unknown[]) => {
    const cb = args.find((a) => typeof a === 'function') as
      | ((snapshot: unknown) => void)
      | undefined;
    if (!cb) return;
    cb(await deps.mediaDiagnosticsForPeer(deps.socket.id));
  });

  /** 2. 创建 WebRTC transport（发送 or 接收） */
  deps.socket.on(
    'ms:screen-sharing-capabilities',
    (_data: unknown, cb: (data: unknown) => void) => {
      cb({ dedicatedTransport: true, publicationContinuity: true });
    },
  );

  deps.socket.on('ms:create-transport', async (data: unknown, cb: (params: unknown) => void) => {
    try {
      const peer = peers.get(deps.socket.id);
      if (!peer?.roomId) return cb({ error: '请先加入房间' });
      const request = data as { direction?: 'send' | 'recv'; purpose?: string; primary?: boolean };
      const direction = request?.direction ?? (!peer.sendTransport ? 'send' : 'recv');
      if (direction !== 'send' && direction !== 'recv') return cb({ error: 'invalid transport direction' });
      const viewing = direction === 'recv' && request?.purpose === 'screen-view';
      const isScreen = viewing || (direction === 'send' && request?.purpose === 'screen');
      // Old clients and mobile compatibility streams keep the existing slot.
      // Opening a phone rendition must never replace the principal A/V pair.
      const primary = isScreen && !viewing && request.primary === true;
      const screenSlot = viewing ? 'screenRecvTransport' : primary ? 'primaryScreenTransport' : 'screenSendTransport';
      const roomId = peer.roomId;
      const generation = mediaGeneration(peer);
      const latestRequest = beginTransportRequest(peer, isScreen ? screenSlot : direction);
      if (isScreen && !deps.voiceRooms.get(peer.roomId)?.has(deps.socket.id))
        return cb({ error: '请先加入语音' });
      const transport = await (deps.mediaRouter ?? router).createWebRtcTransport({
        webRtcServer,
        enableUdp: true,
        enableTcp: false,
        // 按 10 Mbps 启动，减少高分辨率共享的爬升时间。这只是拥塞控制的
        // 初始估计而不是硬限速，后续仍会按接收端反馈自动升降。
        initialAvailableOutgoingBitrate: INITIAL_OUTGOING_BITRATE,
      });
      if (
        !sessionIsCurrent(peer, roomId, generation) || !latestRequest() ||
        (isScreen && !deps.voiceRooms.get(peer.roomId)?.has(deps.socket.id))
      ) {
        transport.close();
        return cb({ error: '语音会话已结束' });
      }

      // 存到 peer（前两次调用对应 send/recv，按顺序）
      // 客户端明确指定方向。兼容旧客户端：未指定时按调用顺序（首次=send）。
      const role = viewing ? '观看共享' : primary ? '屏幕音视频' : isScreen ? 'screen共享' : direction === 'send' ? 'send发送' : 'recv接收';
      if (isScreen) {
        peer[screenSlot]?.close();
        peer[screenSlot] = transport;
      } else if (direction === 'send') {
        peer.sendTransport?.close(); // 关掉重连前残留的旧通道，避免引用错位
        peer.sendTransport = transport;
      } else {
        peer.recvTransport?.close();
        peer.recvTransport = transport;
      }

      // ── 诊断日志：ICE / DTLS 连接状态 ──────────────────────────────────────
      transport.on('icestatechange', (state) => {
        console.log(`[ms-server] ${role}通道 ICE: ${state}  (${deps.socket.id.slice(0, 6)})`);
        if (state === 'disconnected' || state === 'closed')
          console.warn(
            `[ms-server] [WARN] ${role}通道 ICE ${state}，请检查公网 IP 和媒体端口的 UDP 转发`,
          );
      });
      transport.on('dtlsstatechange', (state) => {
        console.log(`[ms-server] ${role}通道 DTLS: ${state}  (${deps.socket.id.slice(0, 6)})`);
        if (state === 'connected') console.log(`[ms-server] [OK] ${role}通道握手成功，媒体可流通`);
        if (state === 'failed') console.error(`[ms-server] [ERROR] ${role}通道 DTLS 握手失败`);
        if (state === 'closed') {
          transport.close();
          // 通道关闭时清空引用，确保重新加入语音时能正确重建收发通道
          if (peer.sendTransport === transport) peer.sendTransport = null;
          if (peer.screenSendTransport === transport) peer.screenSendTransport = null;
          if (peer.primaryScreenTransport === transport) peer.primaryScreenTransport = null;
          if (peer.screenRecvTransport === transport) peer.screenRecvTransport = null;
          if (peer.recvTransport === transport) peer.recvTransport = null;
        }
      });
      transport.on('iceselectedtuplechange', (tuple) => {
        console.log(
          `[ms-server] ${role}通道 选用协议: ${tuple?.protocol?.toUpperCase()} ` +
            `(本地 ${tuple?.localAddress}:${tuple?.localPort} ← 远端 ${tuple?.remoteIp}:${tuple?.remotePort})`,
        );
      });

      const iceRestart = bindTransportIceRestart(peer, roomId, transport, generation);
      cb({
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        sctpParameters: transport.sctpParameters,
        purpose: viewing ? 'screen-view' : isScreen ? 'screen' : undefined,
        ...(direction === 'recv' && !isScreen ? { screenReceive: 1 } : {}),
        ...(direction === 'send' && !isScreen ? { primaryScreen: 1, immediateScreen: 1 } : {}),
        ...(iceRestart ? { iceRestart } : {}),
      });
    } catch (e: unknown) {
      cb({ error: String(e) });
    }
  });

  deps.socket.on('ms:restart-ice', async (data: unknown, cb?: (result: unknown) => void) => {
    if (typeof cb !== 'function') return;
    cb(await restartTransportIce(deps.socket, data, Date.now, () =>
      deps.stopRemoteControlForSocket(deps.socket.id, '媒体连接正在恢复')));
  });

  /** 3. 完成 DTLS 握手 */
  deps.socket.on(
    'ms:connect-transport',
    async (
      { transportId, dtlsParameters }: { transportId: string; dtlsParameters: unknown },
      cb: (result?: { error: string }) => void,
    ) => {
      const peer = peers.get(deps.socket.id);
      if (!peer?.roomId) return cb({ error: '语音会话已结束' });
      const roomId = peer.roomId;
      const generation = mediaGeneration(peer);
      const transport = [peer.sendTransport, peer.primaryScreenTransport, peer.screenSendTransport,
        peer.recvTransport, peer.screenRecvTransport]
        .find(item => item?.id === transportId);
      if (!transport || transport.closed) return cb({ error: 'transport not found' });
      try {
        await transport.connect({ dtlsParameters } as never);
        if (!sessionIsCurrent(peer, roomId, generation) || transport.closed)
          return cb({ error: '语音会话已结束' });
        cb();
      } catch (error) {
        cb({ error: String(error) });
      }
    },
  );

  // Closing screen capture must never close the microphone/receive transports.
  deps.socket.on('ms:close-screen-transport', ({ transportId }: { transportId: string }) => {
    const peer = peers.get(deps.socket.id);
    if (!peer || !transportId) return;
    for (const slot of ['primaryScreenTransport', 'screenSendTransport', 'screenRecvTransport'] as const) {
      if (peer[slot]?.id !== transportId) continue;
      peer[slot].close();
      peer[slot] = null;
    }
  });

  /** 4. 开始发送媒体（produce） */
  deps.socket.on(
    'ms:produce',
    async (
      {
        transportId,
        kind,
        rtpParameters,
        appData,
      }: { transportId: string; kind: string; rtpParameters: unknown; appData: unknown },
      cb: (res: unknown) => void,
    ) => {
      const peer = peers.get(deps.socket.id);
      if (!peer?.roomId) return cb({ error: '语音会话已结束' });
      const roomId = peer.roomId;
      const generation = mediaGeneration(peer);
      const transport = [peer.sendTransport, peer.primaryScreenTransport, peer.screenSendTransport]
        .find(item => item?.id === transportId);
      if (!transport) return cb({ error: 'transport not found' });
      if (
        transport !== peer.sendTransport &&
        !['screen', 'screen-audio', MOBILE_SCREEN_SOURCE].includes((appData as { type?: string })?.type ?? '')
      ) {
        return cb({ error: '共享通道仅用于屏幕及共享音频' });
      }
      const metadata = (appData ?? {}) as Record<string, unknown>;
      const variant = metadata.type === MOBILE_SCREEN_SOURCE;
      const parent = variant && typeof metadata.parentProducerId === 'string'
        ? peer.producers.get(metadata.parentProducerId) : undefined;
      const validParent = () => parent && !parent.closed && peer.producers.get(parent.id) === parent &&
        parent.appData.type === 'screen' && parent.appData.mobilePlayback === true;
      if (variant && (kind !== 'video' || transport !== peer.screenSendTransport || !validParent()))
        return cb({ error: '屏幕共享已结束' });

      let createdProducer: import('mediasoup').types.Producer | undefined;
      try {
        const producer = await transport.produce({
          kind: kind as 'audio' | 'video',
          rtpParameters: rtpParameters as never,
          appData: appData as never,
        });
        createdProducer = producer;
        if (!sessionIsCurrent(peer, roomId, generation) || transport.closed ||
            (variant && (!validParent() || !['h264', 'vp8'].includes(mediaCodec(producer))))) {
          producer.close();
          return cb({ error: '语音会话已结束' });
        }

        // 每个连接的同类来源只能保留一条。高延迟网络下重复点击“加入语音”
        // 可能并发发布两条 mic；关闭旧流可从服务端兜底避免双重播放。
        const producerAppData = producer.appData as Record<string, unknown>;
        const sourceType =
          typeof producerAppData.type === 'string' ? producerAppData.type : undefined;
        if (sourceType === 'screen') {
          producerAppData.smoothPlayback = producerAppData.smoothPlayback === true;
          producerAppData.remoteControlActive = false;
          if (producerAppData.immediateScreen === 1 && transport !== peer.primaryScreenTransport)
            producerAppData.immediateScreen = 0;
        }
        if (sourceType) {
          for (const [existingId, existing] of peer.producers) {
            const existingAppData = existing.appData as Record<string, unknown>;
            if (existingAppData.type !== sourceType) continue;
            if (variant && (mobileParent(existing) !== parent?.id || mediaCodec(existing) !== mediaCodec(producer)))
              continue;
            if (sourceType === 'screen' && existingAppData.remoteControlActive === true)
              producerAppData.remoteControlActive = true;
            markScreenReplacement(existing, producerAppData.shareSessionId);
            existing.close();
            peer.producers.delete(existingId);
          }
        }
        peer.producers.set(producer.id, producer);

        if (sourceType === 'screen') {
          producer.on('score', (score) => {
            console.log(
              '[media-diag] producer-score',
              JSON.stringify({
                peerId: deps.socket.id.slice(0, 8),
                producerId: producer.id,
                score,
              }),
            );
          });
        }

        const demandType = deps.onDemandMediaType(sourceType);

        const producerRoomId = peer.roomId;
        if (producerRoomId && !variant) deps.broadcastRoomMembers(producerRoomId);
        producer.observer.on('close', () => {
          peer.producers.delete(producer.id);
          if (variant) return;
          if (sourceType === 'screen') {
            for (const child of peer.producers.values()) {
              if (mobileParent(child) === producer.id) child.close();
            }
          }
          if (producerRoomId) deps.broadcastRoomMembers(producerRoomId);
          if (!demandType || !producerRoomId) return;
          if (demandType === 'screen')
            deps.endAnnotationSessionForSocket(deps.socket.id, producerRoomId, producer.id);
          deps.io.to(producerRoomId).emit('ms:producer-closed', {
            producerId: producer.id,
            peerId: deps.socket.id,
            sourceType: demandType,
            ...screenProducerClosure(producer),
          });
          if (demandType === 'screen') {
            // A new producer of the same source may replace this one in the
            // same event loop turn.  Defer the “ended” notice until replacement
            // registration has settled so viewers never see a stale message
            // during a normal screen-share update/reconnect.
            setTimeout(() => {
              if (deps.isSharingScreen(deps.socket.id, producerRoomId)) return;
              deps.stopRemoteControlForSocket(deps.socket.id, '屏幕共享已结束');
              deps.io.to(producerRoomId).emit('screen:viewers', {
                peerId: deps.socket.id,
                viewerCount: 0,
              });
            }, 0);
          }
        });

        producer.on('transportclose', () => peer.producers.delete(producer.id));

        // Install cleanup before any asynchronous pause: leave/replacement may
        // close this producer while the worker request is pending.
        if (demandType) await producer.pause();

        // 禁言必须由服务端兜底。即使成员篡改前端继续发布音频，SFU 也会暂停该流。
        if (
          producer.kind === 'audio' &&
          peer.roomId &&
          deps.isSocketMuted(peer.roomId, deps.socket.id)
        ) {
          await producer.pause();
        }

        if (!sessionIsCurrent(peer, roomId, generation) || transport.closed ||
            producer.closed || peer.producers.get(producer.id) !== producer) {
          producer.close();
          peer.producers.delete(producer.id);
          return cb({ error: '语音会话已结束' });
        }

        // 通知同房间其他人有新 producer
        if (roomId && !variant) {
          const voiceSet = deps.voiceRooms.get(roomId) ?? new Set();
          for (const mid of voiceSet) {
            if (mid !== deps.socket.id) {
              deps.io.to(mid).emit('ms:new-producer', {
                producerId: producer.id,
                peerId: deps.socket.id,
                kind: producer.kind,
                appData: producer.appData,
              });
            }
          }
        }

        cb({ producerId: producer.id });
        if (demandType || variant) deps.syncOnDemandProducer(producer.id);
      } catch (e: unknown) {
        createdProducer?.close();
        if (createdProducer) peer.producers.delete(createdProducer.id);
        cb({ error: String(e) });
      }
    },
  );

  deps.socket.on(
    'screen:set-smooth-playback',
    (value: unknown, cb?: (result: { ok?: boolean; error?: string }) => void) => {
      if (typeof cb !== 'function') return;
      const data = value as { producerId?: unknown; enabled?: unknown } | null;
      if (typeof data?.producerId !== 'string' || typeof data.enabled !== 'boolean')
        return cb({ error: '平滑观看设置无效' });
      const peer = peers.get(deps.socket.id);
      const producer = peer?.producers.get(data.producerId);
      if (!peer?.roomId || !producer || producer.closed || producer.kind !== 'video' ||
          producer.appData.type !== 'screen')
        return cb({ error: '当前屏幕共享已结束或不属于你' });
      producer.appData.smoothPlayback = data.enabled;
      deps.io.to(peer.roomId).emit('screen:playback-policy', screenPlaybackPolicy(deps.socket.id, producer));
      cb({ ok: true });
    },
  );

  /** 5. 获取房间里当前所有人的 producer（新人加入时用） */
  deps.socket.on('ms:get-producers', (...args: unknown[]) => {
    const cb = args.find((a) => typeof a === 'function') as ((list: unknown) => void) | undefined;
    if (!cb) return;
    const peer = peers.get(deps.socket.id);
    if (!peer?.roomId) return cb([]);
    cb(getRoomProducers(peer.roomId, deps.socket.id));
  });

  /** 6. 开始接收某个 producer（consume） */
  deps.socket.on(
    'ms:consume',
    async (
      { producerId, rtpCapabilities, screenDecodeLimits, immediateScreen, screenTransportId }: {
        producerId: string; rtpCapabilities: unknown; screenDecodeLimits?: unknown; immediateScreen?: unknown;
        screenTransportId?: unknown;
      },
      cb: (res: unknown) => void,
    ) => {
      const peer = peers.get(deps.socket.id);
      const viewing = screenTransportId !== undefined;
      const transport = viewing ? peer?.screenRecvTransport : peer?.recvTransport;
      if (!peer?.roomId || !transport || transport.closed) return cb({ error: 'no recv transport' });
      if (viewing && screenTransportId !== transport.id) return cb({ error: 'screen transport mismatch' });
      const roomId = peer.roomId;
      const generation = mediaGeneration(peer);

      const owner = deps.findProducerOwner(producerId);
      if (!owner || !peer.roomId || owner.peer.roomId !== peer.roomId || mobileParent(owner.producer))
        return cb({ error: 'producer is not in your room' });

      const parent = owner.producer;
      const isScreen = parent.appData.type === 'screen' && parent.kind === 'video';
      if (viewing && !isScreen && !(parent.appData.type === 'screen-audio' && parent.kind === 'audio'))
        return cb({ error: 'not a screen track' });
      // Do not forward the sender's zero-delay RTP extension to a phone,
      // a legacy receiver or a consumer asking for ordinary timed playback.
      const offered = isScreen && parent.appData.immediateScreen !== undefined;
      const immediate = offered && parent.appData.immediateScreen === 1 &&
        immediateScreen === 1 && screenDecodeLimits === undefined &&
        parent.appData.smoothPlayback === false && parent.appData.gpuEncoding === true &&
        mediaCodec(parent) === 'av1';
      const capabilities = rtpCapabilities as import('mediasoup').types.RtpCapabilities;
      if (offered && !immediate && Array.isArray(capabilities?.headerExtensions)) {
        rtpCapabilities = { ...capabilities, headerExtensions:
          capabilities.headerExtensions.filter(item => item?.uri !== PLAYOUT_DELAY) };
      }
      const current = () => sessionIsCurrent(peer, roomId, generation) && !transport.closed &&
        (viewing ? peer.screenRecvTransport : peer.recvTransport) === transport && owner.peer.roomId === roomId &&
        peers.get(owner.socketId) === owner.peer && !parent.closed &&
        owner.peer.producers.get(producerId) === parent;
      let consumer: import('mediasoup').types.Consumer | undefined;
      try {
        const canConsume = (id: string) => (deps.mediaRouter ?? router).canConsume({
          producerId: id, rtpCapabilities: rtpCapabilities as never,
        });
        let selected = parent;
        let temporalLayer: number | undefined;
        const limits = isScreen ? parseScreenDecodeLimits(screenDecodeLimits) : [];
        if (limits.length) {
          const quality = chooseMobileScreenQuality({
            codec: mediaCodec(parent), width: parent.appData.outputWidth, height: parent.appData.outputHeight,
            fps: parent.appData.maxFps, producerType: parent.type,
            scalabilityMode: parent.rtpParameters.encodings?.[0]?.scalabilityMode,
            adaptive: parent.appData.mobilePlayback === true, limits,
          });
          if (quality.mode === 'temporal-layer') temporalLayer = quality.temporalLayer;
          if (quality.mode === 'mobile') {
            for (const codec of quality.codecs) {
              const variant = await requestMobileScreenVariant(deps.io, owner.socketId, parent, owner.peer.producers, codec);
              if (!current()) return cb({ error: '语音会话已结束' });
              if (variant && !variant.closed && canConsume(variant.id)) {
                selected = variant;
                break;
              }
            }
          }
        }
        if (!canConsume(selected.id))
          return cb({ error: 'cannot consume' });
        const created = await transport.consume({
          producerId: selected.id,
          rtpCapabilities: rtpCapabilities as never,
          paused: true, // 客户端设置好之后再 resume
          ...(temporalLayer !== undefined ? { preferredLayers: { spatialLayer: 0, temporalLayer } } : {}),
        });

        consumer = created;
        if (!current() || selected.closed || owner.peer.producers.get(selected.id) !== selected) {
          created.close();
          return cb({ error: '语音会话已结束' });
        }
        peer.consumers.set(created.id, created);
        const waitForScreen = isScreen && selected === parent;
        if (waitForScreen) waitingForScreen.add(created);
        if (waitForScreen && screenDecodeLimits === undefined && created.type === 'svc' &&
            parent.rtpParameters.encodings?.[0]?.scalabilityMode === 'L1T2' && mediaCodec(parent) === 'av1') {
          // The SFU can switch from the base layer to the tail of an enhancement
          // frame. Its rewritten sequence numbers have no loss to NACK.
          const joined = performance.now();
          const onLayer = (layers?: { temporalLayer?: number }) => {
            if (layers?.temporalLayer !== 1) return;
            created.observer.off('layerschange', onLayer);
            if (performance.now() - joined < 3_500) firstLayerRise.set(created, performance.now());
          };
          created.observer.on('layerschange', onLayer);
        }

        if (isScreen) {
          if (screenDecodeLimits === undefined && selected === parent)
            watchScreenLayers(transport, parent, created, () =>
              current() && peer.consumers.get(created.id) === created &&
              ![...peer.consumers.values()].some(other =>
                other !== created && other.kind === 'video' && !other.closed));
          created.on('score', (score) => {
            console.log(
              '[media-diag] consumer-score',
              JSON.stringify({
                peerId: deps.socket.id.slice(0, 8),
                consumerId: created.id,
                producerId: selected.id,
                score,
              }),
            );
          });
        }

        created.on('transportclose', () => {
          peer.consumers.delete(created.id);
          deps.syncOnDemandProducer(selected.id);
        });
        created.on('producerclose', () => {
          peer.consumers.delete(created.id);
          deps.socket.emit('ms:consumer-closed', {
            consumerId: created.id,
            producerId,
            peerId: owner.socketId,
            ...screenProducerClosure(parent),
            ...(selected !== parent && !parent.closed ? { mobileVariantClosed: true } : {}),
          });
          if (selected !== parent) deps.syncOnDemandProducer(producerId);
        });

        // Use the current policy even if it changed while this viewer joined voice.
        if (isScreen)
          deps.socket.emit('screen:playback-policy', screenPlaybackPolicy(owner.socketId, parent));
        const screenPlayback: ScreenPlaybackSelection | undefined = limits.length ? {
          mode: selected !== parent ? 'mobile' : temporalLayer !== undefined ? 'temporal-layer' : 'original',
          codec: mediaCodec(selected),
          ...(temporalLayer !== undefined ? { temporalLayer } : {}),
        } : undefined;
        cb({
          id: created.id,
          producerId: selected.id,
          kind: created.kind,
          rtpParameters: created.rtpParameters,
          appData: created.appData,
          ...(immediate && created.rtpParameters.headerExtensions?.some(item => item.uri === PLAYOUT_DELAY)
            ? { immediateScreen: 1 } : {}),
          ...(screenPlayback ? { screenPlayback } : {}),
        });
        // The first key frame is lost if a paused receiver wakes the sender
        // while its ICE/DTLS connection or decoder is still being installed.
        if (!waitForScreen) deps.syncOnDemandProducer(selected.id);
      } catch (e: unknown) {
        if (consumer) deps.closePeerConsumer(deps.socket.id, consumer.id);
        cb({ error: String(e) });
      }
    },
  );

  /** 7. 恢复 consumer（consume 后必须调用） */
  deps.socket.on(
    'ms:resume-consumer',
    async ({ consumerId }: { consumerId: string }, cb?: (result?: { error: string }) => void) => {
      const peer = peers.get(deps.socket.id);
      const consumer = peer?.consumers.get(consumerId);
      if (!peer?.roomId || !consumer || consumer.closed)
        return cb?.({ error: 'consumer not found' });
      const roomId = peer.roomId;
      const generation = mediaGeneration(peer);
      try {
        await consumer.resume();
        if (!sessionIsCurrent(peer, roomId, generation) || consumer.closed ||
            peer.consumers.get(consumerId) !== consumer)
          return cb?.({ error: '语音会话已结束' });
        if (waitingForScreen.delete(consumer)) deps.syncOnDemandProducer(consumer.producerId);
        cb?.();
      } catch (error) {
        cb?.({ error: String(error) });
      }
    },
  );

  // No video RTP can mean either a static scene or a dead consumer. Check
  // source progress over a short interval, without asking the encoder to send
  // a large refresh on every idle desktop. Return no media details.
  const flowChecks = new WeakMap<import('mediasoup').types.Consumer, number>();
  deps.socket.on('ms:check-screen-flow', async (payload: { consumerId?: unknown } | null,
    reply?: (value: { active: boolean }) => void) => {
    if (typeof reply !== 'function') return;
    const idle = () => reply({ active: false });
    const id = payload?.consumerId;
    const peer = peers.get(deps.socket.id);
    if (typeof id !== 'string' || !peer?.roomId) return idle();
    const consumer = peer.consumers.get(id);
    if (!consumer || consumer.kind !== 'video') return idle();
    const owner = deps.findProducerOwner(consumer.producerId);
    if (!owner || owner.producer.appData.type !== 'screen') return idle();
    const room = peer.roomId;
    const generation = mediaGeneration(peer);
    const source = owner.producer;
    const valid = () => sessionIsCurrent(peer, room, generation) &&
      peer.consumers.get(id) === consumer && !consumer.closed && !consumer.paused && !consumer.producerPaused &&
      peers.get(owner.socketId) === owner.peer && owner.peer.roomId === room &&
      owner.peer.producers.get(source.id) === source && !source.paused && !source.closed;
    const start = performance.now();
    if (!valid() || start - (flowChecks.get(consumer) ?? -Infinity) < 4_000) return idle();
    flowChecks.set(consumer, start);
    try {
      const [a] = await source.getStats();
      if (!a || !valid()) return idle();
      await new Promise(resolve => setTimeout(resolve, 420));
      if (!valid()) return idle();
      const [b] = await source.getStats();
      if (!b || !valid() || performance.now() - start > 1_400 ||
          a.ssrc !== b.ssrc || b.packetCount - a.packetCount < 3) return idle();
    } catch { return idle(); }
    reply({ active: true });
  });

  // A missing fragment may prevent the browser from assembling any more
  // pictures while it keeps asking for the same packet. Verify the media
  // feedback and ownership locally before requesting one new picture.
  const repairHistory = new WeakMap<import('mediasoup').types.Consumer, { at: number; nacks: number }>();
  deps.socket.on('ms:request-screen-keyframe', async (payload: { consumerId?: unknown; reason?: unknown } | null) => {
    const id = payload?.consumerId;
    if (typeof id !== 'string') return;
    const peer = peers.get(deps.socket.id);
    const consumer = peer?.consumers.get(id);
    if (!peer?.roomId || !consumer || consumer.kind !== 'video' || consumer.closed ||
        consumer.paused || consumer.producerPaused) return;
    const owner = deps.findProducerOwner(consumer.producerId);
    if (!owner || owner.peer.roomId !== peer.roomId || owner.producer.appData.type !== 'screen') return;
    const producer = owner.producer;
    const roomId = peer.roomId;
    const generation = mediaGeneration(peer);
    const now = performance.now();
    const recent = () => performance.now() - (screenRefreshAt.get(producer) ?? -Infinity) < 3_000;
    const prior = repairHistory.get(consumer);
    const startup = payload?.reason === 'startup';
    const recentRise = () => performance.now() - (firstLayerRise.get(consumer) ?? -Infinity) < 2_700 &&
      consumer.currentLayers?.temporalLayer === 1;
    if (recent() || (prior && now - prior.at < 3_000) || (startup && !recentRise())) return;
    const request = { at: now, nacks: prior?.nacks ?? 0 };
    repairHistory.set(consumer, request);
    try {
      const [sent] = await consumer.getStats();
      if (!sent || !Number.isFinite(sent.nackCount)) return;
      if (startup ? !(recentRise() && sent.nackCount >= 0 && sent.nackCount <= 3 && sent.packetCount >= 48 &&
          sent.packetsLost === 0 && sent.score >= 8) : sent.nackCount < request.nacks + 2) return;
      if (repairHistory.get(consumer) !== request || performance.now() - now > 500 ||
          !sessionIsCurrent(peer, roomId, generation) || peer.consumers.get(id) !== consumer ||
          consumer.closed || consumer.paused || consumer.producerPaused || recent() ||
          producer.closed || producer.paused || owner.peer.roomId !== roomId ||
          peers.get(owner.socketId) !== owner.peer || owner.peer.producers.get(producer.id) !== producer) return;
      request.nacks = sent.nackCount;
      screenRefreshAt.set(producer, performance.now());
      await consumer.requestKeyFrame();
    } catch { /* RTCP retransmission and the browser's own PLI are still active. */ }
  });

  /** 8. 主动停止接收（“停止观看共享”） */
  deps.socket.on(
    'ms:close-consumer',
    ({ consumerId }: { consumerId: string }, cb?: (result: { ok: boolean }) => void) => {
      deps.closePeerConsumer(deps.socket.id, consumerId);
      cb?.({ ok: true });
    },
  );

  /** 9. 关闭一个 producer（停止屏幕共享等） */
  deps.socket.on('ms:close-producer', ({ producerId, shareSessionId, replacing }: {
    producerId: string; shareSessionId?: string; replacing?: boolean;
  }) => {
    const peer = peers.get(deps.socket.id);
    const producer = peer?.producers.get(producerId);
    if (!peer || !producer) return;
    if (replacing === true) markScreenReplacement(producer, shareSessionId);
    producer.close();
    peer.producers.delete(producerId);
    if (peer.roomId) deps.broadcastRoomMembers(peer.roomId);
    // consumer 的 producerclose 事件会自动触发，通知对方
  });
  return {};
}
