// The input is the regular WebRTC track. Swap its samples, never mix a
// second audible stream into the room. Gain, mute and sink selection follow us.
class CoveVoicePlayout extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(4096);
    this.read = 0;
    this.write = 0;
    this.direct = false;
    this.native = false;
    this.last = 0;
    this.starved = 0;
    this.fade = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'native') this.native = true;
      else if (data.port) {
        this.feed = data.port;
        this.feed.onmessage = ({ data: frame }) => this.receive(frame);
      }
    };
  }

  receive(frame) {
    if (frame === 'native') this.native = true;
    if (this.native) return;
    if (frame === 'reset') {
      this.read = this.write;
      this.fade = 48;
      return;
    }
    if (!(frame instanceof Float32Array) || !frame.length || frame.length > 960) return;
    // Bound a burst after scheduling delays. A queue of stale speech is
    // worse than skipping the oldest block and fading into the live one.
    if (this.write - this.read > 720) {
      this.read = this.write;
      this.fade = 48;
    }
    if (!this.direct || this.starved) this.fade = 48;
    this.direct = true;
    this.starved = 0;
    for (let i = 0; i < frame.length; ++i) this.ring[this.write++ & 4095] = frame[i];
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    if (this.native || !this.direct) {
      const original = inputs[0]?.[0];
      if (original) out.set(original);
      else out.fill(0);
      this.last = out[out.length - 1];
      return true;
    }
    for (let i = 0; i < out.length; ++i) {
      if (this.read < this.write) {
        let sample = this.ring[this.read++ & 4095];
        if (this.fade) sample += (this.last - sample) * (this.fade-- / 48);
        this.last = sample;
      } else {
        this.last = ++this.starved > 48 ? 0 : this.last * 0.9;
      }
      out[i] = this.last;
    }
    // DTX, network interruption, or a stopped decode callback. Leave the
    // browser path available even if the main thread is busy in a game.
    if (this.starved > 4800) this.direct = false;
    return true;
  }
}
registerProcessor('cove-voice-playout', CoveVoicePlayout);
