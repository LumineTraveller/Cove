import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAudioElementOutput,
  createPlaybackContext,
  primeWindowsPlayback,
  createRemoteAudioOutput,
  isMemberVoiceAudio,
  createMicrophoneConstraints,
  normalizeMicrophoneDeviceId,
  DEFAULT_AUDIO_DEVICE_ID,
  resolvedSinkId,
  toAudioDeviceOptions,
} from '../src/features/media/audio/audioDevices';

test('Windows primes only a cold default playback device, with silence and a bounded lifetime', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts: number[] = [];
  let closes = 0, disconnected = 0, fail = false;
  class Context {
    readonly destination = {};
    createConstantSource() {
      const offset = { value: 1 };
      return {
        offset, connect: (sink: unknown) => assert.equal(sink, this.destination),
        start: () => starts.push(offset.value),
        stop() {}, disconnect() { ++disconnected; },
      };
    }
    async resume() { if (fail) throw Error('endpoint unavailable'); }
    async close() { ++closes; }
  }
  const host = { AudioContext: Context, coveVoiceOutput: undefined as undefined | object };
  Object.defineProperty(globalThis, 'window', { value: host, configurable: true });
  assert.equal(primeWindowsPlayback('default', null), undefined);
  host.coveVoiceOutput = {};
  assert.equal(primeWindowsPlayback('headset', null), undefined);
  assert.equal(primeWindowsPlayback('default', { state: 'running' } as AudioContext), undefined);
  assert.deepEqual(starts, []);
  const cancel = primeWindowsPlayback('default', null)!;
  assert.deepEqual(starts, [0]);
  t.mock.timers.tick(2000);
  assert.equal(closes, 0);
  t.mock.timers.tick(600);
  cancel();
  assert.equal(closes, 1);
  primeWindowsPlayback('default', null)!();
  assert.equal(closes, 2);
  fail = true;
  primeWindowsPlayback('default', null);
  await Promise.resolve();
  assert.equal(closes, 3);
  assert.equal(disconnected, 3);
  assert.deepEqual(starts, [0, 0, 0]);
});

test('the adaptive mix uses the Opus clock without changing output devices or requiring a 48 kHz device', () => {
  const attempts: (AudioContextOptions | undefined)[] = [];
  let rejectsRate = false;
  const Context = class {
    readonly sampleRate: number;
    constructor(options?: AudioContextOptions) {
      attempts.push(options);
      if (rejectsRate && options?.sampleRate) throw new Error('unsupported rate');
      this.sampleRate = options?.sampleRate ?? 44100;
    }
  } as unknown as typeof AudioContext;
  assert.equal(createPlaybackContext(Context, true).sampleRate, 48000);
  assert.deepEqual(attempts, [{ sampleRate: 48000, latencyHint: 'interactive' }]);
  attempts.length = 0;
  assert.equal(createPlaybackContext(Context, false).sampleRate, 44100);
  assert.deepEqual(attempts, [undefined]);
  attempts.length = 0;
  rejectsRate = true;
  assert.equal(createPlaybackContext(Context, true).sampleRate, 44100);
  assert.deepEqual(attempts, [{ sampleRate: 48000, latencyHint: 'interactive' }, undefined]);
});

test('default microphone constraints request one low-latency capture period for RNNoise', () => {
  const constraints = createMicrophoneConstraints(DEFAULT_AUDIO_DEVICE_ID);
  assert.equal(constraints.deviceId, undefined);
  assert.deepEqual(constraints.echoCancellation, { exact: 'all' });
  assert.equal(constraints.noiseSuppression, false);
  assert.deepEqual(constraints.latency, { ideal: .01 });
  assert.equal(constraints.autoGainControl, true);
  assert.equal(constraints.channelCount, 1);
});

test('a selected microphone uses an exact device id', () => {
  const constraints = createMicrophoneConstraints('microphone-123');
  assert.deepEqual(constraints.deviceId, { exact: 'microphone-123' });
});

test('the Windows communications alias follows the system default microphone', () => {
  assert.equal(normalizeMicrophoneDeviceId('communications'), DEFAULT_AUDIO_DEVICE_ID);
  assert.equal(createMicrophoneConstraints('communications').deviceId, undefined);
});

test('device options filter the Chromium default alias and provide private labels', () => {
  const devices = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default' },
    { kind: 'audioinput', deviceId: 'mic-a', label: 'USB Microphone' },
    { kind: 'audioinput', deviceId: 'mic-b', label: '' },
    { kind: 'audiooutput', deviceId: 'speaker-a', label: 'Headphones' },
  ] as MediaDeviceInfo[];

  assert.deepEqual(toAudioDeviceOptions(devices, 'audioinput'), [
    { deviceId: 'mic-a', label: 'USB Microphone' },
    { deviceId: 'mic-b', label: '麦克风 2' },
  ]);
});

test('default output maps to the empty sink id required by Chromium', () => {
  assert.equal(resolvedSinkId(DEFAULT_AUDIO_DEVICE_ID), '');
  assert.equal(resolvedSinkId('speaker-123'), 'speaker-123');
});

test('audio elements switch to the requested output device', async () => {
  let appliedSink = 'unset';
  const element = {
    setSinkId: async (sinkId: string) => { appliedSink = sinkId; },
  } as unknown as HTMLMediaElement;

  assert.equal(await applyAudioElementOutput(element, 'speaker-123'), true);
  assert.equal(appliedSink, 'speaker-123');
  assert.equal(await applyAudioElementOutput(element, DEFAULT_AUDIO_DEVICE_ID), true);
  assert.equal(appliedSink, '');
});

test('unsupported audio elements fail open and keep system playback working', async () => {
  const element = {} as HTMLMediaElement;
  assert.equal(await applyAudioElementOutput(element, 'speaker-123'), false);
});

test('changing screen playout preserves one gain path and ignores late cleanup after replacement', () => {
  class Node {
    connections = new Set<unknown>();
    connect(other: unknown) { this.connections.add(other); return other; }
    disconnect(other?: unknown) { if (other) this.connections.delete(other); else this.connections.clear(); }
  }
  const source = new Node();
  const gain = Object.assign(new Node(), { gain: { value: 1 } });
  const context = { createMediaStreamSource: () => source, createGain: () => gain, destination: {} } as unknown as AudioContext;
  const createProcessor = () => Object.assign(new Node(), { context });
  const first = createProcessor(), second = createProcessor();
  const activation = { pause() {} } as HTMLAudioElement;
  const out = createRemoteAudioOutput(context, {} as MediaStream, .5, activation);
  const remove = out.insertProcessor(first as unknown as AudioNode)!;
  assert.deepEqual([...source.connections], [first]);
  assert.deepEqual([...first.connections], [gain]);
  assert.equal(out.insertProcessor(second as unknown as AudioNode), null);
  remove();
  assert.deepEqual([...source.connections], [gain]);
  const restore = out.insertProcessor(second as unknown as AudioNode)!;
  remove();
  out.setVolume(1.5);
  assert.equal(gain.gain.value, 1.5);
  assert.deepEqual([...source.connections], [second]);
  out.close();
  restore();
  assert.equal(source.connections.size + gain.connections.size + second.connections.size, 0);
});

test('member volume only affects microphone consumers, including legacy unlabelled audio', () => {
  assert.equal(isMemberVoiceAudio('audio', 'mic'), true);
  assert.equal(isMemberVoiceAudio('audio'), true);
  assert.equal(isMemberVoiceAudio('audio', 'screen-audio'), false);
  assert.equal(isMemberVoiceAudio('audio', 'application-audio'), false);
  assert.equal(isMemberVoiceAudio('video', 'screen'), false);
});

test('live microphone audio enters the gain node directly, with remembered mute or amplification', () => {
  for (const [volume, expected] of [[0, 0], [0.5, 0.5], [1, 1], [2, 2], [3, 2], [-1, 0], [NaN, 1]]) {
    const stream = {} as MediaStream;
    const destination = {};
    const connections: unknown[] = [];
    const gain = { gain: { value: -1 }, connect: (target: unknown) => { connections.push(target); }, disconnect() {} };
    const source = { connect: (target: unknown) => { connections.push(target); return gain; }, disconnect() {} };
    const context = {
      destination,
      createMediaStreamSource: (input: MediaStream) => { assert.equal(input, stream); return source; },
      createGain: () => gain,
      createMediaElementSource: () => { throw new Error('A live stream must not use the element playback path'); },
    } as unknown as AudioContext;
    const activation = { pause() {} } as HTMLAudioElement;
    const output = createRemoteAudioOutput(context, stream, volume, activation);
    assert.equal(output.gain.gain.value, expected);
    assert.deepEqual(connections, [gain, destination]);
    assert.equal(activation.srcObject, stream);
    assert.equal(activation.muted, true);
    assert.equal(activation.volume, 0);
    output.close();
    assert.equal(activation.srcObject, null);
  }
});

test('voice output activates the muted stream and releases it without stopping the incoming track', async () => {
  let resumed = 0, played = 0, paused = 0, disconnected = 0;
  const gain = { gain: { value: 1 }, connect() {}, disconnect() { disconnected++; } };
  const source = { connect: () => gain, disconnect() { disconnected++; } };
  const context = { createMediaStreamSource: () => source, createGain: () => gain, destination: {}, resume: async () => { resumed++; } } as unknown as AudioContext;
  const activation = { play: async () => { played++; }, pause: () => { paused++; } } as unknown as HTMLAudioElement;
  const stream = { getTracks: () => { throw new Error('Do not stop shared incoming tracks'); } } as unknown as MediaStream;
  const output = createRemoteAudioOutput(context, stream, 0.35, activation);
  await output.resume();
  assert.equal(resumed, 1);
  assert.equal(played, 1);
  output.setVolume(0);
  assert.equal(gain.gain.value, 0);
  output.setVolume(0.25);
  assert.equal(gain.gain.value, 0.25);
  assert.equal(activation.muted, true);
  assert.equal(activation.volume, 0);
  output.close();
  output.close();
  output.setVolume(1);
  assert.equal(gain.gain.value, 0.25, 'late controls must not reactivate a closed output');
  await output.resume();
  assert.equal(paused, 1);
  assert.equal(disconnected, 2);
  assert.equal(played, 1);
  assert.equal(activation.srcObject, null);
});
