// Only read the final track attached to RTCRtpSender. Never tap a raw mic or
// manufacture RTP: a matching, non-silent WebRTC packet is required to send.
const config = {
  codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 48000,
  opus: { format: 'opus', application: 'lowdelay', frameDuration: 10000, complexity: 5 },
};
let session;
let previousRtp;
let wake;
function reset(s) {
  if (!s || s !== session) return;
  session = undefined;
  previousRtp = undefined;
  wake?.();
  void s.reader.cancel().catch(() => {});
  if (s.encoder && s.encoder.state !== 'closed') s.encoder.close();
}

async function encode(s) {
  const check = await AudioEncoder.isConfigSupported(config);
  if (session !== s || !check.supported || check.config?.opus?.application !== 'lowdelay') return;
  const encoder = s.encoder = new AudioEncoder({
    output(chunk) {
      if (session !== s) return;
      // AudioEncoder output timestamps can use a different clock origin.
      // Each successful 480-sample write produces exactly one 10 ms packet.
      const time = s.times.shift();
      if (time === undefined || chunk.duration !== 10000) return reset(s);
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      if (s.packets.length >= 3) s.packets.shift();
      s.packets.push({ time, data: bytes.buffer });
      wake?.();
    },
    error() { reset(s); },
  });
  encoder.configure(config);
  while (session === s) {
    const { value: frame, done } = await s.reader.read();
    if (done) return;
    try {
      if (session !== s || frame.sampleRate !== 48000 || frame.numberOfChannels !== 1 ||
          frame.numberOfFrames !== 480 || s.times.length >= 4) return;
      s.times.push(frame.timestamp / 1000);
      encoder.encode(frame);
    } finally { frame.close(); }
  }
}

self.onmessage = ({ data }) => {
  reset(session);
  if (!data?.input) return;
  const s = session = { reader: data.input.getReader(), times: [], packets: [], misses: 0 };
  void encode(s).catch(() => {}).finally(() => reset(s));
};

async function replace(frame, s) {
  const step = (frame.timestamp - previousRtp) | 0;
  previousRtp = frame.timestamp;
  if (!s?.encoder || step !== 480) return;
  const meta = frame.getMetadata();
  if (meta.mimeType !== 'audio/opus' || !Number.isFinite(meta.captureTime) ||
      !Number.isFinite(meta.audioLevel) || meta.audioLevel <= 0) return;
  const find = () => s.packets.find(packet => Math.abs(packet.time - meta.captureTime) < 2);
  let packet = find();
  if (!packet) {
    // The two encoders run concurrently. Wait only for a callback already
    // in flight; never buffer the next microphone period for a late result.
    if (s.times.some(time => Math.abs(time - meta.captureTime) < 2)) {
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); wake = undefined; resolve(); };
        const timer = setTimeout(done, 1);
        wake = done;
      });
      packet = find();
    }
    if (!packet) {
      if (++s.misses >= 3) reset(s);
      return;
    }
  }
  if (session !== s) return;
  s.misses = 0;
  s.packets.splice(0, s.packets.indexOf(packet) + 1);
  frame.data = packet.data;
}

self.onrtctransform = ({ transformer }) => {
  transformer.readable.pipeThrough(new TransformStream({
    async transform(frame, controller) {
      const current = session;
      try { await replace(frame, current); }
      catch { reset(current); }
      finally { controller.enqueue(frame); }
    },
  })).pipeTo(transformer.writable).catch(() => self.postMessage('forward-error'));
};
