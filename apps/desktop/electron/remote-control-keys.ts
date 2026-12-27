export const LOCAL_SCREEN_EXIT_KEY = 'F11';

const remoteKey = /^(?:Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|(?:Shift|Control|Alt|Meta)(?:Left|Right)|Enter|Escape|Backspace|Tab|Space|Delete|Insert|Home|End|PageUp|PageDown|CapsLock|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote)$/;

export function isRemoteKeyCode(code: unknown): code is string {
  return typeof code === 'string' && remoteKey.test(code);
}

export interface RemoteKeyboardEvent {
  code: string;
  down: boolean;
  repeat: boolean;
}

// Recheck only physical keys for which the focused Cove window already
// received a keyDown. No discovery of other keys, no text or history.
const virtualKeys: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, CapsLock: 20, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  ShiftLeft: 160, ShiftRight: 161, ControlLeft: 162, ControlRight: 163, AltLeft: 164, AltRight: 165,
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};

function virtualKey(code: string) {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  if (/^F([1-9]|10|12)$/.test(code)) return 111 + Number(code.slice(1));
  if (/^Numpad[0-9]$/.test(code)) return 96 + Number(code.slice(6));
  return Object.prototype.hasOwnProperty.call(virtualKeys, code) ? virtualKeys[code] : 0;
}

type HeldKey = { code: string; vk: number; confirmed: boolean; missed: number };

export class RemoteKeyReleaseCheck {
  private readonly held = new Map<string, HeldKey>();
  private checking?: HeldKey[];

  observe({ code, down, repeat }: RemoteKeyboardEvent) {
    if (!down) this.held.delete(code);
    else if (!repeat && !this.held.has(code)) {
      const vk = virtualKey(code);
      if (vk) this.held.set(code, { code, vk, confirmed: false, missed: 0 });
    }
  }

  get active() { return !!this.held.size; }

  request() {
    if (this.checking || !this.held.size) return;
    this.checking = [...this.held.values()].slice(0, 24);
    return this.checking.map(item => item.vk).join(' ');
  }

  complete(mask: number, release: (code: string) => void) {
    const checking = this.checking;
    this.checking = undefined;
    if (!checking || mask < 0) return;
    checking.forEach((item, i) => {
      // A response to a previous press must never lift a newer press.
      if (this.held.get(item.code) !== item) return;
      if (mask & (1 << i)) {
        item.confirmed = true;
        item.missed = 0;
      } else if (item.confirmed && ++item.missed >= 2) {
        this.held.delete(item.code);
        release(item.code);
      }
    });
  }

  clear() {
    this.held.clear();
    this.checking = undefined;
  }
}

// Wire input still uses ordinary key edges so released peers can receive it.
export const REMOTE_SYSTEM_SHORTCUTS = {
  AltTab: ['Alt', 'Tab'],
  AltShiftTab: ['Alt', 'Shift', 'Tab'],
  AltEscape: ['Alt', 'Escape'],
  AltF4: ['Alt', 'F4'],
  WinDesktop: ['Meta', 'KeyD'],
  WinExplorer: ['Meta', 'KeyE'],
  WinTaskView: ['Meta', 'Tab'],
  WinMinimize: ['Meta', 'KeyM'],
  TaskManager: ['Control', 'Shift', 'Escape'],
} as const;
export type RemoteSystemShortcut = keyof typeof REMOTE_SYSTEM_SHORTCUTS;
export const WINDOWS_KEY_EDGES = {
  WinLeftDown: { code: 'MetaLeft', down: true },
  WinLeftUp: { code: 'MetaLeft', down: false },
  WinRightDown: { code: 'MetaRight', down: true },
  WinRightUp: { code: 'MetaRight', down: false },
} as const;
export type RemoteShortcutEvent = RemoteSystemShortcut | 'AltTabReleased' | keyof typeof WINDOWS_KEY_EDGES;

export function isRemoteShortcutEvent(value: unknown): value is RemoteShortcutEvent {
  return value === 'AltTabReleased' ||
    (typeof value === 'string' && (Object.prototype.hasOwnProperty.call(REMOTE_SYSTEM_SHORTCUTS, value) ||
      Object.prototype.hasOwnProperty.call(WINDOWS_KEY_EDGES, value)));
}
