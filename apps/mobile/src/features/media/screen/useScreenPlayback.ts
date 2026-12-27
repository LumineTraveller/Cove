import { useCallback, useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import type { ScreenPlaybackPolicy } from '@cove/contracts';
import type { AvailableScreen } from '../mobileMediaSupport';
import type { UseMediaTransportsDependencies } from '../transport/useMediaTransports';
import { screenPlaybackNative } from './screenPlaybackNative';

const SMOOTH_SCREEN_TARGET_MS = 35;
type Playout = { key: string; target: number; applied: number | null };
type NativeReceiver = { id: string; _peerConnectionId: number };

export function screenPlayoutTarget(policy: ScreenPlaybackPolicy | undefined, localControl: boolean) {
  return policy?.smoothPlayback === true && policy.remoteControlActive !== true && !localControl
    ? SMOOTH_SCREEN_TARGET_MS : -1;
}

export function useScreenPlayback(
  socket: Socket,
  roomId: string,
  screens: React.RefObject<Map<string, AvailableScreen>>,
  consumers: UseMediaTransportsDependencies['consumers'],
) {
  const policies = useRef(new Map<string, ScreenPlaybackPolicy>());
  const active = useRef(new Map<string, Playout>());
  const controlling = useRef(false);
  const update = useCallback(async (peerId: string) => {
    const entries = [...consumers.current.values()].filter(entry => entry.socketId === peerId);
    const videoEntry = entries.find(entry => entry.sourceType === 'screen');
    const video = videoEntry?.consumer.rtpReceiver as NativeReceiver | undefined;
    const audio = entries.find(entry => entry.sourceType === 'screen-audio')?.consumer.rtpReceiver as NativeReceiver | undefined;
    const connectionId = video?._peerConnectionId ?? audio?._peerConnectionId;
    if (connectionId == null) {
      active.current.delete(peerId);
      return;
    }
    const candidate = policies.current.get(peerId);
    const policy = candidate?.producerId === videoEntry?.producerId ? candidate : undefined;
    const target = screenPlayoutTarget(policy, controlling.current);
    const previous = active.current.get(peerId);
    if (!previous && target < 0) return;
    const audioId = audio?._peerConnectionId === connectionId ? audio.id : null;
    const key = JSON.stringify([connectionId, video?.id, audioId, target]);
    if (previous?.key === key) return;
    const next: Playout = { key, target, applied: null };
    active.current.set(peerId, next);
    const applied = await screenPlaybackNative?.setScreenPlayoutDelay?.(
      connectionId, video?.id ?? null, audioId, target,
    ).catch(() => false);
    if (active.current.get(peerId) !== next) return;
    if (applied) next.applied = target;
    else active.current.delete(peerId);
  }, [consumers]);

  useEffect(() => {
    const roomPolicies = policies.current;
    const roomPlayout = active.current;
    const receive = (policy: ScreenPlaybackPolicy) => {
      if (!policy || screens.current.get(policy.peerId)?.videoProducerId !== policy.producerId) return;
      roomPolicies.set(policy.peerId, policy);
      void update(policy.peerId);
    };
    socket.on('screen:playback-policy', receive);
    return () => {
      socket.off('screen:playback-policy', receive);
      roomPolicies.clear();
      roomPlayout.clear();
      controlling.current = false;
    };
  }, [roomId, screens, socket, update]);

  const setRemoteControlActive = useCallback((value: boolean) => {
    if (controlling.current === value) return;
    controlling.current = value;
    for (const peer of policies.current.keys()) void update(peer);
  }, [update]);

  const describe = useCallback((peerId: string) => ({
    targetMs: screenPlayoutTarget(policies.current.get(peerId), controlling.current),
    appliedMs: active.current.get(peerId)?.applied ?? null,
  }), []);

  return { update, setRemoteControlActive, describe };
}
