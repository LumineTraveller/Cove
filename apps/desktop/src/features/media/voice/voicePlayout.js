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
    this.reportAt = 48000;
    this.underruns = this.missingSamples = this.silentSamples = this.discardedSamples = this.repairedSamples = 0;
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
    this.last = this.continuity = this.reserve = this.jitter = this.spare = 0;
    this.packet = this.lastArrival = this.ahead = this.behind = this.protect = 0;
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
    // Same pre-arrival low-water mark as the WASAPI mixer. Depletion
    // takes effect immediately, spare capacity grows by 7.5 ms/s.
    this.protect = Math.max(0, this.protect - frame.length);
    this.spare = Math.min(this.write - this.read, this.spare + frame.length * .0075);
    this.packet = frame.length;
    this.lastArrival = this.clock;
    this.direct = this.fresh = true;
    // The guard is measured in samples, not messages. A normal pair of
    // 20 ms packets must not trip a 10 ms stream's burst limit.
    if (this.write - this.read + frame.length > Math.max(1920, frame.length * 3)) {
      const keep = frame.length === 480 ? 960 : frame.length;
      this.discardedSamples += this.write - this.read - keep;
      this.start = this.read = this.write - keep;
      this.spare = 0;
      this.continuous = this.starved = this.ahead = this.behind = 0;
      this.continuity = this.last;
      this.fade = overlap;
    }
    for (let i = 0; i < frame.length; ++i)
      this.ring[this.write++ & mask] = Number.isFinite(frame[i]) ? frame[i] : 0;
  }

  // Bounded waveform similarity search. Keep the original pitch when
  // removing/adding time by overlapping at similar points in the speech.
  match(at, direction, low, high, preferred, limit = Infinity) {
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
    return score <= limit ? best : 0;
  }

  // The last partial quantum before a late packet still has real PCM.
  // Cover it with a similar period, never reaching outside the written data.
  bridge(count, available) {
    if (this.fresh || this.packet !== 480 || count < overlap || count > 480 ||
        this.starved || this.fade || available < 32 || available >= count ||
        this.continuous < 960 || this.clock - this.lastArrival > 1824) return 0;
    const need = count - available;
    const start = this.read - Math.max(0, overlap - available);
    return -this.match(start, -1, Math.max(48, need), Math.min(480, need + 192), need, .28);
  }

  correction(count) {
    const queued = this.write - this.read;
    if (!this.fresh || this.starved || this.fade || queued < overlap || count < overlap) return 0;
    const extra = queued - this.packet;
    const error = extra - Math.max(this.reserve, Math.min(624, 2 * this.jitter));
    const compress = error > 144;
    // Web Audio renders 128 samples at a time, often in groups for a 480
    // sample device period. Do not trim a recovered pair of 10 ms packets
    // just because the previous render left part of a quantum in the ring.
    const safe = Math.min(Math.floor(this.spare) - 24, extra - (this.protect ? 480 : 0));
    const removable = Math.max(safe, extra - 960);
    if (compress && removable < 144) { this.ahead = this.behind = 0; return 0; }
    const urgent = error > 864;
    // Do not reverse tempo for one early/late packet. A large burst
    // can still be drained promptly.
    this.ahead = compress ? Math.min(this.ahead + 1, 3) : 0;
    this.behind = error < -96 ? Math.min(this.behind + 1, 2) : 0;
    if ((this.ahead < 3 && this.behind < 2 && error < 1152) || (this.cooldown > 0 && !urgent)) return 0;
    const room = compress ? Math.min(removable, queued - count) : this.read - this.start;
    const high = Math.min(480, room, Math.floor(Math.abs(error)));
    if (high < 72) return 0;
    const sign = compress ? 1 : -1;
    const offset = this.match(this.read, sign, Math.max(48, Math.floor(high / 3)), high, Math.floor(high * .75));
    if (compress) this.spare = Math.max(0, this.spare - offset);
    this.cooldown = urgent ? 1440 : Math.max(4800, offset * 32);
    return sign * offset;
  }

  // Extend only a stable voiced period. Check a full 8 ms of original
  // PCM across the candidate boundary, never a previous concealment.
  voicedPeriod() {
    // With a steady input clock, keep the short end-of-speech cutoff.
    if (this.jitter < 48 || this.packet !== 480 || !this.lag ||
        this.continuous < 960 || this.continuous < this.lag + 384) return false;
    let power = 0, error = 0, lo = 0, hi = 0;
    for (let i = 1; i <= 384; i += 3) {
      const a = this.ring[(this.read - i) & mask];
      const b = this.ring[(this.read - i - this.lag) & mask];
      power += a * a + b * b;
      error += (a - b) * (a - b);
      lo = Math.min(lo, a);
      hi = Math.max(hi, a);
    }
    return lo < -.005 && hi > .005 && error < power * .035;
  }

  beginLoss() {
    ++this.underruns;
    this.protect = Math.min(5 * 48000, this.protect + 120000);
    this.ahead = this.behind = 0;
    this.spare = 0;
    this.reserve = Math.min(672, Math.max(this.reserve + 120, Math.min(432, this.packet * .65)));
    this.continuity = this.last;
    this.voiced = false;
    this.lag = 0;
    const high = Math.min(600, this.continuous - overlap);
    if (high < 96) return;
    let energy = 0;
    for (let i = 1; i <= overlap; ++i) {
      const x = this.ring[(this.read - i) & mask];
      energy += x * x;
    }
    if (energy > 1e-6) this.lag = this.match(this.read - overlap, -1, 96, high, 216);
    this.voiced = this.voicedPeriod();
  }

  // Bridge at most one short outage. Predicted samples never enter the
  // history. Silence and DTX stay silent after the bounded decay.
  conceal() {
    if (!this.starved) this.beginLoss();
    ++this.missingSamples;
    const i = this.starved++;
    const limit = Math.max(this.continuous >= 960 ? 960 : 768, Math.min(1104, this.packet + 144));
    if (i >= (this.voiced ? 1440 : limit) || (!this.lag && i >= 48)) {
      ++this.silentSamples;
      return 0;
    }
    if (!this.lag) return this.last * .9;
    let value = this.ring[(this.read - this.lag + i % this.lag) & mask];
    if (i < 24) value += (this.continuity - value) * (1 - i / 24);
    // Match the original envelope through 10 ms, then roll off to zero
    // over two more periods. Count the entire gap as missing PCM.
    if (this.voiced && i >= 480) {
      const t = (1440 - i) / 960;
      return value * .75 * t * t;
    }
    return value * (1 - i * i / (limit * limit));
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    if (this.direct && this.clock - this.lastArrival > 4800) this.reset();
    this.clock += out.length;
    if (this.clock >= this.reportAt) {
      this.reportAt += 48000;
      this.port.postMessage?.({ voicePlayback: { underruns: this.underruns, missingSamples: this.missingSamples,
        silentSamples: this.silentSamples, discardedSamples: this.discardedSamples, repairedSamples: this.repairedSamples } });
      this.underruns = this.missingSamples = this.silentSamples = this.discardedSamples = this.repairedSamples = 0;
    }
    if (this.native || !this.direct) {
      const original = inputs[0]?.[0];
      if (original) out.set(original);
      else out.fill(0);
      this.continuity = this.last = out[out.length - 1];
      return true;
    }
    const available = this.write - this.read;
    const fill = this.bridge(out.length, available);
    const shift = fill || this.correction(out.length);
    const join = fill ? Math.min(overlap, available) : overlap;
    if (fill) {
      this.repairedSamples -= fill;
      this.cooldown = Math.max(this.cooldown, 2400);
    }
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
        if (shift && i < join)
          value += (this.ring[(this.read - shift) & mask] - value) * (1 - i / join);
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
