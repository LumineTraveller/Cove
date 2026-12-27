import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

// Pointer lock extends motion past the edge of the local window. Relative
// motion itself is available immediately, even before the first user gesture.
export function useGameMouse(
  surface: RefObject<HTMLElement>,
  enabled: boolean,
  releaseButtons: () => void,
  releaseHeld: () => void,
) {
  const [locked, setLocked] = useState(false);
  const [hint, setHint] = useState(false);
  const suspended = useRef(false);
  const ownsLock = useCallback(() =>
    !!surface.current && document.pointerLockElement === surface.current, [surface]);
  const unlock = useCallback(() => {
    // F11/blur must not cause the next render to grab the pointer again.
    suspended.current = true;
    if (ownsLock()) document.exitPointerLock();
  }, [ownsLock]);
  const canMove = () => !suspended.current && document.hasFocus() &&
    surface.current === document.activeElement;

  useEffect(() => {
    const target = surface.current;
    if (!target || !enabled) return;
    let live = true;
    let pending = false;
    let acquired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    suspended.current = false;
    releaseButtons();
    const eligible = () => live && !suspended.current && !document.hidden &&
      document.hasFocus() && target.isConnected && document.activeElement === target;
    const lock = async () => {
      if (pending || !eligible() || document.pointerLockElement || !target.requestPointerLock) return;
      pending = true;
      try {
        window.coveRemoteControl?.setKeyboardCapture?.(true, true);
        const permitted = await window.coveRemoteControl?.gameMouseReady?.();
        if (permitted === false || !eligible() || document.pointerLockElement) return;
        try {
          await target.requestPointerLock({ unadjustedMovement: true });
        } catch (error) {
          if (!(error instanceof DOMException) || error.name !== 'NotSupportedError' || !eligible()) return;
          await target.requestPointerLock();
        }
        if (!eligible() && document.pointerLockElement === target) document.exitPointerLock();
      } catch {
        // Some Chromium versions require a fresh interaction. The next
        // normal click in the video retries without an extra mode switch.
      } finally {
        pending = false;
      }
    };
    const changed = () => {
      if (document.pointerLockElement === target) {
        if (!eligible()) return unlock();
        acquired = true;
        setLocked(true);
        setHint(true);
        clearTimeout(timer);
        timer = setTimeout(() => setHint(false), 2500);
      } else if (acquired) {
        acquired = false;
        suspended.current = true;
        setLocked(false);
        setHint(false);
        releaseHeld();
      }
    };
    const gesture = () => {
      suspended.current = false;
      // The React pointer handler focuses the video during this event.
      queueMicrotask(lock);
    };
    target.addEventListener('pointerdown', gesture);
    target.addEventListener('focus', lock);
    target.addEventListener('keydown', lock);
    document.addEventListener('pointerlockchange', changed);
    void lock();
    return () => {
      live = false;
      clearTimeout(timer);
      target.removeEventListener('pointerdown', gesture);
      target.removeEventListener('focus', lock);
      target.removeEventListener('keydown', lock);
      document.removeEventListener('pointerlockchange', changed);
      if (document.pointerLockElement === target) document.exitPointerLock();
      releaseButtons();
      setLocked(false);
      setHint(false);
    };
  }, [enabled, surface, releaseButtons, releaseHeld, unlock]);

  return { locked, ownsLock, unlock, canMove, hint };
}
