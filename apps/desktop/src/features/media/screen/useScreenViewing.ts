import { ScreenRepairBudget } from './screenFrameProgress';
import { useCallback, useEffect, useRef } from 'react';
import { guardScreenVideo } from './screenInteractivePlayback';
import { beginScreenVideoRepair, immediateScreens, type ReceiverMode } from '../transport/screenPlayout';
import { openScreenDownlink } from '../transport/screenDownlink';
import { createScreenWatchRecovery, isStaleScreenPublication, type ScreenPublication, type ScreenPublicationClosed } from '@cove/client-core';
import { Socket } from 'socket.io-client';

import { type RtcVideoCounterSample } from '../diagnostics/mediaDiagnostics';

import {
  Transport,
  Producer,
  Consumer,
  MediaStats,
  EMPTY_STATS,
  RemoteScreen,
  AvailableScreen,
} from '../desktopMediaSupport';

export interface useScreenViewingDependencies {
  readonly recvTransport?: import('react').MutableRefObject<Transport | null>;
  readonly setAvailableScreens: import('react').Dispatch<
    import('react').SetStateAction<AvailableScreen[]>
  >;
  readonly availableScreensRef: import('react').MutableRefObject<Map<string, AvailableScreen>>;
  readonly refreshScreenPlayback: (socketId: string) => void;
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
  readonly consumerByProducer: import('react').MutableRefObject<Map<string, string>>;
  readonly socket: Socket<
    import('@socket.io/component-emitter/lib/cjs').DefaultEventsMap,
    import('@socket.io/component-emitter/lib/cjs').DefaultEventsMap
  >;
  readonly audioEls: import('react').MutableRefObject<Map<string, HTMLAudioElement>>;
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
  readonly detachAnalyser: (key: string) => void;
  readonly setScreenReceiveHasAudio: import('react').Dispatch<
    import('react').SetStateAction<boolean>
  >;
  readonly screenStreams: import('react').MutableRefObject<Map<string, MediaStream>>;
  readonly setRemoteScreen: import('react').Dispatch<
    import('react').SetStateAction<RemoteScreen | null>
  >;
  readonly watchingScreenPeerRef: import('react').MutableRefObject<string | null>;
  readonly setWatchingScreenPeer: import('react').Dispatch<
    import('react').SetStateAction<string | null>
  >;
  readonly videoCounterPrev: import('react').MutableRefObject<RtcVideoCounterSample | null>;
  readonly receiveLossPrev: import('react').MutableRefObject<{
    lost: number;
    packets: number;
  } | null>;
  readonly screenProducer: import('react').MutableRefObject<Producer | null>;
  readonly setStats: import('react').Dispatch<import('react').SetStateAction<MediaStats>>;
  readonly consumeProducer: (
    producerId: string,
    peerId: string,
    kind: string,
    appData: Record<string, unknown>,
    isCurrent?: () => boolean,
    receiverMode?: ReceiverMode,
  ) => Promise<boolean>;
}

export function useScreenViewing(deps: useScreenViewingDependencies) {
  const watchEpoch = useRef(0);
  const downlink = useRef<ReturnType<typeof openScreenDownlink>>(undefined);
  const recovery = useRef<ReturnType<typeof createScreenWatchRecovery> | null>(null);
  const recoveryActions = useRef<{
    replacing: (peerId: string) => void;
    resume: (source: ScreenPublication, current: () => boolean) => Promise<boolean>;
    stop: () => void;
  } | null>(null);
  const publishAvailableScreens = useCallback(() => {
    deps.setAvailableScreens([...deps.availableScreensRef.current.values()]);
  }, []);

  const storeAvailableScreen = useCallback(
    (value: AvailableScreen) => {
      const current = deps.availableScreensRef.current.get(value.socketId);
      if (isStaleScreenPublication(current, value)) return;
      deps.availableScreensRef.current.set(value.socketId, value);
      if (current?.smoothPlayback !== value.smoothPlayback ||
          current?.remoteControlActive !== value.remoteControlActive)
        deps.refreshScreenPlayback(value.socketId);
      publishAvailableScreens();
      recovery.current?.sourceAvailable(value);
    },
    [publishAvailableScreens],
  );

  const removeAvailableScreen = useCallback(
    (socketId: string, videoProducerId?: string) => {
      const current = deps.availableScreensRef.current.get(socketId);
      if (!current || (videoProducerId && current.videoProducerId !== videoProducerId)) return;
      deps.availableScreensRef.current.delete(socketId);
      deps.refreshScreenPlayback(socketId);
      publishAvailableScreens();
    },
    [publishAvailableScreens],
  );

  const clearAvailableScreens = useCallback(() => {
    recovery.current?.cancel();
    watchEpoch.current++;
    downlink.current?.close();
    downlink.current = undefined;
    deps.availableScreensRef.current.clear();
    publishAvailableScreens();
  }, [publishAvailableScreens]);

  const closeLocalConsumer = useCallback(
    (consumerId: string, notifyServer: boolean, retain?: 'audio') => {
      const entry = deps.consumers.current.get(consumerId);
      if (!entry) return;
      deps.consumers.current.delete(consumerId);
      if (deps.consumerByProducer.current.get(entry.producerId) === consumerId)
        deps.consumerByProducer.current.delete(entry.producerId);
      if (notifyServer) deps.socket.emit('ms:close-consumer', { consumerId });
      entry.consumer.close();
      const el = deps.audioEls.current.get(consumerId);
      if (el) {
        el.pause();
        el.srcObject = null;
        deps.audioEls.current.delete(consumerId);
      }
      const output = deps.remoteAudioOutputs.current.get(consumerId);
      if (output) {
        output.close();
        deps.remoteAudioOutputs.current.delete(consumerId);
      }
      deps.detachAnalyser(consumerId);
      if (entry.sourceType === 'screen-audio') deps.setScreenReceiveHasAudio(
        [...deps.consumers.current.values()].some(item => item.sourceType === 'screen-audio' && !item.consumer.closed),
      );
      if (entry.kind === 'video' && retain !== 'audio') {
        const current = deps.availableScreensRef.current.get(entry.socketId);
        if (!current || current.videoProducerId === entry.producerId) {
          deps.screenStreams.current.delete(entry.socketId);
          deps.setRemoteScreen(value => value?.socketId === entry.socketId ? null : value);
        }
      }
    },
    [deps.socket],
  );

  // Also used for screen audio announced after viewing has already started.
  const captureWatchGuard = useCallback((peerId: string) => {
    const epoch = watchEpoch.current;
    return () => watchEpoch.current === epoch && deps.watchingScreenPeerRef.current === peerId;
  }, [deps.watchingScreenPeerRef]);

  const stopWatchingScreen = useCallback(() => {
    recovery.current?.cancel();
    watchEpoch.current += 1;
    const channel = downlink.current;
    downlink.current = undefined;
    channel?.close();
    const peerId = deps.watchingScreenPeerRef.current;
    if (!peerId) return;
    for (const [consumerId, entry] of [...deps.consumers.current]) {
      if (
        entry.socketId !== peerId ||
        (entry.sourceType !== 'screen' && entry.sourceType !== 'screen-audio')
      )
        continue;
      closeLocalConsumer(consumerId, true);
    }
    deps.watchingScreenPeerRef.current = null;
    deps.screenStreams.current.delete(peerId);
    deps.setWatchingScreenPeer(null);
    deps.setRemoteScreen((current) => (current?.socketId === peerId ? null : current));
    deps.videoCounterPrev.current = null;
    deps.receiveLossPrev.current = null;
    if (!deps.screenProducer.current) deps.setStats(EMPTY_STATS);
  }, [closeLocalConsumer]);

  const receiveScreenVideo = useCallback(async (
    source: Pick<AvailableScreen, 'videoProducerId' | 'socketId' | 'androidSender'>,
    isCurrent: () => boolean,
  ) => {
    const { videoProducerId, socketId } = source;
    const android = source.androidSender ?? deps.availableScreensRef.current.get(socketId)?.androidSender;
    const receive = (mode?: ReceiverMode) => deps.consumeProducer(
      videoProducerId, socketId, 'video', { type: 'screen', ...(android && { client: 'android' }) }, isCurrent, mode,
    );
    const ok = await receive();
    if (!ok || !isCurrent()) return false;
    const budget = new ScreenRepairBudget();
    let replacing = false;
    const bind = (mode?: ReceiverMode) => {
      const id = deps.consumerByProducer.current.get(videoProducerId);
      if (!id) return;
      const consumer = deps.consumers.current.get(id)?.consumer;
      const receiver = consumer?.rtpReceiver;
      if (!consumer || !receiver || typeof receiver.getStats !== 'function') return;
      const direct = immediateScreens.get(consumer.track);
      const owns = () => isCurrent() && !consumer.closed &&
        deps.consumerByProducer.current.get(videoProducerId) === id &&
        deps.consumers.current.get(id)?.consumer === consumer;
      const replace = (next?: ReceiverMode) => {
        if (replacing || !owns() || !deps.socket.connected || !budget.take(performance.now())) return false;
        replacing = true;
        const release = beginScreenVideoRepair(deps.screenStreams.current.get(socketId), consumer.track);
        closeLocalConsumer(id, true, 'audio');
        void (async () => {
          let success = false;
          try {
            for (const delay of [0, 200, 750]) {
              if (delay) await new Promise(resolve => setTimeout(resolve, delay));
              if (!isCurrent() || !deps.socket.connected) return;
              if (await receive(next)) {
                success = true;
                if (isCurrent()) bind(next);
                return;
              }
            }
          } catch (error) {
            console.warn('[screen] 恢复共享画面失败', error);
          } finally {
            replacing = false;
            release?.(success && isCurrent());
            if (!success && isCurrent() && !deps.consumerByProducer.current.has(videoProducerId))
              stopWatchingScreen();
          }
        })();
        return true;
      };
      if (direct) direct.restore = () => replace('buffered');
      const stop = guardScreenVideo(receiver, owns,
        // Missing RTP fragments don't imply a decoder fault. A new video-only
        // subscription retains the negotiated low-delay profile and audio clock.
        reason => replace(reason === 'decoder' ? 'native' : mode),
        reason => {
          if (owns() && deps.socket.connected)
            deps.socket.volatile.emit('ms:request-screen-keyframe', { consumerId: consumer.id, reason });
        },
        mode ? undefined : () => replace('buffered'),
        async () => {
          if (!owns() || !deps.socket.connected) return false;
          const reply = await deps.socket.timeout(1_800).emitWithAck('ms:check-screen-flow', { consumerId: id });
          return owns() && reply?.active === true;
        },
        !receiver.transform && !direct && !android);
      consumer.observer.once('close', stop);
    };
    bind();
    return true;
  }, [deps.consumeProducer, deps.consumers, deps.consumerByProducer, deps.screenStreams, deps.socket, closeLocalConsumer, stopWatchingScreen]);

  recoveryActions.current = {
    replacing: peerId => {
      watchEpoch.current++;
      // When the source disappeared during setup the old handshake can no
      // longer confirm its audio route. Resume on the live voice connection.
      if (downlink.current && !downlink.current.confirmed) {
        downlink.current.close();
        downlink.current = undefined;
      }
      for (const [consumerId, entry] of [...deps.consumers.current]) {
        if (entry.socketId === peerId && ['screen', 'screen-audio'].includes(entry.sourceType ?? ''))
          closeLocalConsumer(consumerId, true);
      }
    },
    resume: async (source, current) => {
      const guard = captureWatchGuard(source.socketId);
      const isCurrent = () => current() && guard();
      const ok = await receiveScreenVideo(source, isCurrent);
      if (!ok || !isCurrent()) return false;
      const latest = deps.availableScreensRef.current.get(source.socketId);
      if (latest?.audioProducerId)
        await deps.consumeProducer(latest.audioProducerId, source.socketId, 'audio', { type: 'screen-audio' }, isCurrent);
      return isCurrent();
    },
    stop: stopWatchingScreen,
  };
  if (!recovery.current) recovery.current = createScreenWatchRecovery({
    isWatching: peerId => deps.watchingScreenPeerRef.current === peerId,
    onReplacing: peerId => recoveryActions.current!.replacing(peerId),
    resume: (source, current) => recoveryActions.current!.resume(source, current),
    stop: () => recoveryActions.current!.stop(),
  });
  useEffect(() => () => {
    watchEpoch.current++;
    recovery.current?.cancel();
    downlink.current?.close();
    downlink.current = undefined;
  }, []);
  const screenPublicationClosed = useCallback((closed: ScreenPublicationClosed) => recovery.current?.sourceClosed(closed), []);

  const watchScreen = useCallback(
    async function watch(socketId?: string, separate = true): Promise<void> {
      const source = socketId
        ? deps.availableScreensRef.current.get(socketId)
        : (deps.availableScreensRef.current.values().next().value as AvailableScreen | undefined);
      if (!source || deps.watchingScreenPeerRef.current === source.socketId) return;
      if (deps.watchingScreenPeerRef.current) stopWatchingScreen();

      const epoch = ++watchEpoch.current;
      const isCurrent = () => watchEpoch.current === epoch &&
        deps.watchingScreenPeerRef.current === source.socketId;
      deps.watchingScreenPeerRef.current = source.socketId;
      recovery.current!.begin(source);
      deps.setWatchingScreenPeer(source.socketId);
      deps.videoCounterPrev.current = null;
      deps.receiveLossPrev.current = null;
      // Opus voice and stereo sharing have different ptime, DTX and channel
      // parameters but use the same payload type. Keep the A/V pair on its
      // own BUNDLE group if both endpoints support that transport.
      const channel = separate ? openScreenDownlink(deps.recvTransport?.current, source.socketId, () => {
        if (downlink.current !== channel || deps.watchingScreenPeerRef.current !== source.socketId) return;
        stopWatchingScreen();
        void watch(source.socketId, false);
      }) : undefined;
      downlink.current = channel;
      const dedicated = channel && await channel.ready;
      if (!isCurrent()) return;
      let videoOk = await receiveScreenVideo(source, isCurrent);
      if (!isCurrent()) return;
      if (!videoOk && dedicated) {
        channel.close();
        downlink.current = undefined;
        videoOk = await receiveScreenVideo(source, isCurrent);
      }
      if (!isCurrent()) return;
      if (!videoOk) {
        channel?.close();
        downlink.current = undefined;
        recovery.current?.cancel();
        deps.watchingScreenPeerRef.current = null;
        deps.setWatchingScreenPeer(null);
        return;
      }
      channel?.confirm();
      const latest = deps.availableScreensRef.current.get(source.socketId);
      if (latest?.audioProducerId)
        await deps.consumeProducer(latest.audioProducerId, source.socketId, 'audio', {
          type: 'screen-audio',
        }, isCurrent);
    },
    [deps.consumeProducer, stopWatchingScreen, receiveScreenVideo],
  );
  return {
    publishAvailableScreens,
    storeAvailableScreen,
    removeAvailableScreen,
    clearAvailableScreens,
    closeLocalConsumer,
    stopWatchingScreen,
    watchScreen,
    captureWatchGuard,
    screenPublicationClosed,
  };
}
