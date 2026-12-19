import type { types } from 'mediasoup-client';

const DELAY = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

function hasDelay(parameters?: { headerExtensions?: { uri: string }[] }) {
  return parameters?.headerExtensions?.some(item => item.uri === DELAY) === true;
}

/** Scope the process-wide libwebrtc sender option to a negotiated AV1
 * screen. Legacy servers, smooth sharing and phone renditions get the
 * ordinary extension set without our forced playout instruction. */
export function screenPlayoutOffer(
  rtpParameters: types.RtpParameters, appData: types.AppData, supported = false,
) {
  if (!globalThis.window?.coveNativeScreen?.signalPlayout || !hasDelay(rtpParameters))
    return { rtpParameters, appData };
  if (supported && appData.type === 'screen' && appData.smoothPlayback === false &&
      appData.gpuEncoding === true && rtpParameters.codecs[0]?.mimeType.toLowerCase() === 'video/av1')
    return { rtpParameters, appData: { ...appData, immediateScreen: 1 } };
  return {
    rtpParameters: {
      ...rtpParameters, headerExtensions: rtpParameters.headerExtensions?.filter(item => item.uri !== DELAY),
    },
    appData,
  };
}

export function supportsImmediateScreen(audioContext: () => AudioContext) {
  if (!globalThis.window?.coveNativeScreen?.signalPlayout ||
      typeof RTCRtpScriptTransform !== 'function' || typeof AudioDecoder !== 'function' ||
      typeof AudioWorkletNode !== 'function') return false;
  try {
    const output = audioContext();
    return output.sampleRate === 48_000 && !!output.audioWorklet;
  } catch { return false; }
}

export function immediateScreenAccepted(requested: boolean, params: Record<string, unknown>) {
  const parameters = params.rtpParameters as types.RtpParameters | undefined;
  return requested && params.immediateScreen === 1 && params.kind === 'video' &&
    parameters?.codecs?.[0]?.mimeType.toLowerCase() === 'video/av1' && hasDelay(parameters);
}

export type ReceiverMode = 'native' | 'buffered';
export const immediateScreens = new WeakMap<MediaStreamTrack, { restore?: () => void }>();

// A repair can briefly remove the sole video track from a watched stream.
// Only its own live sound track can bridge that gap. A new publication
// or a new watch receives new track objects and inherits no state.
const repairing = new WeakMap<MediaStreamTrack, { video: MediaStreamTrack; attached: boolean; until: number }>();

export function beginScreenVideoRepair(stream: MediaStream | undefined, video: MediaStreamTrack) {
  const audio = stream?.getAudioTracks().find(track => track.readyState === 'live');
  if (!audio || !stream?.getVideoTracks().includes(video)) return;
  const repair = { video, attached: false, until: performance.now() + 1_500 };
  repairing.set(audio, repair);
  return (success = false) => {
    if (repairing.get(audio) !== repair) return;
    const next = success && stream.getVideoTracks().find(track => track !== video && track.readyState === 'live');
    if (!next || !stream.getAudioTracks().includes(audio) || performance.now() >= repair.until) {
      repairing.delete(audio);
      return;
    }
    // The subscription can be acknowledged before the first picture.
    // Allow a partial startup window and two full rate observations.
    // It cannot inherit the old track's permission to detach.
    repairing.set(audio, { video: next, attached: true, until: performance.now() + 2_200 });
  };
}

export function repairingScreenVideo(audio: MediaStreamTrack, previous?: MediaStreamTrack) {
  const repair = repairing.get(audio);
  if (!repair) return false;
  if (audio.readyState !== 'live' || performance.now() >= repair.until ||
      (repair.attached && repair.video.readyState !== 'live')) {
    repairing.delete(audio);
    return false;
  }
  return !previous || (!repair.attached && previous === repair.video);
}

export function keepScreenAudioClock(audio: MediaStreamTrack, following: boolean) {
  if (!following) return repairingScreenVideo(audio);
  if (repairing.get(audio)?.attached) repairing.delete(audio);
  return true;
}
