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
export type RemoteShortcutEvent = RemoteSystemShortcut | 'AltTabReleased';

export function isRemoteShortcutEvent(value: unknown): value is RemoteShortcutEvent {
  return value === 'AltTabReleased' ||
    (typeof value === 'string' && Object.prototype.hasOwnProperty.call(REMOTE_SYSTEM_SHORTCUTS, value));
}
