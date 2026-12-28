import { useCallback, useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import type { ScreenPlaybackPolicy } from '@cove/contracts';
import type { AvailableScreen } from '../mobileMediaSupport';
import type { UseMediaTransportsDependencies } from '../transport/useMediaTransports';
import { screenPlaybackNative } from './screenPlaybackNative';

const SMOOTH_SCREEN_TARGET_MS = 35;
type Playout = { key: string; trackId?: string; target: number; applied: number | null };
type NativeReceiver = { id: string; _peerConnectionId: number };

export function screenPlayoutTarget(policy: ScreenPlaybackPolicy | undefined, localControl: boolean) {
  if (localControl) return 0;
  return policy?.smoothPlayback === true && policy.remoteControlActive !== true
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
  const controlling = useRef<string | null>(null);
  const frameCheck = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelFrameCheck = useCallback(() => {
    if (frameCheck.current !== null) clearTimeout(frameCheck.current);
    frameCheck.current = null;
  }, []);
  const policyFor = useCallback((peerId: string, producerId?: string) => {
    const policy = policies.current.get(peerId);
    return policy?.producerId === producerId ? policy : undefined;
  }, []);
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
    const policy = policyFor(peerId, videoEntry?.producerId);
    const target = screenPlayoutTarget(policy, controlling.current === peerId);
    const previous = active.current.get(peerId);
    // Configure even an ordinary first receiver, before the SFU resumes it.
    if (!screenPlaybackNative?.setScreenPlayoutDelay) return;
    const audioId = audio?._peerConnectionId === connectionId ? audio.id : null;
    const key = JSON.stringify([connectionId, video?.id, audioId, target]);
    if (previous?.key === key) return;
    const next: Playout = { key, trackId: videoEntry?.consumer.track.id, target, applied: null };
    active.current.set(peerId, next);
    const applied = await screenPlaybackNative.setScreenPlayoutDelay(
      connectionId, video?.id ?? null, audioId, target,
    ).catch(() => false);
    if (active.current.get(peerId) !== next) return;
    if (applied) next.applied = target;
    else active.current.delete(peerId);
  }, [consumers, policyFor]);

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
      controlling.current = null;
      cancelFrameCheck();
    };
  }, [roomId, screens, socket, update, cancelFrameCheck]);

  const setRemoteControlActive = useCallback((value: boolean, peerId?: string) => {
    // A grant can precede the policy packet, including on an older server.
    const current = value ? peerId ?? null : null;
    const previous = controlling.current;
    if (previous === current) return;
    cancelFrameCheck();
    controlling.current = current;
    if (previous) void update(previous);
    if (current) void update(current);
  }, [cancelFrameCheck, update]);

  const describe = useCallback((peerId: string) => ({
    targetMs: screenPlayoutTarget(
      policyFor(peerId, screens.current.get(peerId)?.videoProducerId),
      controlling.current === peerId,
    ),
    appliedMs: active.current.get(peerId)?.applied ?? null,
  }), [policyFor, screens]);

  const isControlling = useCallback((peerId: string) => controlling.current === peerId, []);
  // One check per burst. Never block input or wait for another decode callback
  // when a missing reference frame has already stopped the decoder.
  const onControlInput = useCallback((peerId: string) => {
    if (frameCheck.current !== null || !isControlling(peerId) || !screenPlaybackNative?.refreshControlledScreen) return;
    const trackId = active.current.get(peerId)?.trackId;
    if (!trackId) return;
    frameCheck.current = setTimeout(() => {
      frameCheck.current = null;
      if (isControlling(peerId) && active.current.get(peerId)?.trackId === trackId) {
        void screenPlaybackNative?.refreshControlledScreen?.(trackId, true).catch(() => {});
      }
    }, 180);
  }, [isControlling]);
  return { update, setRemoteControlActive, describe, isControlling, onControlInput };
}
