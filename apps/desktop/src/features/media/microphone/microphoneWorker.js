// A 48 kHz capture callback already contains one whole RNNoise frame.
// Keep it on the capture clock instead of buffering it for render quanta.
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
  try {
    if (model && (!state || !ptr)) throw new Error('RNNoise initialization failed');
    while (true) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      let next;
      try {
        if (frame.sampleRate !== 48000 || frame.numberOfChannels !== 1 || frame.numberOfFrames !== 480) {
          throw new Error('Unsupported capture quantum');
        }
        frame.copyTo(buffer, { planeIndex: 0, format: 'f32-planar' });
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
        next = new AudioData({
          format: 'f32-planar', sampleRate: 48000, numberOfFrames: 480, numberOfChannels: 1,
          timestamp: frame.timestamp, data: buffer,
        });
      } finally {
        frame.close();
      }
      try { await writer.write(next); }
      finally { next.close(); }
      if (!ready) {
        ready = true;
        self.postMessage('ready');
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
