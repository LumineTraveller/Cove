import { measureScreenReceive, RemoteScreenBacklog } from '../src/features/media/diagnostics/screenReceiveDiagnostics';
import { screenPlayoutTarget } from '../src/features/media/screen/useScreenPlayback';

test('reports independent received, decoded and presented frame rates', () => {
  const previous = {
    rtp: { id: 'inbound', timestamp: 1000, framesReceived: 60, framesDecoded: 54, totalDecodeTime: 0.270 },
    render: { sampledAtMs: 5000, framesPresented: 50, longestPresentGapMs: 34 },
  };
  const current = {
    rtp: { id: 'inbound', timestamp: 2000, framesReceived: 120, framesDecoded: 104, totalDecodeTime: 0.570 },
    render: { sampledAtMs: 6000, framesPresented: 97, longestPresentGapMs: 55 },
  };
  expect(measureScreenReceive(previous, current)).toEqual({
    receivedFps: 60, decodedFps: 50, presentedFps: 47, decodeMsPerFrame: 6,
    receiveBufferMs: null, targetBufferMs: null, receiveToDecodeMs: null,
    presentedFrames: 97, longestPresentGapMs: 55,
  });
  const switched = { ...current, rtp: { ...current.rtp, id: 'new inbound' } };
  expect(measureScreenReceive(previous, switched).receivedFps).toBeNull();
  expect(measureScreenReceive(previous, { rtp: undefined, render: null }).presentedFps).toBeNull();
});

test('separates actual receiver wait from processing time and discards reset intervals', () => {
  const sample = (framesDecoded: number, jitterBufferEmittedCount: number,
    totalProcessingDelay: number, jitterBufferDelay: number) => ({
    rtp: { id: 'video', timestamp: framesDecoded * 10, framesDecoded, jitterBufferEmittedCount,
      totalProcessingDelay, jitterBufferDelay }, render: null,
  });
  const first = sample(20, 25, 4.5, 4);
  const second = sample(70, 85, 6.5, 5.2);
  expect(measureScreenReceive(first, second)).toMatchObject({ receiveBufferMs: 20, receiveToDecodeMs: 40 });
  for (const current of [second, first, sample(100, 110, 1, 1)]) {
    expect(measureScreenReceive(second, current)).toMatchObject({ receiveBufferMs: null, receiveToDecodeMs: null });
  }
});

test('the controller requests interactive playback while other viewers leave smooth playback', () => {
  const policy = { peerId: 'sharer', producerId: 'screen', smoothPlayback: true, remoteControlActive: false };
  expect(screenPlayoutTarget(policy, false)).toBe(35);
  expect(screenPlayoutTarget(policy, true)).toBe(0);
  expect(screenPlayoutTarget(undefined, true)).toBe(0);
  expect(screenPlayoutTarget({ ...policy, remoteControlActive: true }, true)).toBe(0);
  expect(screenPlayoutTarget({ ...policy, remoteControlActive: true }, false)).toBe(-1);
  expect(screenPlayoutTarget(undefined, false)).toBe(-1);
  expect(screenPlayoutTarget(policy, false)).toBe(35);
});

test('only sustained backlog above both the network and synchronization budgets requests a key frame', () => {
  const guard = new RemoteScreenBacklog();
  const delayed = { receivedFps: 60, decodedFps: 36, presentedFps: 36, presentedFrames: 90,
    longestPresentGapMs: 41, receiveBufferMs: 290, targetBufferMs: 65,
    receiveToDecodeMs: 305, decodeMsPerFrame: 15 };
  expect(guard.observe(delayed, 0, false, 1000)).toBe(false);
  expect(guard.observe(delayed, 0, true, 2000)).toBe(false);
  expect(guard.observe(delayed, 0.24, true, 3000)).toBe(false);
  expect(guard.observe(delayed, 0, true, 4000)).toBe(false);
  expect(guard.observe({ ...delayed, targetBufferMs: 210 }, 0, true, 5000)).toBe(false);
  expect(guard.observe({ ...delayed, presentedFps: 0 }, 0, true, 6000)).toBe(false);
  expect(guard.observe(delayed, 0, true, 7000)).toBe(false);
  expect(guard.observe(delayed, 0, true, 8000)).toBe(true);
  expect(guard.observe(delayed, 0, true, 9000)).toBe(false);
  expect(guard.observe(delayed, 0, true, 10000)).toBe(false);
  const severe = { ...delayed, receiveBufferMs: 570 };
  expect(guard.observe(severe, 0, true, 11_500)).toBe(false);
  expect(guard.observe(severe, 0, true, 12_000)).toBe(false);
  expect(guard.observe(severe, 0, true, 12_500)).toBe(true);
  expect(guard.observe(delayed, undefined, true, 22000)).toBe(false);
  expect(guard.observe(delayed, undefined, true, 26000)).toBe(false);
  expect(guard.observe(delayed, undefined, true, 27000)).toBe(true);
});
