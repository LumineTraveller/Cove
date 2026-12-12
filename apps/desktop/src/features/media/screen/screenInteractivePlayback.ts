import { ScreenOutputClock } from './screenFrameCadence';
import type { createRemoteAudioOutput } from '../audio/audioDevices';

type SoundOutput = ReturnType<typeof createRemoteAudioOutput>;
type FrameTrack = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
type Generator = new (options: { kind: 'video' }) => FrameTrack;
type ReceiverStart = { output: WritableStream<VideoFrame> } | { audio: MessagePort; measure: boolean } | { paced: MessagePort };
type Observer = (event: 'unavailable' | 'video') => void;
interface Receiver {
  start(options: ReceiverStart, callback: Observer): () => void;
  output?: SoundOutput;
  resumed: Set<() => void>;
  hasVideoOutput: () => boolean;
}

const tracks = new WeakMap<MediaStreamTrack, Receiver>();
const modules = new WeakMap<BaseAudioContext, Promise<void>>();
const firstFrame = new WeakMap<MediaStream, () => void>();

function onScreenFlow(track: MediaStreamTrack | undefined, onResume: () => void) {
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
  let exhausted = false;
  let retries = 0;
  let disposed = false;
  let worked = false;
  let probe = false;
  let timer: ReturnType<typeof setTimeout>;
  const live = () => tracks.every(track => !track || track.readyState === 'live');
  const activate = () => {
    if (disposed || !live()) return;
    let activeAt: number | undefined;
    release = begin(() => { activeAt = performance.now(); }, () => {
      if (disposed || !live()) return;
      const duration = activeAt === undefined ? 0 : performance.now() - activeAt;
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
  const unwatch = tracks.map(track => onScreenFlow(track, recovery));
  for (const track of tracks) track?.addEventListener('unmute', recovery);
  globalThis.document?.addEventListener('visibilitychange', visibility);
  timer = setTimeout(activate, delay);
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
async function supportsInteractiveVideo() {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      VideoDecoder.isConfigSupported({
        codec: 'av01.0.08M.08', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
      }).then(result => result.supported === true),
      new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), 400); }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

/** Install only on supported screen consumers, before the first RTP packet.
 * The receiver and its original track remain the authoritative stream. */
export async function prepareScreenReceiver(kind: string, parameters: unknown) {
  const codec = (parameters as { codecs?: RTCRtpCodec[] } | undefined)?.codecs?.[0];
  if (!codec || !generator() || typeof RTCRtpScriptTransform !== 'function' ||
      typeof Worker !== 'function' || typeof VideoDecoder !== 'function') return;
  const mime = codec.mimeType?.toLowerCase();
  if (kind === 'video' ? mime !== 'video/av1' : mime !== 'audio/opus' ||
    codec.clockRate !== 48_000 || typeof AudioDecoder !== 'function' || typeof AudioWorkletNode !== 'function')
    return;

  let worker: Worker | undefined;
  try {
    if (kind === 'video' && !await supportsInteractiveVideo()) return;
    worker = new Worker(new URL('./screenReceiverWorker.ts', import.meta.url), {
      type: 'module', name: 'cove-screen-receiver',
    });
    const endpoint = worker;
    // A missing worker in an older bundle must not intercept the native stream.
    const ready = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 400);
      endpoint.onmessage = ({ data }) => { clearTimeout(timer); resolve(data === 'ready'); };
      endpoint.onerror = () => { clearTimeout(timer); resolve(false); };
    });
    if (!ready) { worker.terminate(); return; }

    let owner: MediaStreamTrack | undefined;
    let attached: RTCRtpReceiver | undefined;
    let transform: RTCRtpScriptTransform | undefined;
    let relay: Worker | undefined;
    let disposed = false;
    let failed = false;
    let generation = 0;
    let delivering = false;
    let observer: Observer | undefined;
    const receiver: Receiver = {
      resumed: new Set(),
      hasVideoOutput: () => delivering && !failed,
      start(options, onEvent) {
        if (disposed || failed || !attached || observer) throw new Error('Screen receiver unavailable');
        const id = ++generation;
        observer = onEvent;
        const transfer = 'output' in options ? options.output : 'audio' in options ? options.audio : options.paced;
        try { endpoint.postMessage({ id, ...options }, [transfer]); }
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
      else if (data === 'flow') receiver.resumed.forEach(resume => resume());
      else if (data.id === generation) {
        delivering = data.type === 'video';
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
          transform = new RTCRtpScriptTransform(endpoint, { kind });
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

/** Keep the original receiver connected if the hardware decoder cannot start. */
export function startScreenResync(track: MediaStreamTrack, port: MessagePort, interrupted: () => void) {
  const receiver = tracks.get(track);
  if (!receiver) return;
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
  const timeout = setTimeout(fail, 3_000);

  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    try { releaseClock?.(); } catch { /* Playback cleanup is independent of Windows timers. */ }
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
        clock.observe(data, context as AudioContext, outputDelay(context));
        return;
      }
      if (data === 'recovering') {
        clock = new ScreenOutputClock();
        recovering?.();
        return;
      }
      if (data !== 'ready') { fail(); return; }
      clearTimeout(timeout);
      onReady({
        select() { if (active) node?.port.postMessage('select'); },
        outputDelay: () => active ? outputDelay(context) : undefined,
        targetAge: () => active ? clock.target(context as AudioContext, outputDelay(context)) : undefined,
      });
    };
    restore = output.insertProcessor(node);
    if (!restore) { fail(); return; }
    // A hidden Windows renderer can consume only 10 ms every 15.6 ms.
    // Acquire the clock before the first packet, not after filling the queue.
    try { releaseClock = globalThis.window?.coveScreenShareActivity?.acquireAudioClock?.(); }
    catch { /* Clock recovery in the worklet also covers older builds. */ }
    const channel = new MessageChannel();
    node.port.postMessage({ input: channel.port1 }, [channel.port1]);
    stopDecoder = receiver.start({ audio: channel.port2, measure }, fail);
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
  if (!video || !Track) return;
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

/** The browser can stop assembling video before the first frame or after
 * initial success. Only resubscribe if packets continue and repeated keyframe
 * requests are not restoring playback. Never disturb a working second path. */
export function guardScreenVideo(
  receiver: RTCRtpReceiver,
  current: () => boolean,
  recover: () => void,
) {
  let disposed = false;
  type Progress = {
    ssrc: number; packetsReceived: number; pliCount: number; framesDecoded: number;
    framesReceived: number; packetsLost: number; nackCount: number; timestamp: number;
  };
  let previous: Progress | undefined;
  let started = false;
  let stalled = 0;
  let samples = 0;
  let statsFailures = 0;
  const check = async () => {
    if (disposed || !current()) return;
    try {
      const report = await receiver.getStats();
      if (disposed || !current()) return;
      statsFailures = 0;
      const row = [...report.values()].find(entry => entry.type === 'inbound-rtp' &&
        entry.kind === 'video' && entry.ssrc !== 1234 &&
        (!entry.trackIdentifier || entry.trackIdentifier === receiver.track.id));
      if (row && (row.framesReceived > 0 || row.framesDecoded > 0 || row.codecId)) started = true;
      const prev = previous;
      previous = row;
      let restart = false;
      if (row && prev && row.ssrc === prev.ssrc && row.packetsReceived >= prev.packetsReceived + 5 &&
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
      if (restart) {
        disposed = true;
        recover();
        return;
      }
    } catch {
      // A transient stats error is not a stalled interval. Do not join the
      // observations on either side of it, or abandon a working watchdog.
      previous = undefined;
      stalled = 0;
      if (++statsFailures >= 5) return;
    }
    if (!disposed && current() && (started || ++samples < 5))
      timer = setTimeout(check, started ? 1_000 : 700);
  };
  let timer = setTimeout(check, 850);
  return () => { disposed = true; clearTimeout(timer); };
}
