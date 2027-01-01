import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { REMOTE_BUTTON_MASK, type RemoteMousePosition } from '@cove/client-core';
import { CircleNotch, MonitorPlay, PauseCircle } from '@phosphor-icons/react';
import type { RemoteDesktopWait } from '../../remote-control/remoteControlSession';
import { observeRestoredDesktop } from './screenVideoReadiness';
import { bindScreenVideo, type ScreenVideoSizeListener, type ScreenVideoStatus } from './screenVideoPlayback';
import { bindFramePresentation } from '../diagnostics/framePresentation';
import type { ScreenPresentation } from './useScreenPresentation';
import { observeScreenVideoAge } from './screenFrameCadence';
import { confirmInteractiveDisplay } from './screenInteractivePlayback';
import { LOCAL_SCREEN_EXIT_KEY } from '../../../../electron/remote-control-keys';
import { bindPhoneEditor } from '../../remote-control/phoneEditor';
import { useGameMouse } from '../../remote-control/useGameMouse';
import {
  normalizedVideoPoint,
  phoneInputSink,
  remoteMouseButton,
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
  desktopWait,
  onStopRemote,
  relativeMouse = false,
  touchTarget = false,
  textInput = false,
  onInput,
  onSize,
  diagnosticsEnabled = false,
}: {
  stream: MediaStream;
  displayed?: ScreenPresentation;
  controlling: boolean;
  desktopWait?: RemoteDesktopWait | null;
  onStopRemote?: () => void;
  relativeMouse?: boolean;
  touchTarget?: boolean;
  textInput?: boolean;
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
  const canControl = controlling && ready && !desktopWait;
  useLayoutEffect(() => {
    if (!controlling || !ready || desktopWait?.phase !== 'restoring') return;
    const video = showingLayer ? layerRef.current : videoRef.current;
    if (video) return observeRestoredDesktop(video, showingLayer ? layer : stream, desktopWait.onPresented);
  }, [controlling, ready, desktopWait, showingLayer, layer, stream, videoRef]);
  const inputSender = useMemo(() =>
    new RemotePointerSender(touchTarget ? phoneInputSink(onInput) : onInput), [onInput, touchTarget]);
  const keyboardSender = useMemo(() => new RemoteKeyboardSender(input => inputSender.send(input)), [inputSender]);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const ime = canControl && touchTarget && textInput;
  useEffect(() => {
    const editor = editorRef.current;
    if (ime && editor) return bindPhoneEditor(editor, edit => inputSender.send(edit));
  }, [ime, inputSender, stream]);
  const rawMouseActive = useRef(false);
  const pressedButtons = useRef(new Map<keyof typeof REMOTE_BUTTON_MASK, RemoteMousePosition>());
  const releaseButtons = useCallback(() => {
    inputSender.cancel();
    pressedButtons.current.forEach((mapped, button) =>
      inputSender.send({ type: 'button', button, down: false, ...mapped }),
    );
    pressedButtons.current.clear();
  }, [inputSender]);
  const releaseHeld = useCallback(() => {
    releaseButtons();
    keyboardSender.release();
  }, [releaseButtons, keyboardSender]);
  const game = canControl && !touchTarget && relativeMouse;
  const { locked, ownsLock, unlock, canMove, hint } = useGameMouse(surfaceRef, game, releaseButtons, releaseHeld);
  const point = useCallback((event: { clientX: number; clientY: number }) => {
    if (ownsLock()) return { relative: 1 as const, x: 0, y: 0 };
    const video = showingLayer ? layerRef.current : videoRef.current;
    if (!video) return null;
    const mapped = normalizedVideoPoint(
      event.clientX,
      event.clientY,
      video.getBoundingClientRect(),
      video.videoWidth,
      video.videoHeight,
      window.devicePixelRatio,
    );
    return mapped && game ? { relative: 1 as const, x: 0, y: 0 } : mapped;
  }, [videoRef, showingLayer, ownsLock, game]);
  const rememberPoint = useCallback((mapped: RemoteMousePosition | null) => {
    if (!mapped) return null;
    pressedButtons.current.forEach((_, button) => {
      pressedButtons.current.set(button, mapped);
    });
    return mapped;
  }, []);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!canControl || game || !surface || !window.isSecureContext || !('onpointerrawupdate' in window)) return;
    // Chromium aligns pointermove to rendering and discards intermediate mouse
    // samples before our throttle sees them. Use the latest actual raw sample;
    // the sender still caps traffic and preserves every button/key barrier.
    const onRawMouse = (raw: Event) => {
      const event = raw as PointerEvent;
      if (event.pointerType !== 'mouse' || ownsLock() || (touchTarget && !pressedButtons.current.has('left'))) return;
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
  }, [canControl, inputSender, point, rememberPoint, touchTarget, ownsLock, game]);
  const lift = useCallback((button: keyof typeof REMOTE_BUTTON_MASK, mapped: RemoteMousePosition | null) => {
    const previous = pressedButtons.current.get(button);
    if (!previous) return;
    pressedButtons.current.delete(button);
    inputSender.send({ type: 'button', button, down: false, ...(mapped ?? previous) });
  }, [inputSender]);
  const releaseFocus = useCallback(() => {
    unlock();
    window.coveRemoteControl?.setKeyboardCapture?.(false);
    releaseHeld();
  }, [unlock, releaseHeld]);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!canControl || !surface) return;
    const bridge = window.coveRemoteControl;
    const target = ime ? editorRef.current : surface;
    const focused = () => !!target && document.hasFocus() && document.activeElement === target;
    const syncFocus = () => { if (focused()) bridge?.setKeyboardCapture?.(!ime, !touchTarget); };
    const onVisibility = () => { if (document.hidden) releaseFocus(); };
    const releaseKey = (event: KeyboardEvent) => {
      if (!ime && !event.isComposing)
        keyboardSender.handle({ code: event.code, down: false, repeat: false });
    };
    const onLocalExit = (event: KeyboardEvent) => {
      if ((event.code || event.key) === LOCAL_SCREEN_EXIT_KEY && focused()) target?.blur();
    };
    const unsubscribe = bridge?.onKeyboardInput?.(input => {
      if (ime || (input.down && !focused())) return;
      if (touchTarget) keyboardSender.handle(input);
      else keyboardSender.handleCaptured(input);
    });
    const shortcutUnsubscribe = bridge?.onSystemShortcut?.(shortcut => {
      if (!ime && focused()) keyboardSender.sendSystemShortcut(shortcut);
    });
    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', releaseFocus);
    window.addEventListener('keydown', onLocalExit, true);
    window.addEventListener('keyup', releaseKey, true);
    document.addEventListener('visibilitychange', onVisibility);
    syncFocus();
    return () => {
      unsubscribe?.();
      shortcutUnsubscribe?.();
      window.removeEventListener('focus', syncFocus);
      window.removeEventListener('blur', releaseFocus);
      window.removeEventListener('keydown', onLocalExit, true);
      window.removeEventListener('keyup', releaseKey, true);
      document.removeEventListener('visibilitychange', onVisibility);
      releaseFocus();
    };
  }, [canControl, keyboardSender, releaseFocus, ime, touchTarget]);
  useEffect(() => {
    if (!canControl) return;
    const up = (event: MouseEvent) => {
      const button = remoteMouseButton(event.button);
      if (button && pressedButtons.current.has(button)) lift(button, point(event));
    };
    window.addEventListener('mouseup', up, true);
    return () => window.removeEventListener('mouseup', up, true);
  }, [canControl, lift, point]);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!canControl || !surface) return;
    // React's delegated wheel listener is passive. Only consume scrolling
    // over the active remote picture, never the letterbox or room sidebar.
    const onWheel = (event: WheelEvent) => {
      const p = point(event);
      if (!p) return;
      if (event.cancelable) event.preventDefault();
      inputSender.send({ type: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY, ...p });
    };
    surface.addEventListener('wheel', onWheel, { passive: false });
    return () => surface.removeEventListener('wheel', onWheel);
  }, [canControl, inputSender, point]);
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (desktopWait) { wasWaiting.current = true; return; }
    if (!canControl) return;
    const resuming = wasWaiting.current;
    wasWaiting.current = false;
    // Keep the user's chat box, settings, or another window focused if they
    // moved there during the pause. Existing video focus is already captured.
    if (document.hasFocus() && (!resuming || document.activeElement === document.body))
      (ime ? editorRef.current : surfaceRef.current)?.focus({ preventScroll: true });
  }, [canControl, ime, desktopWait]);
  return (
    <div
      ref={surfaceRef}
      className={`remote-video-surface ${canControl ? 'controlling' : ''}${locked ? ' game-mouse-active' : ''}`}
      aria-busy={!ready}
      tabIndex={canControl && !ime ? 0 : -1}
      onPointerMove={(event) => {
        if (!canControl || (touchTarget && !pressedButtons.current.has('left'))) return;
        if (event.pointerType === 'mouse') {
          for (const button of pressedButtons.current.keys()) {
            if (!(event.buttons & REMOTE_BUTTON_MASK[button])) lift(button, point(event));
          }
        }
        if (game || ownsLock()) return;
        if (event.pointerType === 'mouse' && rawMouseActive.current) return;
        const p = rememberPoint(point(event));
        if (p) inputSender.send({ type: 'pointer', ...p });
      }}
      onMouseMove={(event) => {
        if (!game || !canMove() || (!ownsLock() && !point(event))) return;
        const { movementX: x, movementY: y } = event.nativeEvent;
        if (x || y) inputSender.send({ type: 'pointer', relative: 1, x, y });
      }}
      onPointerDown={(event) => {
        if (!canControl) return;
        const button = remoteMouseButton(event.button);
        const p = rememberPoint(point(event));
        if (!button || !p) return;
        // Preserve mouse compatibility events: pointerdown/up describe only
        // the first/last button, whereas mousedown/up cover the whole chord.
        if (event.pointerType !== 'mouse') event.preventDefault();
        const editor = editorRef.current;
        if (ime && editor) {
          const rect = event.currentTarget.getBoundingClientRect();
          editor.style.left = Math.max(0, Math.min(event.clientX - rect.left, rect.width - editor.offsetWidth)) + 'px';
          editor.style.top = Math.max(0, Math.min(event.clientY - rect.top + 8, rect.height - editor.offsetHeight)) + 'px';
          editor.focus({ preventScroll: true });
        } else event.currentTarget.focus();
        if (!ownsLock() && event.currentTarget.hasPointerCapture(event.pointerId) === false) {
          try { event.currentTarget.setPointerCapture(event.pointerId); }
          catch { /* The pointer may already have been released. */ }
        }
        if (pressedButtons.current.has(button)) return;
        pressedButtons.current.set(button, p);
        inputSender.send({ type: 'button', button, down: true, ...p });
      }}
      onMouseDown={(event) => {
        if (!canControl) return;
        const button = remoteMouseButton(event.button);
        if (!button) return;
        const p = rememberPoint(point(event));
        if (!p) return;
        event.preventDefault();
        if (pressedButtons.current.has(button)) return;
        pressedButtons.current.set(button, p);
        inputSender.send({ type: 'button', button, down: true, ...p });
      }}
      onPointerUp={(event) => {
        if (!canControl) return;
        const button = remoteMouseButton(event.button);
        const p = rememberPoint(point(event));
        if (!button) return;
        event.preventDefault();
        lift(button, p);
      }}
      onPointerCancel={releaseButtons}
      onLostPointerCapture={releaseButtons}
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
      onFocus={() => { if (canControl) window.coveRemoteControl?.setKeyboardCapture?.(!ime, !touchTarget); }}
      onBlur={releaseFocus}
      onContextMenu={(event) => canControl && event.preventDefault()}
    >
      <video key={stream.id} ref={videoRef} autoPlay muted playsInline />
      {layer && <video key={layer.id} ref={layerRef} autoPlay muted playsInline aria-hidden="true"
        data-screen-presentation={showingLayer ? 'active' : 'priming'}
        style={{ position: 'absolute', inset: 0, pointerEvents: 'none', opacity: showingLayer ? 1 : 0 }} />}
      {ime && <textarea ref={editorRef} className="phone-remote-editor"
        aria-label="向受控手机输入文字" autoComplete="off" autoCorrect="off"
        spellCheck={false} rows={1} wrap="off" />}
      {hint && !desktopWait && <div role="status" className="remote-mouse-notice">按 F11 释放鼠标</div>}
      {desktopWait ? (
        <div className="remote-desktop-wait">
          <div role="status" aria-atomic="true">
            {desktopWait.phase === 'paused' ? <>
              <PauseCircle size={36} aria-hidden="true" />
              <strong>远控已暂停</strong>
              <span>等待对方在本机处理 Windows 提示或解锁电脑</span>
            </> : <>
              <CircleNotch size={36} aria-hidden="true" className="remote-desktop-spinner" />
              <strong>正在恢复画面</strong>
              <span>{failed ? '共享画面暂时无法播放' : '画面更新后将自动继续远控'}</span>
            </>}
          </div>
          {failed && desktopWait.phase === 'restoring' && <button type="button" onClick={retry}>重试播放</button>}
          {onStopRemote && <button type="button" onClick={onStopRemote}>停止远控</button>}
        </div>
      ) : !ready && <ScreenVideoLoading failed={failed} onRetry={retry} />}
    </div>
  );
}
