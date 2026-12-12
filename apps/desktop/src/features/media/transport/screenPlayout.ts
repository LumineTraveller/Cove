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
