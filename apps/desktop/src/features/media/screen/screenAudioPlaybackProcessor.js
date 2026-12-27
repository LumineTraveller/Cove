// Eight-tap fractional-delay interpolation, shared across all channels and
// packets. No per-quantum allocations and no filtering at equal clock rates.
const FRACTIONAL_DELAY = new Float32Array(128 * 8);
for (let i = 0; i < 128; i++) {
  const f = i / 127;
  for (let k = -3; k <= 4; k++) {
    let weight = 1;
    for (let m = -3; m <= 4; m++) if (m !== k) weight *= (f - m) / (k - m);
    FRACTIONAL_DELAY[i * 8 + k + 3] = weight;
  }
}

function interpolate(pcm, index, phase) {
  let value = 0;
  for (let k = 0; k < 8; k++) value += FRACTIONAL_DELAY[phase + k] * pcm[index + k - 3];
  return value;
}

// Native WebRTC is the default input, including during startup and recovery.
// The accelerated decoder sends stereo Opus output at exactly 48 kHz.
class ScreenAudioPlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.available = 0;
    this.cursor = 0;
    this.ready = false;
    this.selected = false;
    this.clockProbe = null;
    // Device frame counters only. No extra PCM, timer or look-ahead.
    this.outputHistory = new Float64Array(160);
    this.historyCount = 0;
    this.lastOverflow = -Infinity;
    this.resumeFade = false;
    this.failed = false;
    this.mix = 0;
    this.dryFrames = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.minDepth = Infinity;
    this.depth = this.measured = this.phase = this.rate = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'select') { this.selected = !this.clockProbe; return; }
      if (data === 'stop') { this.stop(false); return; }
      if (Number.isFinite(data?.webClock)) {
        this.webClock = data.webClock;
        if (!data.webClock) { this.cover = null; this.packetOrigin = undefined; }
        else if (!this.cover) {
          this.cover = new Float32Array(960);
          this.coverIndex = 0;
          this.coverValid = false;
        }
        return;
      }
      this.input = data.input;
      this.input.onmessage = event => this.receive(event.data);
    };
  }

  stop(report) {
    if (this.failed) return;
    this.failed = true;
    this.queue.length = 0;
    this.marker = null;
    this.available = this.dryFrames = this.cursor = 0;
    this.input?.close();
    if (report) this.port.postMessage('native');
  }

  receive(pcm) {
    if (this.failed) return;
    if (pcm.stereo) {
      if (Number.isFinite(pcm.receivedAt)) {
        this.marker = pcm.stereo;
        this.receivedAt = pcm.receivedAt;
        this.packetIndex = pcm.packet;
      }
      if (Number.isSafeInteger(pcm.packet)) pcm.stereo.packet = pcm.packet;
      pcm = pcm.stereo;
    }
    const frames = pcm.length / 2;
    if (frames !== 480 && frames !== 960) { this.stop(true); return; }
    this.packet = frames;
    this.queue.push(pcm);
    this.available += frames;
    // A burst of late packets can fill a healthy device queue as quickly
    // as a slow device. Check its actual rate across 1.6 s of 10 ms Opus
    // before and after the burst. A format change invalidates the evidence.
    let steady = false;
    if (frames === 480) {
      const index = this.historyCount++ % this.outputHistory.length;
      steady = this.historyCount > this.outputHistory.length &&
        Math.abs(currentFrame - this.outputHistory[index] - 76_800) <= 960;
      this.outputHistory[index] = currentFrame;
    } else this.historyCount = 0;
    if (this.clockProbe) {
      const probe = this.clockProbe;
      probe.input += frames;
      const error = Math.abs(currentFrame - probe.start - probe.input);
      // A verified device can rejoin after 240 ms of fresh, rate-matched
      // PCM. Keep the full 320 ms test on startup, repeated overflows,
      // changes of format, or any mismatch. Never shorten a failed test.
      if (probe.steady && steady && probe.input === 11_520 && error <= 720) {
        this.clockProbe = null;
      } else if (probe.input >= 15_360) {
        if (error <= 960) this.clockProbe = null;
        else { probe.input = 0; probe.start = currentFrame; probe.steady = false; }
      }
    }
    // Audio already covered by the native input is due for removal on the
    // next callback. A delayed batch is not a growing playback queue.
    if (this.ready && this.available - this.dryFrames > 2400) {
      // An occluded or changing output device can stop pulling at the
      // source rate even with perfect RTP. Keep decoding, but play native
      // until both clocks agree. Never replay the accumulated audio.
      this.ready = this.selected = false;
      this.clockProbe = { input: 0, start: currentFrame,
        steady: steady && currentFrame - this.lastOverflow >= 96_000 };
      this.lastOverflow = currentFrame;
      this.resumeFade = this.mix > 0;
      this.mix = this.dryFrames = this.cursor = 0;
      this.depth = this.measured = this.phase = this.rate = 0;
      this.minDepth = Infinity;
      this.queue.length = 0;
      this.available = 0;
      this.marker = null;
      this.packetOrigin = undefined;
      this.input?.postMessage?.(null);
      this.port.postMessage('recovering');
    } else if (!this.ready) {
      // Keep only a fresh pair of 10 ms packets while starting or probing.
      while (this.available > 960) this.available -= this.queue.shift().length / 2;
    }
  }

  // The capture and playback devices have independent oscillators. Correct
  // sustained drift only, never the normal sawtooth of a 10/20 ms packet.
  correction(length) {
    this.minDepth = Math.min(this.minDepth, this.available - length);
    this.depth += (this.available - length) * length;
    this.measured += length;
    if (this.measured >= 48000) {
      const meanMs = (this.depth / this.measured - this.packet / 2) / 48;
      const minMs = this.minDepth / 48;
      // Keep room on either side for a device callback. Positive means
      // consume slightly faster. The rate is limited to 1.5 ms per second.
      const high = minMs > 12 && meanMs > 14;
      const low = (minMs < 5.5 && meanMs < 11) ||
        (this.rate < 0 && minMs < 11 && meanMs < 12.5);
      this.rate = high || low ? Math.max(-.0015, Math.min(.0015, (meanMs - 13) / 3000)) : 0;
      this.measured = this.depth = 0;
      this.minDepth = Infinity;
      if (!this.rate) this.phase = 0;
    }
    this.phase += this.rate * length;
    // Apply a one-sample offset across a complete quantum, with all filter
    // taps inside one packet. Look ahead without reading the next packet.
    if (Math.abs(this.phase) < 1 || length < 2 || this.cursor < 4 ||
        this.queue[0].length / 2 - this.cursor < length + 4) return 0;
    const slip = Math.sign(this.phase);
    this.phase -= slip;
    return slip;
  }

  process(inputs, outputs) {
    const [left, right = left] = inputs[0];
    const [outL, outR] = outputs[0];
    if (!this.failed && !this.ready && !this.clockProbe && this.available >= 960) {
      this.ready = true;
      this.port.postMessage('ready');
    }
    // A busy audio device can render four 128-sample quanta in one callback.
    // Bridge a scheduling slip with the warm, continuously decoded WebRTC
    // input. Actual loss is detected by the RTP clock in the receiver worker.
    // A short network or worker stall can deliver several intact packets at
    // once. Stay on the connected input until the burst has caught up with
    // the output clock. Never add a waiting period to continuous playout.
    const catchingUp = this.dryFrames >= 1152 && this.available < this.dryFrames + 480;
    const dry = !this.failed && this.ready && (this.available < outL.length || catchingUp);
    const fadeOut = this.resumeFade || (dry && this.mix > 0);
    this.resumeFade = false;
    const lastL = this.lastL;
    const lastR = this.lastR;
    if (dry) {
      this.packetOrigin = undefined;
      this.mix = 0;
      this.dryFrames += outL.length;
      // This is the maximum time on the native input before retiring the
      // decoder, not a playout delay. Match the 120 ms Opus decode limit.
      if (this.dryFrames >= 5760) this.stop(true);
    } else if (!this.failed && this.dryFrames) {
      // Rejoin live audio, without accumulating a delay on each late wakeup.
      // Only discard elapsed samples when the delayed burst has arrived.
      // The native input has already supplied these samples. After 1.6 s
      // of short Opus packets retain five 128-sample render quanta, enough
      // for a four-quantum device wake and the next callback. Never advance
      // by more than the elapsed native time. Cold and 20 ms streams keep
      // their full reserve, as does the initial playout of every stream.
      const reserve = this.packet === 480 && this.historyCount > this.outputHistory.length ? 640 : 960;
      let elapsed = Math.min(this.dryFrames, Math.max(0, this.available - reserve));
      while (elapsed > 0) {
        const size = this.queue[0].length / 2;
        const skip = Math.min(size - this.cursor, elapsed);
        elapsed -= skip;
        this.available -= skip;
        this.cursor += skip;
        if (this.cursor === size) { this.queue.shift(); this.cursor = 0; }
      }
      this.dryFrames = 0;
    }
    const fast = this.ready && !this.failed && !dry;
    const slip = fast ? this.correction(outL.length) : 0;
    for (let i = 0; i < outL.length; i++) {
      const a = left?.[i] ?? 0;
      const b = right?.[i] ?? 0;
      if (!fast) {
        const fade = fadeOut ? Math.max(0, 1 - (i + 1) / 64) : 0;
        outL[i] = a + fade * (lastL - a);
        outR[i] = b + fade * (lastR - b);
        continue;
      }
      // Run the decoded clock even while waiting for video. Never replay the
      // audio which was already heard through the native path.
      const head = this.queue[0];
      const length = head.length / 2;
      if (this.cursor === 0 && this.selected)
        this.packetOrigin = length === 480 && Number.isSafeInteger(head.packet) ? currentFrame + i - head.packet * 480 : undefined;
      if (this.marker === head) {
        // Report the actual sample position, independent of UI message delay.
        if (this.selected && this.cursor === 0) {
          this.port.postMessage({ type: 'played', samples: length, receivedAt: this.receivedAt,
            sampleTime: (currentFrame + i) / sampleRate, packet: this.packetIndex });
          this.input?.postMessage?.(this.receivedAt);
        }
        this.marker = null;
      }
      if (this.selected) this.mix = Math.min(1, this.mix + 1 / 128);
      let l = head[this.cursor];
      let r = head[this.cursor + length];
      if (slip) {
        const index = slip > 0 ? this.cursor : this.cursor - 1;
        const f = Math.round(i * 127 / (outL.length - 1));
        const phase = 8 * (slip > 0 ? f : 127 - f);
        l = interpolate(head, index, phase);
        r = interpolate(head, index + length, phase);
      }
      outL[i] = a + this.mix * (l - a);
      outR[i] = b + this.mix * (r - b);
      if (++this.cursor === length) { this.queue.shift(); this.cursor = 0; }
      this.available--;
    }
    this.cursor += slip;
    this.available -= slip;
    // Keep a short copy of the already rendered browser output while
    // the optional endpoint is audible. No look-ahead or extra playout
    // queue. The browser can bridge a late packet at the same deadline.
    if (this.cover && !this.failed) {
      // Keep an exact position on the decoded 48 kHz timeline. Concealment
      // or a new device generation invalidates it until the next real stamp.
      const continuous = fast && this.selected && this.mix === 1 && this.packetOrigin !== undefined;
      if (!continuous) this.coverValid = false;
      for (let i = 0; i < outL.length; ++i) {
        if (!this.coverIndex) this.coverValid = continuous;
        this.cover[this.coverIndex] = outL[i];
        this.cover[480 + this.coverIndex] = outR[i];
        if (++this.coverIndex === 480) {
          const through = this.coverValid
            ? currentFrame + i + 1 - this.packetOrigin + (i === outL.length - 1 ? slip : 0) : 0;
          try { this.input.postMessage({ cover: this.cover, through, at: this.webClock + (currentFrame + i - 479) / 48 }); }
          catch { this.cover = null; break; }
          this.coverIndex = 0;
        }
      }
    }
    if (this.packetOrigin !== undefined) this.packetOrigin -= slip;
    this.lastL = outL[outL.length - 1];
    this.lastR = outR[outR.length - 1];
    return !this.failed;
  }
}
registerProcessor('cove-screen-audio-playback', ScreenAudioPlayback);
