import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MonitorPlay } from '@phosphor-icons/react';
import { bindScreenVideo, type ScreenVideoSizeListener, type ScreenVideoStatus } from './screenVideoPlayback';
import { bindFramePresentation } from '../diagnostics/framePresentation';
import type { ScreenPresentation } from './useScreenPresentation';
import { observeScreenVideoAge } from './screenFrameCadence';
import { confirmInteractiveDisplay } from './screenInteractivePlayback';
import { LOCAL_SCREEN_EXIT_KEY } from '../../../../electron/remote-control-keys';
import {
  normalizedVideoPoint,
  RemoteKeyboardSender,
  RemotePointerSender,
  type RemoteControlInput,
} from '../../remote-control/remoteControl';

function useScreenVideo(stream: MediaStream, remote: boolean, diagnosticsEnabled: boolean,
  onSize?: ScreenVideoSizeListener) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const retryRef = useRef<() => void>(() => undefined);
  const [presentation, setPresentation] = useState<{
    stream: MediaStream;
    status: ScreenVideoStatus;
  } | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const binding = bindScreenVideo(video, stream, remote, (status) => {
      setPresentation({ stream, status });
    }, onSize);
    retryRef.current = binding.retry;
    return () => {
      retryRef.current = () => undefined;
      binding.dispose();
    };
  }, [stream, remote, onSize]);

  useEffect(() => {
    const video = videoRef.current;
    if (!diagnosticsEnabled || !video) return;
    return bindFramePresentation(video, stream);
  }, [stream, diagnosticsEnabled]);

  return {
    videoRef,
    ready: presentation?.stream === stream && presentation.status === 'ready',
    failed: presentation?.stream === stream && presentation.status === 'error',
    retry: () => retryRef.current(),
  };
}

function ScreenVideoLoading({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <div className="screen-video-loading" role="status">
      <MonitorPlay size={36} />
      <span>{failed ? '共享画面暂时无法播放' : '正在准备共享画面…'}</span>
      {failed && <button onClick={onRetry}>重试播放</button>}
    </div>
  );
}

export function LocalScreenVideo({ stream, diagnosticsEnabled = false }: {
  stream: MediaStream;
  diagnosticsEnabled?: boolean;
}) {
  const { videoRef, ready, failed, retry } = useScreenVideo(stream, false, diagnosticsEnabled);
  return (
    <div className="screen-video-surface" aria-busy={!ready}>
      <video key={stream.id} ref={videoRef} autoPlay muted playsInline />
      {!ready && <ScreenVideoLoading failed={failed} onRetry={retry} />}
    </div>
  );
}

export function RemoteScreenVideo({
  stream,
  displayed,
  controlling,
  onInput,
  onSize,
  diagnosticsEnabled = false,
}: {
  stream: MediaStream;
  displayed?: ScreenPresentation;
  controlling: boolean;
  onInput: (input: RemoteControlInput) => void;
  onSize?: ScreenVideoSizeListener;
  diagnosticsEnabled?: boolean;
}) {
  // The original sink must stay attached. Replacing its srcObject can stop
  // Chromium's receive callbacks, including those supplying the faster layer.
  const layer = displayed?.display !== stream ? displayed?.display : undefined;
  const layerRef = useRef<HTMLVideoElement>(null);
  const [visibleLayer, setVisibleLayer] = useState<MediaStream | null>(null);
  const showingLayer = !!layer && visibleLayer === layer;
  const { videoRef, ready: nativeReady, failed, retry } = useScreenVideo(
    stream, true, diagnosticsEnabled && !showingLayer, onSize);
  useEffect(() => {
    const video = layerRef.current;
    if (!layer || !video) return;
    const binding = bindScreenVideo(video, layer, true, status => {
      if (status === 'ready') {
        setVisibleLayer(layer);
        confirmInteractiveDisplay(layer);
      } else {
        setVisibleLayer(null);
        if (status === 'error') displayed?.onError?.();
      }
    });
    return () => { binding.dispose(); setVisibleLayer(null); };
  }, [layer, displayed]);
  useEffect(() => {
    const onAge = displayed?.onVideoAge;
    if (!layer && nativeReady && videoRef.current && onAge)
      return observeScreenVideoAge(videoRef.current, (ms, local) => onAge(ms, videoRef.current, local), displayed.nativeClock);
    if (showingLayer && layerRef.current && onAge)
      return observeScreenVideoAge(layerRef.current, ms => onAge(ms, videoRef.current),
        displayed.nativeClock ?? 'paced');
  }, [showingLayer, displayed, videoRef, layer, nativeReady]);
  useEffect(() => {
    if (!showingLayer || !layer || !layerRef.current || !diagnosticsEnabled) return;
    return bindFramePresentation(layerRef.current, stream, layer);
  }, [stream, layer, showingLayer, diagnosticsEnabled]);
  const ready = showingLayer || nativeReady;
  const canControl = controlling && ready;
  const inputSender = useMemo(() => new RemotePointerSender(onInput), [onInput]);
  const keyboardSender = useMemo(() => new RemoteKeyboardSender(input => inputSender.send(input)), [inputSender]);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const rawMouseActive = useRef(false);
  const pressedButtons = useRef(new Map<'left' | 'right' | 'middle', { x: number; y: number }>());
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const point = useCallback((event: { clientX: number; clientY: number }) => {
    const video = showingLayer ? layerRef.current : videoRef.current;
    if (!video) return null;
    return normalizedVideoPoint(
      event.clientX,
      event.clientY,
      video.getBoundingClientRect(),
      video.videoWidth,
      video.videoHeight,
      window.devicePixelRatio,
    );
  }, [videoRef, showingLayer]);
  const rememberPoint = useCallback((mapped: { x: number; y: number } | null) => {
    if (!mapped) return null;
    lastPoint.current = mapped;
    pressedButtons.current.forEach((_, button) => {
      pressedButtons.current.set(button, mapped);
    });
    return mapped;
  }, []);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!canControl || !surface || !window.isSecureContext || !('onpointerrawupdate' in window)) return;
    // Chromium aligns pointermove to rendering and discards intermediate mouse
    // samples before our throttle sees them. Use the latest actual raw sample;
    // the sender still caps traffic and preserves every button/key barrier.
    const onRawMouse = (raw: Event) => {
      const event = raw as PointerEvent;
      if (event.pointerType !== 'mouse') return;
      const mapped = rememberPoint(point(event));
      if (mapped) inputSender.send({ type: 'pointer', ...mapped });
    };
    rawMouseActive.current = true;
    surface.addEventListener('pointerrawupdate', onRawMouse, { passive: true });
    return () => {
      rawMouseActive.current = false;
      surface.removeEventListener('pointerrawupdate', onRawMouse);
      inputSender.cancel();
    };
  }, [canControl, inputSender, point, rememberPoint]);
  const releaseButtons = useCallback(() => {
    inputSender.cancel();
    pressedButtons.current.forEach((mapped, button) =>
      inputSender.send({ type: 'button', button, down: false, ...mapped }),
    );
    pressedButtons.current.clear();
  }, [inputSender]);
  const releaseFocus = useCallback(() => {
    window.coveRemoteControl?.setKeyboardCapture?.(false);
    releaseButtons();
    keyboardSender.release();
  }, [releaseButtons, keyboardSender]);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!canControl || !surface) return;
    const bridge = window.coveRemoteControl;
    const focused = () => document.hasFocus() && document.activeElement === surface;
    const syncFocus = () => { if (focused()) bridge?.setKeyboardCapture?.(true); };
    const onVisibility = () => { if (document.hidden) releaseFocus(); };
    const onLocalExit = (event: KeyboardEvent) => {
      if ((event.code || event.key) === LOCAL_SCREEN_EXIT_KEY && focused()) surface.blur();
    };
    const unsubscribe = bridge?.onKeyboardInput?.(input => {
      if (focused()) keyboardSender.handle(input);
    });
    const shortcutUnsubscribe = bridge?.onSystemShortcut?.(shortcut => {
      if (focused()) keyboardSender.sendSystemShortcut(shortcut);
    });
    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', releaseFocus);
    window.addEventListener('keydown', onLocalExit, true);
    document.addEventListener('visibilitychange', onVisibility);
    syncFocus();
    return () => {
      unsubscribe?.();
      shortcutUnsubscribe?.();
      window.removeEventListener('focus', syncFocus);
      window.removeEventListener('blur', releaseFocus);
      window.removeEventListener('keydown', onLocalExit, true);
      document.removeEventListener('visibilitychange', onVisibility);
      releaseFocus();
    };
  }, [canControl, keyboardSender, releaseFocus]);
  useEffect(() => {
    if (canControl && document.hasFocus()) surfaceRef.current?.focus({ preventScroll: true });
  }, [canControl]);
  return (
    <div
      ref={surfaceRef}
      className={`remote-video-surface ${canControl ? 'controlling' : ''}`}
      aria-busy={!ready}
      tabIndex={canControl ? 0 : -1}
      onPointerMove={(event) => {
        if (!canControl) return;
        if (event.pointerType === 'mouse' && rawMouseActive.current) return;
        const p = rememberPoint(point(event));
        if (p) inputSender.send({ type: 'pointer', ...p });
      }}
      onPointerDown={(event) => {
        if (!canControl) return;
        const button =
          event.button === 0
            ? 'left'
            : event.button === 1
            ? 'middle'
            : event.button === 2
            ? 'right'
            : null;
        const p = rememberPoint(point(event));
        if (!button || !p) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        pressedButtons.current.set(button, p);
        inputSender.send({ type: 'button', button, down: true, ...p });
      }}
      onPointerUp={(event) => {
        if (!canControl) return;
        const button =
          event.button === 0
            ? 'left'
            : event.button === 1
            ? 'middle'
            : event.button === 2
            ? 'right'
            : null;
        const p = rememberPoint(point(event));
        if (!button) return;
        const releasePoint = p ?? pressedButtons.current.get(button) ?? lastPoint.current;
        if (!releasePoint) return;
        event.preventDefault();
        pressedButtons.current.delete(button);
        inputSender.send({ type: 'button', button, down: false, ...releasePoint });
      }}
      onPointerCancel={releaseButtons}
      onLostPointerCapture={releaseButtons}
      onWheel={(event) => {
        if (!canControl) return;
        const p = point(event);
        if (!p) return;
        event.preventDefault();
        inputSender.send({
          type: 'wheel',
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          ...p,
        });
      }}
      onKeyDown={(event) => {
        if (!canControl || !keyboardSender.handle({ code: event.code, down: true, repeat: event.repeat })) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyUp={(event) => {
        if (!canControl || !keyboardSender.handle({ code: event.code, down: false, repeat: false })) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onFocus={() => { if (canControl) window.coveRemoteControl?.setKeyboardCapture?.(true); }}
      onBlur={releaseFocus}
      onContextMenu={(event) => canControl && event.preventDefault()}
    >
      <video key={stream.id} ref={videoRef} autoPlay muted playsInline />
      {layer && <video key={layer.id} ref={layerRef} autoPlay muted playsInline aria-hidden="true"
        data-screen-presentation={showingLayer ? 'active' : 'priming'}
        style={{ position: 'absolute', inset: 0, pointerEvents: 'none', opacity: showingLayer ? 1 : 0 }} />}
      {!ready && <ScreenVideoLoading failed={failed} onRetry={retry} />}
    </div>
  );
}
