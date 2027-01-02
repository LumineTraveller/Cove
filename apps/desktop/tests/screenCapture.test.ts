import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createScreenEncodingPlan,
  av1HardwareBitrateLimit,
  av1HardwareScreenBitrateCap,
  isScreenEncodingWithinPlan,
  screenEncodingPlanLabel,
  screenCaptureVideoConstraints,
  SCREEN_FPS_OPTIONS,
  SCREEN_PRESETS,
  SCREEN_RAMP_GRACE_MS,
  SCREEN_START_BITRATE_BPS,
  toScreenRtpEncoding,
  withScreenEncodingPlan,
  type ScreenActivity,
  type ScreenPreset,
} from '../src/features/media/screen/screenCapture';

test('1080p keeps a 16:10 source inside 1920x1080 without cropping', () => {
  const plan = createScreenEncodingPlan({
    preset: '1080p',
    maxFps: 60,
    activity: 'motion',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });

  assert.equal(plan.outputWidth, 1728);
  assert.equal(plan.outputHeight, 1080);
  assert.ok(Math.abs(plan.scaleResolutionDownBy - (1600 / 1080)) < 0.000_001);
  assert.equal(plan.fps, 60);
  assert.equal(plan.degradationPreference, 'maintain-framerate');
  assert.deepEqual(toScreenRtpEncoding(plan), {
    maxBitrate: 200_000_000,
    maxFramerate: 60,
    scaleResolutionDownBy: 1600 / 1080,
  });
});

test('720p turns a 2560x1600 desktop into a bounded 1152x720 RTP stream', () => {
  const plan = createScreenEncodingPlan({
    preset: '720p',
    maxFps: 30,
    activity: 'active',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });

  assert.equal(plan.outputWidth, 1152);
  assert.equal(plan.outputHeight, 720);
  assert.ok(Math.abs(plan.scaleResolutionDownBy - (1600 / 720)) < 0.000_001);
  assert.equal(plan.fps, 30);
});

test('1440p keeps a 4K screen at 2560x1440 and 60 FPS with a 200 Mbps ceiling', () => {
  const plan = createScreenEncodingPlan({
    preset: '1440p',
    maxFps: 60,
    activity: 'motion',
    sourceWidth: 3840,
    sourceHeight: 2160,
  });

  assert.equal(plan.outputWidth, 2560);
  assert.equal(plan.outputHeight, 1440);
  assert.equal(plan.scaleResolutionDownBy, 1.5);
  assert.equal(plan.fps, 60);
  assert.deepEqual(toScreenRtpEncoding(plan), {
    maxBitrate: 200_000_000,
    maxFramerate: 60,
    scaleResolutionDownBy: 1.5,
  });
});

test('a window below the selected preset is never enlarged', () => {
  const plan = createScreenEncodingPlan({
    preset: '1080p',
    maxFps: 30,
    activity: 'static',
    sourceWidth: 1280,
    sourceHeight: 800,
  });

  assert.equal(plan.outputWidth, 1280);
  assert.equal(plan.outputHeight, 800);
  assert.equal(plan.scaleResolutionDownBy, 1);
  assert.equal(plan.fps, 15);
});

test('every preset, frame-rate and activity overrides the implicit 2.5 Mbps default', () => {
  for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[]) {
    for (const maxFps of SCREEN_FPS_OPTIONS) {
      for (const activity of ['static', 'active', 'motion'] as ScreenActivity[]) {
        const plan = createScreenEncodingPlan({ preset, maxFps, activity });
        const encoding = toScreenRtpEncoding(plan);
        assert.equal(encoding.maxBitrate, 200_000_000, `${preset}/${maxFps}/${activity}`);
        assert.equal(encoding.maxFramerate, activity === 'static' ? 15 : maxFps);
        assert.equal(encoding.scaleResolutionDownBy, 1);
      }
    }
  }
});

test('the Windows AV1 bitrate product never wraps, even at 120 FPS or while a desktop is idle', () => {
  for (const maxFps of SCREEN_FPS_OPTIONS) {
    const limit = av1HardwareBitrateLimit(maxFps);
    assert.equal(limit, { 30: 143_100_000, 60: 71_500_000, 120: 35_700_000 }[maxFps]);
    assert.equal((limit * maxFps) >>> 0, limit * maxFps);
    assert.ok((limit + 100_000) * maxFps > 0xffff_ffff);
  }
  const expected: Record<ScreenPreset, Record<30 | 60 | 120, number>> = {
    '540p': { 30: 10_000_000, 60: 14_000_000, 120: 18_000_000 },
    '720p': { 30: 14_000_000, 60: 20_000_000, 120: 26_000_000 },
    '1080p': { 30: 20_000_000, 60: 28_000_000, 120: 35_700_000 },
    '1440p': { 30: 28_000_000, 60: 35_000_000, 120: 35_000_000 },
  };
  for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[]) {
    for (const maxFps of SCREEN_FPS_OPTIONS) {
      for (const activity of ['static', 'active', 'motion'] as const) {
        const plan = createScreenEncodingPlan({ maxFps, preset, activity, gpuEncoding: true, gameMode: true });
        const { maxBitrate, maxFramerate, scaleResolutionDownBy } = toScreenRtpEncoding(plan);
        assert.equal(maxBitrate, expected[preset][maxFps], `${preset}/${maxFps}/${activity}`);
        assert.equal((maxBitrate * 120) >>> 0, maxBitrate * 120, `${preset}/${maxFps}/${activity}`);
        assert.equal(maxFramerate, activity === 'static' ? 15 : maxFps);
        assert.equal(scaleResolutionDownBy, 1);
      }
    }
  }
  const native4k = createScreenEncodingPlan({
    maxFps: 60, preset: '1080p', activity: 'motion',
    sourceWidth: 3840, sourceHeight: 2160, nativeResolution: true, gpuEncoding: true,
  });
  assert.equal(toScreenRtpEncoding(native4k).maxBitrate, 35_000_000);
  const scaled16x10 = createScreenEncodingPlan({
    maxFps: 60, preset: '1080p', activity: 'motion',
    sourceWidth: 2560, sourceHeight: 1600, gpuEncoding: true,
  });
  assert.equal(toScreenRtpEncoding(scaled16x10).maxBitrate, 28_000_000);
  assert.equal(av1HardwareScreenBitrateCap(120, 1920, 1080), 35_700_000);
  assert.equal(av1HardwareScreenBitrateCap(60, 1920, 1200), 28_000_000);
});

test('changing frame rate keeps the hardware encoder safe until renegotiation', () => {
  const plan = (maxFps: 30 | 120, gpuEncoding = true) =>
    createScreenEncodingPlan({ maxFps, preset: '1440p', activity: 'motion', gpuEncoding });
  const original = { encodings: [{ maxBitrate: 2_500_000 }] } as RTCRtpSendParameters;
  const initial = withScreenEncodingPlan(original, plan(30));
  assert.equal(initial.encodings[0].maxBitrate, 28_000_000);
  const faster = withScreenEncodingPlan(initial, plan(120));
  assert.equal(faster.encodings[0].maxBitrate, 35_000_000);
  const slower = withScreenEncodingPlan(faster, plan(30));
  assert.equal(slower.encodings[0].maxFramerate, 30);
  assert.equal(slower.encodings[0].maxBitrate, 28_000_000);
  const legacyPlan = { ...plan(30), hardwareBitrateLimit: av1HardwareBitrateLimit(30) };
  assert.equal(toScreenRtpEncoding(legacyPlan, av1HardwareBitrateLimit(120)).maxBitrate, av1HardwareBitrateLimit(120));
  assert.equal(withScreenEncodingPlan(slower, plan(30, false)).encodings[0].maxBitrate, 200_000_000);
});

test('120 FPS requests preferred/maximum capture cadence without a hard minimum', () => {
  assert.deepEqual(screenCaptureVideoConstraints(120), { frameRate: { ideal: 120, max: 120 } });
  assert.equal(SCREEN_START_BITRATE_BPS, 10_000_000, 'the startup budget stays safe at every cadence');
});

test('capture preset dimensions are maximum envelopes at every supported frame rate', () => {
  for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[]) {
    for (const fps of SCREEN_FPS_OPTIONS) {
      const { width, height } = SCREEN_PRESETS[preset];
      assert.deepEqual(screenCaptureVideoConstraints(fps, preset), {
        frameRate: { ideal: fps, max: fps },
        width: { max: width },
        height: { max: height },
      }, `${preset}/${fps}: dimensions have no ideal, minimum or exact request`);
    }
  }
});

test('native and legacy capture requests retain only the existing FPS constraints', () => {
  for (const fps of SCREEN_FPS_OPTIONS) {
    const fpsOnly = { frameRate: { ideal: fps, max: fps } };
    assert.deepEqual(screenCaptureVideoConstraints(fps), fpsOnly);
    assert.deepEqual(screenCaptureVideoConstraints(fps, undefined, false), fpsOnly);
    assert.deepEqual(screenCaptureVideoConstraints(fps, undefined, true), fpsOnly);
    for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[])
      assert.deepEqual(screenCaptureVideoConstraints(fps, preset, true), fpsOnly, `${preset}/${fps}`);
  }
});

test('120 FPS changing content and game motion preserve resolution preferences and sender caps', () => {
  for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[]) {
    for (const nativeResolution of [false, true]) {
      for (const activity of ['active', 'motion'] as const) {
        const options = { preset, nativeResolution, activity, sourceWidth: 3840, sourceHeight: 2160 };
        const previous = createScreenEncodingPlan({ ...options, maxFps: 60 });
        const plan = createScreenEncodingPlan({ ...options, maxFps: 120 });
        assert.equal(plan.fps, 120);
        assert.equal(plan.outputWidth, previous.outputWidth);
        assert.equal(plan.outputHeight, previous.outputHeight);
        assert.equal(plan.degradationPreference, previous.degradationPreference);
        assert.equal(toScreenRtpEncoding(plan).maxFramerate, 120);
        assert.equal(toScreenRtpEncoding(plan).maxBitrate, 200_000_000);
      }
    }
  }
});

test('a selected 120 FPS sender drops to idle 15 and restores 120 without losing sender fields', () => {
  let parameters: RTCRtpSendParameters = {
    transactionId: '120-fps-sender', codecs: [], headerExtensions: [], rtcp: {},
    encodings: [{ rid: 'screen', active: false, maxFramerate: 60 }],
  };
  for (const [activity, fps] of [['active', 120], ['static', 15], ['motion', 120]] as const) {
    const plan = createScreenEncodingPlan({ preset: '1080p', maxFps: 120, activity });
    parameters = withScreenEncodingPlan(parameters, plan);
    assert.equal(parameters.encodings[0].maxFramerate, fps);
    assert.equal(parameters.encodings[0].rid, 'screen');
    assert.equal(parameters.encodings[0].active, false);
    assert.equal(parameters.transactionId, '120-fps-sender');
  }
});

test('runtime mode changes replace a stale cap without losing sender identity or pause state', () => {
  const original: RTCRtpSendParameters = {
    transactionId: 'transaction-1',
    codecs: [], headerExtensions: [], rtcp: { cname: 'screen-sender' },
    encodings: [{ rid: 'screen', active: false, maxBitrate: 350_000, maxFramerate: 15, scaleResolutionDownBy: 4 }],
  };
  let parameters = original;
  for (const activity of ['motion', 'static', 'active'] as ScreenActivity[]) {
    const plan = createScreenEncodingPlan({ preset: '1440p', maxFps: 60, activity, sourceWidth: 3840, sourceHeight: 2160 });
    parameters = withScreenEncodingPlan(parameters, plan);
    assert.equal(parameters.encodings[0].maxBitrate, 200_000_000);
    assert.equal(parameters.transactionId, original.transactionId);
    assert.equal(parameters.encodings[0].rid, 'screen');
    assert.equal(parameters.encodings[0].active, false);
    assert.equal(parameters.encodings[0].maxFramerate, plan.fps);
    assert.equal(parameters.encodings[0].scaleResolutionDownBy, 1.5);
    assert.equal(parameters.degradationPreference, plan.degradationPreference);
  }
  assert.equal(original.encodings[0].maxBitrate, 350_000, 'the previous parameter snapshot is not mutated');
});

test('runtime stats detect when Chromium ignored the RTP resolution limit', () => {
  const plan = createScreenEncodingPlan({
    preset: '1080p',
    maxFps: 60,
    activity: 'motion',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });

  assert.equal(isScreenEncodingWithinPlan(1728, 1080, plan), true);
  assert.equal(isScreenEncodingWithinPlan(1730, 1082, plan), true);
  assert.equal(isScreenEncodingWithinPlan(2560, 1600, plan), false);
  assert.equal(isScreenEncodingWithinPlan(undefined, undefined, plan), null);
  assert.equal(screenEncodingPlanLabel(isScreenEncodingWithinPlan(undefined, undefined, plan)), '未知');
  assert.equal(screenEncodingPlanLabel(true), '正常');
  assert.equal(screenEncodingPlanLabel(false), '超过档位');
});

test('native sharing preserves a 4K source regardless of preset and content activity', () => {
  for (const preset of Object.keys(SCREEN_PRESETS) as ScreenPreset[]) {
    for (const activity of ['static', 'active', 'motion'] as ScreenActivity[]) {
      const plan = createScreenEncodingPlan({ preset, maxFps: 60, activity, sourceWidth: 3840, sourceHeight: 2160, nativeResolution: true });
      assert.equal(plan.nativeResolution, true);
      assert.equal(plan.outputWidth, 3840);
      assert.equal(plan.outputHeight, 2160);
      assert.equal(plan.scaleResolutionDownBy, 1);
      assert.equal(plan.degradationPreference, 'maintain-resolution');
      assert.equal(plan.fps, activity === 'static' ? 15 : 60);
      assert.equal(toScreenRtpEncoding(plan).scaleResolutionDownBy, 1);
      assert.equal(toScreenRtpEncoding(plan).maxBitrate, 200_000_000);
    }
  }
});

test('turning native sharing off restores the selected preset without changing the source', () => {
  const options = { preset: '720p' as const, maxFps: 30 as const, activity: 'active' as const, sourceWidth: 2560, sourceHeight: 1600 };
  const native = createScreenEncodingPlan({ ...options, nativeResolution: true });
  const scaled = createScreenEncodingPlan({ ...options, nativeResolution: false });
  assert.deepEqual([native.outputWidth, native.outputHeight], [2560, 1600]);
  assert.deepEqual([scaled.outputWidth, scaled.outputHeight], [1152, 720]);
  assert.deepEqual([scaled.sourceWidth, scaled.sourceHeight], [2560, 1600]);
  assert.equal(scaled.nativeResolution, false);
});

test('the startup ramp guard keeps resolution while motion still picks its frame rate', () => {
  const options = { preset: '1080p' as const, maxFps: 60 as const, activity: 'motion' as const, sourceWidth: 2560, sourceHeight: 1600 };
  const guarded = createScreenEncodingPlan({ ...options, rampGuard: true });
  const unguarded = createScreenEncodingPlan(options);

  assert.equal(unguarded.degradationPreference, 'maintain-framerate');
  assert.equal(guarded.degradationPreference, 'maintain-resolution');
  // 宽限期只改降级策略，帧率、内容提示和缩放几何都保持 motion 的选择。
  assert.equal(guarded.fps, unguarded.fps);
  assert.equal(guarded.contentHint, 'motion');
  assert.deepEqual(toScreenRtpEncoding(guarded), toScreenRtpEncoding(unguarded));
});

test('the startup ramp guard is a no-op for activities that already keep resolution', () => {
  for (const activity of ['static', 'active'] as ScreenActivity[]) {
    const guarded = createScreenEncodingPlan({ preset: '1440p', maxFps: 60, activity, rampGuard: true });
    const unguarded = createScreenEncodingPlan({ preset: '1440p', maxFps: 60, activity });
    assert.equal(guarded.degradationPreference, 'maintain-resolution');
    assert.deepEqual(guarded, unguarded);
  }
});

test('the startup ramp guard covers a real bitrate climb rather than a single frame', () => {
  assert.ok(SCREEN_RAMP_GRACE_MS >= 3_000);
  assert.ok(SCREEN_RAMP_GRACE_MS <= 10_000);
});

test('ordinary active content honors selected 60 FPS without changing detail or native preferences', () => {
  for (const nativeResolution of [false, true]) {
    const plan = createScreenEncodingPlan({ preset: '1080p', maxFps: 60, activity: 'active', nativeResolution });
    assert.equal(plan.fps, 60);
    assert.equal(plan.contentHint, 'detail');
    assert.equal(plan.degradationPreference, 'maintain-resolution');
  }
});
