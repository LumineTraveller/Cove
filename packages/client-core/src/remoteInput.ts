export interface RemoteTouchFrame {
  type: 'touch';
  phase: 'start' | 'move' | 'end' | 'cancel';
  // Snapshot immediately AFTER the edge. An empty end lifts the last finger.
  contacts: { id: number; x: number; y: number }[];
}

export type RemoteControlInput =
  | RemoteTouchFrame
  | { type: 'text'; text: string }
  | { type: 'pointer'; x: number; y: number }
  | { type: 'button'; button: 'left' | 'right' | 'middle'; down: boolean; x: number; y: number }
  | { type: 'wheel'; deltaX: number; deltaY: number; x: number; y: number }
  | { type: 'key'; code: string; down: boolean };

const finiteUnit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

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
  if (input.type === 'pointer' && finiteUnit(input.x) && finiteUnit(input.y))
    return { type: 'pointer', x: input.x, y: input.y };
  if (
    input.type === 'button' &&
    (input.button === 'left' || input.button === 'right' || input.button === 'middle') &&
    typeof input.down === 'boolean' &&
    finiteUnit(input.x) &&
    finiteUnit(input.y)
  )
    return { type: 'button', button: input.button, down: input.down, x: input.x, y: input.y };
  if (
    input.type === 'wheel' &&
    typeof input.deltaX === 'number' &&
    Number.isFinite(input.deltaX) &&
    Math.abs(input.deltaX) <= 1200 &&
    typeof input.deltaY === 'number' &&
    Number.isFinite(input.deltaY) &&
    Math.abs(input.deltaY) <= 1200 &&
    finiteUnit(input.x) &&
    finiteUnit(input.y)
  )
    return { type: 'wheel', deltaX: input.deltaX, deltaY: input.deltaY, x: input.x, y: input.y };
  if (
    input.type === 'key' &&
    typeof input.code === 'string' &&
    SAFE_KEY_CODE.test(input.code) &&
    typeof input.down === 'boolean'
  )
    return { type: 'key', code: input.code, down: input.down };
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
