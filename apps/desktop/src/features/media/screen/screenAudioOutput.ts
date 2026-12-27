import { watchPlaybackOutput, type createRemoteAudioOutput } from '../audio/audioDevices';
import { keepScreenAudioClock } from '../transport/screenPlayout';

type Output = ReturnType<typeof createRemoteAudioOutput>;
type Open = NonNullable<NonNullable<Window['coveScreenShareActivity']>['openScreenOutput']>;
type Report = Parameters<Parameters<Open>[0]>[0];
const fade = 5;
const lead = 125;
const active = new WeakMap<AudioContext, () => void>();

function usable(context: AudioContext, output: Output, probing = true) {
  return !output.closed && context.state === 'running' && context.sampleRate === 48_000 &&
    (context as AudioContext & { sinkId?: unknown }).sinkId === '' &&
    (!probing || context.baseLatency + context.outputLatency >= 0.030) &&
    typeof context.getOutputTimestamp === 'function' && output.deviceOutput?.allowed() === true;
}

// Convert a requested time at the endpoint to the still-unrendered part of
// the Web Audio graph. Neither currentTime nor IPC arrival is a playout time.
function renderAt(context: AudioContext, at: number) {
  const { contextTime, performanceTime } = context.getOutputTimestamp();
  if (!contextTime || !performanceTime || Math.abs(performance.now() - performanceTime) > 100) return;
  const time = contextTime + (at - performance.timeOrigin - performanceTime) / 1000;
  if (time > context.currentTime + .02 && time < context.currentTime + .25) return time;
}

/** Probe the already selected Windows default endpoint with silent buffers.
 * Keep the normal decoder, mixer and concealment running through handover.
 * Any failure here is local to playback; the RTP receiver stays attached. */
export function openScreenSpeaker(
  track: MediaStreamTrack, output: Output, webTarget: () => number | undefined,
  setWebClock?: (origin?: number) => void,
  recovery?: { gate?: GainNode; measured?: boolean; lost: (wasStable: boolean) => void },
) {
  const open = globalThis.window?.coveScreenShareActivity?.openScreenOutput;
  if (!open) return;
  const context = output.source.context as AudioContext;
  const slowClock = recovery?.measured && (webTarget() ?? 0) >= 50;
  if (!usable(context, output, !slowClock) || active.has(context)) return;
  const gate = recovery?.gate ?? context.createGain();
  const channel = new MessageChannel();
  const input = channel.port1;
  const master = output.destination === context.destination ? undefined : output.destination as GainNode;
  const level = () => output.gain.gain.value * (master?.gain.value ?? 1);
  const now = () => performance.timeOrigin + performance.now();
  let bridge: ReturnType<Open> | undefined;
  let checking = false;
  let verified = false;
  let selected = false;
  let disposed = false;
  let webRecovery: (() => void) | undefined;
  let releasing = false;
  let interrupted = false;
  let enabledAt = Infinity;
  let goal: number | undefined;
  let handoffLimit = 120;
  let reference: { packet: number; playedAt: number; sampleTime?: number } | undefined;
  let late = 0;
  let waitingForClock = 0;
  let volume = 0;
  let gaps = 0;
  let lastReport = now();
  const watchdog = setInterval(() => {
    if (selected && now() - lastReport > 600) { interrupted = true; close(); }
  }, 150);
  const ages: number[] = [];
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const devices = globalThis.navigator?.mediaDevices;

  function close() {
    if (disposed) return;
    disposed = true;
    active.delete(context);
    if (selected) { try { setWebClock?.(); } catch { /* The worklet may have ended. */ } }
    clearInterval(watchdog);
    clearTimeout(deadline);
    unsubscribe?.();
    track.removeEventListener('ended', close);
    track.removeEventListener('mute', close);
    context.removeEventListener('sinkchange', close);
    context.removeEventListener('statechange', close);
    devices?.removeEventListener('devicechange', close);
    try { bridge?.close(); } catch { /* The main process also expires stalled writers. */ }
    input.close();
    try {
      gate.gain.cancelScheduledValues(0);
      gate.gain.setValueAtTime(1, context.currentTime);
    } catch { /* The audio graph can close first. */ }
    const notify = webRecovery;
    webRecovery = undefined;
    notify?.();
    if (interrupted) recovery?.lost(selected && now() - enabledAt > 15_000);
  }

  function update(switching = false) {
    if (disposed) return;
    try {
      if (switching || !usable(context, output, false) || track.readyState !== 'live' || !track.enabled) return close();
      const value = level();
      if (selected && value !== volume) bridge?.gain(volume = value);
    } catch { close(); }
  }

  function handoffLead() {
    // Muting Web Audio earlier than its already rendered device queue
    // cannot work. Keep the fade ahead of that queue on slow endpoints.
    return Math.max(lead, Math.min(275, (webTarget() ?? 0) + 48));
  }

  function retire(congested = false) {
    interrupted ||= congested;
    if (!selected || releasing || now() < enabledAt + fade) return close();
    const duration = handoffLead();
    let at = now() + duration;
    let release: number | undefined;
    if (congested) {
      // Map the earliest safely schedulable web quantum back to the
      // endpoint. A fixed handoff delay can outlast the PCM still in flight.
      const { contextTime, performanceTime } = context.getOutputTimestamp();
      if (contextTime && performanceTime && Math.abs(performance.now() - performanceTime) <= 100) {
        const time = context.currentTime + .008;
        const switchAt = performance.timeOrigin + performanceTime + (time - contextTime) * 1_000;
        const ahead = switchAt - now();
        if (ahead >= 35 && ahead < duration) {
          at = switchAt;
          release = time;
        }
      }
    }
    release ??= renderAt(context, at);
    if (!release) return close();
    releasing = true;
    bridge?.retire(at + fade);
    gate.gain.setValueAtTime(0, release);
    gate.gain.linearRampToValueAtTime(1, release + fade / 1000);
    deadline = setTimeout(close, duration + fade + 40);
  }

  function report(data: Report) {
    if (disposed || releasing) return;
    try {
      if (!data) { interrupted = true; return close(); }
      if (data === 'congestion') return retire(true);
      update();
      if (disposed) return;
      lastReport = now();
      // A switch to native smooth playback or picture-in-picture transfers
      // sync back to the browser. Fade to its already playing audio graph.
      if (selected || verified) {
        const following = output.deviceOutput?.canFollow() === true;
        if (selected ? !keepScreenAudioClock(track, following) : !following) return retire();
      }
      // An already queued web stream can be substantially longer than
      // the muted device probe. Keep the verified web deadline until the
      // helper reports the first *audible* packet on the aligned cursor.
      if (selected && data.ready && data.gaps === gaps && lastReport < enabledAt + 15) return;
      if (!data.ready || data.gaps !== gaps || !(data.age > 0 && data.age <= handoffLimit)) {
        if (selected) return retire(data.gaps !== gaps);
        ages.length = 0;
        gaps = data.gaps;
        return;
      }
      if (!checking && output.deviceOutput) {
        // Layer negotiation may finish after this silent device probe.
        // Wait inside the original six-second deadline for a live clock.
        if (!output.deviceOutput.canFollow()) return;
        checking = true;
        void output.deviceOutput.verify().then(ok => {
          if (!ok) { interrupted = true; close(); }
          else verified = true;
        }, close);
      }
      // The measured WASAPI clock already covers the render quantum. The
      // first sample originated one Opus packet before publication.
      ages.push(data.age + 10);
      if (ages.length < 5) return;
      if (ages.length > 5) ages.shift();
      const target = [...ages].sort((a, b) => a - b)[2];
      const web = webTarget();
      if (selected) {
        // During the handoff the two devices deliberately start at the
        // same media time. Allow bounded clock recovery to use the saving.
        // A single engine-period change resets the web clock's five
        // samples. While the endpoint itself is healthy, let that clock
        // settle. Real device changes and endpoint failures close directly.
        if (web === undefined) {
          // While the worklet is explicitly re-priming, there is no
          // verified Web Audio clock to switch to. Follow fresh device
          // reports until recovery. The same watchdog, gain, endpoint,
          // congestion and pacing checks still apply on every report.
          if (webRecovery) waitingForClock = 0;
          else {
            waitingForClock ||= lastReport;
            if (lastReport - waitingForClock > 2_000) {
              interrupted = true;
              return retire();
            }
          }
          goal = target;
          late = 0;
          return;
        }
        waitingForClock = 0;
        if (target < 105) handoffLimit = 120;
        const tolerance = lastReport - enabledAt < 30_000 ? 8 : -4;
        late = target > web + tolerance ? late + 1 : 0;
        if (late >= 3) return retire();
        goal = target;
        return;
      }
      // A fast Web Audio device needs no alternative. Demand sustained
      // headroom, without trading a warm web graph for an unknown sink.
      if (!verified || !bridge || !reference || web === undefined || target > web - 8 ||
          lastReport - reference.playedAt > 300 ||
          Math.max(...ages) - Math.min(...ages) > 15 || track.muted) return;
      const at = now() + handoffLead();
      const mute = renderAt(context, at);
      if (!mute) return;
      bridge.enable(volume = level(), at, reference.packet, reference.playedAt);
      if (reference.sampleTime !== undefined)
        setWebClock?.(reference.playedAt - reference.sampleTime * 1_000);
      gate.gain.setValueAtTime(1, mute);
      gate.gain.linearRampToValueAtTime(0, mute + fade / 1000);
      enabledAt = at;
      handoffLimit = Math.min(235, Math.max(120, web + 15));
      goal = web;
      ages.length = 0;
      selected = true;
      clearTimeout(deadline);
    } catch { close(); }
  }

  try {
    active.set(context, close);
    track.addEventListener('ended', close);
    track.addEventListener('mute', close);
    context.addEventListener('statechange', close);
    context.addEventListener('sinkchange', close);
    devices?.addEventListener('devicechange', close);
    unsubscribe = watchPlaybackOutput(context, update);
    // A single port belongs to this receiver generation only.
    deadline = setTimeout(() => {
      // A re-priming worklet or an interrupted verification can miss the
      // silent window. Keep the six-second limit and use the receiver's
      // bounded retry budget only if the alternate path is still useful.
      const web = webTarget();
      const incomplete = !verified || ages.length < 5 || !reference || now() - reference.playedAt > 300;
      interrupted = (checking ? web === undefined || (incomplete && web >= 50) :
        (web ?? 0) >= 90 && output.deviceOutput?.canFollow() === true) &&
        !output.closed && track.readyState === 'live' && !track.muted;
      close();
    }, 6_000);
    bridge = open(report);
    if (disposed) { bridge.close(); return; }
    const target = window.origin === 'null' || window.location.protocol === 'file:' ? '*' : window.origin;
    window.postMessage({ screenOutput: bridge.ticket }, target, [input]);
    return {
      port: channel.port2, gate, close,
      // The warm browser path can restart its own sample clock after a
      // scheduler stall. Keep an independently healthy endpoint on air.
      coverWebRecovery(onUnavailable: () => void) {
        // A startup burst can briefly re-prime the worklet while the
        // independent endpoint is still silent. Keep the original probe
        // deadline and require a new reference before any handoff.
        if (!disposed && !selected) {
          ages.length = 0;
          reference = undefined;
          return false;
        }
        if (disposed || releasing || now() < enabledAt + fade || now() - lastReport > 300) {
          close();
          return false;
        }
        webRecovery = onUnavailable;
        return true;
      },
      webReady() { webRecovery = undefined; },
      stamp(packet: number, playedAt: number, sampleTime?: number) {
        if (disposed || releasing) return;
        if (!selected) reference = { packet, playedAt, sampleTime };
        else if (sampleTime !== undefined) setWebClock?.(playedAt - sampleTime * 1_000);
      },
      targetAge: () => !disposed && now() >= enabledAt ? goal : undefined,
    };
  } catch {
    close();
    channel.port2.close();
    return;
  }
}
