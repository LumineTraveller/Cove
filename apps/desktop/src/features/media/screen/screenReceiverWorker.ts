import { isScreenAudioPreroll, ScreenOpusContinuity, ScreenRtpFlow, ScreenRtpReorder, ScreenRtpTiming, ScreenVideoRefresh } from './screenRtpTiming';
import { ScreenTransit } from './screenFrameCadence';

type Frame = RTCEncodedAudioFrame | RTCEncodedVideoFrame;
type AudioPayload = Pick<RTCEncodedAudioFrame, 'data' | 'timestamp'> & {
  getMetadata?: RTCEncodedAudioFrame['getMetadata'];
  sequenceNumber?: number;
};
function audioMetadata(frame: AudioPayload): { sequenceNumber?: number; receiveTime?: number } {
  return frame.getMetadata?.() ?? frame;
}
type Payload = AudioPayload |
  Pick<RTCEncodedVideoFrame, 'data' | 'timestamp' | 'type'>;

function copyPayload(frame: Payload): Payload {
  // Forwarding detaches the original buffer. Only a reordered packet needs
  // a private copy, and no native frame object escapes the transform.
  const data = frame.data.slice(0);
  return 'type' in frame
    ? { type: frame.type, timestamp: frame.timestamp, data }
    : { timestamp: frame.timestamp, data, sequenceNumber: audioMetadata(frame).sequenceNumber };
}
type Start = { id: number; output?: WritableStream<VideoFrame>; audio?: MessagePort; measure?: boolean; paced?: MessagePort };
type Pipe = {
  readable: ReadableStream<Frame>;
  writable: WritableStream<Frame>;
  options?: { forwardOnly?: boolean; kind: string };
  sendKeyFrameRequest?(): Promise<void>;
};
const scope = globalThis as unknown as {
  onrtctransform: (event: { transformer: Pipe }) => void;
  onmessage: (event: MessageEvent<Start | 'stop'>) => void;
  postMessage(message: 'ready' | 'error' | 'flow' | { id: number; type: 'video' | 'unavailable' }): void;
};

const videoConfig: VideoDecoderConfig = {
  codec: 'av01.0.08M.08', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
};
const audioConfig: AudioDecoderConfig = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 2 };

let observe: ((frame: Frame) => void) | undefined;
let cancel: (() => void) | undefined;
let receiver: Pipe | undefined;
const transit = new ScreenTransit();

// The native jitter buffer and decoder stay warm. In particular, never wait
// for a decoder, a renderer or an AudioWorklet in the RTP forwarding path.
scope.onrtctransform = ({ transformer }) => {
  if (transformer.options?.forwardOnly) {
    void transformer.readable.pipeTo(transformer.writable).catch(() => {});
    if (transformer.options.kind === 'video') void transformer.sendKeyFrameRequest?.().catch(() => {});
    return;
  }
  receiver = transformer;
  const flow = new ScreenRtpFlow();
  const audio = transformer.options?.kind === 'audio';
  const refresh = !audio && transformer.sendKeyFrameRequest ? new ScreenVideoRefresh() : undefined;
  const pass = new TransformStream<Frame, Frame>({
    transform(frame, controller) {
      try {
        const now = performance.now();
        if (flow.observe(now, audio ? frame.timestamp : undefined)) scope.postMessage('flow');
        if (!audio) transit.sample(frame.timestamp, now);
        if (refresh && 'type' in frame && refresh.observe(frame.timestamp, now, frame.type === 'key')) {
          try { void transformer.sendKeyFrameRequest?.().catch(() => {}); }
          catch { /* Forwarding remains independent of optional feedback. */ }
        }
        observe?.(frame);
      }
      catch { cancel?.(); }
      finally { controller.enqueue(frame); }
    },
  });
  void transformer.readable.pipeThrough(pass).pipeTo(transformer.writable).catch(() => {
    scope.postMessage('error');
  });
};

scope.onmessage = ({ data }) => {
  cancel?.();
  if (data === 'stop') return;
  const { id, audio, output, paced, measure } = data;
  let stamp: { sampleTimeUs: number; receivedAt: number } | undefined;
  let lastStamp = -Infinity;
  const arrivals = paced ? new Map<number, number>() : undefined;
  const newClock = () => new ScreenRtpTiming(audio ? 48 : 90);
  let timing = newClock();
  let decoder: VideoDecoder | AudioDecoder | undefined;
  let writer: WritableStreamDefaultWriter<VideoFrame> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let writes = 0;
  let presented = 0;
  let lastOutput = performance.now();
  let startingAudio = !!audio;
  let firstOutput = 0;
  let announced = false;
  let firstFrame = 0;
  let requested = false;
  const continuity = new ScreenOpusContinuity();
  const order = new ScreenRtpReorder<Payload>(!!audio, copyPayload, frame => {
    try { decode(frame); } catch { stop(); }
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    observe = cancel = undefined;
    order.close();
    clearInterval(timer);
    if (decoder && decoder.state !== 'closed') decoder.close();
    audio?.close();
    paced?.close();
    arrivals?.clear();
    void writer?.abort().catch(() => {});
    scope.postMessage({ id, type: 'unavailable' });
  }

  async function draw(frame: VideoFrame) {
    try {
      if (stopped || (!writer && !paced)) return;
      const receivedAt = arrivals?.get(frame.timestamp);
      arrivals?.delete(frame.timestamp);
      // Decode every reference. Do not fill the compositor queue with stale
      // pictures when packets released by a single tick arrive together.
      if (writes >= 3 || (announced && (decoder?.decodeQueueSize ?? 0) > 3)) return;
      if (paced) {
        // Transfer ownership directly to the presentation worker. Credits
        // bound in-flight frames even if that worker stops responding.
        writes++;
        paced.postMessage({ frame, receivedAt }, [frame]);
      } else if (writer) {
        const current = new VideoFrame(frame, { timestamp: Math.round(performance.now() * 1_000) });
        writes++;
        try { await writer.write(current); }
        finally { current.close(); writes--; }
      }
      if (stopped) return;
      lastOutput = performance.now();
      firstOutput ||= lastOutput;
      presented++;
      if (!announced && presented >= 5 && lastOutput - firstOutput >= 100) {
        announced = true;
        scope.postMessage({ id, type: 'video' });
      }
    } catch { stop(); }
    finally { frame.close(); }
  }

  function play(samples: AudioData) {
    try {
      if (!audio || stopped) return;
      lastOutput = performance.now();
      const frames = samples.numberOfFrames;
      const stereo = new Float32Array(frames * 2);
      samples.copyTo(stereo, { planeIndex: 0, format: 'f32-planar' });
      samples.copyTo(stereo.subarray(frames), {
        planeIndex: Math.min(1, samples.numberOfChannels - 1), format: 'f32-planar',
      });
      // Decoder rounding can differ by one microsecond. Mark occasional real
      // packets only, never a concealed slot, and transfer each buffer once.
      if (stamp && Math.abs(stamp.sampleTimeUs - samples.timestamp) <= 1) {
        audio.postMessage({ stereo, receivedAt: stamp.receivedAt }, [stereo.buffer]);
        stamp = undefined;
      } else audio.postMessage(stereo, [stereo.buffer]);
    } catch { stop(); }
    finally { samples.close(); }
  }

  cancel = stop;
  try {
    writer = output?.getWriter();
    if (paced) {
      paced.onmessage = () => { if (writes > 0) writes--; };
      paced.onmessageerror = stop;
    }
    if (audio) {
      decoder = new AudioDecoder({ output: play, error: stop });
      decoder.configure(audioConfig);
    }
    timer = setInterval(() => {
      if (performance.now() - lastOutput > (announced || audio ? 500 : 2_300)) stop();
    }, 150);
    observe = frame => order.push(frame);
  } catch { stop(); }

  function decode(frame: Payload) {
    const now = performance.now();
    // This gate applies only before the first accelerated audio packet.
    // All packets still go to WebRTC, including those received during setup.
    if (startingAudio && !('type' in frame)) {
      if (isScreenAudioPreroll(audioMetadata(frame).receiveTime, now, lastOutput)) return;
      startingAudio = false;
    }
    // A receiver can join between keyframes. Ignore the tail of the
    // previous GOP; it has no usable timestamp origin for this decoder.
    if (!audio && !decoder && 'type' in frame && frame.type !== 'key') {
      firstFrame ||= now;
      if (!requested && (paced || now - firstFrame > 100)) {
        requested = true;
        void receiver?.sendKeyFrameRequest?.().catch(() => {});
      }
      return;
    }
    if (!audio && !announced && decoder && 'type' in frame && frame.type === 'key') {
      timing = newClock();
    }
    let sample = timing.observe(frame.timestamp, now);
    if (!audio && !announced && !sample) {
      // An initial burst has not reached the display. Wait for a fresh
      // continuous window before selecting it.
      timing = newClock();
      sample = timing.observe(frame.timestamp, now);
      firstOutput = presented = 0;
    }
    // A 90 ms scheduling gap can release nine 10 ms packets in one turn.
    // Bound outstanding Opus work by duration, even as packet size changes.
    const queued = decoder?.decodeQueueSize ?? 0;
    if (!sample || (audio ? queued >= (sample.ticks === 480 ? 12 : 6) : queued > 20)) { stop(); return; }
    if (audio) {
      if ('type' in frame || !frame.data.byteLength) { stop(); return; }
      const toc = new Uint8Array(frame.data, 0, 1)[0];
      const metadata = audioMetadata(frame);
      const missing = continuity.observe(sample.ticks, toc, metadata.sequenceNumber, now);
      if (missing === null) { stop(); return; }
      if (missing) {
        const length = sample.ticks - missing;
        for (let remaining = missing; remaining > 0; remaining -= length) {
          (decoder as AudioDecoder).decode(new EncodedAudioChunk({
            type: 'key', timestamp: sample.timestampUs - remaining * 1_000 / 48, data: Uint8Array.of(toc),
          }));
        }
        order.repairedPrevious(length, missing / length);
      }
      if (measure && !missing && now - lastStamp >= 180 && metadata.receiveTime !== undefined &&
          Number.isFinite(metadata.receiveTime)) {
        stamp = { sampleTimeUs: sample.timestampUs, receivedAt: performance.timeOrigin + metadata.receiveTime };
        lastStamp = now;
      }
      (decoder as AudioDecoder).decode(new EncodedAudioChunk({
        type: 'key', timestamp: sample.timestampUs, data: frame.data,
      }));
      return;
    }
    if (!('type' in frame) || frame.type === 'empty') { stop(); return; }
    if (!decoder) {
      const video = new VideoDecoder({ output: draw, error: stop });
      decoder = video;
      video.configure(videoConfig);
    }
    if (arrivals) {
      // Use the same RTP timeline from before the recovery. Anchoring to
      // the late key frame alone would preserve its entire transmission delay.
      const metadata = (frame as RTCEncodedVideoFrame).getMetadata?.() as { receiveTime?: number } | undefined;
      if (arrivals.size >= 32) arrivals.clear();
      const received = Math.min(metadata?.receiveTime ?? now, transit.reference(frame.timestamp) ?? now);
      arrivals.set(sample.timestampUs, performance.timeOrigin + received);
    }
    (decoder as VideoDecoder).decode(new EncodedVideoChunk({
      type: frame.type, timestamp: sample.timestampUs, data: frame.data,
    }));
  }
};
scope.postMessage('ready');
