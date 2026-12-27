// Member microphones only. The normal WebRTC track stays connected for
// fallback, never mixed with the low latency stream. The 48 kHz playout
// rules match the WASAPI implementation in electron/voice-playout.hpp.
const overlap = 96;
const mask = 8191;

class CoveVoicePlayout extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(mask + 1);
    this.native = false;
    this.clock = 0;
    this.reset();
    this.port.onmessage = ({ data }) => {
      if (data === 'native') this.native = true;
      else if (data.port) {
        this.feed = data.port;
        this.feed.onmessage = ({ data: frame }) => this.receive(frame);
      }
    };
  }

  reset() {
    this.read = this.write = this.start = 0;
    this.starved = this.lag = this.continuous = this.cooldown = 0;
    this.last = this.continuity = this.reserve = this.jitter = 0;
    this.packet = this.lastArrival = this.ahead = this.behind = 0;
    this.direct = this.fresh = false;
    this.fade = overlap;
  }

  receive(frame) {
    if (frame === 'native') this.native = true;
    if (this.native) return;
    if (frame === 'reset') return this.reset();
    if (!(frame instanceof Float32Array) || !frame.length || frame.length > 960) return;
    if (this.packet) {
      const deviation = Math.abs(this.clock - this.lastArrival - this.packet);
      this.jitter += (Math.min(960, Math.max(0, deviation - 48)) - this.jitter) * .125;
      this.reserve = Math.max(0, this.reserve - frame.length * .0025);
    }
    this.packet = frame.length;
    this.lastArrival = this.clock;
    this.direct = this.fresh = true;
    // The guard is measured in samples, not messages. A normal pair of
    // 20 ms packets must not trip a 10 ms stream's burst limit.
    if (this.write - this.read + frame.length > Math.max(1920, frame.length * 3)) {
      this.start = this.read = this.write - frame.length;
      this.continuous = this.starved = this.ahead = this.behind = 0;
      this.continuity = this.last;
      this.fade = overlap;
    }
    for (let i = 0; i < frame.length; ++i)
      this.ring[this.write++ & mask] = Number.isFinite(frame[i]) ? frame[i] : 0;
  }

  // Bounded waveform similarity search. Keep the original pitch when
  // removing/adding time by overlapping at similar points in the speech.
  match(at, direction, low, high, preferred) {
    let best = low, score = Infinity;
    for (let n = low; n <= high; n += 4) {
      let energy = 1e-8, difference = 0;
      for (let i = 0; i < overlap; i += 3) {
        const a = this.ring[(at + i) & mask];
        const b = this.ring[(at + direction * n + i) & mask];
        difference += (a - b) * (a - b);
        energy += a * a + b * b;
      }
      const cost = difference / energy + .0006 * Math.abs(n - preferred);
      if (cost < score) { best = n; score = cost; }
    }
    return best;
  }

  correction(count) {
    const queued = this.write - this.read;
    if (!this.fresh || this.starved || this.fade || queued < overlap || count < overlap) return 0;
    const extra = queued - this.packet;
    const error = extra - Math.max(this.reserve, Math.min(624, 2 * this.jitter));
    const compress = error > 144;
    const urgent = error > 864;
    // Do not reverse tempo for one early/late packet. A large burst
    // can still be drained promptly.
    this.ahead = compress ? Math.min(this.ahead + 1, 3) : 0;
    this.behind = error < -96 ? Math.min(this.behind + 1, 2) : 0;
    if ((this.ahead < 3 && this.behind < 2 && error < 1152) || (this.cooldown > 0 && !urgent)) return 0;
    const room = compress ? Math.min(extra, queued - count) : this.read - this.start;
    const high = Math.min(480, room, Math.floor(Math.abs(error)));
    if (high < 72) return 0;
    const sign = compress ? 1 : -1;
    const offset = this.match(this.read, sign, Math.max(48, Math.floor(high / 3)), high, Math.floor(high * .75));
    this.cooldown = urgent ? 1440 : Math.max(4800, offset * 32);
    return sign * offset;
  }

  beginLoss() {
    this.ahead = this.behind = 0;
    this.reserve = Math.min(672, Math.max(this.reserve + 120, Math.min(432, this.packet * .65)));
    this.continuity = this.last;
    this.lag = 0;
    const high = Math.min(600, this.continuous - overlap);
    if (high < 96) return;
    let energy = 0;
    for (let i = 1; i <= overlap; ++i) {
      const x = this.ring[(this.read - i) & mask];
      energy += x * x;
    }
    if (energy > 1e-6) this.lag = this.match(this.read - overlap, -1, 96, high, 216);
  }

  // Bridge at most one short outage. Predicted samples never enter the
  // history. Silence and DTX stay silent after the bounded decay.
  conceal() {
    if (!this.starved) this.beginLoss();
    const i = this.starved++;
    const limit = Math.max(768, Math.min(1104, this.packet + 144));
    if (i >= limit) return 0;
    if (!this.lag) return i < 48 ? this.last * .9 : 0;
    let value = this.ring[(this.read - this.lag + i % this.lag) & mask];
    if (i < 24) value += (this.continuity - value) * (1 - i / 24);
    return value * (1 - i * i / (limit * limit));
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    if (this.direct && this.clock - this.lastArrival > 4800) this.reset();
    this.clock += out.length;
    if (this.native || !this.direct) {
      const original = inputs[0]?.[0];
      if (original) out.set(original);
      else out.fill(0);
      this.continuity = this.last = out[out.length - 1];
      return true;
    }
    const shift = this.correction(out.length);
    this.fresh = false;
    this.cooldown = Math.max(0, this.cooldown - out.length);
    this.read += shift;
    if (shift) this.continuous = 0;
    for (let i = 0; i < out.length; ++i) {
      let value;
      if (this.read < this.write) {
        if (this.starved) {
          this.continuous = this.starved = 0;
          this.start = this.read;
          this.continuity = this.last;
          this.fade = overlap;
        }
        value = this.ring[this.read & mask];
        if (shift && i < overlap)
          value += (this.ring[(this.read - shift) & mask] - value) * (1 - i / overlap);
        if (this.fade) value += (this.continuity - value) * (this.fade-- / overlap);
        ++this.read;
        this.continuous = Math.min(this.continuous + 1, 1024);
      } else value = this.conceal();
      out[i] = this.last = value;
    }
    return true;
  }
}
registerProcessor('cove-voice-playout', CoveVoicePlayout);
