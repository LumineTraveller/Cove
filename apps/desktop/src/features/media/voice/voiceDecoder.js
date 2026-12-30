// One incoming microphone only. Keep the browser's Opus/NetEQ path live:
// the real packet is always forwarded, even when the short path fails.
let output;
let decoder;
let device;
let consecutive = 0;
let offered = false;
let lastPacket = -Infinity;
let previous;
let elapsed = 0;
let packetSamples = 480;
let failed = false;
let windowStart = 0, lastDelivery;
let packets = 0, under2ms = 0, late = 0, outOfOrder = 0, maxGapMs = 0, maxDecodeQueue = 0;

// Count in the decoder worker, before renderer scheduling or device buffering.
// Compare against each stream's media clock so a 20 ms packet isn't late.
function measureDelivery(delta) {
  const now = performance.now();
  if (!packets) windowStart = now;
  ++packets;
  if (lastDelivery !== undefined) {
    const gap = now - lastDelivery;
    if (delta <= 0) ++outOfOrder;
    if (gap < 2) ++under2ms;
    maxGapMs = Math.max(maxGapMs, gap);
    if (gap < 250 && gap > packetSamples / 48 + 6) ++late;
  }
  lastDelivery = now;
  maxDecodeQueue = Math.max(maxDecodeQueue, decoder.decodeQueueSize);
  if (now - windowStart >= 1000) {
    self.postMessage({ voicePackets: { packets, under2ms, late, outOfOrder,
      maxGapMs: Math.round(maxGapMs * 10) / 10, maxDecodeQueue } });
    packets = under2ms = late = outOfOrder = maxGapMs = maxDecodeQueue = 0;
  }
}

function stopDecoding() {
  if (failed) return;
  failed = true;
  if (decoder && decoder.state !== 'closed') decoder.close();
  device?.close();
  output?.postMessage('native');
  output?.close();
  self.postMessage('native');
}

function play(frame) {
  try {
    if (failed) return;
    if (frame.sampleRate !== 48000 || frame.numberOfFrames > 960 || !frame.numberOfFrames) {
      stopDecoding();
      return;
    }
    const pcm = new Float32Array(frame.numberOfFrames);
    frame.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
    const now = performance.now();
    packetSamples = pcm.length;
    if (pcm.length === 480 || pcm.length === 960) {
      // A real silence or reconnect can outlive the bounded device retries.
      // Requalify on fresh PCM, never start an idle process during the gap.
      if (now - lastPacket > 2000) {
        consecutive = 0;
        if (offered && !device) {
          self.postMessage('device-stop');
          offered = false;
        }
      }
      lastPacket = now;
      if (!offered && ++consecutive >= 6) {
        offered = true;
        self.postMessage('device-ready');
      }
      // Clone for the optional mixer before transferring the worklet buffer.
      device?.postMessage({ pcm, at: performance.timeOrigin + performance.now() });
    } else {
      consecutive = 0;
      // Invalidate retries even if the previous port is already detached.
      if (offered) self.postMessage('device-stop');
      offered = false;
      device?.close();
      device = undefined;
    }
    output.postMessage(pcm, [pcm.buffer]);
  } catch {
    stopDecoding();
  } finally {
    frame.close();
  }
}

function decode(frame) {
  if (!output || failed || !frame.data.byteLength) return;
  // Signed subtraction also handles the 32-bit RTP clock wrapping.
  const delta = previous === undefined ? 0 : (frame.timestamp - previous) | 0;
  measureDelivery(delta);
  if (previous !== undefined && delta <= 0 && delta > -48000) return;
  // Bound the backlog by audio duration. Four queued 10 ms packets can
  // be a short delivery burst, not a reason to throw away the decoder.
  const discontinuity = delta < 0 || delta > 48000;
  if (discontinuity || decoder.decodeQueueSize * packetSamples >= 3840) {
    decoder.reset();
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
    elapsed = 0;
    // A decoder backlog does not invalidate a working audio endpoint.
    // Reopening it here would splice the delayed browser path into speech.
    // The native mixer drains and clears its PCM history after 100 ms.
    // A forward timestamp gap with an actual input drought only needs a
    // new Opus epoch. Keep the selected device through reconnect grace.
    // A backward timestamp or a stream change without the matching pause
    // must still revoke the old slot.
    const idle = performance.now() - lastPacket;
    const resuming = device && offered && delta > 48000 && delta <= 5 * 48000 &&
      idle >= 100 && idle < 5000;
    if (discontinuity && !resuming) {
      consecutive = 0;
      if (offered) self.postMessage('device-stop');
      offered = false;
      device?.close();
      device = undefined;
    }
    output.postMessage('reset');
  } else {
    elapsed += delta;
  }
  previous = frame.timestamp;
  decoder.decode(new EncodedAudioChunk({
    type: 'key',
    timestamp: Math.round(elapsed * 1000 / 48),
    data: frame.data,
  }));
}

self.onmessage = ({ data }) => {
  if (data === 'native') return stopDecoding();
  if (data === 'device-stop') { device?.close(); device = undefined; return; }
  if (data.device && !failed) {
    device?.close();
    device = data.device;
    const port = device;
    port.onmessage = ({ data: report }) => {
      if (port === device && report?.wasapi) self.postMessage(report);
    };
    return;
  }
  if (failed || !data.port) return;
  output = data.port;
  try {
    decoder = new AudioDecoder({ output: play, error: stopDecoding });
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
  } catch {
    stopDecoding();
  }
};

self.onrtctransform = ({ transformer }) => {
  const { readable, writable } = transformer;
  readable.pipeThrough(new TransformStream({
    transform(frame, controller) {
      try { decode(frame); }
      catch { stopDecoding(); }
      finally { controller.enqueue(frame); }
    },
  })).pipeTo(writable).catch(() => self.postMessage('forward-error'));
};
