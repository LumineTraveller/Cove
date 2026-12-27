import { RemoteInputLatency, type InputProbe } from './remoteInputLatency';
import { sanitizeRemoteControlInput, type RemoteControlInput } from './remoteInput';

export interface RemoteInputWire {
  // reliable messages use one ordered bidirectional stream, not one stream per key
  write: (message: string, datagram: boolean) => void;
  close: () => void;
}

export interface RemoteInputOffer {
  port: number;
  fingerprint: string;
  ticket: string;
  probes?: 1;
}

interface Frame {
  seq: number;
  edge: number;
  input: RemoteControlInput;
}

export type RemoteInputSwitch =
  | InputProbe
  | { kind: 'begin' | 'lost' }
  | { kind: 'repair'; frame: Frame }
  | { kind: 'resume'; tail: Frame[] };

interface RouteOptions {
  sending: boolean;
  signal: (message: RemoteInputSwitch) => void;
  deliver: (input: RemoteControlInput) => void;
  // Stop the grant if neither path can establish which keys remain pressed.
  unsafe: () => void;
  beforeSwitch?: () => void;
  onActive?: (active: boolean) => void;
}

const MAX_PENDING = 64;
const ACK_TIMEOUT = 500;
const EDGE_REPAIR = 16;
const MOVE_TAIL = 45;
const CHECKPOINT = 250;

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readFrame(raw: unknown): Frame | null {
  if (!raw || typeof raw !== 'object') return null;
  const { seq, edge, input } = raw as Partial<Frame>;
  const safe = sanitizeRemoteControlInput(input);
  // Touch and committed text are negotiated solely on the ordered mobile socket.
  if (!counter(seq) || !seq || !counter(edge) || edge > seq || !safe ||
      safe.type === 'touch' || safe.type === 'text') return null;
  return { seq, edge, input: safe };
}

/**
 * One hop of a live remote-control grant. Socket.IO carries two ordered
 * boundaries around the fast path. A frame arriving before 'begin' cannot
 * overtake a key still in the Socket.IO queue. 'resume' replays unacknowledged
 * edges once, before normal Socket.IO delivery resumes.
 */
export class RemoteInputRoute {
  private wire?: RemoteInputWire;
  private started = false;
  private done = false;
  private lost = false;
  private seq = 0;
  private edge = 0;
  private lastMove?: Frame;
  private lastCheckpoint = 0;
  private awaiting = 0;
  private acknowledged = 0;
  private readonly pending: Frame[] = [];
  private readonly repairs = new Map<number, ReturnType<typeof setTimeout>>();
  private timer?: ReturnType<typeof setTimeout>;
  private tailTimer?: ReturnType<typeof setTimeout>;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private compare = false;
  private latency?: RemoteInputLatency;
  private readonly lastProbe = { socket: 0, quic: 0 };

  constructor(private readonly options: RouteOptions) {}

  get active() { return this.started && !this.done; }
  get closed() { return this.done; }

  // Negotiate via the private ticket so older peers never see probe frames.
  enableProbes() {
    if (!this.wire && !this.done) this.compare = true;
  }

  private probe(link: 'socket' | 'quic', message: InputProbe) {
    if (!this.compare || this.lost || this.done || !counter(message.id) || !message.id) return;
    if (message.kind === 'echo') {
      this.latency?.echo(link, message.id);
    } else if (!this.options.sending && this.lastProbe[link] < message.id) {
      this.lastProbe[link] = message.id;
      const reply: InputProbe = { kind: 'echo', id: message.id };
      if (link === 'socket') this.options.signal(reply);
      else this.write(reply, false);
    }
  }

  attach(wire: RemoteInputWire) {
    if (this.done || this.wire || this.lost) { wire.close(); return; }
    this.wire = wire;
    if (!this.options.sending) return;
    if (this.compare) {
      this.latency = new RemoteInputLatency((link, message) => {
        if (link === 'socket') this.options.signal(message);
        else this.write(message, false);
      }, use => use ? this.begin() : this.fail());
      this.latency.start();
    } else this.begin();
  }

  private begin() {
    if (this.started || this.done || this.lost || !this.wire) return;
    this.options.beforeSwitch?.();
    if (this.done) return;
    this.started = true;
    this.options.signal({ kind: 'begin' });
    this.options.onActive?.(true);
  }

  // false means the caller should deliver this event using its regular socket.
  send(input: RemoteControlInput): boolean {
    if (!this.active || !this.options.sending || input.type === 'touch' || input.type === 'text') return false;
    if (input.type === 'pointer') {
      const frame = this.lastMove = { seq: ++this.seq, edge: this.edge, input };
      this.write(frame, true);
      if (this.done) return true;
      // Do not retransmit the motion history. Reconcile the final resting
      // position and bound the time to notice a black hole during a long drag.
      clearTimeout(this.tailTimer);
      this.tailTimer = setTimeout(() => this.checkpoint(), MOVE_TAIL);
      this.checkpointTimer ??= setTimeout(() => this.checkpoint(), CHECKPOINT);
      return true;
    }
    if (this.pending.length >= MAX_PENDING) {
      this.fail();
      return false;
    }
    // Buttons and wheels carry their own coordinates. Keyboard operations
    // can depend on hover, so preserve the last position before a key.
    if (input.type === 'key' || input.type === 'held') this.checkpoint();
    if (this.done) return false;
    this.clearMotion();
    const frame = { seq: ++this.seq, edge: ++this.edge, input };
    this.pending.push(frame);
    // One opportunistic copy on the already authorized signal connection.
    // Never wait for it, queue it behind chat, or duplicate the movement stream.
    if (input.type === 'key' || input.type === 'button') {
      const repair = setTimeout(() => {
        this.repairs.delete(frame.seq);
        if (this.active && frame.seq > this.acknowledged)
          this.options.signal({ kind: 'repair', frame });
      }, EDGE_REPAIR);
      this.repairs.set(frame.seq, repair);
    }
    this.reliable(frame);
    return true;
  }

  private checkpoint() {
    clearTimeout(this.tailTimer);
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
    if (!this.active || !this.lastMove || this.lastMove.seq <= this.lastCheckpoint) return;
    this.lastCheckpoint = this.lastMove.seq;
    this.reliable(this.lastMove);
  }

  private clearMotion() {
    this.lastMove = undefined;
    clearTimeout(this.tailTimer);
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
  }

  private reliable(frame: Frame) {
    this.awaiting = frame.seq;
    this.timer ??= setTimeout(() => this.fail(), ACK_TIMEOUT);
    this.write(frame, false);
  }

  private write(value: Frame | { ack: number } | InputProbe, datagram: boolean) {
    try {
      if (!this.wire) throw new Error('QUIC unavailable');
      this.wire.write(JSON.stringify(value), datagram);
    } catch { this.fail(); }
  }

  receive(line: string, datagram: boolean) {
    if (this.done || this.lost || !this.wire || line.length > 480) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { this.fail(); return; }
    const probe = value as InputProbe | null;
    if (this.compare && !datagram && (probe?.kind === 'probe' || probe?.kind === 'echo')) {
      this.probe('quic', probe);
      return;
    }
    if (this.options.sending) {
      const ack = (value as { ack?: unknown } | null)?.ack;
      if (datagram || !counter(ack) || ack > this.awaiting) { this.fail(); return; }
      if (ack <= this.acknowledged) return;
      this.acknowledged = ack;
      while (this.pending.length && this.pending[0].seq <= ack) {
        const { seq } = this.pending.shift()!;
        clearTimeout(this.repairs.get(seq));
        this.repairs.delete(seq);
      }
      clearTimeout(this.timer);
      this.timer = ack === this.awaiting ? undefined : setTimeout(() => this.fail(), ACK_TIMEOUT);
      return;
    }
    const frame = readFrame(value);
    if (!frame || (datagram && frame.input.type !== 'pointer')) { this.fail(); return; }
    if (!this.started) {
      if (datagram) this.holdMove(frame);
      else if (this.pending.length < MAX_PENDING) this.pending.push(frame);
      else this.fail();
      return;
    }
    this.accept(frame, datagram);
  }

  private holdMove(frame: Frame) {
    if (!this.lastMove || this.lastMove.seq < frame.seq) this.lastMove = frame;
  }

  private accept(frame: Frame, datagram: boolean, replay = false) {
    if (this.done) return;
    const { seq, edge, input } = frame;
    if (input.type === 'pointer') {
      if (edge > this.edge) {
        if (!datagram) { this.abort(); return; }
        this.holdMove(frame);
        return;
      }
      if (seq > this.seq && edge === this.edge) {
        this.seq = seq;
        this.options.deliver(input);
      }
    } else if (edge > this.edge) {
      if (edge !== this.edge + 1 || seq <= this.seq) { this.abort(); return; }
      this.edge = edge;
      this.seq = seq;
      this.options.deliver(input);
    }
    if (!replay && !datagram && !this.done) this.write({ ack: seq }, false);
    if (this.lastMove && this.lastMove.edge <= this.edge) {
      const move = this.lastMove;
      this.lastMove = undefined;
      this.accept(move, true);
    }
  }

  signal(message: RemoteInputSwitch) {
    if (this.done || !message) return;
    if (message.kind === 'probe' || message.kind === 'echo') {
      this.probe('socket', message);
      return;
    }
    if (this.options.sending) {
      if (message.kind === 'lost') this.fail();
      return;
    }
    if (message.kind === 'begin' && !this.started) {
      this.started = true;
      if (this.lost) { this.requestResume(); return; }
      this.options.onActive?.(true);
      for (const frame of this.pending.splice(0)) this.accept(frame, false);
      if (this.lastMove) {
        const move = this.lastMove;
        this.lastMove = undefined;
        this.accept(move, true);
      }
    } else if (message.kind === 'repair' && this.started) {
      const frame = readFrame(message.frame);
      // A copy may race the stream. It can only fill the very next edge.
      // Only the real stream can acknowledge delivery and keep QUIC alive.
      if (frame && (frame.input.type === 'key' || frame.input.type === 'button') &&
          frame.edge === this.edge + 1 && frame.seq > this.seq)
        this.accept(frame, false, true);
    } else if (message.kind === 'resume' && this.started) {
      if (!Array.isArray(message.tail) || message.tail.length > MAX_PENDING + 1) { this.abort(); return; }
      for (const raw of message.tail) {
        const frame = readFrame(raw);
        if (!frame) { this.abort(); return; }
        this.accept(frame, false, true);
      }
      this.close();
    }
  }

  private requestResume() {
    this.timer = setTimeout(() => this.abort(), 1500);
    this.options.signal({ kind: 'lost' });
  }

  fail() {
    if (this.done || this.lost) return;
    this.lost = true;
    if (this.options.sending) {
      if (this.started) {
        const tail = this.pending.slice();
        if (this.lastMove && this.lastMove.seq > this.acknowledged) tail.push(this.lastMove);
        this.options.signal({ kind: 'resume', tail });
      }
      this.close();
    } else {
      if (this.started) this.requestResume();
      this.wire?.close();
    }
  }

  private abort() {
    if (this.done) return;
    this.close();
    this.options.unsafe();
  }

  close() {
    if (this.done) return;
    this.done = true;
    this.latency?.close();
    this.latency = undefined;
    this.pending.length = 0;
    for (const timer of this.repairs.values()) clearTimeout(timer);
    this.repairs.clear();
    this.clearMotion();
    clearTimeout(this.timer);
    this.wire?.close();
    this.wire = undefined;
    if (this.started) this.options.onActive?.(false);
  }
}
