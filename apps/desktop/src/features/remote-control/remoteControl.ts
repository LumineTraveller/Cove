import {
  isRemoteKeyCode, LOCAL_SCREEN_EXIT_KEY, REMOTE_SYSTEM_SHORTCUTS, WINDOWS_KEY_EDGES,
  type RemoteKeyboardEvent, type RemoteShortcutEvent,
} from '../../../electron/remote-control-keys';

import type { RemoteControlInput, RemoteMousePosition } from '@cove/client-core';
export type { RemoteControlInput } from '@cove/client-core';

// 16ms capped native cursor updates near 60Hz even on 120/144Hz controllers.
// Bound mouse traffic to 125Hz, leaving headroom under the server's 240/s
// input limit for button, wheel and keyboard edges. No synthetic positions.
export const REMOTE_POINTER_INTERVAL_MS = 8;

export class RemoteKeyboardSender {
  private readonly held = new Set<string>();
  private altTabActive = false;
  private altRelease?: ReturnType<typeof setTimeout>;

  constructor(private readonly send: (input: Extract<RemoteControlInput, { type: 'key' }>) => void) {}

  // Electron already consumed this physical event before DOM dispatch. A new
  // non-typematic down proves that the previous press ended, even if its up
  // was lost between two foreground checks. Keep shortcut deduplication separate.
  handleCaptured(input: RemoteKeyboardEvent) {
    if (input.down && input.repeat === false && this.held.has(input.code))
      this.handle({ code: input.code, down: false, repeat: false });
    return this.handle(input);
  }

  handle({ code, down, repeat }: RemoteKeyboardEvent): boolean {
    if (code === LOCAL_SCREEN_EXIT_KEY) return false;
    if (!isRemoteKeyCode(code)) return true;
    if (this.altTabActive && (code === 'AltLeft' || code === 'AltRight')) {
      // Prefer the native chord completion, but never keep renewing Alt
      // indefinitely after Electron has observed its release.
      clearTimeout(this.altRelease);
      if (!down) this.altRelease = setTimeout(() => this.sendSystemShortcut('AltTabReleased'), 80);
      return true;
    }
    if (down) {
      // Ignore duplicate starts and typematic events that outlived their press.
      if (repeat !== this.held.has(code)) return true;
      this.held.add(code);
      this.send({ type: 'key', code, down: true });
    } else if (this.held.delete(code)) {
      this.send({ type: 'key', code, down: false });
    }
    return true;
  }

  sendSystemShortcut(shortcut: RemoteShortcutEvent) {
    if (shortcut === 'WinLeftDown' || shortcut === 'WinLeftUp' ||
        shortcut === 'WinRightDown' || shortcut === 'WinRightUp') {
      this.handle({ ...WINDOWS_KEY_EDGES[shortcut], repeat: false });
      return;
    }
    if (shortcut === 'AltTabReleased') {
      clearTimeout(this.altRelease);
      if (!this.altTabActive) return;
      this.altTabActive = false;
      for (const code of ['AltLeft', 'AltRight']) {
        if (this.held.delete(code)) this.send({ type: 'key', code, down: false });
      }
      return;
    }
    const switchWindows = shortcut === 'AltTab' || shortcut === 'AltShiftTab';
    if (switchWindows) this.altTabActive = true;
    const keys = REMOTE_SYSTEM_SHORTCUTS[shortcut];
    const trigger = keys[keys.length - 1];
    const temporary: string[] = [];
    for (const modifier of keys.slice(0, -1)) {
      const left = `${modifier}Left`;
      if (this.held.has(left) || this.held.has(`${modifier}Right`)) continue;
      if (switchWindows && modifier === 'Alt') this.held.add(left);
      else temporary.push(left);
      this.send({ type: 'key', code: left, down: true });
    }
    if (this.held.delete(trigger)) this.send({ type: 'key', code: trigger, down: false });
    this.send({ type: 'key', code: trigger, down: true });
    this.send({ type: 'key', code: trigger, down: false });
    for (const code of temporary.reverse()) this.send({ type: 'key', code, down: false });
  }

  release() {
    clearTimeout(this.altRelease);
    this.altTabActive = false;
    for (const code of this.held) this.send({ type: 'key', code, down: false });
    this.held.clear();
  }
}

/** Apply after coalescing. A stationary mouse sample during a tap must not
 * turn into a separate Android gesture continuation, even on older phones. */
export function phoneInputSink(send: (input: RemoteControlInput) => void) {
  let contact: RemoteMousePosition | undefined;
  return (input: RemoteControlInput) => {
    if (input.type === 'button' && input.button === 'left') {
      contact = input.down ? input : undefined;
    } else if (input.type === 'pointer') {
      if (!contact || (input.x === contact.x && input.y === contact.y)) return;
      contact = input;
    }
    send(input);
  };
}

/** Leading/trailing pointer throttle; every non-pointer is an ordering barrier. */
export class RemotePointerSender {
  private lastSent = -Infinity;
  private pending: Extract<RemoteControlInput, { type: 'pointer' }> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly emit: (input: RemoteControlInput) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  send(input: RemoteControlInput) {
    if (input.type !== 'pointer') {
      this.flush();
      this.emit(input);
      return;
    }
    if (this.pending && this.pending.relative !== input.relative) this.flush();
    if (input.relative && this.pending) {
      input = { ...input, x: input.x + this.pending.x, y: input.y + this.pending.y };
    }
    this.pending = input;
    const now = this.now();
    const deadline = this.lastSent + REMOTE_POINTER_INTERVAL_MS;
    const remaining = deadline - now;
    // A 125 Hz mouse often lands just before the nominal boundary. Waiting
    // on a sub-millisecond JS timer can turn one sample into a 16 ms gap.
    // Charge the early send to its slot so the allowance cannot accumulate.
    if (remaining <= 0.8) this.transmit(Math.max(now, deadline));
    else if (this.timer === null) this.timer = setTimeout(() => this.flush(), remaining);
  }

  flush() {
    this.transmit(this.now());
  }

  private transmit(at: number) {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const input = this.pending;
    this.pending = null;
    if (!input) return;
    this.lastSent = at;
    this.emit(input);
  }

  cancel() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
    this.lastSent = -Infinity;
  }
}

export interface VideoSurfaceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Maps a pointer into the actual object-contain video area, excluding letterbox bars. */
export function normalizedVideoPoint(
  clientX: number,
  clientY: number,
  rect: VideoSurfaceRect,
  videoWidth: number,
  videoHeight: number,
  devicePixelRatio = 1,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || videoWidth <= 0 || videoHeight <= 0) return null;
  if (clientX < rect.left || clientX > rect.left + rect.width ||
      clientY < rect.top || clientY > rect.top + rect.height) return null;
  const videoRatio = videoWidth / videoHeight;
  const containerRatio = rect.width / rect.height;
  let width = rect.width;
  let height = rect.height;
  let left = rect.left;
  let top = rect.top;
  if (containerRatio > videoRatio) {
    width = rect.height * videoRatio;
    left += (rect.width - width) / 2;
  } else {
    height = rect.width / videoRatio;
    top += (rect.height - height) / 2;
  }
  // A fullscreen viewport rounded to CSS pixels can differ slightly from the
  // source aspect ratio (e.g. 1707x1067 vs 2560x1600 at 150% Windows scaling).
  // Its subpixel contain gutter must not discard the entire outer pixel row.
  // Only extend hit testing for gutters at most one physical pixel wide; keep
  // the actual contain geometry for mapping and exclude intentional black bars.
  const ratio = Number.isFinite(devicePixelRatio) ? Math.max(1, devicePixelRatio) : 1;
  const tolerance = 1 / ratio;
  const horizontalRounding = left - rect.left <= tolerance;
  const verticalRounding = top - rect.top <= tolerance;
  const hitLeft = horizontalRounding ? rect.left : left;
  const hitRight = horizontalRounding ? rect.left + rect.width : left + width;
  const hitTop = verticalRounding ? rect.top : top;
  const hitBottom = verticalRounding ? rect.top + rect.height : top + height;
  if (clientX < hitLeft || clientX > hitRight || clientY < hitTop || clientY > hitBottom)
    return null;
  return {
    x: Math.max(0, Math.min(1, (clientX - left) / width)),
    y: Math.max(0, Math.min(1, (clientY - top) / height)),
  };
}

export function remoteMouseButton(button: number): 'left' | 'right' | 'middle' | null {
  if (button === 0) return 'left';
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return null;
}
