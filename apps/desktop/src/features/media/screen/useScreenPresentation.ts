import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteScreen } from '../desktopMediaSupport';
import { readAudioPlayoutMode } from '../transport/audioPlayoutPolicy';
import { immediateScreens } from '../transport/screenPlayout';
import { observeScreenVideoAge, ScreenDelayRecovery, ScreenTransit } from './screenFrameCadence';
import { screenOutputDelay, startInteractivePlayback, startScreenResync, startScreenSound, withScreenRecovery, type ScreenSound } from './screenInteractivePlayback';

type FrameSource = { readable: ReadableStream<VideoFrame> };
type FrameOutput = MediaStreamTrack & { writable: WritableStream<VideoFrame> };

export interface ScreenPresentation {
  display: MediaStream;
  nativeClock?: ScreenTransit;
  onError?: () => void;
  onVideoAge?: (ageMs: number, original: HTMLVideoElement | null, receiverMs?: number) => void;
}
type Presentation = ScreenPresentation & { source: MediaStream; track: MediaStreamTrack; smooth: boolean };

interface ScreenPresentationOptions {
  smooth: boolean;
  expectsAudio: boolean;
  floating?: boolean;
}

/** The original receiver stream remains live for audio, recovery and low-latency control. */
export function useScreenPresentation(
  remote: RemoteScreen | null | undefined,
  { smooth, expectsAudio, floating = false }: ScreenPresentationOptions,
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
    if (!source || !track || !audio) return;
    const clear = () => {
      sound.current = null;
      setPlayingAudio(current => current === audio ? null : current);
      endCorrection.current?.();
    };
    const release = withScreenRecovery([audio], 450, (ready, interrupted) => {
      if (audio.readyState !== 'live' || track.readyState !== 'live') return;
      return startScreenSound(audio, output => {
        sound.current = output;
        output.select();
        setPlayingAudio(audio);
        ready();
      }, () => {
        clear();
        interrupted();
      }, true, clear);
    });
    return () => { clear(); release(); };
  }, [source, track, audio]);

  const audioReady = audio ? playingAudio === audio : !expectsAudio;
  const direct = track && immediateScreens.get(track);
  // Loss of fast audio leaves the paired native track playing. Replacing a
  // working video receiver cannot make a failed output device faster.
  const directAudio = !!(direct && audio && audioReady);
  useEffect(() => {
    if (!source || !track || direct || floating || smooth || track.readyState !== 'live' || !audioReady) return;
    // Do not advance a fast picture ahead of a slow, native-only audio path.
    return withScreenRecovery([track, audio], audio ? 350 : 850, (ready, interrupted) => {
      if (track.readyState !== 'live' || audio?.readyState === 'ended') return;
      const stop = startInteractivePlayback(track, display => {
        if (display) ready();
        setPresentation(display ? { source, track, display, smooth: false, onError: () => stop?.() } : null);
      }, interrupted);
      return stop;
    });
  }, [source, track, audio, smooth, floating, audioReady, direct]);

  useEffect(() => {
    if (!source || !track || floating || !smooth || track.readyState !== 'live' || readAudioPlayoutMode() !== 'adaptive') return;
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
      if (direct || !original || stopCorrection) return;
      // A faster decoder can only remove time spent at the viewer. A late
      // frame that spent its entire budget upstream needs no decoder change.
      const transit = ordinary ? Math.max(0, Math.min(50, ageMs - receiverMs)) : 0;
      const receiverTarget = Math.max(20, goal - transit);
      if (!delay.needsCorrection(receiverMs ?? ageMs, receiverTarget, performance.now(), ordinary)) return;
      const channel = new MessageChannel();
      try {
        stopCorrection = startScreenResync(inputTrack, channel.port1, () => restore('interrupted'));
        if (!stopCorrection) { channel.port1.close(); channel.port2.close(); restore('failed'); return; }
        endCorrection.current = restore;
        worker.postMessage({ paced: channel.port2, goalMs: goal }, [channel.port2]);
        watchOriginal = observeScreenVideoAge(original, nativeAge => {
          const target = sound.current?.targetAge();
          if (ordinary) nativeSync?.(nativeAge, target);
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
      input = new browser.MediaStreamTrackProcessor({ track, maxBufferSize: 6 });
      output = new browser.MediaStreamTrackGenerator({ kind: 'video' });
      const display = new MediaStream([output]);
      worker.onmessage = ({ data }) => {
        if (disposed) return;
        if (data === 'ready' || data === 'timed') {
          // Keep the ordinary receiver following audio behind a temporary
          // timed layer so it can take over again without a timing jump.
          setFramePacing?.(data === 'ready');
          setPresentation({
            source, track, display, smooth: true, onError: dispose,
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
      const deviceGoalMs = directAudio ? sound.current?.targetAge() : undefined;
      worker.postMessage({ input: input.readable, output: output.writable, outputDelayMs, directAudio, deviceGoalMs, transitMs },
        [input.readable, output.writable]);
      transferred = true;
      checkNative.current = onVideoAge;
    } catch { dispose(); }
    return dispose;
  }, [source, track, smooth, floating, setFramePacing, nativeClock, nativeSync, direct, directAudio]);

  const layer = !floating && presentation?.smooth === smooth && presentation.source === source && presentation.track === track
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
    if (source && follow) return {
      display: source, nativeClock,
      onVideoAge(age, original, receiverMs) {
        follow(age, sound.current?.targetAge());
        checkNative.current?.(age, original, receiverMs);
      },
    };
  }, [source, follow, nativeClock, direct, smooth, floating]);
  return layer ?? native;
}
