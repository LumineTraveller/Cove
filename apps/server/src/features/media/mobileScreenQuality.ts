import {
  MOBILE_SCREEN_MAX_FPS,
  MOBILE_SCREEN_MAX_LONG_SIDE,
  MOBILE_SCREEN_MAX_SHORT_SIDE,
  type ScreenDecodeLimit,
} from '@cove/contracts';

const codecs: ReadonlySet<unknown> = new Set(['av1', 'vp9', 'h264', 'vp8']);

function dimension(value: unknown, max = 8192): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

export function parseScreenDecodeLimits(value: unknown): ScreenDecodeLimit[] {
  if (!Array.isArray(value) || value.length > 48) return [];
  return value.filter((item): item is ScreenDecodeLimit => item != null &&
    codecs.has(item.codec) && dimension(item.shortSide) && dimension(item.longSide) &&
    item.shortSide <= item.longSide && dimension(item.fps, 120) && typeof item.hardware === 'boolean');
}

function canDecode(limits: readonly ScreenDecodeLimit[], codec: string, shortSide: number, longSide: number, fps: number) {
  return limits.some(limit => limit.codec === codec && limit.shortSide >= shortSide &&
    limit.longSide >= longSide && limit.fps >= fps);
}

export function chooseMobileScreenQuality(input: {
  codec: string;
  width: unknown;
  height: unknown;
  fps: unknown;
  scalabilityMode?: string;
  producerType: string;
  adaptive: boolean;
  limits: readonly ScreenDecodeLimit[];
}) {
  const { codec, width, height, fps, limits } = input;
  if (!limits.length || !dimension(width) || !dimension(height) || !dimension(fps, 120))
    return { mode: 'original' } as const;
  const shortSide = Math.min(width, height);
  const longSide = Math.max(width, height);
  if (canDecode(limits, codec, shortSide, longSide, fps))
    return { mode: 'original' } as const;

  // The AV1 L1T2 base layer retains the original resolution and half the cadence.
  if (input.producerType === 'svc' && input.scalabilityMode === 'L1T2' &&
      canDecode(limits, codec, shortSide, longSide, Math.ceil(fps / 2)))
    return { mode: 'temporal-layer', temporalLayer: 0 } as const;

  const scale = Math.max(1, shortSide / MOBILE_SCREEN_MAX_SHORT_SIDE, longSide / MOBILE_SCREEN_MAX_LONG_SIDE);
  const mobileCodecs = (['h264', 'vp8'] as const).filter(candidate =>
    canDecode(limits, candidate, Math.ceil(shortSide / scale), Math.ceil(longSide / scale),
      Math.min(fps, MOBILE_SCREEN_MAX_FPS)));
  if (input.adaptive && mobileCodecs.length)
    return { mode: 'mobile', codecs: mobileCodecs } as const;
  return { mode: 'original' } as const;
}
