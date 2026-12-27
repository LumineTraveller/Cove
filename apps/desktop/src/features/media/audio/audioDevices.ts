export const DEFAULT_AUDIO_DEVICE_ID = 'default';
export const DEFAULT_MICROPHONE_NOISE_MODE = 'rnnoise';
export const COMMUNICATIONS_AUDIO_DEVICE_ID = 'communications';

export const AUDIO_INPUT_DEVICE_KEY = 'cove:audio-input-device';
export const AUDIO_OUTPUT_DEVICE_KEY = 'cove:audio-output-device';

/** Mix Opus and the screen worklet on the same sample clock. Web Audio
 * resamples the final mix for the chosen device. Older devices can still
 * open their default context and use the original WebRTC audio track. */
export function createPlaybackContext(Ctx: typeof AudioContext, useOpusClock: boolean): AudioContext {
  if (useOpusClock) {
    try { return new Ctx({ sampleRate: 48_000, latencyHint: 'interactive' }); }
    catch { /* Some implementations only accept the default device rate. */ }
  }
  return new Ctx();
}

// On a cold Windows endpoint the first browser render stream can retain an
// extra 100–200 ms for its entire lifetime. Warm it during voice negotiation
// so neither the room mixer nor its screen-audio standby inherits that debt.
// This temporary stream has no media input and never changes the selected sink.
export function primeWindowsPlayback(deviceId: string, current: AudioContext | null) {
  const host = globalThis.window;
  if (deviceId !== DEFAULT_AUDIO_DEVICE_ID || (current && current.state !== 'closed') ||
      !host?.coveVoiceOutput || typeof host.AudioContext !== 'function') return;
  let context: AudioContext | undefined;
  let silence: ConstantSourceNode | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (!context) return;
    clearTimeout(timer);
    const owner = context;
    context = undefined;
    try { silence?.stop(); } catch { /* Start may have failed. */ }
    try { silence?.disconnect(); } catch { /* Already disconnected. */ }
    void owner.close().catch(() => {});
  };
  try {
    context = new host.AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' });
    silence = context.createConstantSource();
    silence.offset.value = 0;
    silence.connect(context.destination);
    silence.start();
    timer = setTimeout(release, 2_600);
    void context.resume().catch(release);
    return release;
  } catch { release(); }
}

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

export function loadAudioDeviceId(key: string): string {
  try {
    return localStorage.getItem(key) || DEFAULT_AUDIO_DEVICE_ID;
  } catch {
    return DEFAULT_AUDIO_DEVICE_ID;
  }
}

export function saveAudioDeviceId(key: string, deviceId: string): void {
  try {
    localStorage.setItem(key, deviceId || DEFAULT_AUDIO_DEVICE_ID);
  } catch {
    // 本地存储不可用时仍允许本次会话切换设备。
  }
}

export function normalizeMicrophoneDeviceId(deviceId: string): string {
  // `communications` is a virtual Windows role endpoint. Chromium can expose
  // a live track for it even when the role has no usable capture samples.
  return !deviceId || deviceId === COMMUNICATIONS_AUDIO_DEVICE_ID
    ? DEFAULT_AUDIO_DEVICE_ID
    : deviceId;
}

export function createMicrophoneConstraints(
  deviceId: string,
  noiseMode: 'system' | 'rnnoise' = DEFAULT_MICROPHONE_NOISE_MODE,
  echoScope: 'all' | 'browser' = 'all',
): MediaTrackConstraints & { latency: { ideal: number } } {
  const normalizedDeviceId = normalizeMicrophoneDeviceId(deviceId);
  return {
    // `true` lets Chromium choose browser-only AEC. Explicit `all` selects
    // the system-playback reference, including Web Audio and other apps.
    // TypeScript's bundled DOM types predate ConstrainBooleanOrDOMString.
    echoCancellation: (echoScope === 'all'
      ? { exact: 'all' }
      : { exact: true }) as MediaTrackConstraints['echoCancellation'],
    // 实验模式必须关掉原生 NS，否则会与 RNNoise 双重降噪。
    // 用理想值而非 `{ exact: false }`：部分设备/驱动（尤其是 Windows 上的
    // Realtek、蓝牙耳机、虚拟声卡）无法关闭原生降噪，硬约束会让整个
    // getUserMedia 直接 OverconstrainedError，用户看到的就是“RNNoise 用不了”。
    // 改成理想值后先拿到音轨，再由 microphoneCandidate 校验实际是否关闭：
    // 真正关不掉时给出明确原因，而不是让采集本身失败。
    noiseSuppression: noiseMode === 'rnnoise' ? false : true,
    // Realtek microphone arrays can expose a live WebRTC track whose raw
    // samples are effectively silent when Chromium's capture AGC is disabled.
    autoGainControl: true,
    channelCount: 1,
    sampleRate: 48_000,
    // Prefer a single capture period, but accept drivers with larger periods.
    latency: { ideal: 0.01 },
    ...(normalizedDeviceId !== DEFAULT_AUDIO_DEVICE_ID
      ? { deviceId: { exact: normalizedDeviceId } }
      : {}),
  };
}

export function toAudioDeviceOptions(
  devices: MediaDeviceInfo[],
  kind: MediaDeviceKind,
): AudioDeviceOption[] {
  let index = 0;
  const fallback = kind === 'audioinput' ? '麦克风' : '扬声器';
  return devices
    .filter((device) => device.kind === kind && device.deviceId !== DEFAULT_AUDIO_DEVICE_ID)
    .map((device) => {
      index += 1;
      return {
        deviceId: device.deviceId,
        label: device.label || `${fallback} ${index}`,
      };
    });
}

type SinkElement = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkAudioContext = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export function resolvedSinkId(deviceId: string): string {
  return deviceId === DEFAULT_AUDIO_DEVICE_ID ? '' : deviceId;
}

export async function applyAudioElementOutput(
  element: HTMLMediaElement,
  deviceId: string,
): Promise<boolean> {
  const sinkElement = element as SinkElement;
  if (typeof sinkElement.setSinkId !== 'function') return false;
  await sinkElement.setSinkId(resolvedSinkId(deviceId));
  return true;
}

// Output changes must also reach the screen sink before the next decoded
// packet, including when the track is paused or a new sink is still opening.
type OutputListener = (switching: boolean) => void;
const outputListeners = new WeakMap<BaseAudioContext, Set<OutputListener>>();
export function watchPlaybackOutput(context: BaseAudioContext, notify: OutputListener) {
  const watching = outputListeners.get(context) ?? new Set<OutputListener>();
  watching.add(notify);
  outputListeners.set(context, watching);
  return () => { watching.delete(notify); };
}
export function playbackOutputChanged(context: BaseAudioContext, switching = false) {
  outputListeners.get(context)?.forEach(listener => listener(switching));
}

export async function applyAudioContextOutput(
  context: AudioContext,
  deviceId: string,
): Promise<boolean> {
  const sinkContext = context as SinkAudioContext;
  if (typeof sinkContext.setSinkId !== 'function') return false;
  if (resolvedSinkId(deviceId) !== '') playbackOutputChanged(context, true);
  await sinkContext.setSinkId(resolvedSinkId(deviceId));
  return true;
}

export function isMemberVoiceAudio(kind: string, sourceType?: string): boolean {
  return kind === 'audio' && sourceType !== 'screen-audio' && sourceType !== 'application-audio';
}

/** Only the gain path is audible; Chromium also needs a muted element to activate remote playout. */
export function createRemoteAudioOutput(
  context: AudioContext,
  stream: MediaStream,
  volume: number,
  activationElement: HTMLAudioElement = new Audio(),
  destination: AudioNode = context.destination,
  deviceOutput?: { allowed(): boolean; verify(): Promise<boolean>; canFollow(): boolean },
) {
  const source = context.createMediaStreamSource(stream);
  const gain = context.createGain();
  // Electron 29 的远端 WebRTC 流需要媒体元素激活才能进入 Web Audio。
  // 双重静音仅作用于这个元素，不影响原始 track；它绝不能形成第二条可听路径。
  activationElement.muted = true;
  activationElement.volume = 0;
  activationElement.srcObject = stream;
  gain.gain.value = Number.isFinite(volume) ? Math.max(0, Math.min(2, volume)) : 1;
  try {
    source.connect(gain).connect(destination);
  } catch (error) {
    source.disconnect();
    gain.disconnect();
    activationElement.srcObject = null;
    throw error;
  }
  let closed = false;
  let processor: AudioNode | null = null;
  return {
    source,
    gain,
    destination,
    deviceOutput,
    get closed() { return closed; },
    // Keep volume, mute, metering and sink selection downstream of the single
    // live audio path. A stale playback session cannot detach its replacement.
    insertProcessor(node: AudioNode, gate?: GainNode) {
      if (closed || processor || node.context !== context) return null;
      try {
        source.connect(node);
        if (gate) node.connect(gate).connect(gain);
        else node.connect(gain);
        source.disconnect(gain);
      } catch {
        try { source.disconnect(node); } catch { /* not connected */ }
        node.disconnect();
        gate?.disconnect();
        return null;
      }
      processor = node;
      return () => {
        if (closed || processor !== node) return;
        processor = null;
        source.disconnect(node);
        node.disconnect();
        gate?.disconnect();
        source.connect(gain);
      };
    },
    setVolume(value: number) {
      if (closed) return;
      gain.gain.value = Number.isFinite(value) ? Math.max(0, Math.min(2, value)) : 1;
      playbackOutputChanged(context);
    },
    async resume() {
      if (!closed) await Promise.all([context.resume(), activationElement.play()]);
    },
    close() {
      if (closed) return;
      closed = true;
      playbackOutputChanged(context);
      activationElement.pause();
      activationElement.srcObject = null;
      source.disconnect();
      processor?.disconnect();
      processor = null;
      gain.disconnect();
    },
  };
}
