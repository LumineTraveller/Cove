import { contextBridge, ipcRenderer, sharedTexture } from "electron";
import type { NativeScreenDisplay, NativeScreenFrame, NativeScreenOptions, NativeScreenStartResult } from './native-screen-capture-protocol';
import type { UpdateState } from "./updater-core";
import type { UpdateSettings, UpdateSettingsResult } from "./update-settings-types";
import type {
  CoveReopenResult,
  CoveUacServiceActionResult,
  CoveUacServiceStatus,
  CoveWindowsAccess,
  RemoteControlActivation,
  RemoteSecureDesktopState,
} from "./remote-control-activation";
import type { RemoteControlInput } from "./remote-control";
import type { RemoteDesktopState } from '@cove/client-core';
import type { RemoteKeyboardEvent, RemoteShortcutEvent } from "./remote-control-keys";
import type { InstallationIntegrityState } from './integrity-state';

let screenActivitySequence = 0;
function screenActivity(channel: string) {
  if (screenActivitySequence >= Number.MAX_SAFE_INTEGER) throw new Error('Screen activity limit reached');
  const id = ++screenActivitySequence;
  ipcRenderer.send(channel, id, true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ipcRenderer.send(channel, id, false);
  };
}
function audioPort(key: 'screenOutput' | 'screenInput' | 'voiceOutput', channel: string,
  id: number | { id: number; label: string }, failed: () => void) {
  let live = true;
  // Transfer the port once. Decoding and packet delivery then bypass the
  // renderer event loop entirely, even when a window is being resized.
  const ticket = crypto.randomUUID();
  // Preload uses Electron's Node-only typings. Keep the DOM boundary local.
  type Port = NonNullable<Parameters<typeof ipcRenderer.postMessage>[2]>[number] & { close(): void };
  type Transfer = { source: unknown; origin: string; data?: { screenOutput?: string; screenInput?: string; voiceOutput?: string }; ports: Port[] };
  const page = globalThis as unknown as {
    origin: string;
    location: { protocol: string };
    addEventListener(type: 'message', listener: (event: Transfer) => void): void;
    removeEventListener(type: 'message', listener: (event: Transfer) => void): void;
  };
  const attach = (event: Transfer) => {
    // Chromium serializes a self-post from a packaged file:// page as
    // "null", even though window.origin is "file://". Only that same window
    // may supply the one-use port; reject opaque origins on network pages.
    const sameOrigin = page.location.protocol === 'file:'
      ? event.origin === 'null' || event.origin === page.origin
      : page.origin !== 'null' && event.origin === page.origin;
    if (!live || event.source !== page || !sameOrigin ||
        event.data?.[key] !== ticket || event.ports.length !== 1) return;
    live = false;
    page.removeEventListener('message', attach);
    try { ipcRenderer.postMessage(channel, id, [event.ports[0]]); }
    catch { event.ports[0].close(); failed(); }
  };
  page.addEventListener('message', attach);
  return { ticket, close() { live = false; page.removeEventListener('message', attach); } };
}
if (process.platform === 'win32' && process.arch === 'x64') {
  let voiceSequence = 0;
  contextBridge.exposeInMainWorld('coveVoiceOutput', {
    open(label: string, notify: (lead: number | null) => void) {
      const channel = 'cove:voice:output';
      const id = ++voiceSequence;
      let live = true;
      const listen = (_: Electron.IpcRendererEvent, key: number, lead: number | null) => {
        if (live && key === id) notify(lead);
      };
      const receiver = audioPort('voiceOutput', channel, { id, label }, () => notify(null));
      ipcRenderer.on(channel, listen);
      return {
        ticket: receiver.ticket,
        gain(value: number) { if (live) ipcRenderer.send(channel, id, 'gain', value); },
        enable(at: number) { if (live) ipcRenderer.send(channel, id, 'enable', at); },
        close() {
          if (!live) return;
          live = false;
          ipcRenderer.off(channel, listen);
          receiver.close();
          ipcRenderer.send(channel, id, 'close');
        },
      };
    },
  });
}

function openScreenOutput(notify: (value: unknown) => void) {
  const channel = 'cove:screen-audio:output';
  if (screenActivitySequence >= Number.MAX_SAFE_INTEGER) throw new Error('Screen output limit reached');
  const id = ++screenActivitySequence;
  let live = true;
  const listen = (_event: Electron.IpcRendererEvent, owner: number, state: unknown) => {
    if (live && owner === id) notify(state);
  };
  const send = (action: string, value?: number, time?: number, sync?: { packet: number; playedAt: number }) => {
    if (live) ipcRenderer.send(channel, id, action, value, time, sync);
  };
  const receiver = audioPort('screenOutput', channel, id, () => notify(null));
  ipcRenderer.on(channel, listen);
  return {
    ticket: receiver.ticket,
    enable(gain: number, at: number, packet: number, playedAt: number) {
      send('enable', gain, at, { packet, playedAt });
    },
    gain(gain: number) { send('gain', gain); },
    retire(at: number) { send('retire', undefined, at); },
    close() {
      if (!live) return;
      ipcRenderer.off(channel, listen);
      receiver.close();
      try { send('close'); } finally { live = false; }
    },
  };
}
contextBridge.exposeInMainWorld('coveScreenShareActivity', {
  acquire: () => screenActivity('cove:screen-share:activity'),
  acquireAudioClock: () => screenActivity('cove:screen-share:audio-clock'),
  ...(process.argv.includes('--cove-native-screen-hardware-av1=1') ? { openScreenOutput } : {}),
});

// Keep this bridge in the sandboxed preload: it may require Electron builtins,
// but cannot require an unbundled local runtime module. Handles never cross the
// context bridge. Each imported texture has its own transfer/release barrier.
const nativeFrameListeners = new Map<string, (frame: unknown, metadata: NativeScreenFrame) => Promise<void>>();
const nativeEndListeners = new Map<string, (reason: string) => void>();
const nativeCpuReferences = new Map<string, { sessionId: string; serial: number; bytes: Uint8Array }>();
const nativeReleasePermits = new Map<string, () => void>();
const nativeEarlyPermits = new Set<string>();
const nativeRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value);
const nativeEnabled = process.platform === 'win32' && process.argv.includes('--cove-native-gpu-capture=1') &&
  (typeof sharedTexture?.setSharedTextureReceiver === 'function' ||
    (process.versions?.electron === '44.0.0' &&
      typeof (globalThis as { VideoFrame?: NativeCpuVideoFrameConstructor }).VideoFrame === 'function'));
const nativeGpuEnabled = nativeEnabled && typeof sharedTexture?.setSharedTextureReceiver === 'function';
const nativeEarlyImportRelease = nativeGpuEnabled && process.versions?.electron === '44.0.0' &&
  process.argv.includes('--cove-native-early-import-release=1');
// Process-local receiver/import observations, not proof of released GPU resources.
const nativeEarlyImportReleaseDiagnostics = nativeEarlyImportRelease
  ? { imports: 0, released: 0, releasedBeforeListenerSettled: 0, releaseFailures: 0, openImports: 0,
    permitTimeouts: 0, receiverFailures: 0, activeReceivers: 0 } : null;
const incrementEarlyImportCounter = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
const getEarlyImportReleaseDiagnostics = () => nativeEarlyImportReleaseDiagnostics
  ? Object.freeze({ ...nativeEarlyImportReleaseDiagnostics }) : null;
type NativeCpuFrameTimingStage = 'construct' | 'listener' | 'close' | 'handler';
type NativeCpuFrameTimingAggregate = { count: number; totalMs: number; maxMs: number; buckets: number[] };
const nativeCpuFrameTimingAggregate = (): NativeCpuFrameTimingAggregate =>
  ({ count: 0, totalMs: 0, maxMs: 0, buckets: [0, 0, 0, 0, 0, 0, 0] });
// Opt-in, process-local aggregates only. No frame, request or session data is
// retained, and the default path never reads the diagnostic clock.
const nativeCpuFrameTiming: Record<NativeCpuFrameTimingStage, NativeCpuFrameTimingAggregate> | null =
  nativeEnabled && process.argv.includes('--cove-native-cpu-frame-timing=1') ? {
    construct: nativeCpuFrameTimingAggregate(), listener: nativeCpuFrameTimingAggregate(),
    close: nativeCpuFrameTimingAggregate(), handler: nativeCpuFrameTimingAggregate(),
  } : null;
const nativeCpuFrameTimingNow = (): number | undefined => {
  if (!nativeCpuFrameTiming) return undefined;
  try {
    const now = performance.now();
    return Number.isFinite(now) ? now : undefined;
  } catch { return undefined; }
};
const nativeCpuFrameTimingRecord = (stage: NativeCpuFrameTimingStage, startedAt: number | undefined) => {
  if (!nativeCpuFrameTiming || startedAt === undefined) return;
  // Diagnostics must never change receiver retirement, close or final ACK.
  try {
    const endedAt = nativeCpuFrameTimingNow();
    if (endedAt === undefined || endedAt < startedAt) return;
    const elapsed = endedAt - startedAt;
    if (!Number.isFinite(elapsed)) return;
    const aggregate = nativeCpuFrameTiming[stage];
    const bucket = elapsed < 0.5 ? 0 : elapsed < 1 ? 1 : elapsed < 2 ? 2 : elapsed < 4 ? 3 :
      elapsed < 8 ? 4 : elapsed < 16 ? 5 : 6;
    aggregate.count++;
    aggregate.totalMs += elapsed;
    aggregate.maxMs = Math.max(aggregate.maxMs, elapsed);
    aggregate.buckets[bucket]++;
  } catch { /* Diagnostics cannot affect the CPU frame ownership barrier. */ }
};
const getNativeCpuFrameTiming = () => {
  const timing = nativeCpuFrameTiming;
  if (!timing) return null;
  const clone = (stage: NativeCpuFrameTimingStage) => {
    const aggregate = timing[stage];
    return Object.freeze({ count: aggregate.count, totalMs: aggregate.totalMs, maxMs: aggregate.maxMs,
      buckets: Object.freeze([...aggregate.buckets]) });
  };
  return Object.freeze({
    // Each upper bound is exclusive; the last bucket contains 16 ms and above.
    bucketUpperBoundsMs: Object.freeze([0.5, 1, 2, 4, 8, 16, null]),
    stages: Object.freeze({ construct: clone('construct'), listener: clone('listener'), close: clone('close'), handler: clone('handler') }),
  });
};
const nativePermitKey = (metadata: NativeScreenFrame) => `${metadata.sessionId}:${metadata.serial}`;
// The intrinsic getter checks the ArrayBuffer internal slot across realms. A
// byteLength property or Symbol.toStringTag on an arbitrary object is not enough.
const nativeArrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
type NativeCpuVideoFrame = { close(): void };
type NativeCpuVideoFrameConstructor = new (data: ArrayBuffer, init: {
  format: 'NV12'; codedWidth: number; codedHeight: number; displayWidth: number; displayHeight: number; timestamp: number;
  layout: { offset: number; stride: number }[];
  colorSpace: { primaries: 'bt709' | 'smpte170m'; transfer: 'bt709' | 'smpte170m'; matrix: 'bt709' | 'smpte170m'; fullRange: false };
  transfer: ArrayBuffer[];
}) => NativeCpuVideoFrame;
const nativeFrameValid = (value: NativeScreenFrame): boolean => Boolean(value && nativeRequestId(value.requestId) &&
  typeof value.sessionId === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(value.sessionId) &&
  Number.isSafeInteger(value.serial) && value.serial > 0 && Number.isInteger(value.slot) && value.slot >= 0 && value.slot < 3 &&
  Number.isInteger(value.width) && value.width >= 2 && value.width <= 4096 &&
  Number.isInteger(value.height) && value.height >= 2 && value.height <= 2560 &&
  Number.isSafeInteger(value.timestamp) && value.timestamp >= 0 && typeof value.refresh === 'boolean' &&
  (value.pixelFormat === undefined || value.pixelFormat === 'bgra' || value.pixelFormat === 'nv12') &&
  (value.storage === undefined || value.storage === 'cpu') &&
  (value.colorSpace === undefined || value.colorSpace === 'bt601-limited' || value.colorSpace === 'bt709-limited'));

/** Electron 44 keeps getVideoFrame() references alive independently of release().
 * Remove only the import's extra reference after the existing transfer permit;
 * listener completion, frame close and main's allReferencesReleased stay owned
 * by their existing paths. Keep this inline for the sandboxed preload.
 */
async function receiveEarlyImportRelease(imported: Electron.SharedTextureImported, metadata: NativeScreenFrame) {
  const diagnostics = nativeEarlyImportReleaseDiagnostics!;
  diagnostics.activeReceivers = incrementEarlyImportCounter(diagnostics.activeReceivers);
  try {
    diagnostics.imports = incrementEarlyImportCounter(diagnostics.imports);
    diagnostics.openImports = incrementEarlyImportCounter(diagnostics.openImports);
    let releaseAttempted = false, failed = false, listenerSettled = true;
    const stopReceiver = () => {
      if (failed) return;
      failed = true;
      diagnostics.receiverFailures = incrementEarlyImportCounter(diagnostics.receiverFailures);
      if (!nativeRequestId(metadata?.requestId)) return;
      try {
        void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
      } catch { /* A destroyed receiver cannot issue another cleanup request. */ }
    };
    const releaseImport = () => {
      if (releaseAttempted) return;
      releaseAttempted = true;
      try {
        imported.release();
        diagnostics.released = incrementEarlyImportCounter(diagnostics.released);
        if (!listenerSettled) diagnostics.releasedBeforeListenerSettled =
          incrementEarlyImportCounter(diagnostics.releasedBeforeListenerSettled);
        diagnostics.openImports--;
      } catch {
        diagnostics.releaseFailures = incrementEarlyImportCounter(diagnostics.releaseFailures);
        console.warn('[native-screen] renderer_import_release_error', 'release_failed');
        // A throw is not evidence that this reference was released. Never retry.
        stopReceiver();
      }
    };
    if (!nativeFrameValid(metadata) || metadata.storage !== undefined) { releaseImport(); return; }
    const key = nativePermitKey(metadata);
    let frame: ReturnType<typeof imported.getVideoFrame> | undefined;
    let permitTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let permitSettled = nativeEarlyPermits.delete(key);
    let resolvePermit: (() => void) | undefined;
    if (!permitSettled) {
      const settlePermit = () => {
        permitSettled = true;
        resolvePermit?.();
        // Timeout settles cleanup only; it does not authorize early handoff.
        if (frame && !timedOut) releaseImport();
      };
      nativeReleasePermits.set(key, settlePermit);
      permitTimer = setTimeout(() => {
        // The original watchdog also bounds a listener after its permit arrives.
        if (!timedOut) diagnostics.permitTimeouts = incrementEarlyImportCounter(diagnostics.permitTimeouts);
        timedOut = true;
        nativeReleasePermits.delete(key);
        stopReceiver();
        settlePermit();
      }, 1500);
    }
    try {
      const listener = nativeFrameListeners.get(metadata.requestId);
      if (listener) {
        frame = imported.getVideoFrame();
        listenerSettled = false;
        if (permitSettled) releaseImport();
        try { await listener(frame, metadata); }
        finally { listenerSettled = true; }
      }
    } catch (error) {
      console.warn('[native-screen] renderer_frame_callback_error', error instanceof Error ? error.name : 'unknown');
      stopReceiver();
    } finally {
      try { frame?.close(); }
      catch { stopReceiver(); }
      if (!permitSettled) await new Promise<void>(resolve => { resolvePermit = resolve; });
      clearTimeout(permitTimer);
      nativeReleasePermits.delete(key);
      releaseImport();
      if (timedOut) nativeEarlyPermits.delete(key);
    }
  } finally {
    diagnostics.activeReceivers--;
  }
}

interface SecureFrameReference {
  sessionId?: string;
  width: number;
  height: number;
  pixelFormat: 'bgra' | 'nv12';
  colorSpace?: string;
  bytes: Uint8Array;
}

const nativeSecureReferences = new Map<string, SecureFrameReference>();

function applySecureFramePatch(
  target: Uint8Array,
  patch: Uint8Array,
  frameW: number,
  frameH: number,
  isNv12: boolean,
  region: readonly [number, number, number, number],
): boolean {
  const [rx, ry, rw, rh] = region;
  if (!Number.isInteger(rx) || !Number.isInteger(ry) || !Number.isInteger(rw) || !Number.isInteger(rh) ||
      (rx & 1) !== 0 || (ry & 1) !== 0 || (rw & 1) !== 0 || (rh & 1) !== 0 ||
      rx < 0 || ry < 0 || rw < 2 || rh < 2 || rx + rw > frameW || ry + rh > frameH) {
    return false;
  }
  if (isNv12) {
    const expectedPatchBytes = rw * rh * 3 / 2;
    if (patch.byteLength !== expectedPatchBytes || target.byteLength !== frameW * frameH * 3 / 2) return false;
    for (let row = 0; row < rh; ++row) {
      const srcStart = row * rw;
      target.set(patch.subarray(srcStart, srcStart + rw), (ry + row) * frameW + rx);
    }
    const patchUv = rw * rh;
    const targetUv = frameW * frameH;
    for (let row = 0; row < rh / 2; ++row) {
      const srcStart = patchUv + row * rw;
      target.set(patch.subarray(srcStart, srcStart + rw), targetUv + (ry / 2 + row) * frameW + rx);
    }
    return true;
  }
  const expectedPatchBytes = rw * rh * 4;
  if (patch.byteLength !== expectedPatchBytes || target.byteLength !== frameW * frameH * 4) return false;
  const rowBytes = rw * 4;
  const frameStride = frameW * 4;
  const xOff = rx * 4;
  for (let row = 0; row < rh; ++row) {
    const srcStart = row * rowBytes;
    target.set(patch.subarray(srcStart, srcStart + rowBytes), (ry + row) * frameStride + xOff);
  }
  return true;
}

if (nativeEnabled) {
  ipcRenderer.on('cove:native-screen:release-permit', (_event, metadata: NativeScreenFrame) => {
    if (!nativeFrameValid(metadata) || metadata.storage !== undefined) return;
    const key = nativePermitKey(metadata);
    const release = nativeReleasePermits.get(key);
    if (release) { nativeReleasePermits.delete(key); release(); }
    else if (nativeEarlyPermits.size < 6) nativeEarlyPermits.add(key);
  });
  ipcRenderer.on('cove:native-screen:ended', (_event, event: { requestId: string; reason: string }) => {
    if (!event || !nativeRequestId(event.requestId) || typeof event.reason !== 'string') return;
    nativeCpuReferences.delete(event.requestId);
    nativeSecureReferences.delete(event.requestId);
    nativeEndListeners.get(event.requestId)?.(event.reason);
  });
  ipcRenderer.on('cove:native-screen:cached-gpu-frame',
    async (_event, metadata: NativeScreenFrame, transfer: Electron.SharedTextureTransfer) => {
      if (!nativeFrameValid(metadata) || metadata.storage !== undefined) return;
      let imported: Electron.SharedTextureImportedSubtle | undefined;
      let frame: ReturnType<Electron.SharedTextureImportedSubtle['getVideoFrame']> | undefined;
      let failed = false;
      const stopReceiver = () => {
        if (failed) return;
        failed = true;
        void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
      };
      try {
        nativeSecureReferences.delete(metadata.requestId);
        imported = sharedTexture.subtle.finishTransferSharedTexture({ ...transfer, timestamp: metadata.timestamp });
        const listener = nativeFrameListeners.get(metadata.requestId);
        if (listener) {
          frame = imported.getVideoFrame();
          if (frame.timestamp !== metadata.timestamp) throw new Error('invalid_gpu_frame_timestamp');
          await listener(frame, metadata);
        }
      } catch {
        stopReceiver();
      } finally {
        try { frame?.close(); } catch { stopReceiver(); }
        // Electron waits for the VideoFrame's downstream GPU references here.
        // It does not release the main process's persistent slot import.
        try {
          imported?.release(() => {
            ipcRenderer.send('cove:native-screen:cached-gpu-frame-done', metadata);
          });
        } catch { stopReceiver(); }
      }
    });
  ipcRenderer.on('cove:native-screen:cpu-frame', async (_event, metadata: NativeScreenFrame, data: ArrayBuffer, baseSerial?: number) => {
    if (!nativeFrameValid(metadata) || metadata.storage !== 'cpu' || metadata.pixelFormat !== 'nv12' ||
        (metadata.colorSpace !== 'bt601-limited' && metadata.colorSpace !== 'bt709-limited') ||
        metadata.width % 2 !== 0 || metadata.height % 2 !== 0) {
      if (nativeRequestId(metadata?.requestId)) {
        void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
      }
      return;
    }
    // Starts after metadata validation and ends after synchronous final ACK send.
    const handlerStartedAt = nativeCpuFrameTimingNow();
    let frame: NativeCpuVideoFrame | undefined;
    let failed = false;
    const stopReceiver = () => {
      if (failed) return;
      failed = true;
      void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
    };
    try {
      nativeSecureReferences.delete(metadata.requestId);
      const expectedBytes = metadata.width * metadata.height * 3 / 2;
      const byteLength = nativeArrayBufferByteLength.call(data);
      if (expectedBytes > 16 * 1024 * 1024 || ((baseSerial === undefined || baseSerial === 0) && byteLength !== expectedBytes)) {
        throw new TypeError('invalid_native_cpu_frame_bytes');
      }
      const listener = nativeFrameListeners.get(metadata.requestId);
      if (listener) {
        let frameData = data;
        let transfer = [data];
        if (baseSerial === 0) {
          nativeCpuReferences.set(metadata.requestId, { sessionId: metadata.sessionId, serial: metadata.serial,
            bytes: new Uint8Array(data.slice(0)) });
        } else if (baseSerial === undefined) nativeCpuReferences.delete(metadata.requestId);
        else {
          const reference = nativeCpuReferences.get(metadata.requestId);
          const region = metadata.update;
          if (!reference || reference.sessionId !== metadata.sessionId || reference.serial !== baseSerial ||
              baseSerial !== metadata.serial - 1 || reference.bytes.byteLength !== expectedBytes ||
              !Array.isArray(region) || region.length !== 4 || !region.every(value => Number.isInteger(value) && value >= 0 && value % 2 === 0))
            throw new TypeError('invalid_native_cpu_frame_reference');
          const [x, y, width, height] = region;
          if (!width || !height || x + width > metadata.width || y + height > metadata.height ||
              height * 2 >= metadata.height || byteLength !== metadata.width * height * 3 / 2)
            throw new TypeError('invalid_native_cpu_frame_patch');
          const patch = new Uint8Array(data), stride = metadata.width;
          const yBytes = height * stride;
          reference.bytes.set(patch.subarray(0, yBytes), y * stride);
          reference.bytes.set(patch.subarray(yBytes), (metadata.height + y / 2) * stride);
          reference.serial = metadata.serial;
          // WebCodecs copies the retained reference when no transfer is given.
          // Upcoming patches must never modify a frame already sent to WebRTC.
          frameData = reference.bytes.buffer as ArrayBuffer; transfer = [];
        }
        const CpuVideoFrame = (globalThis as { VideoFrame?: NativeCpuVideoFrameConstructor }).VideoFrame;
        if (typeof CpuVideoFrame !== 'function') throw new TypeError('native_cpu_video_frame_unavailable');
        const matrix = metadata.colorSpace === 'bt601-limited' ? 'smpte170m' : 'bt709';
        const constructStartedAt = nativeCpuFrameTimingNow();
        try {
          frame = new CpuVideoFrame(frameData, {
            format: 'NV12', codedWidth: metadata.width, codedHeight: metadata.height,
            displayWidth: metadata.width, displayHeight: metadata.height, timestamp: metadata.timestamp,
            layout: [{ offset: 0, stride: metadata.width }, { offset: metadata.width * metadata.height, stride: metadata.width }],
            colorSpace: { primaries: matrix, transfer: matrix, matrix, fullRange: false },
            // Implementations may consume the ArrayBuffer; correctness also holds
            // when the constructor copies it and ignores this transfer hint.
            transfer,
          });
        } finally { nativeCpuFrameTimingRecord('construct', constructStartedAt); }
        const listenerStartedAt = nativeCpuFrameTimingNow();
        try { await listener(frame, metadata); }
        finally { nativeCpuFrameTimingRecord('listener', listenerStartedAt); }
      }
    } catch (error) {
      nativeCpuReferences.delete(metadata.requestId);
      console.warn('[native-screen] renderer_cpu_frame_error', error instanceof Error ? error.name : 'unknown');
      stopReceiver();
    } finally {
      const closeStartedAt = frame ? nativeCpuFrameTimingNow() : undefined;
      try { frame?.close(); }
      catch { stopReceiver(); }
      finally { nativeCpuFrameTimingRecord('close', closeStartedAt); }
      // Main owns the slot bytes independently. Only this CPU acknowledgment
      // returns that credit; it never participates in GPU release permits.
      try { ipcRenderer.send('cove:native-screen:cpu-frame-done', metadata); }
      finally { nativeCpuFrameTimingRecord('handler', handlerStartedAt); }
    }
  });
  ipcRenderer.on('cove:native-screen:secure-frame', async (_event, metadata: NativeScreenFrame, data: ArrayBuffer) => {
    if (!nativeFrameValid(metadata) || !(data instanceof ArrayBuffer)) {
      ipcRenderer.send('cove:native-screen:secure-frame-done', { ...metadata, resetRef: true });
      return;
    }
    let frame: NativeCpuVideoFrame | undefined;
    let resetRef = false;
    try {
      nativeCpuReferences.delete(metadata.requestId);
      const listener = nativeFrameListeners.get(metadata.requestId);
      if (listener) {
        const VideoFrameCtor = (globalThis as {
          VideoFrame?: new (data: ArrayBuffer, init: Record<string, unknown>) => NativeCpuVideoFrame;
        }).VideoFrame;
        if (typeof VideoFrameCtor === 'function') {
          const isNv12 = metadata.pixelFormat === 'nv12';
          const pixelFormat = isNv12 ? 'nv12' : 'bgra';
          const fullBytes = isNv12
            ? metadata.width * metadata.height * 3 / 2
            : metadata.width * metadata.height * 4;
          const incomingBytes = nativeArrayBufferByteLength.call(data);
          let frameData: ArrayBuffer | null = null;
          let transfer: ArrayBuffer[] = [];

          if (metadata.update) {
            const ref = nativeSecureReferences.get(metadata.requestId);
            if (ref && ref.sessionId === metadata.sessionId &&
                ref.width === metadata.width && ref.height === metadata.height &&
                ref.pixelFormat === pixelFormat && ref.colorSpace === metadata.colorSpace &&
                applySecureFramePatch(ref.bytes, new Uint8Array(data), metadata.width, metadata.height, isNv12, metadata.update)) {
              frameData = ref.bytes.buffer as ArrayBuffer;
              transfer = [];
            } else {
              nativeSecureReferences.delete(metadata.requestId);
              resetRef = true;
            }
          } else if (incomingBytes === fullBytes) {
            // Retain a clean reference copy for subsequent dirty-rect patches,
            // while transferring the incoming standalone ArrayBuffer directly.
            const refBytes = new Uint8Array(fullBytes);
            refBytes.set(new Uint8Array(data));
            nativeSecureReferences.set(metadata.requestId, {
              sessionId: metadata.sessionId,
              width: metadata.width,
              height: metadata.height,
              pixelFormat,
              colorSpace: metadata.colorSpace,
              bytes: refBytes,
            });
            frameData = data;
            transfer = [data];
          }

          if (frameData) {
            if (isNv12) {
              const matrix = metadata.colorSpace === 'bt601-limited' ? 'smpte170m' : 'bt709';
              frame = new VideoFrameCtor(frameData, {
                format: 'NV12',
                codedWidth: metadata.width,
                codedHeight: metadata.height,
                displayWidth: metadata.width,
                displayHeight: metadata.height,
                timestamp: metadata.timestamp,
                layout: [{ offset: 0, stride: metadata.width }, { offset: metadata.width * metadata.height, stride: metadata.width }],
                colorSpace: { primaries: matrix, transfer: matrix, matrix, fullRange: false },
                transfer,
              });
            } else {
              frame = new VideoFrameCtor(frameData, {
                format: 'BGRA',
                codedWidth: metadata.width,
                codedHeight: metadata.height,
                displayWidth: metadata.width,
                displayHeight: metadata.height,
                timestamp: metadata.timestamp,
                layout: [{ offset: 0, stride: metadata.width * 4 }],
                colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
                transfer,
              });
            }
            await listener(frame, metadata);
          }
        }
      }
    } catch (error) {
      nativeSecureReferences.delete(metadata.requestId);
      resetRef = true;
      console.warn('[native-screen] secure_desktop_frame_error', error instanceof Error ? error.name : 'unknown');
    } finally {
      try { frame?.close(); } catch { /* ignore */ }
      ipcRenderer.send('cove:native-screen:secure-frame-done', resetRef ? { ...metadata, resetRef: true } : metadata);
    }
  });
  if (nativeGpuEnabled) sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: imported }, metadata: NativeScreenFrame) => {
    if (nativeEarlyImportRelease) return receiveEarlyImportRelease(imported, metadata);
    let frame: ReturnType<typeof imported.getVideoFrame> | undefined;
    // A malformed message is never sent by the main broker. Retire the import
    // without issuing a slot credit rather than trusting unvalidated metadata.
    if (!nativeFrameValid(metadata) || metadata.storage !== undefined) { imported.release(); return; }
    const key = nativePermitKey(metadata);
    let permitTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let permitSettled = nativeEarlyPermits.delete(key);
    let resolvePermit: (() => void) | undefined;
    if (!permitSettled) {
      const settlePermit = () => { permitSettled = true; resolvePermit?.(); };
      nativeReleasePermits.set(key, settlePermit);
      permitTimer = setTimeout(() => {
        timedOut = true;
        nativeReleasePermits.delete(key);
        // No credit is fabricated on a timeout. Main retires this session.
        void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
        settlePermit();
      }, 1500);
    }
    try {
      const listener = nativeFrameListeners.get(metadata.requestId);
      if (listener) {
        frame = imported.getVideoFrame();
        await listener(frame, metadata);
      }
    } catch (error) {
      console.warn('[native-screen] renderer_frame_callback_error', error instanceof Error ? error.name : 'unknown');
      void ipcRenderer.invoke('cove:native-screen:stop', metadata.requestId, 'receiver_failed').catch(() => {});
    } finally {
      frame?.close();
      // Usually transfer has already settled while the listener was writing.
      // Keep the same barrier without allocating/awaiting a resolved promise.
      if (!permitSettled) await new Promise<void>(resolve => { resolvePermit = resolve; });
      clearTimeout(permitTimer);
      nativeReleasePermits.delete(key);
      // sendSharedTexture owns another main-process reference until transfer
      // completion. On timeout the entire session is retired, never reused.
      imported.release();
      if (timedOut) nativeEarlyPermits.delete(key);
    }
  });
}
contextBridge.exposeInMainWorld('coveNativeScreen', {
  supported: nativeEnabled,
  signalPlayout: process.platform === 'win32' && process.argv.includes('--cove-screen-playout=1'),
  hardwareAv1Encoding: nativeEnabled && process.argv.includes('--cove-native-screen-hardware-av1=1'),
  opaqueAv1Input: nativeGpuEnabled && process.argv.includes('--cove-native-av1-opaque=1'),
  // Experimental handoff only; the qualified runtime and explicit launch flag
  // are required. This grants no additional IPC, source or renderer authority.
  preferredFrameSink: nativeGpuEnabled && process.versions?.electron === '44.0.0'
    ? process.argv.includes('--cove-native-frame-sink=worker') ? 'worker'
      : process.argv.includes('--cove-native-frame-sink=gpu-snapshot') ? 'gpu-snapshot'
      : process.argv.includes('--cove-native-frame-sink=canvas') ? 'canvas' : undefined
    : undefined,
  getCpuFrameTiming: getNativeCpuFrameTiming,
  getEarlyImportReleaseDiagnostics,
  selectDisplay: (): Promise<NativeScreenDisplay | null> =>
    nativeEnabled ? ipcRenderer.invoke('cove:native-screen:select') : Promise.resolve(null),
  releaseDisplay: (authorizationId: string): Promise<boolean> =>
    nativeEnabled && nativeRequestId(authorizationId)
      ? ipcRenderer.invoke('cove:native-screen:release', authorizationId) : Promise.resolve(false),
  start: (requestId: string, options: NativeScreenOptions, authorizationId?: string): Promise<NativeScreenStartResult> =>
    nativeEnabled && nativeRequestId(requestId) && (authorizationId === undefined || nativeRequestId(authorizationId))
      ? ipcRenderer.invoke('cove:native-screen:start', requestId, options, authorizationId)
      : Promise.resolve({ ok: false, reason: 'unavailable' }),
  stop: (requestId: string, fault?: 'renderer_failed' | 'receiver_failed'): Promise<boolean> => nativeRequestId(requestId) &&
    (fault === undefined || fault === 'renderer_failed' || fault === 'receiver_failed')
    ? ipcRenderer.invoke('cove:native-screen:stop', requestId, fault) : Promise.resolve(false),
  onFrame: (requestId: string, listener: (frame: unknown, metadata: NativeScreenFrame) => Promise<void>) => {
    if (!nativeRequestId(requestId) || typeof listener !== 'function') return () => {};
    nativeFrameListeners.set(requestId, listener);
    return () => {
      if (nativeFrameListeners.get(requestId) !== listener) return;
      nativeFrameListeners.delete(requestId); nativeCpuReferences.delete(requestId);
    };
  },
  onEnded: (requestId: string, listener: (reason: string) => void) => {
    if (!nativeRequestId(requestId) || typeof listener !== 'function') return () => {};
    nativeEndListeners.set(requestId, listener);
    return () => { if (nativeEndListeners.get(requestId) === listener) nativeEndListeners.delete(requestId); };
  },
});

contextBridge.exposeInMainWorld('coveServerAccess', {
  get: (server: string, email: string) => ipcRenderer.invoke('cove:server-access:get', server, email),
  set: (server: string, email: string, grant: { accessToken: string; expiresAt: number }) => ipcRenderer.invoke('cove:server-access:set', server, email, grant),
  remove: (server: string, email?: string) => ipcRenderer.invoke('cove:server-access:remove', server, email),
  clear: () => ipcRenderer.invoke('cove:server-access:clear'),
});

contextBridge.exposeInMainWorld('coveAccountPasswords', {
  status: () => ipcRenderer.invoke('cove:account-password:status'),
  get: (server: string, email: string) => ipcRenderer.invoke('cove:account-password:get', server, email),
  set: (server: string, email: string, password: string) => ipcRenderer.invoke('cove:account-password:set', server, email, password),
  remove: (server: string, email: string) => ipcRenderer.invoke('cove:account-password:remove', server, email),
  clear: () => ipcRenderer.invoke('cove:account-password:clear'),
});

contextBridge.exposeInMainWorld('coveAnnotationOverlay', {
  bind: (sessionId: string) => ipcRenderer.invoke('cove:annotation-overlay:bind', sessionId),
  update: (token: string, frame: unknown) => ipcRenderer.invoke('cove:annotation-overlay:update', token, frame),
  setInputActive: (token: string, active: boolean) => ipcRenderer.invoke('cove:annotation-overlay:input-mode', token, active),
  close: (token: string) => ipcRenderer.invoke('cove:annotation-overlay:close', token),
  onFailure: (listener: (event: { token: string; reason: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: { token: string; reason: string }) => listener(event);
    ipcRenderer.on('cove:annotation-overlay:failure', handler);
    return () => ipcRenderer.off('cove:annotation-overlay:failure', handler);
  },
  onInput: (listener: (event: { token: string; input: unknown }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: { token: string; input: unknown }) => listener(event);
    ipcRenderer.on('cove:annotation-overlay:input', handler);
    return () => ipcRenderer.off('cove:annotation-overlay:input', handler);
  },
});

contextBridge.exposeInMainWorld("coveUpdater", {
  getSettings: (): Promise<UpdateSettings> => ipcRenderer.invoke("cove:update:get-settings"),
  saveSettings: (serverUrl: string): Promise<UpdateSettingsResult> => ipcRenderer.invoke("cove:update:save-settings", serverUrl),
  checkGithub: (): Promise<UpdateState> => ipcRenderer.invoke("cove:update:check-github"),
  checkAutomatically: (): Promise<UpdateState> => ipcRenderer.invoke("cove:update:check-automatically"),
  getState: (): Promise<UpdateState> =>
    ipcRenderer.invoke("cove:update:get-state"),
  checkNow: (): Promise<UpdateState> =>
    ipcRenderer.invoke("cove:update:check"),
  installNow: (): Promise<boolean> => ipcRenderer.invoke("cove:update:install"),
  openLog: (): Promise<boolean> => ipcRenderer.invoke("cove:update:open-log"),
  onState: (listener: (state: UpdateState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) =>
      listener(state);
    ipcRenderer.on("cove:update:state", handler);
    return () => ipcRenderer.off("cove:update:state", handler);
  },
});

contextBridge.exposeInMainWorld('coveIntegrity', {
  getState: (): Promise<InstallationIntegrityState> => ipcRenderer.invoke('cove:integrity:get-state'),
  checkNow: (): Promise<InstallationIntegrityState> => ipcRenderer.invoke('cove:integrity:check'),
  downloadRepair: (): Promise<InstallationIntegrityState> => ipcRenderer.invoke('cove:integrity:download'),
  cancel: (): Promise<InstallationIntegrityState> => ipcRenderer.invoke('cove:integrity:cancel'),
  launchRepair: (): Promise<boolean> => ipcRenderer.invoke('cove:integrity:launch'),
  openRelease: (): Promise<boolean> => ipcRenderer.invoke('cove:integrity:open-release'),
  onState: (listener: (state: InstallationIntegrityState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: InstallationIntegrityState) => listener(state);
    ipcRenderer.on('cove:integrity:state', handler);
    return () => ipcRenderer.off('cove:integrity:state', handler);
  },
});

contextBridge.exposeInMainWorld("coveShell", {
  openExternal: (url: string): Promise<boolean> =>
    ipcRenderer.invoke("cove:shell:open-external", url),
});

contextBridge.exposeInMainWorld("coveWindow", {
  minimize: (): Promise<boolean> => ipcRenderer.invoke("cove:window:minimize"),
  toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke("cove:window:toggle-maximize"),
  isMaximized: (): Promise<boolean> => ipcRenderer.invoke("cove:window:is-maximized"),
  close: (): Promise<boolean> => ipcRenderer.invoke("cove:window:close"),
  focus: (): Promise<boolean> => ipcRenderer.invoke("cove:window:focus"),
  setScreenFullscreen: (active: boolean): Promise<boolean> =>
    ipcRenderer.invoke("cove:window:screen-fullscreen", active),
  onScreenFullscreen: (listener: (active: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, active: boolean) => listener(active);
    ipcRenderer.on("cove:window:screen-fullscreen-changed", handler);
    return () => ipcRenderer.off("cove:window:screen-fullscreen-changed", handler);
  },
  onState: (listener: (maximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => listener(maximized);
    ipcRenderer.on("cove:window-state", handler);
    return () => ipcRenderer.off("cove:window-state", handler);
  },
  onResize: (listener: (active: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, active: boolean) => listener(active);
    ipcRenderer.on("cove:window-resizing", handler);
    return () => ipcRenderer.off("cove:window-resizing", handler);
  },
});

contextBridge.exposeInMainWorld("coveClipboard", {
  writeText: (value: string): Promise<boolean> =>
    ipcRenderer.invoke("cove:clipboard:write-text", value),
  writeImage: (value: Uint8Array, mimeType: "image/png" | "image/gif", pngFallback?: Uint8Array): Promise<boolean> =>
    ipcRenderer.invoke("cove:clipboard:write-image", value, mimeType, pngFallback),
  readGif: (): Promise<Uint8Array | null> =>
    ipcRenderer.invoke("cove:clipboard:read-gif"),
});

contextBridge.exposeInMainWorld("coveSecurity", {
  setServerCertificateException: (
    serverUrl: string,
    enabled: boolean,
  ): Promise<string | null> =>
    ipcRenderer.invoke(
      "cove:security:set-server-certificate-exception",
      serverUrl,
      enabled,
    ),
  resolveServerAddresses: (hostname: string): Promise<string[]> =>
    ipcRenderer.invoke("cove:security:resolve-server-addresses", hostname),
});

contextBridge.exposeInMainWorld("coveRemoteControl", {
  supported: process.platform === "win32",
  getWindowsAccess: (): Promise<CoveWindowsAccess> =>
    ipcRenderer.invoke("cove:remote-control:windows-access"),
  reopenAsAdministrator: (): Promise<CoveReopenResult> =>
    ipcRenderer.invoke("cove:remote-control:reopen-as-administrator"),
  getUacServiceStatus: (): Promise<CoveUacServiceStatus> =>
    ipcRenderer.invoke('cove:remote-control:uac-service-status'),
  installUacService: (): Promise<CoveUacServiceActionResult> =>
    ipcRenderer.invoke('cove:remote-control:uac-service-install'),
  uninstallUacService: (): Promise<CoveUacServiceActionResult> =>
    ipcRenderer.invoke('cove:remote-control:uac-service-uninstall'),
  setKeyboardCapture: (active: boolean, desktop = false): void =>
    ipcRenderer.send("cove:remote-control:keyboard-capture", active, desktop),
  gameMouseReady: (): Promise<boolean> =>
    ipcRenderer.invoke('cove:remote-control:game-mouse-ready'),
  onDesktopState: (listener: (state: RemoteDesktopState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: RemoteDesktopState) => listener(state);
    ipcRenderer.on('cove:remote-control:desktop-state', handler);
    return () => ipcRenderer.off('cove:remote-control:desktop-state', handler);
  },
  onSecureDesktopState: (listener: (state: RemoteSecureDesktopState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: RemoteSecureDesktopState) => listener(state);
    ipcRenderer.on('cove:remote-control:secure-desktop-state', handler);
    return () => ipcRenderer.off('cove:remote-control:secure-desktop-state', handler);
  },
  onSecureDesktopFrame: (listener: (frame: unknown, metadata: { width: number; height: number; timestamp: number }) => Promise<void>) => {
    let fallbackRef: SecureFrameReference | null = null;
    const handler = async (
      _event: Electron.IpcRendererEvent,
      meta: {
        width: number;
        height: number;
        pixelFormat: 'bgra' | 'nv12';
        colorSpace?: string;
        timestamp: number;
        update?: readonly [number, number, number, number];
      },
      data: ArrayBuffer,
    ) => {
      let frame: { close(): void } | undefined;
      let resetRef = false;
      try {
        const VideoFrameCtor = (globalThis as {
          VideoFrame?: new (buffer: ArrayBuffer, init: Record<string, unknown>) => { close(): void };
        }).VideoFrame;
        if (typeof VideoFrameCtor === 'function' && data instanceof ArrayBuffer && meta &&
            meta.width >= 2 && meta.height >= 2) {
          const isNv12 = meta.pixelFormat === 'nv12';
          const pixelFormat = isNv12 ? 'nv12' : 'bgra';
          const fullBytes = isNv12 ? meta.width * meta.height * 3 / 2 : meta.width * meta.height * 4;
          let frameData: ArrayBuffer | null = null;
          let transfer: ArrayBuffer[] = [];

          if (meta.update) {
            if (fallbackRef && fallbackRef.width === meta.width && fallbackRef.height === meta.height &&
                fallbackRef.pixelFormat === pixelFormat && fallbackRef.colorSpace === meta.colorSpace &&
                applySecureFramePatch(fallbackRef.bytes, new Uint8Array(data), meta.width, meta.height, isNv12, meta.update)) {
              frameData = fallbackRef.bytes.buffer as ArrayBuffer;
              transfer = [];
            } else {
              fallbackRef = null;
              resetRef = true;
            }
          } else if (data.byteLength === fullBytes) {
            const refBytes = new Uint8Array(fullBytes);
            refBytes.set(new Uint8Array(data));
            fallbackRef = {
              width: meta.width,
              height: meta.height,
              pixelFormat,
              colorSpace: meta.colorSpace,
              bytes: refBytes,
            };
            frameData = data;
            transfer = [data];
          }

          if (frameData) {
            const matrix = meta.colorSpace === 'bt601-limited' ? 'smpte170m' : 'bt709';
            frame = isNv12
              ? new VideoFrameCtor(frameData, {
                  format: 'NV12', codedWidth: meta.width, codedHeight: meta.height,
                  displayWidth: meta.width, displayHeight: meta.height, timestamp: meta.timestamp,
                  layout: [{ offset: 0, stride: meta.width }, { offset: meta.width * meta.height, stride: meta.width }],
                  colorSpace: { primaries: matrix, transfer: matrix, matrix, fullRange: false },
                  transfer,
                })
              : new VideoFrameCtor(frameData, {
                  format: 'BGRA', codedWidth: meta.width, codedHeight: meta.height,
                  displayWidth: meta.width, displayHeight: meta.height, timestamp: meta.timestamp,
                  layout: [{ offset: 0, stride: meta.width * 4 }],
                  colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
                  transfer,
                });
            await listener(frame, { width: meta.width, height: meta.height, timestamp: meta.timestamp });
          }
        }
      } catch {
        fallbackRef = null;
        resetRef = true;
      } finally {
        try { frame?.close(); } catch { /* ignore */ }
        ipcRenderer.send('cove:remote-control:secure-frame-done', resetRef);
      }
    };
    ipcRenderer.on('cove:remote-control:secure-frame', handler);
    return () => {
      fallbackRef = null;
      ipcRenderer.off('cove:remote-control:secure-frame', handler);
    };
  },
  onMouseMode: (listener: (sessionId: string, relative: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string, relative: boolean) => listener(id, relative);
    ipcRenderer.on('cove:remote-control:mouse-mode', handler);
    return () => ipcRenderer.off('cove:remote-control:mouse-mode', handler);
  },
  onKeyboardInput: (listener: (input: RemoteKeyboardEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, input: RemoteKeyboardEvent) => listener(input);
    ipcRenderer.on("cove:remote-control:keyboard-input", handler);
    return () => ipcRenderer.off("cove:remote-control:keyboard-input", handler);
  },
  onSystemShortcut: (listener: (shortcut: RemoteShortcutEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, shortcut: RemoteShortcutEvent) => listener(shortcut);
    ipcRenderer.on("cove:remote-control:system-shortcut", handler);
    return () => ipcRenderer.off("cove:remote-control:system-shortcut", handler);
  },
  setActive: (sessionId: string | null, desktopInput?: 1, desktopSync?: 1, uacControl?: 1): Promise<RemoteControlActivation> =>
    ipcRenderer.invoke("cove:remote-control:set-active", sessionId, desktopInput, desktopSync, uacControl),
  sendInput: (sessionId: string, input: RemoteControlInput): Promise<boolean> =>
    ipcRenderer.invoke("cove:remote-control:input", sessionId, input),
  onEmergencyStop: (listener: (reason?: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, reason?: string) => listener(reason);
    ipcRenderer.on("cove:remote-control:emergency-stop", handler);
    return () => ipcRenderer.off("cove:remote-control:emergency-stop", handler);
  },
});

contextBridge.exposeInMainWorld("coveAudioLatencyProfile",
  process.env.COVE_AUDIO_LATENCY_PROFILE === "legacy" ? "legacy" : "adaptive");

function onAudioChunk(channel: string, listener: (chunk: Uint8Array) => void) {
  const handler = (_event: Electron.IpcRendererEvent, chunk: Uint8Array, sequence?: number) => {
    try { listener(chunk); }
    finally { if (typeof sequence === "number") ipcRenderer.send(`${channel}:ack`, sequence); }
  };
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
}

contextBridge.exposeInMainWorld("coveApplicationAudio", {
  listSources: () => ipcRenderer.invoke("cove:application-audio:list"),
  start: (sourceId: string) =>
    ipcRenderer.invoke("cove:application-audio:start", sourceId),
  stop: () => ipcRenderer.invoke("cove:application-audio:stop"),
  onChunk: (listener: (chunk: Uint8Array) => void) => {
    return onAudioChunk("cove:application-audio:chunk", listener);
  },
});

// Screen sharing uses a native process-loopback capture in the main process.
// Its exclude mode removes Cove's own rendered audio from the desktop mix.
contextBridge.exposeInMainWorld("coveScreenAudio", {
  ...(process.platform === 'win32' && process.versions.electron?.startsWith('44.') ? {
    openInput: (session: number) => audioPort('screenInput', 'cove:screen-audio:input', session, () => {}),
  } : {}),
  start: () => ipcRenderer.invoke("cove:screen-audio:start"),
  stop: () => ipcRenderer.invoke("cove:screen-audio:stop"),
  onChunk: (listener: (chunk: Uint8Array) => void) => {
    return onAudioChunk("cove:screen-audio:chunk", listener);
  },
});

contextBridge.exposeInMainWorld("coveSystemAudio", {
  start: () => ipcRenderer.invoke("cove:system-audio:start"),
  stop: () => ipcRenderer.invoke("cove:system-audio:stop"),
  onChunk: (listener: (chunk: Uint8Array) => void) => {
    return onAudioChunk("cove:system-audio:chunk", listener);
  },
});
