import {
  MAX_HELD_KEYS, REMOTE_BUTTON_MASK,
  type RemoteControlInput, type RemoteHeldInput,
} from '@cove/client-core';

export const HELD_SYNC_INTERVAL_MS = 120;

/** Totals survive changes of video layer, pointer lock and transport.
 * Only a new grant or a synchronized desktop boundary starts at zero. */
export class DesktopInputSender {
  private x = 0;
  private y = 0;
  private readonly keys = new Set<string>();
  private buttons = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly emit: (input: RemoteControlInput) => void) {}

  private readonly sync = () => {
    this.timer = undefined;
    if (this.closed) return;
    const state: RemoteHeldInput = { type: 'held', keys: [...this.keys], buttons: this.buttons };
    this.emit(state);
    if (this.keys.size || this.buttons) this.schedule();
  };

  private schedule() {
    if (!this.closed) this.timer ??= setTimeout(this.sync, HELD_SYNC_INTERVAL_MS);
  }

  send(input: RemoteControlInput) {
    if (this.closed || input.type === 'held') return;
    if (input.type === 'key' || input.type === 'button') {
      if (input.type === 'key') {
        if (input.down) {
          if (this.keys.has(input.code)) input = { ...input, repeatPress: 1 };
          else if (this.keys.size >= MAX_HELD_KEYS) return;
          else this.keys.add(input.code);
        } else this.keys.delete(input.code);
      } else {
        const bit = REMOTE_BUTTON_MASK[input.button];
        if (input.down) this.buttons |= bit;
        else this.buttons &= ~bit;
      }
      // Do not restart the timer on typematic repeats. The last scheduled
      // snapshot after release is a second opportunity to lift a missed up.
      this.schedule();
    }
    if ('relative' in input && input.relative === 1) {
      if (input.type === 'pointer') {
        this.x = (this.x + input.x) | 0;
        this.y = (this.y + input.y) | 0;
      }
      // Buttons and wheels also checkpoint the last displacement.
      input = { ...input, x: this.x, y: this.y };
    }
    this.emit(input);
  }

  resetDesktop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.keys.clear();
    this.buttons = 0;
    this.x = this.y = 0;
  }

  close() {
    this.closed = true;
    this.resetDesktop();
  }
}
