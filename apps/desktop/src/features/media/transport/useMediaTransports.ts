import { useCallback, useEffect, useRef } from 'react';
import { Socket } from 'socket.io-client';
import { Device } from 'mediasoup-client';
import { udpMediaOptions, UdpMediaUnavailable, type IceRecoveryRegistration } from '@cove/client-core';

import {
  applyAudioElementOutput,
  createRemoteAudioOutput,
  isMemberVoiceAudio,
} from '../audio/audioDevices';

import {
  Transport,
  Consumer,
  RtpCapabilities,
  emitAsync,
  RemoteScreen,
  AvailableScreen,
} from '../desktopMediaSupport';
import { microphoneEchoMode } from '../microphone/microphoneEcho';
import { screenUplinkDevices, ScreenTransportUnavailable, supportScreenUplink, waitForScreenTransport } from './screenUplink';
import { awaitingScreenVideo, screenDownlink, supportScreenDownlink } from './screenDownlink';
import { immediateScreenAccepted, immediateScreens, repairingScreenVideo, screenPlayoutOffer, supportsImmediateScreen, type ReceiverMode } from './screenPlayout';
import { checkAv1ScreenPublication } from '../screen/createAv1ScreenSender';
import { prepareScreenReceiver } from '../screen/screenInteractivePlayback';
import { AudioPlayoutPolicy, readAudioPlayoutMode } from './audioPlayoutPolicy';
import type { createVoiceReceiver } from '../voice/voiceReceiver';
import { isMicrophone, isOpusMicrophone } from '../voice/voiceLatency';

export interface useMediaTransportsDependencies {
  readonly deviceRef: import('react').MutableRefObject<Device | null>;
  readonly sendTransport: import('react').MutableRefObject<Transport | null>;
  readonly recvTransport: import('react').MutableRefObject<Transport | null>;
  readonly mediaGeneration: import('react').MutableRefObject<number>;
  readonly socket: Socket<
    import('@socket.io/component-emitter/lib/cjs').DefaultEventsMap,
    import('@socket.io/component-emitter/lib/cjs').DefaultEventsMap
  >;
  readonly checkTransport: (key: string, state: string, context?: Omit<IceRecoveryRegistration, 'key' | 'onFailure'>,
    onFailure?: (code: string) => void) => void;
  readonly consumerByProducer: import('react').MutableRefObject<Map<string, string>>;
  readonly pendingProducers: import('react').MutableRefObject<Set<string>>;
  readonly consumers: import('react').MutableRefObject<
    Map<
      string,
      {
        consumer: Consumer;
        socketId: string;
        kind: string;
        producerId: string;
        sourceType?: string;
      }
    >
  >;
  readonly setRemoteScreen: import('react').Dispatch<
    import('react').SetStateAction<RemoteScreen | null>
  >;
  readonly removeRemoteApplicationAudio: (socketId: string, producerId?: string) => void;
  readonly remoteAudioOutputs: import('react').MutableRefObject<
    Map<
      string,
      {
        source: MediaStreamAudioSourceNode;
        gain: GainNode;
        setVolume(value: number): void;
        resume(): Promise<void>;
        close(): void;
      }
    >
  >;
  readonly setScreenReceiveHasAudio: import('react').Dispatch<
    import('react').SetStateAction<boolean>
  >;
  readonly ensureAudioCtx: () => AudioContext;
  readonly screenReceiveVolumeRef: import('react').MutableRefObject<number>;
  readonly masterOutputGain: import('react').MutableRefObject<GainNode | null>;
  readonly memberVolumesRef: import('react').MutableRefObject<Record<string, number>>;
  readonly applicationAudioReceiveVolumesRef: import('react').MutableRefObject<
    Record<string, number>
  >;
  readonly audioEls: import('react').MutableRefObject<Map<string, HTMLAudioElement>>;
  readonly selectedAudioOutputRef: import('react').MutableRefObject<string>;
  readonly detachAnalyser: (key: string) => void;
  readonly attachAnalyser: (
    key: string,
    stream: MediaStream,
    socketId: string,
    type?: 'voice' | 'application',
    playbackGain?: () => number,
  ) => void;
  readonly audioCtxRef: import('react').MutableRefObject<AudioContext | null>;
  readonly rawAudioRef?: import('react').MutableRefObject<MediaStream | null>;
  readonly masterOutputVolumeRef: import('react').MutableRefObject<number>;
  readonly startMeters: () => void;
  readonly screenStreams: import('react').MutableRefObject<Map<string, MediaStream>>;
  readonly availableScreensRef: import('react').MutableRefObject<Map<string, AvailableScreen>>;
}

export function useMediaTransports(deps: useMediaTransportsDependencies) {
  const remoteControlGroup = useRef<string | null>(null);
  const audioPlayoutPolicy = useRef<AudioPlayoutPolicy | null>(null);
  const getPlayoutPolicy = useCallback(() => {
    audioPlayoutPolicy.current ??= new AudioPlayoutPolicy(readAudioPlayoutMode(), {
      getScreenPlayback: groupId => deps.availableScreensRef.current.get(groupId.slice('screen-'.length)),
      remoteControlGroupId: remoteControlGroup.current,
    });
    return audioPlayoutPolicy.current;
  }, []);
  const setScreenRemoteControl = useCallback((sharerSocketId: string | null) => {
    remoteControlGroup.current = sharerSocketId ? `screen-${sharerSocketId}` : null;
    audioPlayoutPolicy.current?.setRemoteControlGroup(remoteControlGroup.current);
  }, []);
  const refreshScreenPlayback = useCallback((socketId: string) => {
    audioPlayoutPolicy.current?.refreshScreenPlayback(`screen-${socketId}`);
  }, []);

  useEffect(() => {
    const policy = getPlayoutPolicy();
    return () => {
      policy.dispose();
      if (audioPlayoutPolicy.current === policy) audioPlayoutPolicy.current = null;
    };
  }, [getPlayoutPolicy]);

  // ── 初始化 mediasoup Device + 两条 transport ────────────────────────────────

  const setupDevice = useCallback(async (): Promise<boolean> => {
    if (deps.deviceRef.current && deps.sendTransport.current && deps.recvTransport.current)
      return true;
    const generation = deps.mediaGeneration.current;
    const ownerSocketId = deps.socket.id;
    const ensureCurrent = () => {
      if (generation !== deps.mediaGeneration.current) throw new Error('语音加入已取消');
    };
    try {
      const caps = await emitAsync<RtpCapabilities>(deps.socket, 'ms:capabilities');
      ensureCurrent();
      const device = new Device();
      await device.load({ routerRtpCapabilities: caps });
      ensureCurrent();
      deps.deviceRef.current = device;

      // ── 发送 transport ───────────────────────────────────────────────────
      // Independent directions: overlap their signalling round trips. Promise.all
      // observes both rejections, including when the session is cancelled.
      const [sendParams, recvParams] = await Promise.all([
        emitAsync<Record<string, unknown>>(deps.socket, 'ms:create-transport', {
          direction: 'send',
        }),
        emitAsync<Record<string, unknown>>(deps.socket, 'ms:create-transport', {
          direction: 'recv',
        }),
      ]);
      ensureCurrent();
      const sendOptions = udpMediaOptions(sendParams);
      const recvOptions = udpMediaOptions(recvParams);
      const st = device.createSendTransport(sendOptions as never);

      const bindSend = (outgoing: Transport) => {
        outgoing.on('connect', ({ dtlsParameters }, ok, err) => {
          emitAsync(deps.socket, 'ms:connect-transport', {
            transportId: outgoing.id,
            dtlsParameters,
          })
            .then(ok, error => err(outgoing === st ? error : new ScreenTransportUnavailable()));
        });

        outgoing.on('produce', async ({ kind, rtpParameters, appData }, ok, err) => {
          try {
            if (outgoing !== st && kind === 'video') {
              await waitForScreenTransport(outgoing);
              ensureCurrent();
            }
            // mediasoup has finished local negotiation at this point. Confirm
            // GPU AV1 can start a coded sequence before advertising the producer.
            const check = checkAv1ScreenPublication(appData);
            if (check) {
              await check;
              ensureCurrent();
              if (outgoing.closed) throw new Error('共享通道已关闭');
            }
            const { producerId } = await emitAsync<{ producerId: string }>(deps.socket, 'ms:produce', {
              transportId: outgoing.id,
              kind,
              ...(kind === 'video' ? screenPlayoutOffer(rtpParameters, appData,
                outgoing !== st && sendParams.immediateScreen === 1) : { rtpParameters, appData }),
            });
            ok({ id: producerId });
          } catch (error) {
            err(error instanceof Error ? error : new Error(String(error)));
          }
        });
      };
      bindSend(st);
      if (sendParams.primaryScreen === 1) {
        const screenDevice = screenUplinkDevices(device, caps, () => new Device());
        supportScreenUplink(st, async (current, fail, videoCeiling) => {
          // Load only the screen profile, in parallel with server signalling.
          const profile = screenDevice(videoCeiling);
          const params = await emitAsync<Record<string, unknown>>(deps.socket, 'ms:create-transport', {
            direction: 'send', purpose: 'screen', primary: true,
          });
          const closeServer = () => {
            if (typeof params.id === 'string' && params.id !== st.id)
              deps.socket.emit('ms:close-screen-transport', { transportId: params.id });
          };
          try {
            const selected = await profile;
            if (!current() || typeof params.id !== 'string' || !params.id || params.id === st.id || params.purpose !== 'screen')
              throw new Error('共享通道不可用');
            const upload = selected.createSendTransport(udpMediaOptions(params) as never);
            try { bindSend(upload); } catch (error) { upload.close(); throw error; }
            const context = {
              transport: upload, capability: params.iceRestart, ownerSocketId,
              isCurrent: () => !upload.closed && current() && deps.sendTransport.current === st,
            };
            const observe = (state: string) => deps.checkTransport('screen', state, context, fail);
            upload.on('connectionstatechange', state => { if (context.isCurrent()) observe(state); });
            upload.observer.once('close', () => { observe('closed'); closeServer(); });
            return upload;
          } catch (error) {
            closeServer();
            throw error;
          }
        });
      }

      st.on('connectionstatechange', (state) => {
        if (deps.sendTransport.current !== st) return;
        deps.checkTransport('send', state, {
          transport: st, capability: sendParams.iceRestart, ownerSocketId,
          isCurrent: () => generation === deps.mediaGeneration.current && deps.sendTransport.current === st,
        });
        console.log(`%c[ms-client] 发送通道(send): ${state}`, 'color:#3b82f6;font-weight:bold');
        if (state === 'connected')
          console.log('%c[ms-client] [OK] 发送通道已连通，麦克风/屏幕可以上行', 'color:#22c55e');
        if (state === 'failed')
          console.error(
            '[ms-client] [ERROR] 发送通道连接失败，请检查公网 IP 和媒体端口的 UDP 转发',
          );
        if (state === 'disconnected') console.warn('[ms-client] [WARN] 发送通道断开（网络抖动？）');
      });

      deps.sendTransport.current = st;

      // ── 接收 transport ───────────────────────────────────────────────────
      ensureCurrent();
      const rt = device.createRecvTransport(recvOptions as never);

      const bindReceive = (incoming: Transport) => {
        incoming.on('connect', ({ dtlsParameters }, ok, err) => {
          emitAsync(deps.socket, 'ms:connect-transport', {
            transportId: incoming.id,
            dtlsParameters,
          }).then(ok).catch(err);
        });
      };
      bindReceive(rt);
      if (recvParams.screenReceive === 1) {
        supportScreenDownlink(rt, async (current, fail) => {
          const valid = () => current() && deps.recvTransport.current === rt &&
            generation === deps.mediaGeneration.current && deps.socket.id === ownerSocketId;
          if (!valid()) throw new Error('观看已结束');
          const params = await emitAsync<Record<string, unknown>>(deps.socket, 'ms:create-transport', {
            direction: 'recv', purpose: 'screen-view',
          });
          const closeServer = () => {
            if (typeof params.id === 'string' && params.id !== rt.id && params.id !== st.id)
              deps.socket.emit('ms:close-screen-transport', { transportId: params.id });
          };
          try {
            if (!valid() || typeof params.id !== 'string' || !params.id || params.id === rt.id ||
                params.id === st.id || params.purpose !== 'screen-view') throw new Error('共享接收通道不可用');
            const view = device.createRecvTransport(udpMediaOptions(params) as never);
            try { bindReceive(view); } catch (error) { view.close(); throw error; }
            const context = {
              transport: view, capability: params.iceRestart, ownerSocketId,
              isCurrent: () => !view.closed && current() && deps.recvTransport.current === rt,
            };
            const observe = (state: string) => deps.checkTransport('screen-recv', state, context, fail);
            view.on('connectionstatechange', state => { if (context.isCurrent()) observe(state); });
            view.observer.once('close', () => { observe('closed'); closeServer(); });
            return view;
          } catch (error) {
            closeServer();
            throw error;
          }
        });
      }

      rt.on('connectionstatechange', (state) => {
        if (deps.recvTransport.current !== rt) return;
        deps.checkTransport('recv', state, {
          transport: rt, capability: recvParams.iceRestart, ownerSocketId,
          isCurrent: () => generation === deps.mediaGeneration.current && deps.recvTransport.current === rt,
        });
        console.log(`%c[ms-client] 接收通道(recv): ${state}`, 'color:#a855f7;font-weight:bold');
        if (state === 'connected')
          console.log('%c[ms-client] [OK] 接收通道已连通，可以收到别人的音视频', 'color:#22c55e');
        if (state === 'failed')
          console.error(
            '[ms-client] [ERROR] 接收通道连接失败，请检查公网 IP 和媒体端口的 UDP 转发',
          );
        if (state === 'disconnected') console.warn('[ms-client] [WARN] 接收通道断开（网络抖动？）');
      });

      deps.recvTransport.current = rt;
      return true;
    } catch (e) {
      if (generation === deps.mediaGeneration.current) {
        deps.sendTransport.current?.close();
        deps.sendTransport.current = null;
        deps.recvTransport.current?.close();
        deps.recvTransport.current = null;
        deps.deviceRef.current = null;
      }
      console.error('[mediasoup] 初始化失败:', e);
      if (e instanceof UdpMediaUnavailable) throw e;
      return false;
    }
  }, [deps.socket, deps.checkTransport]);

  // ── 消费一个 producer（接收对方音频/视频）──────────────────────────────────

  const consumeProducer = useCallback(
    async (
      producerId: string,
      peerId: string,
      kind: string,
      appData: Record<string, unknown>,
      isCurrent: () => boolean = () => true,
      receiverMode?: ReceiverMode,
    ): Promise<boolean> => {
      const device = deps.deviceRef.current;
      const voice = deps.recvTransport.current;
      if (!device || !voice || !isCurrent()) return false;
      const isScreenMedia = appData?.type === 'screen' || appData?.type === 'screen-audio';
      if (isScreenMedia && kind === 'audio' && awaitingScreenVideo(voice, peerId)) return false;
      const rt = isScreenMedia ? screenDownlink(voice, peerId) ?? voice : voice;
      if (deps.consumerByProducer.current.has(producerId)) return true;
      if (deps.pendingProducers.current.has(producerId)) return false;
      deps.pendingProducers.current.add(producerId);
      const generation = deps.mediaGeneration.current;
      let serverConsumerId: string | undefined;
      let createdConsumer: Consumer | undefined;
      let createdStream: MediaStream | undefined;
      let presentation: Awaited<ReturnType<typeof prepareScreenReceiver>>;
      let microphoneReceiver: ReturnType<typeof createVoiceReceiver>;
      let stopAudioPlayout = () => {};
      const detachScreenTrack = () => {
        presentation?.dispose();
        if (!isScreenMedia || !createdStream || !createdConsumer) return;
        immediateScreens.delete(createdConsumer.track);
        createdStream.removeTrack(createdConsumer.track);
        if (deps.screenStreams.current.get(peerId) !== createdStream) return;
        if (createdStream.getTracks().length === 0) deps.screenStreams.current.delete(peerId);
        const previous = createdConsumer.track;
        if (!createdStream.getVideoTracks().length &&
            !createdStream.getAudioTracks().some(audio => repairingScreenVideo(audio, previous)))
          deps.setRemoteScreen(current => current?.stream === createdStream ? null : current);
      };
      const cleanup = () => {
        microphoneReceiver?.dispose();
        presentation?.dispose();
        const consumer = createdConsumer;
        if (consumer) {
          stopAudioPlayout();
          detachScreenTrack();
          consumer.close();
          deps.consumers.current.delete(consumer.id);
          deps.detachAnalyser(consumer.id);
          if (deps.consumerByProducer.current.get(producerId) === consumer.id)
            deps.consumerByProducer.current.delete(producerId);
          deps.remoteAudioOutputs.current.get(consumer.id)?.close();
          deps.remoteAudioOutputs.current.delete(consumer.id);
          const element = deps.audioEls.current.get(consumer.id);
          if (element) {
            element.pause();
            element.srcObject = null;
            deps.audioEls.current.delete(consumer.id);
          }
          if (sourceTypeForCleanup === 'screen-audio')
            deps.setScreenReceiveHasAudio(
              [...deps.consumers.current.values()].some(entry =>
                entry.sourceType === 'screen-audio' && !entry.consumer.closed),
            );
        }
        if (serverConsumerId && deps.socket.connected)
          deps.socket.emit('ms:close-consumer', { consumerId: serverConsumerId });
      };
      const sourceTypeForCleanup = typeof appData?.type === 'string' ? appData.type : undefined;
      const resume = async (consumer: Consumer) => {
        await emitAsync(deps.socket, 'ms:resume-consumer', { consumerId: consumer.id });
        if (generation !== deps.mediaGeneration.current || consumer.closed || rt.closed || !isCurrent()) {
          cleanup();
          return false;
        }
        return true;
      };

      try {
        const adaptive = isScreenMedia && receiverMode !== 'native' && readAudioPlayoutMode() === 'adaptive';
        const androidScreen = appData?.client === 'android' && appData?.type === 'screen';
        const immediate = adaptive && !androidScreen && !receiverMode && appData?.type === 'screen' && kind === 'video' &&
          supportsImmediateScreen(deps.ensureAudioCtx);
        const request = emitAsync<Record<string, unknown>>(deps.socket, 'ms:consume', {
          producerId,
          rtpCapabilities: device.rtpCapabilities,
          ...(rt !== voice ? { screenTransportId: rt.id } : {}),
          ...(immediate ? { immediateScreen: 1 } : {}),
        });

        // The normal GPU route bypasses the transform. Do not start a
        // redundant decoder there, or bind a worker to a stale consumer.
        const preparing = adaptive && !immediate
          ? prepareScreenReceiver(kind, request.then(p => p?.rtpParameters, () => undefined), androidScreen)
          : undefined;
        const params = await request;
        serverConsumerId = typeof params.id === 'string' ? params.id : undefined;
        if (generation !== deps.mediaGeneration.current || rt.closed || !isCurrent()) {
          void preparing?.then(p => p?.dispose());
          cleanup();
          return false;
        }
        const sourceType = typeof appData?.type === 'string' ? appData.type : undefined;
        // 屏幕音画共用同步组；麦克风和独立应用音频不能混入该组。
        const streamGroup =
          sourceType === 'screen' || sourceType === 'screen-audio'
            ? 'screen'
            : sourceType === 'application-audio'
            ? 'application-audio'
            : 'mic';
        const direct = immediateScreenAccepted(immediate, params);
        if (adaptive && !direct) {
          presentation = await (preparing ?? prepareScreenReceiver(kind, params.rtpParameters, androidScreen));
          if (generation !== deps.mediaGeneration.current || rt.closed || !isCurrent()) {
            cleanup();
            return false;
          }
        }
        const mic = isMicrophone(kind, sourceType);
        if (isOpusMicrophone(kind, sourceType, params.rtpParameters) &&
            readAudioPlayoutMode() === 'adaptive' && typeof RTCRtpScriptTransform === 'function') {
          microphoneReceiver = await import('../voice/voiceReceiver')
            .then(module => module.createVoiceReceiver()).catch(() => undefined);
          if (generation !== deps.mediaGeneration.current || rt.closed || !isCurrent()) {
            cleanup();
            return false;
          }
        }
        const consumer = await rt.consume({
          ...params,
          streamId: `${streamGroup}-${peerId}`,
          ...(presentation ? { onRtpReceiver: presentation.bind } : {}),
          ...(microphoneReceiver ? { onRtpReceiver: microphoneReceiver.bind } : {}),
        } as never);
        createdConsumer = consumer;
        if (microphoneReceiver) consumer.observer.on('close', microphoneReceiver.dispose);
        if (rt !== voice && kind === 'video') await waitForScreenTransport(rt);
        if (generation !== deps.mediaGeneration.current || rt.closed || !isCurrent()) {
          cleanup();
          return false;
        }
        deps.consumers.current.set(consumer.id, {
          consumer,
          socketId: peerId,
          kind,
          producerId,
          sourceType,
        });
        deps.consumerByProducer.current.set(producerId, consumer.id);
        console.log(`%c[ms-client] 开始接收 ${kind} 流，来自 ${peerId}`, 'color:#06b6d4');
        const policy = getPlayoutPolicy();
        stopAudioPlayout = policy.watch(
          consumer,
          `${streamGroup}-${peerId}`,
          kind,
          streamGroup === 'screen',
          mic,
        );

        consumer.on('trackended', () => {
          detachScreenTrack();
          if (sourceType === 'application-audio')
            deps.removeRemoteApplicationAudio(peerId, producerId);
          if (sourceType === 'screen-audio') {
            deps.remoteAudioOutputs.current.get(consumer.id)?.close();
            deps.remoteAudioOutputs.current.delete(consumer.id);
            deps.setScreenReceiveHasAudio(
              [...deps.consumers.current.values()].some(entry =>
                entry.consumer !== consumer && entry.sourceType === 'screen-audio' && !entry.consumer.closed),
            );
          }
        });

        // Keep both screen tracks in one stable playback stream, regardless of
        // arrival order. RTP grouping and the HTML video must agree on identity.
        const stream = isScreenMedia
          ? deps.screenStreams.current.get(peerId) ?? new MediaStream()
          : new MediaStream([consumer.track]);
        if (isScreenMedia) {
          stream.addTrack(consumer.track);
          deps.screenStreams.current.set(peerId, stream);
        }
        createdStream = stream;
        if (direct) immediateScreens.set(consumer.track, {});
        consumer.observer?.on('close', detachScreenTrack);

        if (kind === 'audio') {
          if (sourceType === 'screen-audio') {
            // The combined stream keeps screen sync; Web Audio retains volume
            // and output-device control through one audible gain path.
            try {
              const context = deps.ensureAudioCtx();
              const output = createRemoteAudioOutput(
                context,
                stream,
                deps.screenReceiveVolumeRef.current,
                new Audio(),
                deps.masterOutputGain.current ?? context.destination,
                {
                  allowed() {
                    // Browser-only AEC does not see playback outside Chromium.
                    const mic = deps.rawAudioRef?.current;
                    return deps.selectedAudioOutputRef.current === 'default' &&
                      (!mic || microphoneEchoMode(mic) === 'all');
                  },
                  verify: () => policy.screenOutputAvailable(`screen-${peerId}`, consumer.id, true),
                  canFollow: () => policy.canFollowScreenOutput(`screen-${peerId}`, consumer.id),
                },
              );
              presentation?.register(consumer.track, output);
              deps.remoteAudioOutputs.current.set(consumer.id, output);
              void output.resume().catch((error) => {
                console.warn('[audio] 恢复共享音频输出失败，等待下一次点击重试', error);
                document.addEventListener(
                  'click',
                  () => {
                    if (deps.remoteAudioOutputs.current.get(consumer.id) === output)
                      void output.resume().catch(() => {});
                  },
                  { once: true },
                );
              });
            } catch (error) {
              console.warn('[audio] 无法播放共享音频', error);
            }
            deps.setScreenReceiveHasAudio(true);
            return await resume(consumer);
          }
          const isVoice = isMemberVoiceAudio(kind, sourceType);
          const memberVolume = deps.memberVolumesRef.current[peerId] ?? 1;
          const volume =
            sourceType === 'application-audio'
              ? deps.applicationAudioReceiveVolumesRef.current[peerId] ?? 1
              : memberVolume;
          let usesGainOutput = false;
          if (isVoice) {
            try {
              const context = deps.ensureAudioCtx();
              const output = createRemoteAudioOutput(
                context,
                stream,
                volume,
                new Audio(),
                deps.masterOutputGain.current ?? context.destination,
              );
              deps.remoteAudioOutputs.current.set(consumer.id, output);
              usesGainOutput = true;
              void microphoneReceiver?.start(output, sink => {
                const input = deps.rawAudioRef?.current;
                // System echo cancellation covers audio outside the browser.
                return !!input && microphoneEchoMode(input) === 'all' &&
                  (deps.selectedAudioOutputRef.current === 'default' ? '' : deps.selectedAudioOutputRef.current) === sink;
              });
              void output.resume().catch((error) => {
                console.warn('[audio] 恢复远端音频输出失败，等待下一次点击重试', error);
                document.addEventListener(
                  'click',
                  () => {
                    if (deps.remoteAudioOutputs.current.get(consumer.id) === output)
                      void output.resume().catch(() => {});
                  },
                  { once: true },
                );
              });
            } catch (error) {
              console.warn('[audio] 创建远端音频增益失败，回退到标准音量', error);
            }
          }
          if (!usesGainOutput) {
            // 麦克风和独立应用音频的兼容回退。
            const el = new Audio();
            el.autoplay = true;
            el.volume = Math.min(1, volume);
            el.muted = volume === 0;
            el.srcObject = stream;
            deps.audioEls.current.set(consumer.id, el);
            applyAudioElementOutput(el, deps.selectedAudioOutputRef.current)
              .catch((error) => {
                console.warn('[audio] 远端音频切换输出设备失败，使用系统默认设备', error);
              })
              .finally(() =>
                el.play().catch((error) => {
                  console.warn('[audio] 自动播放被阻止，等待下一次点击重试', {
                    sourceType,
                    error,
                  });
                  const resume = () => {
                    if (deps.audioEls.current.get(consumer.id) !== el) return;
                    void el.play().catch((retryError) =>
                      console.warn('[audio] 点击后仍无法播放远端音频', {
                        sourceType,
                        error: retryError,
                      }),
                    );
                  };
                  document.addEventListener('click', resume, { once: true });
                }),
              );
          }
          if (sourceType === 'application-audio') {
            // 旁路分析不会连接扬声器；电平按当前实际播放路径的增益计算。
            deps.attachAnalyser(consumer.id, stream, peerId, 'application', () => {
              const element = deps.audioEls.current.get(consumer.id);
              if (!element || element.paused) return 0;
              const output = deps.remoteAudioOutputs.current.get(consumer.id);
              if (output)
                return deps.audioCtxRef.current?.state === 'running'
                  ? output.gain.gain.value * deps.masterOutputVolumeRef.current
                  : 0;
              return element.muted ? 0 : element.volume;
            });
            deps.startMeters();
          } else if (isVoice) {
            deps.attachAnalyser(consumer.id, stream, peerId);
            deps.startMeters();
          }
        } else if (kind === 'video') {
          // Late screen audio joins this same object without restarting video.
          deps.screenStreams.current.set(peerId, stream);
          presentation?.register(consumer.track);
          deps.setRemoteScreen({
            socketId: peerId,
            stream,
            setFramePacing: active => policy.setFramePacing(`screen-${peerId}`, consumer.id, active),
            followNativeAudio: (age, target) => policy.followNativeAudio(`screen-${peerId}`, consumer.id, age, target),
          });
        }

        // Prepare the sink before asking the server to forward the first media
        // packets. Waiting for the ACK first needlessly stalls first playback.
        return await resume(consumer);
      } catch (e) {
        cleanup();
        console.error('[mediasoup] consume 失败:', e);
        return false;
      } finally {
        if (generation === deps.mediaGeneration.current)
          deps.pendingProducers.current.delete(producerId);
      }
    },
    [deps.removeRemoteApplicationAudio, deps.socket, getPlayoutPolicy],
  );
  return { setupDevice, consumeProducer, refreshScreenPlayback, setScreenRemoteControl };
}
