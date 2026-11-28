import { useCallback, useEffect, useRef, useState } from 'react';
import { LOCAL_SCREEN_EXIT_KEY } from '../../../../electron/remote-control-keys';

/** Window maximization and Fullscreen API share a single exit back to the room layout. */
export function useScreenFullscreen(active: boolean) {
  const screenContainerRef = useRef<HTMLDivElement>(null);
  const nativeElementRef = useRef<Element | null>(null);
  const nativeWindowRef = useRef(false);
  const [screenMaximized, setScreenMaximized] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);

  const exitFullscreen = useCallback(async () => {
    setScreenMaximized(false);
    if (nativeWindowRef.current) {
      nativeWindowRef.current = false;
      setNativeFullscreen(false);
      await window.coveWindow?.setScreenFullscreen?.(false);
    }
    const element = document.fullscreenElement;
    if (
      element &&
      (element === screenContainerRef.current || element === nativeElementRef.current)
    ) {
      await document.exitFullscreen();
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (nativeElementRef.current || nativeWindowRef.current) {
      void exitFullscreen().catch((error) => console.warn('[screen] 退出全屏失败', error));
    } else {
      setScreenMaximized((value) => !value);
    }
  }, [exitFullscreen]);

  const toggleNativeFullscreen = useCallback(async () => {
    const element = screenContainerRef.current;
    if (!element) return;
    try {
      if (nativeWindowRef.current || document.fullscreenElement === element) {
        await exitFullscreen();
        return;
      }
      if (document.fullscreenElement) await document.exitFullscreen();
      const bridge = window.coveWindow;
      if (bridge?.setScreenFullscreen) {
        // The OS window owns desktop fullscreen, so Chromium does not
        // consume Escape while the viewer is sending remote keyboard input.
        nativeWindowRef.current = true;
        if (!await bridge.setScreenFullscreen(true)) throw new Error('window_fullscreen_unavailable');
        if (nativeWindowRef.current) setNativeFullscreen(true);
        return;
      }
      if (!element.requestFullscreen) {
        window.alert('当前环境不支持完全全屏，请使用窗口全屏。');
        return;
      }
      await element.requestFullscreen();
    } catch (error) {
      nativeWindowRef.current = false;
      setNativeFullscreen(false);
      console.warn('[screen] 无法切换完全全屏', error);
      window.alert('无法切换完全全屏，请检查窗口权限或使用窗口全屏。');
    }
  }, [exitFullscreen]);

  useEffect(() => {
    const onChange = () => {
      const element = document.fullscreenElement;
      const ownFullscreen = element !== null && element === screenContainerRef.current;
      if (nativeWindowRef.current) return;
      if (nativeElementRef.current && !ownFullscreen) setScreenMaximized(false);
      nativeElementRef.current = ownFullscreen ? element : null;
      setNativeFullscreen(ownFullscreen);
    };
    const unsubscribe = window.coveWindow?.onScreenFullscreen?.(fullscreen => {
      if (!nativeWindowRef.current && fullscreen) return;
      nativeWindowRef.current = fullscreen;
      setNativeFullscreen(fullscreen);
      if (!fullscreen) setScreenMaximized(false);
    });
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      unsubscribe?.();
      if (nativeWindowRef.current) {
        nativeWindowRef.current = false;
        void window.coveWindow?.setScreenFullscreen?.(false).catch(() => {});
      }
      if (nativeElementRef.current && document.fullscreenElement === nativeElementRef.current) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.code || event.key) !== LOCAL_SCREEN_EXIT_KEY) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void exitFullscreen().catch(error => console.warn('[screen] 退出全屏失败', error));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, exitFullscreen]);

  useEffect(() => {
    if (!active)
      void exitFullscreen().catch((error) =>
        console.warn('[screen] 共享结束时退出全屏失败', error),
      );
  }, [active, exitFullscreen]);

  return {
    screenContainerRef,
    screenMaximized,
    nativeFullscreen,
    exitFullscreen,
    toggleFullscreen,
    toggleNativeFullscreen,
  };
}
