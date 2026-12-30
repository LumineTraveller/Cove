import { isScreenAudioPreroll, opusPacketSamples, ScreenOpusContinuity, ScreenRtpFlow, ScreenRtpReorder, ScreenRtpTiming, ScreenVideoDecodeBudget, ScreenVideoRefresh } from './screenRtpTiming';
import { avcScreenCodec, av1ScreenCodec, MobileFramePacer } from './screenVideoCodec';
import { ScreenTransit } from './screenFrameCadence';

type Frame = RTCEncodedAudioFrame | RTCEncodedVideoFrame;
type AudioPayload = Pick<RTCEncodedAudioFrame, 'data' | 'timestamp'> & {
  getMetadata?: RTCEncodedAudioFrame['getMetadata'];
  sequenceNumber?: number;
  receiveTime?: number;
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
  if ('type' in frame) return { type: frame.type, timestamp: frame.timestamp, data };
  const { sequenceNumber, receiveTime } = audioMetadata(frame);
  return { timestamp: frame.timestamp, data, sequenceNumber, receiveTime };
}
type Start = { id: number; output?: WritableStream<VideoFrame>; audio?: MessagePort; measure?: boolean;
  paced?: MessagePort; speaker?: MessagePort; softwareVideo?: boolean; mobileCodec?: string };
type Pipe = {
  readable: ReadableStream<Frame>;
  writable: WritableStream<Frame>;
  options?: { forwardOnly?: boolean; kind: string; softwareVideo?: boolean; android?: boolean };
  sendKeyFrameRequest?(): Promise<void>;
};
const scope = globalThis as unknown as {
  onrtctransform: (event: { transformer: Pipe }) => void;
  onmessage: (event: MessageEvent<Start | 'stop' | { id: number; replaceSpeaker: MessagePort }>) => void;
  postMessage(message: 'ready' | 'error' | 'flow' | 'audio-running' |
    { id: number; type: 'video' | 'unavailable' } | { id: number; type: 'progress'; at: number }): void;
};

const videoConfig: VideoDecoderConfig = {
  codec: av1ScreenCodec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
};
const audioConfig: AudioDecoderConfig = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 2 };

let observe: ((frame: Frame) => void) | undefined;
let cancel: (() => void) | undefined;
let replaceSpeaker: ((generation: number, port: MessagePort) => void) | undefined;
let receiver: Pipe | undefined;
let audioFlow: ScreenRtpFlow | undefined;
let lastAudioTimestamp: number | undefined;
let lastAudioAt = -Infinity;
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
  audioFlow = audio ? flow : undefined;
  // Variable-rate MediaProjection pauses are not reference loss. A synthetic
  // refresh can itself queue a full-size IDR for several frame intervals.
  const refresh = !audio && !transformer.options?.android && !transformer.options?.softwareVideo && transformer.sendKeyFrameRequest
    ? new ScreenVideoRefresh() : undefined;
  const pass = new TransformStream<Frame, Frame>({
    transform(frame, controller) {
      try {
        const now = performance.now();
        // Read payload metadata here only while confirming a recovery.
        const verify = audio && flow.verifyingAudio && !('type' in frame) && frame.data.byteLength > 0;
        const restored = flow.observe(now, audio ? frame.timestamp : undefined,
          verify ? audioMetadata(frame).sequenceNumber : undefined,
          verify ? new Uint8Array(frame.data, 0, 1)[0] : undefined);
        if (restored) scope.postMessage(restored === true ? 'flow' : restored);
        if (!audio) transit.sample(frame.timestamp, now);
        if (refresh && 'type' in frame && refresh.observe(frame.timestamp, now, frame.type === 'key')) {
          try { void transformer.sendKeyFrameRequest?.().catch(() => {}); }
          catch { /* Forwarding remains independent of optional feedback. */ }
        }
        observe?.(frame);
        if (audio && (lastAudioTimestamp === undefined || now - lastAudioAt > 120 ||
            ((frame.timestamp - lastAudioTimestamp) | 0) > 0)) {
          lastAudioTimestamp = frame.timestamp;
          lastAudioAt = now;
        }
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
  if (data !== 'stop' && 'replaceSpeaker' in data) {
    if (replaceSpeaker) replaceSpeaker(data.id, data.replaceSpeaker);
    else data.replaceSpeaker.close();
    return;
  }
  cancel?.();
  if (data === 'stop') return;
  const { id, audio, output, paced, measure, softwareVideo, mobileCodec } = data;
  let lastVideoInput = -Infinity;
  const mobilePacer = mobileCodec && output ? new MobileFramePacer() : undefined;
  let delivery = Promise.resolve();
  let speaker: MessagePort | undefined;
  const packetTimes = new Map<number, number>();
  let listening = false;
  let outputIndex = 0;
  const detachSpeaker = () => {
    speaker?.close();
    speaker = undefined;
    listening = false;
    packetTimes.clear();
  };
  if (audio && measure) {
    replaceSpeaker = (generation, port) => {
      if (generation !== id) { port.close(); return; }
      detachSpeaker();
      outputIndex = 0;
      speaker = port;
      port.onmessage = event => {
        if (speaker !== port) return;
        if (event.data === 'ready') listening = true;
        else detachSpeaker();
      };
      port.onmessageerror = () => { if (speaker === port) detachSpeaker(); };
    };
    if (data.speaker) replaceSpeaker(id, data.speaker);
  }
  let stamp: { sampleTimeUs: number; receivedAt: number } | undefined;
  let lastStamp = -Infinity;
  let lastPlayed = -Infinity;
  const arrivals = paced ? new Map<number, number>() : undefined;
  const videoBudget = paced && !softwareVideo && !mobileCodec ? new ScreenVideoDecodeBudget() : undefined;
  const newClock = () => new ScreenRtpTiming(audio ? 48 : 90);
  let timing = newClock();
  let decoder: VideoDecoder | AudioDecoder | undefined;
  let writer: WritableStreamDefaultWriter<VideoFrame> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let writes = 0;
  let presented = 0;
  const started = performance.now();
  let lastOutput = started;
  let startingAudio = !!audio;
  // Packets held upstream can all have a fresh receiveTime when released.
  // Snapshot the last pre-subscription RTP timestamp before the first one
  // replaces it. Use this clock only for joining, never for active playout.
  const beforeStart = lastAudioTimestamp;
  const beforeAt = lastAudioAt;
  let firstOutput = 0;
  let announced = false;
  let heartbeat = -Infinity;
  let firstFrame = 0;
  let requested = false;
  let continuity = new ScreenOpusContinuity();
  let coldAudio = !!audio;
  const order = new ScreenRtpReorder<Payload>(!!audio, copyPayload, frame => {
    try { decode(frame); } catch { stop(); }
  }, frame => !('type' in frame) && frame.data.byteLength > 0 &&
    opusPacketSamples(new Uint8Array(frame.data, 0, 1)[0]) === 480, (frame, ticks, opened, next) => {
      if ('type' in frame || !frame.data.byteLength || coldAudio) return 0;
      const first = audioMetadata(frame);
      const following = next && !('type' in next) ? audioMetadata(next) : undefined;
      const coalesced = !!next && ((next.timestamp - frame.timestamp) | 0) === 480 &&
        first.sequenceNumber !== undefined && following?.sequenceNumber === ((first.sequenceNumber + 1) & 0xffff) &&
        first.receiveTime !== undefined && following.receiveTime !== undefined &&
        Math.abs(following.receiveTime - first.receiveTime) <= 3;
      return continuity.reorderHeadroom(ticks, new Uint8Array(frame.data, 0, 1)[0],
        first.sequenceNumber, opened, coalesced);
    });

  function stop() {
    if (stopped) return;
    stopped = true;
    observe = cancel = undefined;
    replaceSpeaker = undefined;
    order.close();
    clearInterval(timer);
    if (decoder && decoder.state !== 'closed') decoder.close();
    detachSpeaker();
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
        writes++;
        try {
          if (mobilePacer) {
            const now = performance.now();
            const due = now + mobilePacer.wait(frame.timestamp, now);
            // Serialize deadlines, not decoding or RTP. A timer that woke late
            // must not let a subsequent frame overtake this one.
            delivery = delivery.then(() => {
              const delay = due - performance.now();
              if (!stopped && delay > 1)
                return new Promise<void>(resolve => setTimeout(resolve, Math.ceil(delay)));
            });
            await delivery;
            if (stopped) return;
          }
          const current = new VideoFrame(frame, { timestamp: Math.round(performance.now() * 1_000) });
          try { await writer.write(current); }
          finally { current.close(); }
        } finally { writes--; }
      }
      if (stopped) return;
      lastOutput = performance.now();
      firstOutput ||= lastOutput;
      presented++;
      if (!announced && presented >= 5 && lastOutput - firstOutput >= 100) {
        announced = true;
        heartbeat = lastOutput;
        scope.postMessage({ id, type: 'video' });
      } else if (announced && lastOutput - heartbeat >= 350) {
        // A frozen decoder must not keep the video watchdog disabled.
        heartbeat = lastOutput;
        scope.postMessage({ id, type: 'progress', at: performance.timeOrigin + lastOutput });
      }
    } catch { stop(); }
    finally { frame.close(); }
  }

  function play(samples: AudioData) {
    try {
      if (!audio || stopped) return;
      coldAudio = false;
      lastOutput = performance.now();
      const frames = samples.numberOfFrames;
      const stereo = new Float32Array(frames * 2);
      samples.copyTo(stereo, { planeIndex: 0, format: 'f32-planar' });
      samples.copyTo(stereo.subarray(frames), {
        planeIndex: Math.min(1, samples.numberOfChannels - 1), format: 'f32-planar',
      });
      let packet: number | undefined;
      if (speaker && listening) {
        // Preserve the normal worklet transfer. A slow endpoint must never
        // block WebRTC forwarding, concealment or a decoder callback.
        const key = Math.round(samples.timestamp * .048);
        const receivedAt = packetTimes.get(key) ?? performance.timeOrigin + lastOutput;
        packetTimes.delete(key);
        try {
          speaker.postMessage({ stereo, receivedAt });
          packet = outputIndex++;
        } catch { detachSpeaker(); }
      }
      // Decoder rounding can differ by one microsecond. Mark occasional real
      // packets only, never a concealed slot, and transfer each buffer once.
      if (stamp && Math.abs(stamp.sampleTimeUs - samples.timestamp) <= 1) {
        audio.postMessage({ stereo, receivedAt: stamp.receivedAt, packet }, [stereo.buffer]);
        stamp = undefined;
      } else if (packet !== undefined) {
        // A short dropout may end between periodic playout reports. The
        // standby copy can re-anchor on the very next decoded packet.
        audio.postMessage({ stereo, packet }, [stereo.buffer]);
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
      if (measure) audio.onmessage = ({ data }) => {
        if (data?.cover instanceof Float32Array) {
          if (speaker && listening) {
            // Electron MessagePortMain receives cloned typed arrays.
            // Transferred ArrayBuffers can arrive as a null message.
            try { speaker.postMessage(data); }
            catch { detachSpeaker(); }
          }
          return;
        }
        const receivedAt = data;
        // The worklet echoes a marker only after pulling its real samples.
        // A delayed callback, suspended sink or re-prime cannot certify flow.
        const now = performance.now();
        const age = performance.timeOrigin + now - receivedAt;
        lastPlayed = Number.isFinite(receivedAt) && age >= -2 && age <= 60 ? now : -Infinity;
      };
      decoder = new AudioDecoder({ output: play, error: stop });
      decoder.configure(audioConfig);
    }
    timer = setInterval(() => {
      const now = performance.now();
      // MediaProjection emits nothing on a static screen. Keep a verified
      // decoder through reading pauses, but never mask a live decoder stall.
      if (mobileCodec && announced && now - lastVideoInput >= 450 && now - lastOutput < 10_000) return;
      if (now - lastOutput > (announced || audio ? 500 : 2_300)) stop();
    }, 150);
    observe = frame => {
      // Reject pre-roll before it can establish the initial pair or change
      // the reorder history. WebRTC still receives every original packet.
      if (startingAudio && !('type' in frame)) {
        const now = performance.now();
        const advance = beforeStart === undefined ? 0 : (frame.timestamp - beforeStart) | 0;
        const reference = advance > 0 && advance <= 24_000 && now - beforeAt <= 500 && now - lastOutput <= 40
          ? beforeAt + advance / 48 : undefined;
        if (isScreenAudioPreroll(audioMetadata(frame).receiveTime, now, lastOutput) ||
            isScreenAudioPreroll(reference, now, lastOutput)) return;
        if (lastAudioTimestamp !== undefined && now - lastAudioAt <= 120 && frame.data.byteLength &&
            opusPacketSamples(new Uint8Array(frame.data, 0, 1)[0]) === 480)
          order.resumeAfter(lastAudioTimestamp);
        startingAudio = false;
      }
      order.push(frame);
    };
  } catch { stop(); }

  function decode(frame: Payload) {
    const now = performance.now();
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
    if (mobileCodec) {
      if (announced && now - lastVideoInput >= 500) {
        timing = newClock();
        lastOutput = now;
      }
      lastVideoInput = now;
    }
    if (!audio && !announced && decoder && 'type' in frame && frame.type === 'key') {
      timing = newClock();
    }
    let queued = decoder?.decodeQueueSize ?? 0;
    const playing = !!audio && queued < 2 && now - lastPlayed <= 240 && now - lastOutput < 35;
    let sample = timing.observe(frame.timestamp, now, playing);
    if (!audio && !announced && !sample) {
      // An initial burst has not reached the display. Wait for a fresh
      // continuous window before selecting it.
      timing = newClock();
      sample = timing.observe(frame.timestamp, now);
      firstOutput = presented = 0;
    }
    // A held pre-roll can arrive in one task just as we subscribe.
    // WebRTC still owns the audible path. Re-prime this unused decoder
    // once at the live packet without extending the queue or retry timer.
    // Never reset a decoder that has delivered even one audio block.
    if (audio && coldAudio && sample?.ticks === 480 && queued >= 12 && now - lastOutput < 150) {
      coldAudio = false;
      const opus = decoder as AudioDecoder;
      opus.reset();
      opus.configure(audioConfig);
      queued = opus.decodeQueueSize;
      continuity = new ScreenOpusContinuity();
      timing = newClock();
      sample = timing.observe(frame.timestamp, now);
      stamp = undefined;
      lastStamp = -Infinity;
      packetTimes.clear();
    }
    // A 90 ms scheduling gap can release nine 10 ms packets in one turn.
    // Bound outstanding Opus work by duration, even as packet size changes.
    if (!sample) { stop(); return; }
    const overloaded = audio ? queued >= (sample.ticks === 480 ? 12 : 6)
      : videoBudget && announced ? !videoBudget.accepts(now, queued, sample.ticks) : queued > 20;
    if (overloaded) { stop(); return; }
    if (audio) {
      if ('type' in frame || !frame.data.byteLength) { stop(); return; }
      const toc = new Uint8Array(frame.data, 0, 1)[0];
      const metadata = audioMetadata(frame);
      if (listening) {
        if (packetTimes.size >= 16) packetTimes.clear();
        packetTimes.set(Math.round(sample.timestampUs * .048),
          performance.timeOrigin + (metadata.receiveTime ?? now));
      }
      const missing = continuity.observe(sample.ticks, toc, metadata.sequenceNumber, now);
      if (missing === null) {
        // The original track takes over immediately. Only a verified short
        // loss on a previously playing stream may advance a delayed retry.
        if (!coldAudio && now - started >= 2_000 && now - lastPlayed <= 240 &&
            continuity.matchesGap(sample.ticks, toc, metadata.sequenceNumber))
          audioFlow?.afterAudioGap(frame.timestamp, metadata.sequenceNumber, toc);
        stop();
        return;
      }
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
      const codec = mobileCodec?.startsWith('avc1.')
        ? avcScreenCodec(frame.data) : mobileCodec ?? videoConfig.codec;
      if (!codec) { stop(); return; }
      const video = new VideoDecoder({ output: draw, error: stop });
      decoder = video;
      video.configure({ ...videoConfig, codec,
        ...(softwareVideo && { hardwareAcceleration: 'prefer-software' as const }) });
    }
    if (arrivals) {
      // Use the same RTP timeline from before the recovery. Anchoring to
      // the late key frame alone would preserve its entire transmission delay.
      const metadata = (frame as RTCEncodedVideoFrame).getMetadata?.() as { receiveTime?: number } | undefined;
      if (arrivals.size >= 32) {
        // Old references can still be inside the hardware decoder.
        // Evict only the oldest timestamp, never a whole live burst.
        const oldest = arrivals.keys().next().value;
        if (oldest !== undefined) arrivals.delete(oldest);
      }
      const received = Math.min(metadata?.receiveTime ?? now, transit.reference(frame.timestamp) ?? now);
      arrivals.set(sample.timestampUs, performance.timeOrigin + received);
    }
    (decoder as VideoDecoder).decode(new EncodedVideoChunk({
      type: frame.type, timestamp: sample.timestampUs, data: frame.data,
    }));
  }
};
scope.postMessage('ready');
