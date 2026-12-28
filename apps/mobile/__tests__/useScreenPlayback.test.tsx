import TestRenderer, { act } from 'react-test-renderer';
import { useScreenPlayback } from '../src/features/media/screen/useScreenPlayback';
import { screenPlaybackNative } from '../src/features/media/screen/screenPlaybackNative';

jest.mock('../src/features/media/screen/screenPlaybackNative', () => ({
  screenPlaybackNative: { setScreenPlayoutDelay: jest.fn(), refreshControlledScreen: jest.fn() },
}));

const apply = jest.mocked(screenPlaybackNative!.setScreenPlayoutDelay!);
const refresh = jest.mocked(screenPlaybackNative!.refreshControlledScreen!);
const policy = { peerId: 'a', producerId: 'share', smoothPlayback: true, remoteControlActive: false };

function track(socketId: string, producerId: string, sourceType: string, connection = 7) {
  return { socketId, sourceType, producerId,
    consumer: { track: { id: producerId + '-track' },
      rtpReceiver: { id: producerId + '-rx', _peerConnectionId: connection } } };
}

async function mount() {
  const screens = { current: new Map([['a', { socketId: 'a', videoProducerId: 'share' }]]) };
  const entries = new Map([
    ['voice', track('a', 'mic', 'mic')],
    ['video', track('a', 'share', 'screen')],
    ['other', track('b', 'else', 'screen')],
  ]);
  const consumers = { current: entries } as unknown as Parameters<typeof useScreenPlayback>[3];
  const socket = { on: jest.fn(), off: jest.fn() };
  let playback!: ReturnType<typeof useScreenPlayback>;
  function Fixture() {
    playback = useScreenPlayback(socket as any, 'room', screens, consumers);
    return null;
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(<Fixture />); });
  return { entries, playback, receive: socket.on.mock.calls[0][1], screens,
    close: async () => act(async () => renderer.unmount()) };
}

beforeEach(() => {
  apply.mockReset().mockResolvedValue(true);
  refresh.mockReset().mockResolvedValue(true);
});

it('coalesces input bursts and cancels stall checks on a track change, stop or unmount', async () => {
  jest.useFakeTimers();
  try {
    const f = await mount();
    f.playback.setRemoteControlActive(true, 'a');
    f.playback.onControlInput('b');
    jest.advanceTimersByTime(250);
    expect(refresh).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) f.playback.onControlInput('a');
    jest.advanceTimersByTime(179);
    expect(refresh).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledWith('share-track', true);
    f.playback.onControlInput('a');
    f.entries.set('video', track('a', 'restart', 'screen'));
    await f.playback.update('a');
    jest.advanceTimersByTime(200);
    f.playback.onControlInput('a');
    f.playback.setRemoteControlActive(false);
    jest.advanceTimersByTime(200);
    f.playback.setRemoteControlActive(true, 'a');
    f.playback.onControlInput('a');
    await f.close();
    jest.advanceTimersByTime(200);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it('applies a grant before any policy and keeps late audio on the same clock', async () => {
  const f = await mount();
  await f.playback.update('a');
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', null, -1);
  f.playback.setRemoteControlActive(true, 'a');
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', null, 0);
  expect(f.playback.isControlling('b')).toBe(false);
  f.entries.set('audio', track('a', 'sound', 'screen-audio'));
  await f.playback.update('a');
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', 'sound-rx', 0);
  f.receive(policy);
  expect(apply).toHaveBeenCalledTimes(3);
  expect(f.playback.describe('a')).toEqual({ targetMs: 0, appliedMs: 0 });
  f.playback.setRemoteControlActive(false);
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', 'sound-rx', 35);
  f.receive({ ...policy, remoteControlActive: true });
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', 'sound-rx', -1);
  await f.close();
});

it('rejects stale settings, never binds a different peer connection, retries a failed native apply', async () => {
  const f = await mount();
  f.entries.set('audio', track('a', 'old-audio', 'screen-audio', 99));
  f.receive({ ...policy, producerId: 'stale' });
  expect(apply).not.toHaveBeenCalled();
  let finish!: (ok: boolean) => void;
  apply.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  f.receive(policy);
  apply.mockResolvedValueOnce(false);
  f.playback.setRemoteControlActive(true, 'a');
  await Promise.resolve();
  await Promise.resolve();
  await f.playback.update('a');
  finish(true);
  await Promise.resolve();
  expect(apply).toHaveBeenLastCalledWith(7, 'share-rx', null, 0);
  expect(f.playback.describe('a').appliedMs).toBe(0);
  f.screens.current.get('a')!.videoProducerId = 'restart';
  f.entries.set('video', track('a', 'restart', 'screen', 8));
  await f.playback.update('a');
  expect(apply).toHaveBeenLastCalledWith(8, 'restart-rx', null, 0);
  f.playback.setRemoteControlActive(false);
  expect(apply).toHaveBeenLastCalledWith(8, 'restart-rx', null, -1);
  await f.close();
});
