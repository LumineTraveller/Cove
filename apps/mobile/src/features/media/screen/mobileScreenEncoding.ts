import type { Device, types as MsTypes } from 'mediasoup-client';

type Dimensions = { width?: number; height?: number };
const SCREEN_FPS = 30;

// Device.sendRtpCapabilities is derived from the ordinary camera PC. Only
// the dedicated projection PC can also offer our software AVC encoder.
const routerAvc = new WeakMap<Device, MsTypes.RtpCodecCapability>();

export function canUseScreenAvc(codec: MsTypes.RtpCodecCapability) {
  return codec.mimeType.toLowerCase() === 'video/h264' &&
    Number(codec.parameters?.['packetization-mode']) === 1 &&
    /^42e0[0-9a-f]{2}$/i.test(String(codec.parameters?.['profile-level-id']));
}

export function rememberScreenRouter(device: Device, capabilities: MsTypes.RtpCapabilities) {
  const avc = capabilities.codecs?.find(canUseScreenAvc);
  if (avc) routerAvc.set(device, avc);
  else routerAvc.delete(device);
}

export function routerSupportsScreenAvc(device: Device | null) {
  return !!device && routerAvc.has(device);
}

export function screenSenderCodecs(device: Device, softwareAvc = false) {
  const codecs = device.sendRtpCapabilities?.codecs ?? device.rtpCapabilities?.codecs ?? [];
  const additional = softwareAvc && routerAvc.get(device);
  return additional && !codecs.some(canUseScreenAvc) ? [...codecs, additional] : codecs;
}

function pixelCount({ width, height }: Dimensions) {
  return width && height && width > 0 && height > 0 &&
    Number.isFinite(width * height) ? width * height : 0;
}

// The native software VP8 encoder cannot sustain high-density portrait screens.
// Preserve the existing order on small captures and servers without AV1.
export function screenCodecOrder(size: Dimensions, surfaceCodecs: string[] = []) {
  const order = pixelCount(size) >= 1920 * 1080
    ? ['av1', 'vp8', 'vp9']
    : ['vp8', 'av1', 'vp9'];
  const accelerated = new Set(surfaceCodecs);
  return order.sort((a, b) => Number(accelerated.has(b)) - Number(accelerated.has(a)));
}

// SDP x-google limits are in kbit/s. Do not impose a floor on the congestion
// controller. The screen connection has its own estimate, separate from voice.
export function mobileScreenBitrates(size: Dimensions, codec: string) {
  const pixels = pixelCount(size) || 1920 * 1080;
  const avc = codec.toLowerCase() === 'video/h264';
  const steps = Math.ceil(pixels * SCREEN_FPS * (avc ? 0.105 : 0.05) / 500000);
  const cap = Math.min(avc ? 16000 : 6500, Math.max(2500, steps * 500));
  return {
    videoGoogleStartBitrate: Math.min(avc ? 5000 : 3000, Math.round(cap * 0.55)),
    videoGoogleMaxBitrate: cap,
  };
}

export async function configureScreenSender(
  sender: MsTypes.Producer['rtpSender'],
  maxKbps: number,
) {
  if (!sender?.getParameters || !sender.setParameters) return;
  const parameters = sender.getParameters();
  if (parameters.encodings.length !== 1) return;
  // react-native-webrtc needs its original parameter objects to serialize the
  // native DISABLED enum. This only disables source adaptation, not WebRTC BWE.
  Object.assign(parameters, { degradationPreference: 'disabled' });
  Object.assign(parameters.encodings[0], {
    maxBitrate: maxKbps * 1000,
    maxFramerate: SCREEN_FPS,
    scaleResolutionDownBy: 1,
  });
  try {
    await sender.setParameters(parameters);
    // Some RN builds resolve even when the native sender rejected an update.
    if (String(sender.getParameters().degradationPreference) === 'disabled') return;
  } catch {
    // Older versions may expose maintain-resolution but not DISABLED.
  }
  const retry = sender.getParameters();
  if (retry.encodings.length !== 1) return;
  retry.degradationPreference = 'maintain-resolution';
  Object.assign(retry.encodings[0], { maxFramerate: SCREEN_FPS, scaleResolutionDownBy: 1 });
  await sender.setParameters(retry);
}
