export interface RemoteTouchFrame {
  type: 'touch';
  phase: 'start' | 'move' | 'end' | 'cancel';
  // Snapshot immediately AFTER the edge. An empty end lifts the last finger.
  contacts: { id: number; x: number; y: number }[];
}

// Desktop-only. Relative coordinates on the network are signed 32-bit
// running totals for this grant. Keeping the newest position is lossless
// even when QUIC drops a move or the socket coalesces a drag.
export interface RemoteMousePosition {
  x: number;
  y: number;
  relative?: 1;
}

export const MAX_HELD_KEYS = 24;
export const REMOTE_BUTTON_MASK = { left: 1, right: 2, middle: 4 } as const;
export interface RemoteDesktopState {
  sessionId: string;
  cycle: number;
  phase: 'paused' | 'restoring';
}

// An empty snapshot with a cycle number is the ordered input boundary after
// a desktop switch. It must travel with the input edges, including QUIC replay.
export type RemoteHeldInput = { type: 'held'; keys: string[]; buttons: number; desktopResume?: number };

export type RemoteControlInput =
  | RemoteTouchFrame
  | { type: 'text'; text: string }
  | ({ type: 'pointer' } & RemoteMousePosition)
  | ({ type: 'button'; button: keyof typeof REMOTE_BUTTON_MASK; down: boolean } & RemoteMousePosition)
  | ({ type: 'wheel'; deltaX: number; deltaY: number } & RemoteMousePosition)
  | { type: 'key'; code: string; down: boolean; repeatPress?: 1 }
  | RemoteHeldInput;

export function needsDesktopInput(input: RemoteControlInput): input is
    RemoteHeldInput | (RemoteControlInput & ({ repeatPress: 1 } | { relative: 1 })) {
  return input.type === 'held' || (input.type === 'key' && input.repeatPress === 1) ||
    ('relative' in input && input.relative === 1);
}

const finiteUnit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

const int32 = (value: unknown): value is number =>
  typeof value === 'number' && (value | 0) === value;

const SAFE_KEY_CODE =
  /^(?:Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|(?:Shift|Control|Alt|Meta)(?:Left|Right)|Enter|Escape|Backspace|Tab|Space|Delete|Insert|Home|End|PageUp|PageDown|CapsLock|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote)$/;

export function sanitizeRemoteControlInput(value: unknown): RemoteControlInput | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (input.type === 'text') {
    // One committed edit, never candidate text, navigation or an unbounded paste.
    const text = input.text;
    if (typeof text !== 'string' || !text || text.length > 256 ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text)) return null;
    return { type: 'text', text };
  }
  if (input.type === 'touch') {
    const { phase, contacts } = input;
    if ((phase !== 'start' && phase !== 'move' && phase !== 'end' && phase !== 'cancel') ||
        !Array.isArray(contacts) || contacts.length > 10 ||
        (phase === 'cancel' && contacts.length !== 0) ||
        ((phase === 'start' || phase === 'move') && !contacts.length)) return null;
    const clean: RemoteTouchFrame['contacts'] = [];
    let seen = 0;
    for (const c of contacts) {
      if (!c || !Number.isInteger(c.id) || c.id < 0 || c.id > 31 ||
          (seen & (1 << c.id)) !== 0 || !finiteUnit(c.x) || !finiteUnit(c.y)) return null;
      seen |= 1 << c.id;
      clean.push({ id: c.id, x: c.x, y: c.y });
    }
    return { type: 'touch', phase, contacts: clean };
  }
  if (input.type === 'held') {
    const { keys, buttons, desktopResume } = input;
    if (!int32(buttons) || buttons < 0 || buttons > 7 || !Array.isArray(keys) ||
        keys.length > MAX_HELD_KEYS || new Set(keys).size !== keys.length) return null;
    for (const code of keys) if (typeof code !== 'string' || !SAFE_KEY_CODE.test(code)) return null;
    if (desktopResume !== undefined) {
      if (!int32(desktopResume) || desktopResume <= 0 || buttons !== 0 || keys.length) return null;
      return { type: 'held', keys: [], buttons: 0, desktopResume };
    }
    return { type: 'held', keys: [...keys], buttons };
  }
  if (input.type === 'key') {
    if (typeof input.code !== 'string' || !SAFE_KEY_CODE.test(input.code) ||
        typeof input.down !== 'boolean' ||
        (input.repeatPress !== undefined && (input.repeatPress !== 1 || !input.down))) return null;
    return { type: 'key', code: input.code, down: input.down, ...(input.repeatPress === 1 && { repeatPress: 1 }) };
  }
  const { x, y } = input;
  let point: RemoteMousePosition;
  if (input.relative === 1 && int32(x) && int32(y)) point = { relative: 1, x, y };
  else if (input.relative === undefined && finiteUnit(x) && finiteUnit(y)) point = { x, y };
  else return null;
  if (input.type === 'pointer') return { type: 'pointer', ...point };
  if (
    input.type === 'button' &&
    (input.button === 'left' || input.button === 'right' || input.button === 'middle') &&
    typeof input.down === 'boolean'
  )
    return { type: 'button', button: input.button, down: input.down, ...point };
  if (
    input.type === 'wheel' &&
    typeof input.deltaX === 'number' &&
    Number.isFinite(input.deltaX) &&
    Math.abs(input.deltaX) <= 1200 &&
    typeof input.deltaY === 'number' &&
    Number.isFinite(input.deltaY) &&
    Math.abs(input.deltaY) <= 1200
  )
    return { type: 'wheel', deltaX: input.deltaX, deltaY: input.deltaY, ...point };
  return null;
}

/** A move can never become a new press, including after cancellation or throttling.
 * Android pointer IDs are 0..31. Use a signed 32-bit mask including its high bit. */
export function nextTouchMask(previous: number, frame: RemoteTouchFrame): number | null {
  let next = 0;
  for (const c of frame.contacts) next |= 1 << c.id;
  const changed = previous ^ next;
  switch (frame.phase) {
    case 'start':
      return changed && !(changed & (changed - 1)) && !(previous & changed) ? next : null;
    case 'move':
      return next && !changed ? next : null;
    case 'end':
      return changed && !(next & changed) ? next : null;
    case 'cancel':
      return previous && !next ? 0 : null;
  }
}
