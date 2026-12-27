import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteScreen } from '../desktopMediaSupport';
import { readAudioPlayoutMode } from '../transport/audioPlayoutPolicy';
import { immediateScreens } from '../transport/screenPlayout';
import { followPacedSound, observeScreenVideoAge, screenAudioTargetMs, ScreenDelayRecovery, ScreenTransit } from './screenFrameCadence';
import { awaitingScreenRepair, screenOutputDelay, softwareScreenReceiver, startInteractivePlayback, startScreenResync, startScreenSound, withScreenRecovery, type ScreenSound } from './screenInteractivePlayback';

type FrameSource = { readable: ReadableStream<VideoFrame> };
type FrameOutput = MediaStreamTrack & { writable: WritableStream<VideoFrame> };

export interface ScreenPresentation {
  display: MediaStream;
  nativeClock?: ScreenTransit;
  onError?: () => void;
  onVideoAge?: (ageMs: number, original: HTMLVideoElement | null, receiverMs?: number) => void;
}
type Presentation = ScreenPresentation & {
  source: MediaStream;
  track: MediaStreamTrack;
  audio?: MediaStreamTrack;
  smooth: boolean;
};

interface ScreenPresentationOptions {
  smooth: boolean;
  expectsAudio: boolean;
  floating?: boolean;
  controlling?: boolean;
}

/** The original receiver stream remains live for audio, recovery and low-latency control. */
export function useScreenPresentation(
  remote: RemoteScreen | null | undefined,
  { smooth, expectsAudio, floating = false, controlling = false }: ScreenPresentationOptions,
) {
  const source = remote?.stream;
  const setFramePacing = remote?.setFramePacing;
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const sound = useRef<ScreenSound | null>(null);
  const [playingAudio, setPlayingAudio] = useState<MediaStreamTrack | null>(null);
  const endCorrection = useRef<(() => void) | null>(null);
  const checkNative = useRef<ScreenPresentation['onVideoAge']>(undefined);
  const track = source?.getVideoTracks()[0];
  const audio = source?.getAudioTracks()[0];
  const nativeClock = useMemo(() => new ScreenTransit(), [track]);
  // Picture-in-picture uses the original video element. It can still follow
  // the audio device without replacing the element or creating a new layer.
  const follow = smooth && audio && playingAudio === audio
    ? remote?.followNativeAudio : undefined;
  const nativeSync = remote?.followNativeAudio;

  // Audio belongs to the original paired stream, not to a particular video
  // decoder. A video failure or control-mode switch must not restart sound.
  useEffect(() => {
    if (!source || !audio) return;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(grace);
      grace = undefined;
      sound.current = null;
      setPlayingAudio(current => current === audio ? null : current);
      endCorrection.current?.();
    };
    const release = withScreenRecovery([audio], 450, (ready, interrupted) => {
      if (audio.readyState !== 'live') return;
      return startScreenSound(audio, output => {
        clearTimeout(grace);
        grace = undefined;
        sound.current = output;
        output.select();
        setPlayingAudio(audio);
        ready();
      }, () => {
        clear();
        interrupted();
      }, true, () => {
        // The worklet still plays the paired receiver during a 240–320 ms
        // clock check. Keep the visible decoder and its last good clock for
        // one check only. A failed decoder or an ended track clears at once.
        if (!sound.current || audio.muted || audio.readyState !== 'live') return clear();
        grace ??= setTimeout(clear, 360);
      });
    });
    return () => { clear(); release(); };
  }, [source, audio]);

  const audioReady = audio ? playingAudio === audio : !expectsAudio;
  const direct = track && immediateScreens.get(track);
  // Loss of fast audio leaves the paired native track playing. Replacing a
  // working video receiver cannot make a failed output device faster.
  const directAudio = !!(direct && audio && audioReady);
  const videoOnly = !audio && !expectsAudio;
  const repairOnly = !smooth && !floating && !controlling && !direct &&
    !!audio && audioReady && softwareScreenReceiver(track);
  // A short sound interruption is not a video error. Keep the established
  // decoder during the bounded retry on this exact stream and track pair.
  // Starting it again would need a large keyframe on the same upload.
  const recoveringVideo = !controlling && !audioReady && !smooth && !direct && !floating &&
    audio?.readyState === 'live' && track?.readyState === 'live' && presentation &&
    !presentation.smooth && presentation.source === source &&
    presentation.track === track && presentation.audio === audio ? presentation : undefined;
  // Control already opts out of the smoothing delay. Its healthy decoder
  // must outlive an audio restart, including a full retry backoff. The
  // paired original remains connected for sound and video failover.
  const canDecode = controlling || audioReady || !!recoveringVideo;
  useEffect(() => {
    if (!recoveringVideo) return;
    // Bound the warm decoder to one audio recovery attempt. A track,
    // stream, viewing mode or generation change already tears it down.
    const expiry = setTimeout(() => {
      if (!sound.current) recoveringVideo.onError?.();
    }, 750);
    return () => clearTimeout(expiry);
  }, [recoveringVideo]);

  useEffect(() => {
    if (!source || !track || direct || floating || smooth || track.readyState !== 'live' || !canDecode) return;
    return withScreenRecovery([track], audio ? 350 : 850, (ready, interrupted) => {
      if (track.readyState !== 'live') return;
      const stop = startInteractivePlayback(track, display => {
        if (display) ready();
        setPresentation(display ? { source, track, audio, display, smooth: false, onError: () => stop?.() } : null);
      }, interrupted);
      return stop;
    });
  }, [source, track, audio, smooth, floating, canDecode, direct]);

  useEffect(() => {
    if (!source || !track || floating || (!smooth && !repairOnly) ||
        track.readyState !== 'live' || readAudioPlayoutMode() !== 'adaptive') return;
    const browser = globalThis as typeof globalThis & {
      MediaStreamTrackProcessor?: new (options: { track: MediaStreamTrack; maxBufferSize: number }) => FrameSource;
      MediaStreamTrackGenerator?: new (options: { kind: 'video' }) => FrameOutput;
    };
    if (!browser.MediaStreamTrackProcessor || !browser.MediaStreamTrackGenerator || typeof Worker !== 'function')
      return;
    const inputTrack = track;
    let worker: Worker | undefined;
    let input: FrameSource | undefined;
    let output: FrameOutput | undefined;
    let transferred = false;
    let disposed = false;
    const delay = new ScreenDelayRecovery();
    let highRate = false;
    let initialProbe = true;
    let stopCorrection: (() => void) | undefined;
    let watchOriginal: (() => void) | undefined;

    function restore(reason: 'failed' | 'interrupted' | 'native' = 'native') {
      endCorrection.current = null;
      watchOriginal?.();
      watchOriginal = undefined;
      stopCorrection?.();
      stopCorrection = undefined;
      delay.retired(performance.now(), reason);
      if (!disposed) worker?.postMessage('original');
    }

    function onVideoAge(ageMs: number, original: HTMLVideoElement | null, receiverMs?: number) {
      const goal = sound.current?.targetAge();
      if (goal === undefined || disposed || !worker) return;
      const ordinary = receiverMs !== undefined;
      if (!ordinary) {
        if (directAudio) worker.postMessage({ goalMs: goal });
        worker.postMessage(goal - ageMs);
        // Hold long device delays in the native compressed buffer, not in
        // extra full-resolution decoder surfaces. Direct RTP has a fixed floor.
        if (!direct && !stopCorrection) nativeSync?.(ageMs, goal);
      }
      // The repair key frame can itself briefly look late. Allow the native
      // receiver to recover before requesting a second one to warm a decoder.
      if (direct || !original || stopCorrection || awaitingScreenRepair(inputTrack)) return;
      // A confirmed high-rate display needs an independent cadence. Warm
      // the hardware path once while the native layer still has its startup
      // reserve. A late key request would compete with live sound and input.
      const prime = initialProbe && smooth && highRate && !ordinary && !softwareScreenReceiver(inputTrack);
      const correct = repairOnly
        ? delay.needsSoftwareCorrection(receiverMs, goal, performance.now())
        : delay.needsCorrection(ageMs, goal, performance.now(), ordinary, receiverMs);
      if (!correct && !prime) return;
      if (prime) delay.priming(performance.now());
      initialProbe = false;
      const channel = new MessageChannel();
      try {
        stopCorrection = startScreenResync(inputTrack, channel.port1, () => restore('interrupted'), repairOnly);
        if (!stopCorrection) { channel.port1.close(); channel.port2.close(); restore('failed'); return; }
        worker.postMessage({ paced: channel.port2, goalMs: goal }, [channel.port2]);
        if (prime) {
          // The hidden native decoder can be stalled or far behind. Drive
          // the selected decoder from sound itself, independent of that layer.
          watchOriginal = followPacedSound(goal, () => sound.current?.targetAge(),
            () => screenAudioTargetMs(screenOutputDelay(audio)),
            goalMs => { if (!disposed && stopCorrection) worker?.postMessage({ goalMs }); });
          return;
        }
        endCorrection.current = () => restore('failed');
        watchOriginal = observeScreenVideoAge(original, nativeAge => {
          const target = sound.current?.targetAge();
          if (ordinary && !repairOnly) nativeSync?.(nativeAge, target);
          if (target === undefined || delay.canReturn(nativeAge, target, ordinary)) restore();
          else if (!disposed) worker?.postMessage({ goalMs: target });
        }, ordinary ? nativeClock : 'recovery');
      } catch { channel.port1.close(); channel.port2.close(); restore('failed'); }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (checkNative.current === onVideoAge) checkNative.current = undefined;
      restore();
      setFramePacing?.(false);
      track?.removeEventListener('ended', dispose);
      if (input && !input.readable.locked) void input.readable.cancel().catch(() => {});
      if (worker && transferred) {
        // Let cancellation reach the processor before terminating the worker.
        // Otherwise the transferred reader can retain decoded GPU frames.
        const current = worker;
        const finish = () => { clearTimeout(deadline); current.terminate(); };
        const deadline = setTimeout(finish, 300);
        current.onmessage = ({ data }) => { if (data === 'closed') finish(); };
        current.onerror = current.onmessageerror = finish;
        try { current.postMessage('stop'); } catch { finish(); }
      } else worker?.terminate();
      output?.removeEventListener('ended', dispose);
      output?.stop();
      setPresentation(previous => previous?.track === track ? null : previous);
    }
    try {
      worker = new Worker(new URL('./screenPresentationWorker.ts', import.meta.url), {
        type: 'module', name: 'cove-screen-presentation',
      });
      if (!repairOnly) input = new browser.MediaStreamTrackProcessor({ track, maxBufferSize: 6 });
      output = new browser.MediaStreamTrackGenerator({ kind: 'video' });
      const display = new MediaStream([output]);
      worker.onmessage = ({ data }) => {
        if (disposed) return;
        if (typeof data?.heldMs === 'number' && typeof data.sampledAt === 'number') {
          highRate = data.highRate === true;
          delay.observeQueue(data.heldMs, data.sampledAt - performance.timeOrigin);
          return;
        }
        if (data === 'ready' || data === 'timed') {
          // Both layers are clocked. Keep the same audio device during
          // a temporary decoder swap and on the way back.
          if (!repairOnly) setFramePacing?.(true);
          setPresentation({
            source, track, display, smooth, audio, onError: dispose,
            nativeClock: direct ? nativeClock : undefined,
            onVideoAge: data === 'ready' ? onVideoAge : undefined,
          });
        } else if (data === 'resync-failed') restore('interrupted');
        else if (data === 'native') {
          if (stopCorrection) restore();
          setFramePacing?.(false);
          setPresentation(null);
        } else dispose();
      };
      worker.onerror = worker.onmessageerror = dispose;
      track.addEventListener('ended', dispose, { once: true });
      output.addEventListener('ended', dispose, { once: true });
      const outputDelayMs = screenOutputDelay(source.getAudioTracks()[0]);
      const transitMs = directAudio ? nativeClock.recentDelay(performance.now()) : 0;
      const deviceGoalMs = sound.current?.targetAge();
      worker.postMessage({ input: input?.readable ?? null, output: output.writable, outputDelayMs, directAudio, deviceGoalMs,
        transitMs, observeQueue: !direct && !videoOnly && !repairOnly },
        input ? [input.readable, output.writable] : [output.writable]);
      transferred = true;
      checkNative.current = onVideoAge;
    } catch { dispose(); }
    return dispose;
  }, [source, track, smooth, floating, setFramePacing, nativeClock, nativeSync, direct, directAudio, videoOnly, repairOnly]);

  // Outside control, apply the bounded grace only to the same pair and
  // only when the backup audio clock can still keep up.
  const keepInteractive = recoveringVideo && !audio?.muted && !track?.muted &&
    (screenOutputDelay(audio) ?? Infinity) <= 55;
  const layer = !floating && presentation?.smooth === smooth && presentation.source === source &&
    presentation.track === track && (smooth || controlling || ((audioReady || keepInteractive) && presentation.audio === audio))
    ? presentation : undefined;
  useEffect(() => {
    if (follow) return () => follow();
  }, [follow, audio, track]);
  // The original element retains the paired tracks and audio graph. It can
  // also supply timing when a 30/60 FPS stream or display needs no new layer.
  const native = useMemo<ScreenPresentation | undefined>(() => {
    if (source && direct && !smooth && !floating) {
      let late = 0;
      return {
        display: source, nativeClock,
        onVideoAge(_age, _original, receiverMs) {
          // Require several medians, measured after receipt. Network delay
          // and a single late frame cannot retire a working native decoder.
          late = receiverMs !== undefined && receiverMs > 40 ? late + 1 : 0;
          if (late === 3) direct.restore?.();
        },
      };
    }
    if (source && repairOnly) return {
      display: source, nativeClock,
      onVideoAge(age, original, receiverMs) {
        checkNative.current?.(age, original, receiverMs);
      },
    };
    if (source && follow) return {
      display: source, nativeClock,
      onVideoAge(age, original, receiverMs) {
        follow(age, sound.current?.targetAge());
        checkNative.current?.(age, original, receiverMs);
      },
    };
  }, [source, follow, nativeClock, direct, smooth, floating, repairOnly]);
  return layer ?? native;
}
