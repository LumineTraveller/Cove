import type { Writable } from 'node:stream';
import { REMOTE_BUTTON_MASK } from '@cove/client-core';
import type { RemoteControlInput } from './remote-control';

export const MAX_PENDING_INPUTS = 64;
export const MAX_INPUT_AGE_MS = 500;

/**
 * Keep only one command inside the OS pipe until the helper consumes it. The
 * renderer/network never awaits this acknowledgement; it is local pipe flow
 * control, so stop can discard the application queue instead of draining it.
 */
export class RemoteInputQueue {
  private pending: { input: RemoteControlInput; at: number }[] = [];
  private sequence = 0;
  private inFlight: number | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private ready = false;
  private desktopPaused = false;
  private touching = false;
  private ignoreGesture = false;
  private readonly heldInputs = new Set<string>();
  private readonly ignoredInputs = new Set<string>();
  private relativeX = 0;
  private relativeY = 0;
  private blocked = false;
  private closed = false;

  constructor(
    private readonly writer: Pick<Writable, 'write' | 'on' | 'off' | 'writableLength'>,
    private readonly onFailure: (reason: string) => void,
    private readonly now: () => number = () => performance.now(),
  ) {
    writer.on('drain', this.onDrain);
    writer.on('error', this.onError);
  }

  markReady() {
    this.ready = true;
    this.pump();
  }

  enqueue(input: RemoteControlInput): boolean {
    if (this.closed) return false;
    if ('relative' in input && input.relative === 1) {
      // Consume network totals here, including suppressed motion. No queued
      // drag or movement made on a protected desktop may jump on resume.
      const x = (input.x - this.relativeX) | 0;
      const y = (input.y - this.relativeY) | 0;
      this.relativeX = input.x;
      this.relativeY = input.y;
      input = { ...input, x, y };
    }
    if (input.type === 'held') {
      const snapshot = input;
      for (const set of [this.heldInputs, this.ignoredInputs]) {
        for (const id of set) {
          const bit = REMOTE_BUTTON_MASK[id as keyof typeof REMOTE_BUTTON_MASK];
          if (!(bit ? snapshot.buttons & bit : snapshot.keys.includes(id))) set.delete(id);
        }
      }
    }
    if (input.type === 'touch') {
      // A lost desktop invalidates the entire gesture. Wait for all fingers
      // to lift before accepting a new initial press.
      if (this.desktopPaused || this.ignoreGesture) {
        this.ignoreGesture = input.contacts.length !== 0;
        return true;
      }
      if (!this.touching && (input.phase !== 'start' || input.contacts.length !== 1)) return true;
      this.touching = input.contacts.length !== 0;
    }
    if (input.type === 'key' || input.type === 'button') {
      const id = input.type === 'key' ? input.code : input.button;
      if (!input.down) {
        this.heldInputs.delete(id);
        if (this.ignoredInputs.delete(id)) return true;
      } else if (input.type === 'key' && input.repeatPress && !this.heldInputs.has(id)) {
        return true;
      } else if (this.desktopPaused || this.ignoredInputs.has(id)) {
        this.ignoredInputs.add(id);
        return true;
      } else {
        this.heldInputs.add(id);
      }
    }
    if (this.desktopPaused) return true;
    const last = this.pending[this.pending.length - 1];
    if (input.type === 'pointer' && input.relative && last?.input.type === 'pointer' && last.input.relative) {
      last.input = { ...input, x: last.input.x + input.x, y: last.input.y + input.y };
      last.at = this.now();
    } else if ((input.type === 'pointer' && last?.input.type === 'pointer' && last.input.relative === input.relative) ||
        (input.type === 'touch' && input.phase === 'move' &&
         last?.input.type === 'touch' && last.input.phase === 'move')) {
      last.input = input;
      last.at = this.now();
    } else {
      if (this.pending.length >= MAX_PENDING_INPUTS) {
        this.fail('远程输入队列已满，已安全停止控制');
        return false;
      }
      this.pending.push({ input, at: this.now() });
    }
    this.pump();
    return !this.closed;
  }

  setDesktopPaused(paused: boolean) {
    if (this.closed || this.desktopPaused === paused) return;
    this.desktopPaused = paused;
    if (paused) {
      this.pending = [];
      this.ignoreGesture ||= this.touching;
      this.touching = false;
      for (const id of this.heldInputs) this.ignoredInputs.add(id);
      this.heldInputs.clear();
    } else {
      this.pump();
    }
  }

  // Both peers start a new motion origin only after the matching ordered
  // empty snapshot. Legacy sessions retain their held-key suppression above.
  resumeAfterFrame() {
    if (!this.desktopPaused || this.closed) return;
    this.ignoredInputs.clear();
    this.relativeX = this.relativeY = 0;
    this.setDesktopPaused(false);
  }

  acknowledge(sequence: number) {
    if (this.closed || this.inFlight !== sequence) return;
    this.inFlight = null;
    if (!this.blocked) this.clearTimeout();
    this.pump();
  }

  private readonly onDrain = () => {
    this.blocked = false;
    if (this.inFlight === null) this.clearTimeout();
    this.pump();
  };

  private readonly onError = () => this.fail('远程输入管道已断开，已停止控制');

  private pump() {
    if (this.closed || !this.ready || this.desktopPaused || this.blocked || this.inFlight !== null) return;
    let next = this.pending.shift();
    while (next && this.now() - next.at > MAX_INPUT_AGE_MS) {
      if (next.input.type !== 'pointer') {
        this.fail('远程输入已过期，已释放按键并停止控制');
        return;
      }
      next = this.pending.shift();
    }
    if (!next) return;
    if (this.writer.writableLength > 4096) {
      this.fail('远程输入管道积压，已停止控制');
      return;
    }
    const sequence = ++this.sequence;
    this.inFlight = sequence;
    this.timeout = setTimeout(() => this.fail('远程输入组件未响应，已停止控制'), MAX_INPUT_AGE_MS);
    try {
      // write(false) has accepted this command. Never enqueue or send it again.
      this.blocked = !this.writer.write(`${JSON.stringify({ ...next.input, seq: sequence })}\n`);
    } catch {
      this.fail('远程输入管道写入失败，已停止控制');
    }
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.close();
    this.onFailure(reason);
  }

  private clearTimeout() {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending = [];
    this.heldInputs.clear();
    this.ignoredInputs.clear();
    this.inFlight = null;
    this.clearTimeout();
    this.writer.off('drain', this.onDrain);
    this.writer.off('error', this.onError);
  }
}
