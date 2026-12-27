/** Round trips are measured within one authorized hop, with one monotonic clock.
 * Continue to use the existing transport throughout a comparison. */
export type InputProbe = { kind: 'probe' | 'echo'; id: number };
type Link = 'socket' | 'quic';
type Sample = { at: number; socket?: number; quic?: number };

function median(series: Sample[], link: Link) {
  const times = series.map(v => v[link] ?? Infinity).sort((a, b) => a - b);
  return times[1];
}

export class RemoteInputLatency {
  private readonly samples = new Map<number, Sample>();
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private slow = 0;
  private selected = false;

  constructor(
    private readonly send: (link: Link, probe: InputProbe) => void,
    private readonly choose: (quic: boolean) => void,
    private readonly now = () => performance.now(),
  ) {}

  start() {
    if (!this.closed && !this.timer && !this.samples.size) this.sample();
  }

  private sample() {
    if (this.closed) return;
    const id = ++this.sequence;
    this.samples.set(id, { at: this.now() });
    const probe: InputProbe = { kind: 'probe', id };
    this.send('quic', probe);
    if (this.closed) return;
    this.send('socket', probe);
    if (this.closed) return;
    this.timer = this.samples.size === 3
      ? setTimeout(() => this.evaluate(), 180)
      : setTimeout(() => this.sample(), 40);
  }

  echo(link: Link, id: number) {
    const entry = this.samples.get(id);
    if (!entry || entry[link] !== undefined || this.closed) return;
    entry[link] = Math.max(0, this.now() - entry.at);
  }

  private evaluate() {
    if (this.closed) return;
    const values = Array.from(this.samples.values());
    this.samples.clear();
    const quic = median(values, 'quic');
    const socket = median(values, 'socket');
    // A slight tie goes to the independent datagram path. Ignore a single
    // spike and require two consecutive slower rounds before draining edges.
    if (this.selected) {
      if (Number.isFinite(socket) && quic > socket + Math.max(6, socket * .35)) {
        if (++this.slow >= 2 || !Number.isFinite(quic)) {
          this.close();
          this.choose(false);
          return;
        }
      } else this.slow = 0;
    } else if (Number.isFinite(quic) && quic <= socket + Math.max(2, socket * .15)) {
      this.selected = true;
      this.choose(true);
    }
    if (!this.closed) this.timer = setTimeout(() => this.sample(), 3000);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.samples.clear();
  }
}
