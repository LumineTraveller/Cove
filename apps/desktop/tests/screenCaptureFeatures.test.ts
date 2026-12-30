import test from 'node:test';
import assert from 'node:assert/strict';
import { SCREEN_FIELD_TRIALS, screenCaptureFeaturePolicy } from '../electron/screen-capture-features';

test('screen and motion senders target the same sub-frame queue budget at 120 Hz', () => {
  const trials = SCREEN_FIELD_TRIALS.split('/');
  assert.equal(trials.pop(), '');
  const settings = new Map<string, string>();
  for (let i = 0; i < trials.length; i += 2) {
    assert.ok(!settings.has(trials[i]));
    settings.set(trials[i], trials[i + 1]);
  }
  assert.equal(settings.get('WebRTC-ForceSendPlayoutDelay'), 'min_ms:0,max_ms:0');
  const [factor, budget, ...probe] = settings.get('WebRTC-ProbingScreenshareBwe')!.split(',');
  assert.equal(factor, '1.35');
  assert.deepEqual(probe, ['80', '40', '-60', '3']);
  assert.equal(budget, '6');
  assert.equal(settings.get('WebRTC-Video-Pacing'), `factor:${factor},max_delay:${budget}ms`);
  assert.equal(settings.size, 3);
});

test('the measured Windows engine merges capture defaults with external features', () => {
  assert.deepEqual(screenCaptureFeaturePolicy({
    platform: 'win32', chromiumVersion: '152.0.7977.54',
    enabledFeatures: 'ExistingFeature<Study:mode/fast,OtherFeature', disabledFeatures: 'DisabledFeature',
  }), {
    enabledFeatures: 'ExistingFeature<Study:mode/fast,OtherFeature,AllowWgcScreenCapturer,ZeroCopyDesktopCapture',
    disabledFeatures: 'DisabledFeature',
  });
});

test('explicit external feature disable wins over the new default', () => {
  assert.deepEqual(screenCaptureFeaturePolicy({
    platform: 'win32', chromiumVersion: '152.0.7977.54',
    disabledFeatures: 'ZeroCopyDesktopCapture,OtherDisabled',
  }), { enabledFeatures: 'AllowWgcScreenCapturer', disabledFeatures: 'ZeroCopyDesktopCapture,OtherDisabled' });
});

test('process rollback removes even parameterized enablement and preserves other choices', () => {
  assert.deepEqual(screenCaptureFeaturePolicy({
    platform: 'win32', chromiumVersion: '152.0.7977.54', disableZeroCopy: true,
    enabledFeatures: 'Existing,ZeroCopyDesktopCapture<Study:mode/fast', disabledFeatures: 'OtherDisabled',
  }), { enabledFeatures: 'Existing,AllowWgcScreenCapturer', disabledFeatures: 'OtherDisabled,ZeroCopyDesktopCapture' });
});

test('other engines retain the earlier default pending validation', () => {
  for (const chromiumVersion of [undefined, '', '151.0.0.0', '153.0.0.0']) {
    assert.deepEqual(screenCaptureFeaturePolicy({ platform: 'win32', chromiumVersion, useDriverRateControl: true }), {
      enabledFeatures: 'AllowWgcScreenCapturer', disabledFeatures: '',
    });
  }
});

test('Windows AV1 hardware encoding can use driver rate control on Chromium 152', () => {
  assert.deepEqual(screenCaptureFeaturePolicy({
    platform: 'win32', chromiumVersion: '152.0.7977.54',
    enabledFeatures: 'MediaFoundationAV1Encoding,MediaFoundationUseSoftwareRateCtrl<Study',
    disabledFeatures: 'ExistingDisable', disableZeroCopy: true, useDriverRateControl: true,
  }), {
    enabledFeatures: 'MediaFoundationAV1Encoding,AllowWgcScreenCapturer,VSyncDecoding:occluded_tick_duration/8ms',
    disabledFeatures: 'ExistingDisable,MediaFoundationUseSoftwareRateCtrl,ZeroCopyDesktopCapture',
  });
});

test('non-Windows startup does not alter feature choices', () => {
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(screenCaptureFeaturePolicy({
      platform, chromiumVersion: '152.0.7977.54', enabledFeatures: 'Existing',
      disabledFeatures: 'OtherDisabled', disableZeroCopy: true, useDriverRateControl: true,
    }), { enabledFeatures: 'Existing', disabledFeatures: 'OtherDisabled' });
  }
});

test('an explicit parameterized feature and existing WGC entry are not duplicated', () => {
  assert.equal(screenCaptureFeaturePolicy({
    platform: 'win32', chromiumVersion: '152.0.7977.54',
    enabledFeatures: 'AllowWgcScreenCapturer,ZeroCopyDesktopCapture<Study:mode/fast',
  }).enabledFeatures, 'AllowWgcScreenCapturer,ZeroCopyDesktopCapture<Study:mode/fast');
});

test('screen decode pacing respects the caller and stays on the validated Windows engine', () => {
  const current = { platform: 'win32', chromiumVersion: '152.0.7977.54', useDriverRateControl: true };
  const disabled = screenCaptureFeaturePolicy({ ...current, disabledFeatures: 'VSyncDecoding' });
  assert.doesNotMatch(disabled.enabledFeatures, /VSyncDecoding/);
  assert.match(disabled.disabledFeatures, /VSyncDecoding/);
  const enabled = screenCaptureFeaturePolicy({ ...current, enabledFeatures: 'VSyncDecoding<Trial' });
  assert.deepEqual(enabled.enabledFeatures.split(',').filter(name => name.startsWith('VSyncDecoding')),
    ['VSyncDecoding<Trial']);
  assert.doesNotMatch(screenCaptureFeaturePolicy({ ...current, platform: 'linux' }).enabledFeatures,
    /VSyncDecoding/);
});
