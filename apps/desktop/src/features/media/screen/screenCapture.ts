export const SCREEN_PRESETS = {
  '540p': { label: '540p 流畅', width: 960, height: 540 },
  '720p': { label: '720p 均衡', width: 1280, height: 720 },
  '1080p': { label: '1080p 清晰', width: 1920, height: 1080 },
  '1440p': { label: '1440p 2K', width: 2560, height: 1440 },
} as const;

export type ScreenPreset = keyof typeof SCREEN_PRESETS;
export const SCREEN_FPS_OPTIONS = [30, 60, 120] as const;
export type ScreenFps = (typeof SCREEN_FPS_OPTIONS)[number];
export type ScreenActivity = 'static' | 'active' | 'motion';

/**
 * 拥塞控制从起播的低码率爬到可用码率需要数秒。此期间若允许
 * maintain-framerate，编码器会降分辨率换帧率，观看端看到的是开头几秒画面
 * 发糊、随后才变清晰。使用 WebRTC 自适应的共享在宽限期内优先保分辨率。
 */
export const SCREEN_RAMP_GRACE_MS = 5_000;

// Override WebRTC's implicit single-stream 2.5 Mbps default; this is a ceiling,
// not a target or minimum. Congestion control still chooses the actual rate.
export const SCREEN_MAX_BITRATE_BPS = 200_000_000;
export const SCREEN_START_BITRATE_BPS = 10_000_000;

// The Windows AV1 path is pinned to Chromium 152. Media Foundation's
// AdjustBitrateToFrameRate multiplies a uint32 bitrate by the configured
// frame rate *before* division. At 120 Hz, 36 Mbps wraps to ~0.21 Mbps.
// Keep the negotiated rate and every later update inside the product range.
export function av1HardwareBitrateLimit(fps: ScreenFps): number {
  return Math.min(SCREEN_MAX_BITRATE_BPS, Math.floor(0xffff_ffff / fps / 100_000) * 100_000);
}

/** Keep Windows AV1 hardware streams inside a realistic quality ceiling so
 * driver rate control cannot overshoot into multi-hundred-Mbps bursts, while
 * remaining safely below Chromium 152's uint32 AdjustBitrateToFrameRate limit. */
export function av1HardwareScreenBitrateCap(
  fps: ScreenFps,
  width: number,
  height: number,
): number {
  const pixels = Math.max(1, Math.round(width) * Math.round(height));
  const tiers: Record<ScreenFps, number> =
    pixels <= 600_000 ? { 30: 10_000_000, 60: 14_000_000, 120: 18_000_000 }
    : pixels <= 1_050_000 ? { 30: 14_000_000, 60: 20_000_000, 120: 26_000_000 }
    : pixels <= 2_304_000 ? { 30: 20_000_000, 60: 28_000_000, 120: 35_700_000 }
    : { 30: 28_000_000, 60: 35_000_000, 120: 35_000_000 };
  return Math.min(av1HardwareBitrateLimit(fps), av1HardwareBitrateLimit(120), tiers[fps]);
}

/** Preferred cadence and optional maximum dimensions, without requesting upscaling. */
export function screenCaptureVideoConstraints(
  maxFps: ScreenFps,
  preset?: ScreenPreset,
  nativeResolution = false,
): MediaTrackConstraints {
  const frameRate = { ideal: maxFps, max: maxFps };
  if (!preset || nativeResolution) return { frameRate };
  const { width, height } = SCREEN_PRESETS[preset];
  return { frameRate, width: { max: width }, height: { max: height } };
}

export interface ScreenEncodingPlan {
  preset: ScreenPreset;
  nativeResolution: boolean;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
  scaleResolutionDownBy: number;
  fps: number;
  hardwareBitrateLimit?: number;
  contentHint: 'detail' | 'motion';
  degradationPreference: RTCDegradationPreference | 'maintain-framerate-and-resolution';
}

export interface ScreenRtpEncodingParameters {
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
}

export function screenEncodingProfile(maxFps: ScreenFps, activity: ScreenActivity) {
  if (activity === 'static') return { fps: 15 };
  // Any changing content may use the user's selected cadence. Small windows
  // should not require >12% of the screen to change to unlock the selected FPS.
  return { fps: maxFps };
}

function positiveDimension(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function evenFloor(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

/**
 * 桌面捕获轨道可以保留显示器原生分辨率；画质档位约束的是编码输出。
 * 使用一个统一缩放因子把画面完整装入档位边界，不裁剪、不拉伸，也不放大
 * 低于档位分辨率的窗口。
 */
export function createScreenEncodingPlan({
  preset,
  maxFps,
  activity,
  sourceWidth,
  sourceHeight,
  nativeResolution = false,
  rampGuard = false,
  gpuEncoding = false,
  gameMode = false,
}: {
  preset: ScreenPreset;
  maxFps: ScreenFps;
  activity: ScreenActivity;
  sourceWidth?: number;
  sourceHeight?: number;
  nativeResolution?: boolean;
  rampGuard?: boolean;
  gpuEncoding?: boolean;
  gameMode?: boolean;
}): ScreenEncodingPlan {
  const definition = SCREEN_PRESETS[preset];
  const width = positiveDimension(sourceWidth, definition.width);
  const height = positiveDimension(sourceHeight, definition.height);
  const scaleResolutionDownBy = nativeResolution
    ? 1
    : Math.max(1, width / definition.width, height / definition.height);
  const profile = screenEncodingProfile(maxFps, activity);
  const outputWidth = nativeResolution ? Math.round(width) : evenFloor(width / scaleResolutionDownBy);
  const outputHeight = nativeResolution ? Math.round(height) : evenFloor(height / scaleResolutionDownBy);

  return {
    preset,
    nativeResolution,
    sourceWidth: width,
    sourceHeight: height,
    outputWidth,
    outputHeight,
    scaleResolutionDownBy,
    fps: profile.fps,
    ...(gpuEncoding ? { hardwareBitrateLimit: av1HardwareScreenBitrateCap(maxFps, outputWidth, outputHeight) } : {}),
    contentHint: activity === 'motion' && !gameMode ? 'motion' : 'detail',
    degradationPreference: gpuEncoding
      ? 'maintain-framerate-and-resolution'
      : !nativeResolution && activity === 'motion' && !rampGuard && !gameMode
        ? 'maintain-framerate'
        : 'maintain-resolution',
  };
}

/**
 * RTC stats 中的实际编码尺寸允许有极小的偶数对齐误差，但不能越过档位计划。
 * 缺少统计样本时返回 null，避免把“尚未采样”误报成缩放失败。
 */
export function isScreenEncodingWithinPlan(
  actualWidth: number | null | undefined,
  actualHeight: number | null | undefined,
  plan: ScreenEncodingPlan | null | undefined,
  tolerance = 4,
): boolean | null {
  if (!plan || !actualWidth || !actualHeight) return null;
  return (
    actualWidth <= plan.outputWidth + tolerance && actualHeight <= plan.outputHeight + tolerance
  );
}

export function screenEncodingPlanLabel(withinPlan: boolean | null): string {
  return withinPlan == null ? '未知' : withinPlan ? '正常' : '超过档位';
}

/** The same hardware encoder can retain its original configuration through
 * static content, an FPS change or a track replacement. Never raise a known
 * hardware ceiling until a new encoder is negotiated. */
export function toScreenRtpEncoding(plan: ScreenEncodingPlan, previous?: number): ScreenRtpEncodingParameters {
  let maxBitrate = plan.hardwareBitrateLimit ?? SCREEN_MAX_BITRATE_BPS;
  if (plan.hardwareBitrateLimit && previous && previous < maxBitrate &&
      SCREEN_FPS_OPTIONS.some(fps => previous === av1HardwareBitrateLimit(fps))) maxBitrate = previous;
  return {
    maxBitrate,
    maxFramerate: plan.fps,
    scaleResolutionDownBy: plan.scaleResolutionDownBy,
  };
}

/** 调档时覆盖旧上限，保留 transactionId、RID 与 active 等发送参数。 */
export function withScreenEncodingPlan(
  parameters: RTCRtpSendParameters,
  plan: ScreenEncodingPlan,
): RTCRtpSendParameters {
  return {
    ...parameters,
    encodings: parameters.encodings.map((encoding) => {
      return { ...encoding, ...toScreenRtpEncoding(plan, encoding.maxBitrate) };
    }),
    // The desktop GPU path requires Chromium 152, which supports the newer
    // WebRTC value even though the bundled TypeScript DOM declarations lag.
    degradationPreference: plan.degradationPreference as RTCDegradationPreference,
  };
}
