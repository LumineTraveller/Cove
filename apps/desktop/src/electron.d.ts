import type {
  CoveReopenResult,
  CoveUacServiceActionResult,
  CoveUacServiceStatus,
  CoveWindowsAccess,
  RemoteControlActivation,
  RemoteSecureDesktopState,
} from '../electron/remote-control-activation';
import type { RemoteKeyboardEvent, RemoteShortcutEvent } from '../electron/remote-control-keys';
import type { ApplicationAudioSource } from './features/media/application-audio/applicationAudio';
import type { RemoteControlInput } from './features/remote-control/remoteControl';
import type { RemoteDesktopState } from '@cove/client-core';
import type { UpdateState } from './features/updates/update';
import type { UpdateSettings, UpdateSettingsResult } from '../electron/update-settings-types';
import type { AnnotationOverlayFrame } from '../electron/annotation-overlay-state';
import type { AnnotationOverlayInput } from '../electron/annotation-overlay-input';
import type { InstallationIntegrityApi } from '../electron/integrity-state';
import type { NativeScreenBridge } from './features/media/screen/nativeScreenCapture';

interface CoveUpdaterApi {
  getSettings(): Promise<UpdateSettings>;
  saveSettings(serverUrl: string): Promise<UpdateSettingsResult>;
  checkGithub(): Promise<UpdateState>;
  checkAutomatically(): Promise<UpdateState>;
  getState(): Promise<UpdateState>;
  checkNow(): Promise<UpdateState>;
  installNow(): Promise<boolean>;
  openLog(): Promise<boolean>;
  onState(listener: (state: UpdateState) => void): () => void;
}

interface CoveShellApi {
  openExternal(url: string): Promise<boolean>;
}

interface CoveWindowApi {
  minimize(): Promise<boolean>;
  toggleMaximize(): Promise<boolean>;
  isMaximized(): Promise<boolean>;
  close(): Promise<boolean>;
  focus(): Promise<boolean>;
  onState(listener: (maximized: boolean) => void): () => void;
  onResize?(listener: (active: boolean) => void): () => void;
  setScreenFullscreen?(active: boolean): Promise<boolean>;
  onScreenFullscreen?(listener: (active: boolean) => void): () => void;
}

interface CoveClipboardApi {
  writeText(value: string): Promise<boolean>;
  writeImage(
    value: Uint8Array,
    mimeType: 'image/png' | 'image/gif',
    pngFallback?: Uint8Array,
  ): Promise<boolean>;
  readGif(): Promise<Uint8Array | null>;
}

interface CoveSecurityApi {
  setServerCertificateException(serverUrl: string, enabled: boolean): Promise<string | null>;
  resolveServerAddresses(hostname: string): Promise<string[]>;
}

interface CoveApplicationAudioApi {
  listSources(): Promise<ApplicationAudioSource[]>;
  start(sourceId: string): Promise<{ ok: boolean; error?: string }>;
  stop(): Promise<boolean>;
  onChunk(listener: (chunk: Uint8Array) => void): () => void;
}

interface CoveScreenAudioApi {
  start(): Promise<{ ok: boolean; error?: string; session?: number }>;
  openInput?(session: number): { ticket: string; close(): void };
  stop(): Promise<boolean>;
  onChunk(listener: (chunk: Uint8Array) => void): () => void;
}

interface CoveSystemAudioApi {
  start(): Promise<{ ok: boolean; error?: string }>;
  stop(): Promise<boolean>;
  onChunk(listener: (chunk: Uint8Array) => void): () => void;
}

interface CoveRemoteControlApi {
  supported: boolean;
  getWindowsAccess?(): Promise<CoveWindowsAccess>;
  reopenAsAdministrator?(): Promise<CoveReopenResult>;
  getUacServiceStatus?(): Promise<CoveUacServiceStatus>;
  installUacService?(): Promise<CoveUacServiceActionResult>;
  uninstallUacService?(): Promise<CoveUacServiceActionResult>;
  setActive(sessionId: string | null, desktopInput?: 1, desktopSync?: 1, uacControl?: 1): Promise<RemoteControlActivation>;
  onDesktopState?(listener: (state: RemoteDesktopState) => void): () => void;
  onSecureDesktopState?(listener: (state: RemoteSecureDesktopState) => void): () => void;
  onSecureDesktopFrame?(listener: (frame: VideoFrame, metadata: { width: number; height: number; timestamp: number }) => Promise<void>): () => void;
  sendInput(sessionId: string, input: RemoteControlInput): Promise<boolean>;
  onEmergencyStop(listener: (reason?: string) => void): () => void;
  setKeyboardCapture?(active: boolean, desktop?: boolean): void;
  gameMouseReady?(): Promise<boolean>;
  onMouseMode?(listener: (sessionId: string, relative: boolean) => void): () => void;
  onKeyboardInput?(listener: (input: RemoteKeyboardEvent) => void): () => void;
  onSystemShortcut?(listener: (shortcut: RemoteShortcutEvent) => void): () => void;
}

declare global {
  interface Window {
    coveNativeScreen?: NativeScreenBridge;
    coveVoiceOutput?: {
      open(label: string, notify: (lead: number | null) => void): {
        ticket: string;
        gain(value: number): void;
        enable(at: number): void;
        close(): void;
      };
    };
    coveScreenShareActivity?: {
      acquire(): () => void;
      acquireAudioClock?(): () => void;
      openScreenOutput?(notify: (report: { ready: boolean; age: number; gaps: number } | 'congestion' | null) => void): {
        readonly ticket: string;
        enable(gain: number, at: number, packet: number, playedAt: number): void;
        gain(gain: number): void;
        retire(at: number): void;
        close(): void;
      };
    };
    coveServerAccess?: {
      get(server: string, email: string): Promise<{ available: boolean; ok: boolean; grant?: { accessToken: string; expiresAt: number } | null }>;
      set(server: string, email: string, grant: { accessToken: string; expiresAt: number }): Promise<{ available: boolean; ok: boolean }>;
      remove(server: string, email?: string): Promise<{ available: boolean; ok: boolean }>;
      clear(): Promise<{ available: boolean; ok: boolean }>;
    };
    coveAccountPasswords?: {
      status(): Promise<{ available: boolean; ok: boolean }>;
      get(server: string, email: string): Promise<{ available: boolean; ok: boolean; password?: string | null }>;
      set(server: string, email: string, password: string): Promise<{ available: boolean; ok: boolean }>;
      remove(server: string, email: string): Promise<{ available: boolean; ok: boolean }>;
      clear(): Promise<{ available: boolean; ok: boolean }>;
    };
    coveAnnotationOverlay?: {
      bind(sessionId: string): Promise<{ token?: string; error?: string }>;
      update(token: string, frame: AnnotationOverlayFrame): Promise<boolean>;
      setInputActive(token: string, active: boolean): Promise<boolean>;
      onInput(listener: (event: { token: string; input: AnnotationOverlayInput }) => void): () => void;
      close(token: string): Promise<boolean>;
      onFailure(listener: (event: { token: string; reason: string }) => void): () => void;
    };
    coveAudioLatencyProfile?: 'adaptive' | 'legacy';
    coveUpdater?: CoveUpdaterApi;
    coveIntegrity?: InstallationIntegrityApi;
    coveShell?: CoveShellApi;
    coveWindow?: CoveWindowApi;
    coveClipboard?: CoveClipboardApi;
    coveSecurity?: CoveSecurityApi;
    coveApplicationAudio?: CoveApplicationAudioApi;
    coveScreenAudio?: CoveScreenAudioApi;
    coveSystemAudio?: CoveSystemAudioApi;
    coveRemoteControl?: CoveRemoteControlApi;
  }
}

export {};
