import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseMobileScreenQuality, parseScreenDecodeLimits } from '../src/features/media/mobileScreenQuality';

const tier = (codec: 'av1' | 'h264', fps: number, shortSide = 1080) => ({
  codec, shortSide, longSide: Math.round(shortSide * 16 / 9), fps, hardware: true,
});
const gpuStream = {
  codec: 'av1', width: 1920, height: 1080, fps: 120,
  scalabilityMode: 'L1T1', producerType: 'simple', adaptive: true,
};

test('a compatible phone and a desktop viewer retain the full stream', () => {
  assert.deepEqual(chooseMobileScreenQuality({ ...gpuStream, limits: [tier('av1', 120)] }), { mode: 'original' });
  assert.deepEqual(chooseMobileScreenQuality({ ...gpuStream, limits: [] }), { mode: 'original' });
});

test('a lower cadence layer is selected only when the receiver can decode it and the stream has it', () => {
  const limits = [tier('av1', 60), tier('h264', 30, 540)];
  assert.deepEqual(chooseMobileScreenQuality({
    ...gpuStream, scalabilityMode: 'L1T2', producerType: 'svc', limits,
  }), { mode: 'temporal-layer', temporalLayer: 0 });
  assert.deepEqual(chooseMobileScreenQuality({ ...gpuStream, limits }), { mode: 'mobile', codecs: ['h264'] });
});

test('legacy sharers remain viewable and portrait shares use the same dimension limits', () => {
  const limits = [tier('h264', 30, 540)];
  assert.deepEqual(chooseMobileScreenQuality({ ...gpuStream, adaptive: false, limits }), { mode: 'original' });
  assert.deepEqual(chooseMobileScreenQuality({ ...gpuStream, width: 1080, height: 1920, limits }), {
    mode: 'mobile', codecs: ['h264'],
  });
  assert.deepEqual(parseScreenDecodeLimits([null, { ...limits[0], fps: Infinity }, ...limits]), limits);
});
