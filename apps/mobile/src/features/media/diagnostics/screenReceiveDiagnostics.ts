import { useCallback, useEffect, useRef } from 'react';
import type { ScreenPlaybackSelection } from '@cove/contracts';
import type { Consumer, RemoteScreen } from '../mobileMediaSupport';
import { screenPlaybackNative, type ScreenRenderCounters } from '../screen/screenPlaybackNative';

interface InboundCounters {
  id: string;
  timestamp: number;
  framesReceived?: number;
  framesDecoded?: number;
  totalDecodeTime?: number;
}

export interface ScreenReceiveSample {
  receivedFps: number | null;
  decodedFps: number | null;
  presentedFps: number | null;
  decodeMsPerFrame: number | null;
  presentedFrames: number | null;
  longestPresentGapMs: number | null;
}

interface CounterSample {
  rtp: InboundCounters | undefined;
  render: ScreenRenderCounters | null;
}

export interface ScreenReceiveDiagnostics {
  playback?: ScreenPlaybackSelection;
  playout: { targetMs: number; appliedMs: number | null };
  current?: ScreenReceiveSample;
  recent: ScreenReceiveSample[];
}

function delta(current?: number, previous?: number) {
  return typeof current === 'number' && typeof previous === 'number' &&
    Number.isFinite(current) && Number.isFinite(previous) && current >= previous
    ? current - previous : null;
}

function rounded(value: number) {
  return Math.round(value * 10) / 10;
}

function rate(count: number | null, durationMs: number) {
  return count !== null && durationMs > 0 ? rounded(count * 1000 / durationMs) : null;
}

export function measureScreenReceive(previous: CounterSample | undefined, current: CounterSample): ScreenReceiveSample {
  const now = current.rtp;
  const before = now?.id === previous?.rtp?.id ? previous?.rtp : undefined;
  const elapsed = (now?.timestamp ?? 0) - (before?.timestamp ?? 0);
  const received = delta(now?.framesReceived, before?.framesReceived);
  const decoded = delta(now?.framesDecoded, before?.framesDecoded);
  const decodeSeconds = delta(now?.totalDecodeTime, before?.totalDecodeTime);
  const presented = delta(current.render?.framesPresented, previous?.render?.framesPresented);
  const renderElapsed = (current.render?.sampledAtMs ?? 0) - (previous?.render?.sampledAtMs ?? 0);
  return {
    receivedFps: rate(received, elapsed),
    decodedFps: rate(decoded, elapsed),
    presentedFps: rate(presented, renderElapsed),
    decodeMsPerFrame: decodeSeconds !== null && decoded ? rounded(decodeSeconds * 1000 / decoded) : null,
    presentedFrames: current.render?.framesPresented ?? null,
    longestPresentGapMs: current.render ? rounded(current.render.longestPresentGapMs) : null,
  };
}

/** Sample while the surface is visible, so opening diagnostics can show the
 * preceding playback interval even if Android suspends the covered surface. */
export function useScreenReceiveDiagnostics(screen: RemoteScreen | null, consumer: Consumer | undefined) {
  const snapshots = useRef<{ consumerId: string; rtc: unknown; recent: ScreenReceiveSample[] } | null>(null);
  useEffect(() => {
    const consumerId = screen?.consumerId;
    const trackId = consumer?.track.id;
    if (!consumerId || !trackId || typeof consumer?.getStats !== 'function') return;
    let cancelled = false;
    let sampling = false;
    let previous: CounterSample | undefined;
    const recent: ScreenReceiveSample[] = [];
    void screenPlaybackNative?.observeScreenFrames?.(trackId, true).catch(() => {});
    const sample = async () => {
      if (cancelled || sampling || consumer.closed) return;
      sampling = true;
      try {
        const [rtc, render] = await Promise.all([
          consumer.getStats(),
          screenPlaybackNative?.readScreenFrames?.(trackId).catch(() => null) ?? null,
        ]);
        if (cancelled) return;
        const reports = [...rtc.values()];
        const rtp = reports.find(stat => stat.type === 'inbound-rtp' &&
          (stat.kind ?? stat.mediaType) === 'video') as InboundCounters | undefined;
        const counters = { rtp, render };
        recent.push(measureScreenReceive(previous, counters));
        if (recent.length > 20) recent.shift();
        previous = counters;
        snapshots.current = { consumerId, rtc, recent };
      } catch {
        // A receiver can close between the timer tick and getStats.
      } finally {
        sampling = false;
      }
    };
    void sample();
    const timer = setInterval(() => { void sample(); }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      void screenPlaybackNative?.observeScreenFrames?.(trackId, false).catch(() => {});
    };
  }, [screen, consumer]);
  return useCallback(() => {
    const snapshot = snapshots.current;
    return snapshot?.consumerId === screen?.consumerId ? snapshot : null;
  }, [screen?.consumerId]);
}
