import { watchPlaybackOutput, type createRemoteAudioOutput } from '../audio/audioDevices';

type Open = NonNullable<Window['coveVoiceOutput']>['open'];
type Output = ReturnType<typeof createRemoteAudioOutput>;

/** Only the member's microphone can use the shorter Windows output clock.
 * Leave Web Audio running behind one gate so losing the device never needs
 * to recreate the subscription or the decoder. */
function tryVoiceDevice(
  output: Output, track: MediaStreamTrack, gate: GainNode, worker: Worker, allowed: (sink: string) => boolean,
  onLost: (stable: boolean) => void,
) {
  const open = window.coveVoiceOutput?.open;
  const context = gate.context as AudioContext & { sinkId?: string | { type: 'none' } };
  if (!open || typeof context.getOutputTimestamp !== 'function') return;
  if (typeof context.sinkId !== 'string') return;
  const sink = context.sinkId;
  if (sink === 'communications' || !allowed(sink)) return;
  let bridge: ReturnType<Open> | undefined;
  let closed = false;
  let active = false;
  let selectedAt = Infinity;
  let slowReports = 0;
  let reported = performance.now();
  let gain = -1;
  const now = () => performance.timeOrigin + performance.now();
  const unwatch = watchPlaybackOutput(context, update);
  const watchdog = setInterval(() => {
    if (!usable()) close();
    else if (performance.now() - reported > (active ? 800 : 3500)) lost();
  }, 200);

  function usable() {
    return !output.closed && track.readyState === 'live' && track.enabled && !track.muted &&
      context.state === 'running' && context.sinkId === sink && allowed(sink);
  }

  function lost() {
    if (closed) return;
    close();
    onLost(performance.now() - selectedAt >= 5000);
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(watchdog);
    unwatch();
    context.removeEventListener('statechange', close);
    context.removeEventListener('sinkchange', close);
    track.removeEventListener('mute', close);
    navigator.mediaDevices?.removeEventListener('devicechange', close);
    try { bridge?.close(); } catch { /* The owning window can already be closing. */ }
    try { worker.postMessage('device-stop'); } catch { /* Already disposed. */ }
    gate.gain.cancelScheduledValues(0);
    gate.gain.setValueAtTime(1, context.currentTime);
  }

  function update(switching = false) {
    if (closed || !bridge) return;
    if (switching || !usable()) return close();
    const level = output.gain.gain.value *
      (output.destination instanceof GainNode ? output.destination.gain.value : 1);
    if (!(level >= 0 && level <= 4)) return close();
    if (gain !== level) bridge.gain(gain = level);
  }

  function report(lead: number | null) {
    if (closed || !bridge) return;
    if (!usable()) return close();
    if (lead == null) return lost();
    if (active) {
      reported = performance.now();
      // The USB clock can stall after the initial handoff. Let the native
      // reset finish, but do not retain it if three fresh measurements
      // confirm the ordinary graph is now substantially faster.
      const position = context.getOutputTimestamp();
      if (!position.contextTime || !position.performanceTime) { slowReports = 0; return; }
      const graph = (context.currentTime - position.contextTime) * 1000 +
        position.performanceTime - performance.now();
      const behind = lead > 35 && graph >= 0 && graph + 8 < lead;
      slowReports = behind ? slowReports + 1 : 0;
      if (slowReports >= 3) lost();
      return;
    }
    // The device clock and the browser clock must agree on exactly when
    // the web path stops. Do not select the helper if it saves no time.
    const stamp = context.getOutputTimestamp();
    if (!stamp.contextTime || !stamp.performanceTime) return;
    const webTime = context.currentTime + .05;
    const at = performance.timeOrigin + stamp.performanceTime + (webTime - stamp.contextTime) * 1000;
    const advance = at - now() - 50;
    if (!Number.isFinite(advance) || advance > 400 || advance < 0) return;
    if (advance < lead + 4) return close();
    update();
    if (closed) return;
    gate.gain.setValueAtTime(0, webTime);
    bridge.enable(at);
    selectedAt = reported = performance.now();
    active = true;
  }

  async function attach() {
    let label = '';
    if (sink) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const found = devices.find(d => d.kind === 'audiooutput' && d.deviceId === sink);
      if (!found?.label) return close();
      label = found.label;
    }
    if (closed || !usable()) return close();
    bridge = open!(label, report);
    const { port1, port2 } = new MessageChannel();
    window.postMessage({ voiceOutput: bridge.ticket }, window.location.protocol === 'file:' ? '*' : location.origin, [port1]);
    worker.postMessage({ device: port2 }, [port2]);
  }

  context.addEventListener('statechange', close);
  context.addEventListener('sinkchange', close);
  navigator.mediaDevices?.addEventListener('devicechange', close);
  track.addEventListener('mute', close);
  void attach().catch(lost);
  return close;
}

/** A failed probe leaves the graph audible. Retry a missing service or a
 * transient endpoint loss on this track, never an unsuitable output clock. */
export function voiceDeviceSession(output: Output, track: MediaStreamTrack, gate: GainNode,
  worker: Worker, allowed: (sink: string) => boolean) {
  const context = gate.context;
  const devices = globalThis.navigator?.mediaDevices;
  let disposed = false;
  let offered = false;
  let stop: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const delays = [90, 350, 1200, 4000];
  const live = () => !disposed && offered && !output.closed && track.readyState === 'live' &&
    track.enabled && !track.muted && context.state === 'running';

  function cancel() {
    clearTimeout(retry);
    retry = undefined;
    stop?.();
    stop = undefined;
  }
  function start() {
    cancel();
    if (!live()) return;
    stop = tryVoiceDevice(output, track, gate, worker, allowed, (stable) => {
      if (stable) attempts = 0;
      if (!live() || attempts >= delays.length || retry) return;
      const wait = stable ? 40 : delays[attempts];
      ++attempts;
      retry = setTimeout(start, wait);
    });
  }
  function changed() {
    cancel();
    attempts = 0;
    if (live()) retry = setTimeout(start, 250);
  }
  context.addEventListener('sinkchange', changed);
  context.addEventListener('statechange', changed);
  track.addEventListener('unmute', changed);
  devices?.addEventListener('devicechange', changed);
  return {
    ready() {
      if (disposed || offered) return;
      offered = true;
      attempts = 0;
      start();
    },
    stop() { offered = false; cancel(); },
    dispose() {
      disposed = true;
      cancel();
      context.removeEventListener('sinkchange', changed);
      context.removeEventListener('statechange', changed);
      track.removeEventListener('unmute', changed);
      devices?.removeEventListener('devicechange', changed);
    },
  };
}
