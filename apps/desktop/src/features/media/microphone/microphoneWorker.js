// Keep processing on the capture clock, including devices that deliver
// partial or paired 10 ms blocks. Never pad a partial block with silence.
let target = 1;
let level = 1;
let ramp = 0;

self.onmessage = ({ data }) => {
  target = data.volume;
  if (!data.input) {
    ramp = 960;
    return;
  }
  level = target;
  void processMicrophone(data).catch(() => self.postMessage('failed'));
};

async function processMicrophone({ input, output, wasmBinary, headroom }) {
  const reader = input.getReader();
  const writer = output.getWriter();
  const model = wasmBinary && createRNNWasmModuleSync({ wasmBinary });
  const state = model?._rnnoise_create(0);
  const ptr = model?._malloc(480 * 4);
  const buffer = new Float32Array(480);
  let ready = false;
  let limiter = 1;
  const second = new Float32Array(480);
  let used = 0, first = 0;
  function denoise() {
    if (model) {
      const pcm = model.HEAPF32;
      const offset = ptr >>> 2;
      for (let i = 0; i < 480; i++) pcm[offset + i] = buffer[i] * 32768;
      model._rnnoise_process_frame(state, ptr, ptr);
      for (let i = 0; i < 480; i++) buffer[i] = pcm[offset + i] / 32768;
    }
    // Limit only peaks exceeding full scale, with instant attack and a
    // 100 ms release. No look-ahead buffer is needed for normal speech.
    for (let i = 0; i < 480; i++) {
      if (ramp > 0) level += (target - level) / ramp--;
      const sample = buffer[i] * level;
      const peak = Math.abs(sample);
      limiter += (1 - limiter) / 4800;
      if (peak * limiter > 1) limiter = 1 / peak;
      buffer[i] = sample * limiter * headroom;
    }
  }
  try {
    if (model && (!state || !ptr)) throw new Error('RNNoise initialization failed');
    while (true) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      try {
        if (frame.sampleRate !== 48000 || ![1, 2].includes(frame.numberOfChannels) ||
            !frame.numberOfFrames || frame.numberOfFrames > 1920 || !Number.isFinite(frame.timestamp)) {
          throw new Error('Unsupported capture quantum');
        }
        // Do not join opposite sides of a pause or a dropped capture block.
        if (used && Math.abs(frame.timestamp - first - used * 1000 / 48) > 1000) used = 0;
        let pos = 0;
        while (pos < frame.numberOfFrames) {
          if (!used) first = Math.round(frame.timestamp + pos * 1000 / 48);
          const count = Math.min(frame.numberOfFrames - pos, 480 - used);
          const options = { planeIndex: 0, format: 'f32-planar', frameOffset: pos, frameCount: count };
          frame.copyTo(buffer.subarray(used, used + count), options);
          if (frame.numberOfChannels === 2) {
            frame.copyTo(second, { ...options, planeIndex: 1 });
            for (let i = 0; i < count; ++i) buffer[used + i] = (buffer[used + i] + second[i]) * .5;
          }
          pos += count;
          used += count;
          if (used < 480) break;
          denoise();
          const next = new AudioData({
            format: 'f32-planar', sampleRate: 48000, numberOfFrames: 480, numberOfChannels: 1,
            timestamp: first, data: buffer,
          });
          used = 0;
          try { await writer.write(next); }
          finally { next.close(); }
          if (!ready) {
            ready = true;
            self.postMessage('ready');
          }
        }
      } finally {
        frame.close();
      }
    }
  } finally {
    if (state) model._rnnoise_destroy(state);
    if (ptr) model._free(ptr);
    await reader.cancel().catch(() => {});
    await writer.close().catch(() => {});
  }
  self.postMessage('failed');
}
