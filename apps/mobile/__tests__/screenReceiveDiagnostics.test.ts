import { measureScreenReceive } from '../src/features/media/diagnostics/screenReceiveDiagnostics';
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
    presentedFrames: 97, longestPresentGapMs: 55,
  });
  const switched = { ...current, rtp: { ...current.rtp, id: 'new inbound' } };
  expect(measureScreenReceive(previous, switched).receivedFps).toBeNull();
  expect(measureScreenReceive(previous, { rtp: undefined, render: null }).presentedFps).toBeNull();
});

test('the sharer enables one screen playout target and either remote-control signal clears it', () => {
  const policy = { peerId: 'sharer', producerId: 'screen', smoothPlayback: true, remoteControlActive: false };
  expect(screenPlayoutTarget(policy, false)).toBe(35);
  expect(screenPlayoutTarget(policy, true)).toBe(-1);
  expect(screenPlayoutTarget({ ...policy, remoteControlActive: true }, false)).toBe(-1);
  expect(screenPlayoutTarget(undefined, false)).toBe(-1);
  expect(screenPlayoutTarget(policy, false)).toBe(35);
});
