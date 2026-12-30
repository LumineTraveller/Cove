import { ScreenFrameProgress, type ScreenProgress } from './screenFrameProgress';
import { ScreenOutputClock } from './screenFrameCadence';
import { openScreenSpeaker } from './screenAudioOutput';
import { av1ScreenCodec, screenVideoCodec } from './screenVideoCodec';
import type { createRemoteAudioOutput } from '../audio/audioDevices';

type SoundOutput = ReturnType<typeof createRemoteAudioOutput>;
type FrameTrack = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
type Generator = new (options: { kind: 'video' }) => FrameTrack;
type ReceiverStart = { output: WritableStream<VideoFrame> } |
  { audio: MessagePort; measure: boolean; speaker?: MessagePort } | { paced: MessagePort };
type Observer = (event: 'unavailable' | 'video') => void;
interface Receiver {
  start(options: ReceiverStart, callback: Observer): () => void;
  output?: SoundOutput;
  resumed: Set<(audioRunning?: boolean) => void>;
  flowingAt?: number;
  hasVideoOutput: () => boolean;
  reconnectSpeaker?(port: MessagePort): boolean;
  softwareVideo?: boolean;
}

// A decoder restart creates a fresh worklet. Keep the Windows endpoint
// attempts on the track so sustained loss cannot repeatedly spend a cold-start
// allowance. One quick retry remains available after a device wake-up.
export class ScreenSpeakerProbes {
  private last = -Infinity;
  private previous = -Infinity;

  opened(now: number) {
    this.previous = this.last;
    this.last = now;
  }

  needsCheck(now: number) { return now - this.previous < 15_000; }

  wait(now: number) { return this.needsCheck(now) ? Math.max(0, this.last + 4_000 - now) : 0; }
}
const speakerProbes = new WeakMap<MediaStreamTrack, ScreenSpeakerProbes>();

const tracks = new WeakMap<MediaStreamTrack, Receiver>();

export function softwareScreenReceiver(track?: MediaStreamTrack) {
  return !!track && tracks.get(track)?.softwareVideo === true;
}

const repairUntil = new WeakMap<MediaStreamTrack, number>();

export function awaitingScreenRepair(track: MediaStreamTrack) {
  return performance.now() < (repairUntil.get(track) ?? -Infinity);
}
function hasRecentFlow(track: MediaStreamTrack | undefined) {
  const primary = track && tracks.get(track);
  return primary?.flowingAt !== undefined && performance.now() - primary.flowingAt < 500 &&
    (!primary.output || primary.output.source.context.state === 'running');
}
const modules = new WeakMap<BaseAudioContext, Promise<void>>();
const firstFrame = new WeakMap<MediaStream, () => void>();

function onScreenFlow(track: MediaStreamTrack | undefined, onResume: (audioRunning?: boolean) => void) {
  const receiver = track && tracks.get(track);
  if (!receiver) return;
  receiver.resumed.add(onResume);
  return () => { receiver.resumed.delete(onResume); };
}

/** Cold decoder failures back off. A temporary local output failure can
 * exhaust both short retries even while RTP is perfectly continuous. Give a
 * previously working stream one delayed probe, then wait for real activity. */
export function withScreenRecovery(
  tracks: (MediaStreamTrack | undefined)[],
  delay: number,
  begin: (ready: () => void, interrupted: () => void) => (() => void) | undefined,
) {
  let release: (() => void) | undefined;
  let waiting = true;
  let interruptedAudio = false;
  let exhausted = false;
  let retries = 0;
  let disposed = false;
  let worked = false;
  let probe = false;
  let timer: ReturnType<typeof setTimeout>;
  const live = () => tracks.every(track => !track || track.readyState === 'live');
  const activate = () => {
    if (disposed || !live()) return;
    waiting = interruptedAudio = false;
    let activeAt: number | undefined;
    release = begin(() => { activeAt = performance.now(); }, () => {
      if (disposed || !live()) return;
      const duration = activeAt === undefined ? 0 : performance.now() - activeAt;
      interruptedAudio = duration >= 1_000 && tracks.length === 1 && tracks[0]?.kind === 'audio';
      if (duration >= 5_000) retries = 0;
      if (duration >= 1_000 && retries === 0) worked = probe = true;
      if (retries >= 2) {
        exhausted = true;
        if (probe) {
          probe = false;
          timer = setTimeout(() => {
            if (tracks.some(track => track?.muted)) return;
            exhausted = false;
            activate();
          }, 4_000);
        }
        return;
      }
      const delays = activeAt === undefined ? [1_500, 3_000] : [250, 700];
      timer = setTimeout(activate, delays[retries++]);
    });
  };
  const recovery = () => {
    if (disposed || !exhausted || !live()) return;
    clearTimeout(timer);
    exhausted = false;
    retries = 0;
    timer = setTimeout(activate, 100);
  };
  const visibility = () => {
    if (worked && !document.hidden) recovery();
  };
  // A receiver already validates a continuous RTP window, including on
  // a delayed subscription. Use that proof once to start playout early.
  // An unmute event alone must never defeat cold-start or retry backoff.
  const flowing = () => hasRecentFlow(tracks[0]) && tracks.every(track => !track || !track.muted);
  const onFlow = (audioRunning = false) => {
    if (audioRunning) {
      // Advance one pending retry after real media recovery. Cold
      // decoder failures and the video retry budget are independent.
      if (disposed || !interruptedAudio || !live() || tracks[0]?.muted) return;
      interruptedAudio = false;
      clearTimeout(timer);
      if (exhausted) { retries = 0; exhausted = false; }
      timer = setTimeout(activate, 0);
      return;
    }
    if (!waiting) { recovery(); return; }
    if (disposed || !live() || !flowing()) return;
    clearTimeout(timer);
    timer = setTimeout(activate, 0);
  };
  const unwatch = tracks.map(track => onScreenFlow(track, onFlow));
  for (const track of tracks) track?.addEventListener('unmute', recovery);
  globalThis.document?.addEventListener('visibilitychange', visibility);
  timer = setTimeout(activate, flowing() ? 0 : delay);
  return () => {
    disposed = true;
    clearTimeout(timer);
    for (const track of tracks) track?.removeEventListener('unmute', recovery);
    globalThis.document?.removeEventListener('visibilitychange', visibility);
    for (const off of unwatch) off?.();
    release?.();
  };
}

export function confirmInteractiveDisplay(stream: MediaStream) {
  firstFrame.get(stream)?.();
}
function generator(): Generator | undefined {
  return (globalThis as typeof globalThis & { MediaStreamTrackGenerator?: Generator }).MediaStreamTrackGenerator;
}

// A blocked GPU process must never hold up creation of the WebRTC consumer.
async function supportsInteractiveVideo(codec: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      VideoDecoder.isConfigSupported({
        codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
      }).then(async result => {
        if (result.supported) return true;
        if (result.supported !== false) return false;
        const fallback = await VideoDecoder.isConfigSupported({
          codec, hardwareAcceleration: 'prefer-software', optimizeForLatency: true,
        });
        return fallback.supported === true ? 'software' as const : false;
      }),
      new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), 400); }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

/** Install only on supported screen consumers, before the first RTP packet.
 * The receiver and its original track remain the authoritative stream. */
export async function prepareScreenReceiver(kind: string, parameters: unknown, android = false) {
  if (!generator() || typeof RTCRtpScriptTransform !== 'function' ||
      typeof Worker !== 'function' || typeof VideoDecoder !== 'function') return;
  if (kind === 'audio' && (typeof AudioDecoder !== 'function' || typeof AudioWorkletNode !== 'function')) return;
  const accepts = (params: unknown) => {
    const codec = (params as { codecs?: RTCRtpCodec[] } | undefined)?.codecs?.[0];
    const mime = typeof codec?.mimeType === 'string' ? codec.mimeType.toLowerCase() : undefined;
    return kind === 'video' ? screenVideoCodec(mime, android)
      : kind === 'audio' && mime === 'audio/opus' && codec?.clockRate === 48_000 ? 'opus' : undefined;
  };
  if (!(parameters instanceof Promise) && !accepts(parameters)) return;

  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL('./screenReceiverWorker.ts', import.meta.url), {
      type: 'module', name: 'cove-screen-receiver',
    });
    const endpoint = worker;
    // A missing worker in an older bundle must not intercept the native stream.
    let failed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loading = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 400);
      endpoint.onmessage = ({ data }) => { clearTimeout(timer); resolve(data === 'ready'); };
      endpoint.onerror = endpoint.onmessageerror = () => { failed = true; clearTimeout(timer); resolve(false); };
    });
    // Worker startup, codec capability and the SFU reply are independent.
    // Never attach a transform until all three agree on the received format.
    const av1 = kind === 'video' && !android
      ? supportsInteractiveVideo(av1ScreenCodec).catch(() => false) : undefined;
    const format = accepts(await parameters);
    if (!format) {
      clearTimeout(timer);
      worker.terminate();
      return;
    }
    const capability = kind === 'video' ? av1 ?? supportsInteractiveVideo(format).catch(() => false) : true;
    const [ready, supported] = await Promise.all([loading, capability]);
    if (failed || !ready || !supported) { worker.terminate(); return; }

    let owner: MediaStreamTrack | undefined;
    let attached: RTCRtpReceiver | undefined;
    let transform: RTCRtpScriptTransform | undefined;
    let relay: Worker | undefined;
    let disposed = false;
    let generation = 0;
    let delivering = false;
    let deliveredAt = -Infinity;
    let observer: Observer | undefined;
    const receiver: Receiver = {
      resumed: new Set(),
      // A mobile projection can legitimately hold the decoder for ten
      // seconds while idle. Only recent output vetoes an independent,
      // positively confirmed stall on the incoming video track.
      hasVideoOutput: () => delivering && !failed && performance.now() - deliveredAt < 1_100,
      softwareVideo: supported === 'software',
      reconnectSpeaker(port) {
        if (kind !== 'audio' || disposed || failed || !observer) return false;
        try {
          endpoint.postMessage({ id: generation, replaceSpeaker: port }, [port]);
          return true;
        } catch { return false; }
      },
      start(options, onEvent) {
        if (disposed || failed || !attached || observer) throw new Error('Screen receiver unavailable');
        const id = ++generation;
        observer = onEvent;
        const transfer = 'output' in options ? options.output : 'audio' in options ? options.audio : options.paced;
        const ports = 'audio' in options && options.speaker ? [transfer, options.speaker] : [transfer];
        try {
          endpoint.postMessage({
            id, ...options,
            ...(android && kind === 'video' && { mobileCodec: format }),
            ...(supported === 'software' && { softwareVideo: true }),
          }, ports);
        }
        catch (error) { observer = undefined; throw error; }
        return () => {
          if (id !== generation) return;
          generation++;
          delivering = false;
          observer = undefined;
          if (!disposed) endpoint.postMessage('stop');
        };
      },
    };
    function fail() {
      if (failed) return;
      failed = true;
      observer?.('unavailable');
      // Detaching a live encoded transform does not guarantee that the
      // browser resumes forwarding. Keep the existing receiver and rebind
      // a pass-through stream only if the forwarding worker itself failed.
      if (disposed || !attached || attached.track?.readyState === 'ended' || attached.transform !== transform) return;
      try {
        relay = new Worker(new URL('./screenReceiverWorker.ts', import.meta.url), {
          type: 'module', name: 'cove-screen-forward',
        });
        attached.transform = new RTCRtpScriptTransform(relay, { kind, forwardOnly: true });
        endpoint.terminate();
      } catch { relay?.terminate(); }
    }
    endpoint.onerror = endpoint.onmessageerror = fail;
    endpoint.onmessage = ({ data }) => {
      if (data === 'error') fail();
      else if (data === 'flow') {
        receiver.flowingAt = performance.now();
        receiver.resumed.forEach(resume => resume());
      } else if (data === 'audio-running' && kind === 'audio') {
        receiver.resumed.forEach(resume => resume(true));
      }
      else if (data.id === generation) {
        if (data.type === 'progress') {
          if (delivering && Number.isFinite(data.at))
            deliveredAt = Math.min(performance.now(), data.at - performance.timeOrigin);
          return;
        }
        delivering = data.type === 'video';
        if (delivering) deliveredAt = performance.now();
        observer?.(data.type);
      }
    };
    function dispose() {
      if (disposed) return;
      disposed = true;
      receiver.resumed.clear();
      if (owner && tracks.get(owner) === receiver) tracks.delete(owner);
      owner?.removeEventListener('ended', dispose);
      fail();
      relay?.terminate();
      endpoint.terminate();
    }
    return {
      bind(rtp: RTCRtpReceiver) {
        if (disposed || failed || rtp.transform) return;
        try {
          transform = new RTCRtpScriptTransform(endpoint, {
            kind, ...(android && { android: true }), ...(supported === 'software' && { softwareVideo: true }),
          });
          rtp.transform = transform;
          attached = rtp;
        } catch { dispose(); }
      },
      register(track: MediaStreamTrack, output?: SoundOutput) {
        if (!attached || disposed || failed) return;
        owner = track;
        receiver.output = output;
        tracks.set(track, receiver);
        track.addEventListener('ended', dispose, { once: true });
      },
      dispose,
    };
  } catch {
    worker?.terminate();
    return;
  }
}

/** Keep the original receiver connected while verifying the replacement. */
export function startScreenResync(track: MediaStreamTrack, port: MessagePort, interrupted: () => void, allowSoftware = false) {
  const receiver = tracks.get(track);
  if (!receiver || (receiver.softwareVideo && !allowSoftware)) return;
  try {
    return receiver.start({ paced: port }, event => {
      if (event === 'unavailable') interrupted();
    });
  } catch { return; }
}

export interface ScreenSound {
  select(): void;
  outputDelay(): number | undefined;
  targetAge(): number | undefined;
}

/** The device clock is downstream of the audio graph. Check it again after an
 * output switch. A missing/paused sink must not make the picture drift. */
function outputDelay(context: BaseAudioContext) {
  if (context.state !== 'running') return;
  const { baseLatency, outputLatency } = context as AudioContext;
  const ms = (baseLatency + outputLatency) * 1_000;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export function screenOutputDelay(track: MediaStreamTrack | undefined) {
  const context = track && tracks.get(track)?.output?.source.context;
  return context && outputDelay(context);
}

/** Feed a single downstream gain and keep WebRTC connected for concealment,
 * unsupported codecs and seamless recovery. Never use a second audible sink. */
export function startScreenSound(
  track: MediaStreamTrack,
  onReady: (sound: ScreenSound) => void,
  interrupted: () => void,
  measure = false,
  recovering?: () => void,
) {
  const receiver = tracks.get(track);
  const output = receiver?.output;
  const context = output?.source.context;
  if (!receiver || !output || !context?.audioWorklet || context.sampleRate !== 48_000) return;
  let active = true;
  let clock = new ScreenOutputClock();
  let node: AudioWorkletNode | undefined;
  let restore: (() => void) | null = null;
  let stopDecoder: (() => void) | undefined;
  let releaseClock: (() => void) | undefined;
  let speaker: ReturnType<typeof openScreenSpeaker>;
  let speakerTimer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const webTarget = () => clock.target(context as AudioContext, outputDelay(context));
  // A device estimate can prime video, but cannot prove a faster audio
  // route. Only a selected worklet emits the five measured packet stamps.
  const verifiedTarget = () => clock.measuredTarget(context as AudioContext, outputDelay(context));
  const timeout = setTimeout(fail, 3_000);

  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    clearTimeout(speakerTimer);
    try { releaseClock?.(); } catch { /* Playback cleanup is independent of Windows timers. */ }
    speaker?.close();
    restore?.();
    stopDecoder?.();
    if (node) {
      node.onprocessorerror = null;
      node.port.onmessage = null;
      node.port.postMessage('stop');
      node.port.close();
      node.disconnect();
    }
  }
  function fail() {
    if (!active) return;
    stop();
    interrupted();
  }
  const install = async () => {
    let module = modules.get(context);
    if (!module) {
      const url = new URL('./screenAudioPlaybackProcessor.js', import.meta.url);
      module = context.audioWorklet.addModule(url.href);
      modules.set(context, module);
      void module.catch(() => modules.delete(context));
    }
    await module;
    if (!active) return;
    node = new AudioWorkletNode(context, 'cove-screen-audio-playback', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
    });
    node.onprocessorerror = fail;
    node.port.onmessage = ({ data }) => {
      if (!active) return;
      if (measure && data?.type === 'played') {
        const at = clock.observe(data, context as AudioContext, outputDelay(context));
        if (at !== undefined && Number.isSafeInteger(data.packet)) speaker?.stamp(data.packet, at, data.sampleTime);
        if (!speaker && gate && attempts === 0 && (verifiedTarget() ?? 0) >= 50 &&
            output.deviceOutput?.canFollow() && !track.muted) {
          attempts++;
          reconnect();
        }
        return;
      }
      if (data === 'recovering') {
        clock = new ScreenOutputClock();
        if (!speaker?.coverWebRecovery(() => { if (active) recovering?.(); })) recovering?.();
        return;
      }
      if (data !== 'ready') { fail(); return; }
      speaker?.webReady();
      clearTimeout(timeout);
      onReady({
        select() { if (active) node?.port.postMessage('select'); },
        outputDelay: () => active ? outputDelay(context) : undefined,
        targetAge: () => active ? speaker?.targetAge() ?? webTarget() : undefined,
      });
    };
    // Windows can report the endpoint latency as zero before its first
    // callbacks. Reserve one transparent gate so a measured slow graph can
    // still qualify later, without rewiring the audio node or the decoder.
    const canProbe = measure && globalThis.window?.coveScreenShareActivity?.openScreenOutput &&
      output.deviceOutput && typeof context.createGain === 'function';
    let gate = canProbe ? context.createGain() : undefined;
    const history = speakerProbes.get(track) ?? new ScreenSpeakerProbes();
    const retryDelays = [750, 3_000, 12_000];
    let checking = false;
    function retry(stable = false) {
      if (stable) attempts = 0;
      if (!active || attempts >= retryDelays.length || speakerTimer) return;
      const delay = Math.max(retryDelays[attempts++], history.wait(performance.now()));
      speakerTimer = setTimeout(() => {
        speakerTimer = undefined;
        reconnect();
      }, delay);
    }
    const probe = (measured = false) => {
      if (!gate || !active || output.closed || track.readyState !== 'live' || track.muted) return;
      try {
        const next = openScreenSpeaker(track, output, verifiedTarget, webClock => {
          try { node?.port.postMessage({ webClock: webClock ?? 0 }); }
          catch { /* Standby already stopped. */ }
        }, { gate, measured, lost: retry });
        if (next) {
          history.opened(performance.now());
          speakerProbes.set(track, history);
        }
        return next;
      } catch { return; }
    };
    const attach = () => {
      if (!active || !gate || output.closed || !output.deviceOutput?.canFollow()) return;
      const next = probe(true);
      if (!next) return;
      if (!receiver.reconnectSpeaker?.(next.port)) { next.close(); next.port.close(); return; }
      speaker = next;
    };
    const reconnect = () => {
      if (!active || !gate || checking || !output.deviceOutput?.canFollow()) return;
      const now = performance.now();
      if (!history.needsCheck(now)) return attach();
      if (history.wait(now)) return retry();
      // Only this slower retry path checks the live pair before spawning.
      // The normal handoff still revalidates it after the endpoint is ready.
      checking = true;
      void output.deviceOutput.verify().then(ok => {
        checking = false;
        if (!active) return;
        if (ok) attach();
        else retry();
      }, () => { checking = false; retry(); });
    };
    if (canProbe && !history.needsCheck(performance.now())) speaker = probe();
    restore = output.insertProcessor(node, gate);
    if (!restore && gate) {
      speaker?.close();
      gate = speaker = undefined;
      restore = output.insertProcessor(node);
    }
    if (!restore) { fail(); return; }
    // A hidden Windows renderer can consume only 10 ms every 15.6 ms.
    // Acquire the clock before the first packet, not after filling the queue.
    try { releaseClock = globalThis.window?.coveScreenShareActivity?.acquireAudioClock?.(); }
    catch { /* Clock recovery in the worklet also covers older builds. */ }
    const channel = new MessageChannel();
    node.port.postMessage({ input: channel.port1 }, [channel.port1]);
    stopDecoder = receiver.start({ audio: channel.port2, measure, ...(speaker && { speaker: speaker.port }) }, fail);
  };
  void install().catch(fail);
  return stop;
}

/** Start the extra video layer after sound (if present) has a stable clock.
 * The caller owns the audio session, including across video-only retries. */
export function startInteractivePlayback(
  track: MediaStreamTrack,
  onDisplay: (stream: MediaStream | null) => void,
  onInterrupted: () => void,
) {
  const video = tracks.get(track);
  const Track = generator();
  // A second CPU decoder is only justified by measured local queueing.
  if (!video || !Track || video.softwareVideo) return;
  let active = true;
  let generated: FrameTrack | undefined;
  let stopVideo: (() => void) | undefined;
  let displayed: MediaStream | undefined;
  const timeout = setTimeout(stop, 3_000);

  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    if (displayed) {
      firstFrame.delete(displayed);
      onDisplay(null);
    }
    stopVideo?.();
    generated?.stop();
    onInterrupted();
  }

  function select() {
    if (!active || displayed || !generated) return;
    const stream = displayed = new MediaStream([generated]);
    firstFrame.set(stream, () => {
      firstFrame.delete(stream);
      clearTimeout(timeout);
    });
    onDisplay(stream);
  }

  try {
    generated = new Track({ kind: 'video' });
    generated.addEventListener('ended', stop, { once: true });
    stopVideo = video.start({ output: generated.writable }, event => {
      if (event !== 'video') { stop(); return; }
      select();
    });
  } catch { stop(); }
  return stop;
}

type VideoDecodeStats = {
  ssrc: number; timestamp: number; packetsLost: number; nackCount: number;
  framesReceived: number; framesDecoded: number;
  frameWidth?: number; frameHeight?: number; totalDecodeTime?: number; codecId?: string;
  decoderImplementation?: string; powerEfficientDecoder?: boolean;
};

/** A key-frame loss can make Chromium permanently replace a working
 * D3D11 decoder with software in the same receiver. Require the previous
 * hardware path, the explicit fallback and sustained decode pressure. */
class ScreenDecoderHealth {
  private hardware?: VideoDecodeStats;
  private behind = 0;

  observe(now: VideoDecodeStats | undefined, prior?: VideoDecodeStats) {
    if (now?.powerEfficientDecoder === true && Number.isFinite(now.ssrc) && Number.isFinite(now.timestamp) &&
        now.decoderImplementation?.includes('D3D11VideoDecoder') &&
        !now.decoderImplementation.includes('fallback') && (now.framesDecoded ?? 0) >= 30 &&
        (now.frameWidth ?? 0) > 0 && (now.frameHeight ?? 0) > 0) {
      this.hardware = now;
      this.behind = 0;
      return;
    }
    const original = this.hardware;
    if (!original || !now || !prior || original.ssrc !== now.ssrc || prior.ssrc !== now.ssrc ||
        now.frameWidth !== original.frameWidth || now.frameHeight !== original.frameHeight ||
        now.codecId !== original.codecId || now.timestamp < original.timestamp ||
        now.powerEfficientDecoder !== false || !now.decoderImplementation?.startsWith('dav1d (fallback from:') ||
        !now.decoderImplementation.includes('D3D11VideoDecoder')) {
      this.hardware = undefined;
      this.behind = 0;
      return;
    }
    if (prior.powerEfficientDecoder !== false) return 'check';
    const elapsed = now.timestamp - prior.timestamp;
    const input = now.framesReceived - prior.framesReceived;
    const output = now.framesDecoded - prior.framesDecoded;
    const decode = ((now.totalDecodeTime ?? NaN) - (prior.totalDecodeTime ?? NaN)) * 1_000;
    const missed = input - output;
    const overloaded = elapsed >= 250 && elapsed <= 1_500 && input >= 8 && output >= 2 &&
      missed >= 3 && missed >= input * .12 && decode * input >= elapsed * output * .90 &&
      Number.isFinite(decode) && Number.isFinite(now.packetsLost) && now.packetsLost === prior.packetsLost &&
      now.nackCount >= prior.nackCount && now.nackCount <= prior.nackCount + 2;
    this.behind = overloaded ? this.behind + 1 : 0;
    // Allow ordinary-rate streams time to establish their timed layer.
    // A working alternate takes precedence over replacing this receiver.
    if (this.behind >= (input * 1_000 >= 80 * elapsed ? 2 : 4)) return 'replace';
    if (this.behind || now.timestamp - original.timestamp < 3_000) return 'check';
  }
}

/** The browser can stop assembling video before the first frame or after
 * initial success. Only resubscribe if packets continue and repeated keyframe
 * requests are not restoring playback. Never disturb a working second path. */
export function guardScreenVideo(
  receiver: RTCRtpReceiver,
  current: () => boolean,
  recover: (reason?: 'assembly' | 'decoder' | 'silent') => boolean | void,
  requestKeyFrame?: (reason: 'loss' | 'startup') => void,
  replaceDecoder?: () => boolean | void,
  probeFlow?: () => Promise<boolean>,
  nativeOnly = false,
) {
  const watchingSince = performance.now();
  const decoder = new ScreenDecoderHealth();
  let disposed = false;
  const progress = new ScreenFrameProgress();
  let previous: ScreenProgress | undefined;
  let lastPacketAt = watchingSince;
  let nextHealthCheck = -Infinity;
  let endedSample = false;
  let nextProbe = watchingSince + 2_400;
  let probing = false;
  let confirmed = false;
  let failures = 0;
  let delivered: RTCRtpSynchronizationSource | undefined;
  function syncAdvanced() {
    // A native track can be rendering while its RTCStatsReport is empty.
    // Check the independent playout timestamp again after the server replies.
    try {
      if (typeof receiver.getSynchronizationSources !== 'function') return undefined;
      const latest = receiver.getSynchronizationSources()
        .find(s => s.source !== 1234 && Number.isFinite(s.rtpTimestamp));
      if (!latest) return false;
      const prior = delivered;
      delivered = latest;
      return !prior || latest.source !== prior.source || latest.rtpTimestamp !== prior.rtpTimestamp;
    } catch { return undefined; }
  }

  function checkSilence(row?: ScreenProgress, prior?: ScreenProgress) {
    const now = performance.now();
    if (!probeFlow) return false;
    const changed = !endedSample && row && (!prior || row.ssrc !== prior.ssrc || row.packetsReceived !== prior.packetsReceived ||
      row.framesDecoded !== prior.framesDecoded);
    const advanced = !endedSample && syncAdvanced();
    // When both observation APIs fail there is no evidence of a local stall.
    if (changed || tracks.get(receiver.track)?.hasVideoOutput() || advanced ||
        (statsFailures && advanced === undefined)) {
      confirmed = false;
      lastPacketAt = now;
      failures = 0;
      return false;
    }
    if (confirmed) {
      confirmed = false;
      return true;
    }
    if (probing || now - lastPacketAt < (started ? 1_600 : 2_400) || now < nextProbe) return false;
    const sample = lastPacketAt;
    nextProbe = now + Math.min(30_000, 5_000 * 2 ** failures);
    failures = Math.min(failures + 1, 3);
    probing = true;
    // No packets can also mean an idle source. Only act on positive evidence
    // from the current publisher, rechecking local progress on the next tick.
    void probeFlow().then(active => {
      if (active && !disposed && current() && sample === lastPacketAt) confirmed = true;
    }).catch(() => {}).finally(() => { probing = false; });
    return false;
  }
  let started = false;
  let stalled = 0;
  let statsFailures = 0;
  let lastRequest = -Infinity;
  let requestedAtFrame = -1;
  const check = async () => {
    if (disposed || !current()) return;
    let verifyGap = false;
    try {
      let report: RTCStatsReport | undefined;
      try {
        report = await receiver.getStats();
        statsFailures = 0;
      } catch {
        // A rejected read breaks consecutive counters but need not disable
        // the independent synchronization-source and upstream checks.
        statsFailures++;
      }
      if (disposed || !current()) return;
      const row = report && [...report.values()].find(entry => entry.type === 'inbound-rtp' &&
        entry.kind === 'video' && entry.ssrc !== 1234 &&
        (!entry.trackIdentifier || entry.trackIdentifier === receiver.track.id));
      if (row && (row.framesReceived > 0 || row.framesDecoded > 0 || row.codecId)) started = true;
      const prev = previous;
      previous = row;
      // Chromium can keep advancing the receiver's RTP and decode counters
      // after its output track ends. Check two samples taken after the end,
      // so progress from before an intentional teardown cannot qualify.
      const wasEnded = endedSample;
      endedSample = receiver.track.readyState === 'ended';
      const endedWithInput = endedSample && wasEnded && row && prev && row.ssrc === prev.ssrc &&
        row.timestamp >= prev.timestamp + 250 && row.packetsReceived >= prev.packetsReceived + 3 &&
        (row.framesDecoded > prev.framesDecoded || row.framesReceived > prev.framesReceived) &&
        !tracks.get(receiver.track)?.hasVideoOutput();
      if (nativeOnly) {
        nextHealthCheck = !endedSample && row && row.framesDecoded >= 5 &&
          (!prev || row.ssrc !== prev.ssrc || row.framesDecoded > prev.framesDecoded)
          ? performance.now() + 4_500 : -Infinity;
      }
      if (!endedSample && replaceDecoder) {
        const action = decoder.observe(row, prev);
        if (action === 'replace' && !tracks.get(receiver.track)?.hasVideoOutput()) {
          if (replaceDecoder() !== false) { disposed = true; return; }
        }
        verifyGap = action === 'check';
      }
      // A missing reference packet can block frame assembly for three
      // seconds despite repeated NACKs. The first AV1 temporal-layer change
      // can also forward just the tail of a frame with continuous RTP sequence
      // numbers. In that case the server must confirm the layer change.
      if (!endedSample && requestKeyFrame && row?.framesDecoded > 0 && Number.isFinite(row.framesReceived) &&
          Number.isFinite(row.pliCount) && row.timestamp - lastRequest >= 3_000 &&
          row.framesDecoded !== requestedAtFrame && !tracks.get(receiver.track)?.hasVideoOutput()) {
        const startup = performance.now() - watchingSince < 2_700 &&
          row.framesDecoded === 1 && row.keyFramesDecoded === 1 &&
          row.framesReceived === 1 && row.nackCount >= 0 && row.nackCount <= 3 &&
          row.packetsLost === 0 && row.pliCount === 0;
        const loss = row.packetsLost > 0 && row.nackCount > 0;
        if (startup || loss) {
          if (!prev || prev.ssrc !== row.ssrc) verifyGap = true;
          else if ((startup || row.nackCount > prev.nackCount) && row.pliCount === prev.pliCount) {
            const duration = row.timestamp - prev.timestamp;
            if (duration >= 250 && duration < 1_500 &&
                row.framesReceived === prev.framesReceived && row.framesDecoded === prev.framesDecoded &&
                (startup ? row.nackCount === prev.nackCount && row.packetsReceived >= prev.packetsReceived + 48 :
                  row.packetsReceived >= prev.packetsReceived + 8 && row.nackCount >= prev.nackCount + 2)) {
              requestedAtFrame = row.framesDecoded;
              lastRequest = row.timestamp;
              repairUntil.set(receiver.track, performance.now() + 3_000);
              requestKeyFrame(startup ? 'startup' : 'loss');
            } else if (!startup || prev.framesDecoded !== 1 || row.packetsReceived > prev.packetsReceived)
              verifyGap = true;
          }
        }
      }
      let restart = false;
      if (!endedSample && row && prev && row.ssrc === prev.ssrc && row.packetsReceived >= prev.packetsReceived + 5 &&
          row.pliCount > prev.pliCount && !tracks.get(receiver.track)?.hasVideoOutput()) {
        if (!started && row.framesReceived === 0 && row.framesDecoded === 0 &&
            prev.packetsReceived > 0 && prev.pliCount > 0) restart = true;
        // During playback, require two consecutive populated windows with
        // no network loss, multiple PLIs and at most one new decoded frame each.
        const interval = row.timestamp - prev.timestamp;
        const stuck = started && interval >= 600 && interval < 2_000 &&
          prev.framesDecoded > 0 && row.framesDecoded >= prev.framesDecoded &&
          row.framesDecoded <= prev.framesDecoded + 1 && row.pliCount >= prev.pliCount + 2 &&
          row.packetsReceived >= prev.packetsReceived + 24 &&
          Number.isFinite(row.packetsLost) && row.packetsLost === prev.packetsLost &&
          Number.isFinite(row.nackCount) && row.nackCount === prev.nackCount;
        stalled = stuck ? stalled + 1 : 0;
        if (stalled >= 2) restart = true;
      } else stalled = 0;
      const stopped = progress.sample(row, prev, endedSample || Boolean(tracks.get(receiver.track)?.hasVideoOutput()));
      const silent = endedWithInput || checkSilence(row, prev);
      if (endedSample && !wasEnded) verifyGap = true;
      // The flow check samples two publisher counters 420 ms apart.
      // Revalidate promptly after it returns instead of adding a full second.
      if (probing || (progress.verifying && row && prev &&
          row.packetsReceived - prev.packetsReceived >= 12)) verifyGap = true;
      if (restart || stopped || silent) {
        if (recover(stopped ?? (silent ? 'silent' : 'decoder')) !== false) {
          disposed = true;
          return;
        }
        stalled = 0;
        progress.reset();
      }
    } catch {
      // A transient stats error is not a stalled interval. Do not join the
      // observations on either side of it, or abandon a working watchdog.
      previous = undefined;
      stalled = 0;
      progress.reset();
      lastPacketAt = performance.now();
      confirmed = false;
      statsFailures++;
    }
    if (!disposed && current())
      schedule(verifyGap ? 300 : statsFailures >= 5 ? 5_000 : started ? 1_000 : 700);
  };

  // The synchronization source advances only when a frame is delivered
  // to the track. Wake the existing stats check once on a frozen timestamp.
  // Static screens, occlusion or a slow display alone cannot trigger a PLI.
  let timer: ReturnType<typeof setTimeout>;
  let stamp: number | undefined;
  let checked = false;
  function frozen() {
    try {
      const latest = receiver.getSynchronizationSources().find(s => s.source !== 1234);
      if (!latest || !Number.isFinite(latest.rtpTimestamp)) return false;
      if (stamp !== latest.rtpTimestamp) {
        stamp = latest.rtpTimestamp;
        checked = false;
      } else if (!checked) {
        checked = true;
        return true;
      }
    } catch { /* Keep the normal stats interval. */ }
    return false;
  }
  // Native playback needs no full RTC report while its presentation
  // timestamp advances. Keep occasional decoder checks, and resume the
  // normal repair loop immediately on a missed timestamp or an API error.
  function watchNative() {
    if (disposed || !current()) return;
    const now = performance.now();
    if (receiver.track.readyState === 'ended' || now >= nextHealthCheck || !syncAdvanced()) {
      void check();
      return;
    }
    lastPacketAt = now;
    failures = 0;
    timer = setTimeout(watchNative, 450);
  }
  function schedule(delay: number) {
    if (nativeOnly && delay > 300 && !statsFailures && !probing && !confirmed &&
        typeof receiver.getSynchronizationSources === 'function' && performance.now() < nextHealthCheck) {
      timer = setTimeout(watchNative, 450);
      return;
    }
    if (!requestKeyFrame || delay <= 300 || statsFailures >= 5 || typeof receiver.getSynchronizationSources !== 'function') {
      timer = setTimeout(check, delay);
      return;
    }
    const tick = () => {
      if (disposed || !current()) return;
      delay -= 150;
      if (frozen()) { void check(); return; }
      timer = delay > 150 ? setTimeout(tick, 150) : setTimeout(check, delay);
    };
    timer = setTimeout(tick, 150);
  }
  schedule(850);
  return () => { disposed = true; clearTimeout(timer); };
}
