import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import path from 'path';
import { RemoteInputQueue } from './remote-input-queue';
import { needsDesktopInput, sanitizeRemoteControlInput } from '@cove/client-core';
import { HIGHER_INTEGRITY_NOTICE, type RemoteSecureDesktopState } from './remote-control-activation';
import type { RemoteControlInput, RemoteDesktopState } from '@cove/client-core';
import type {
  RemoteUacBackend,
  RemoteUacSessionHandle,
  UacCaptureFormat,
  UacControlMessage,
  UacSecureFrame,
} from './uac-service-client';

export type { RemoteControlActivation } from './remote-control-activation';

export type { RemoteControlInput };

export function isRemoteControlInput(value: unknown): value is RemoteControlInput {
  const clean = sanitizeRemoteControlInput(value);
  return !!clean && clean.type !== 'text';
}

export class RemoteInputController {
  private helper: ChildProcessWithoutNullStreams | null = null;
  private uacSession: RemoteUacSessionHandle | null = null;
  private sessionId: string | null = null;
  private queue: RemoteInputQueue | null = null;
  private desktopInput = false;
  private desktopSync = false;
  private uacControl = false;
  private secureDesktopActive = false;
  private activationSeq = 0;
  private desktopPaused = false;
  private desktopCycle = 0;
  private waitingFor?: 'capture' | 'display';
  private cancelFrame?: () => void;
  private readiness: Promise<boolean> | null = null;
  private resolveReadiness: ((ready: boolean) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped: Promise<void> = Promise.resolve();

  constructor(
    private readonly onFailure: (reason: string) => void = () => {},
    private readonly onMouseMode: (sessionId: string, relative: boolean) => void = () => {},
    private readonly onDesktopState: (state: RemoteDesktopState) => void = () => {},
    private readonly waitForCapture: (ready: () => void) => (() => void) | undefined = () => undefined,
    private readonly uacOptions?: {
      backend: RemoteUacBackend;
      getCaptureFormat: () => UacCaptureFormat;
      onSecureDesktop?: (state: RemoteSecureDesktopState) => void;
      onSecureFrame?: (frame: UacSecureFrame) => void;
    },
  ) {}

  get supported(): boolean { return process.platform === 'win32'; }
  get active(): boolean { return this.helper !== null || this.uacSession !== null; }
  get usesDesktopInput(): boolean { return this.desktopInput; }
  get usesUacControl(): boolean { return this.uacControl; }
  waitForStop(): Promise<void> { return this.stopped; }

  updateCaptureFormat(format: UacCaptureFormat) {
    if (this.uacControl && this.uacSession) {
      this.uacSession.updateCaptureFormat(format);
    }
  }

  acknowledgeSecureFrame(resetReference = false) {
    if (this.uacControl && this.uacSession) {
      this.uacSession.acknowledgeSecureFrame?.(resetReference);
    }
  }

  setActive(sessionId: string | null, desktopInput?: 1, desktopSync?: 1, uacControl?: 1): Promise<boolean> {
    if (!this.supported) return Promise.resolve(false);
    if (!sessionId) { this.stop(); return Promise.resolve(true); }
    if (!/^[a-zA-Z0-9-]{8,80}$/.test(sessionId)) return Promise.resolve(false);
    if (sessionId === this.sessionId && this.readiness) return this.readiness;
    this.stop();
    const previousStopped = this.stopped;
    const token = ++this.activationSeq;
    if (uacControl === 1) {
      if (desktopInput !== 1 || !this.uacOptions?.backend) return Promise.resolve(false);
      return this.activateUacSession(sessionId, desktopSync === 1, previousStopped, token);
    }
    const executable = app.isPackaged
      ? path.join(process.resourcesPath, 'remote-input-helper.exe')
      : path.join(app.getAppPath(), 'build', 'remote-input-helper.exe');
    if (!fs.existsSync(executable)) return Promise.resolve(false);
    try {
      this.desktopInput = desktopInput === 1;
      this.desktopSync = this.desktopInput && desktopSync === 1;
      this.uacControl = false;
      const args = this.desktopInput ? [String(process.pid), '--sync-held'] : [String(process.pid)];
      const helper = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.helper = helper;
      this.sessionId = sessionId;
      const readiness = new Promise<boolean>(resolve => { this.resolveReadiness = resolve; });
      this.readiness = readiness;
      this.queue = new RemoteInputQueue(helper.stdin, reason => this.fail(helper, reason));
      // Keep an error listener after the queue is closed; late EPIPE must not
      // crash Electron or restart a helper whose authorization was revoked.
      helper.stdin.on('error', () => this.fail(helper, '远程输入管道已关闭'));
      helper.on('exit', () => this.fail(helper, '远程输入组件已退出，控制已终止'));
      helper.on('error', () => this.fail(helper, '远程输入组件启动失败'));
      helper.stderr.resume();
      let output = '';
      helper.stdout.on('data', (chunk: Buffer) => {
        if (this.helper !== helper) return;
        output += chunk.toString('utf8');
        if (output.length > 4096) { this.fail(helper, '远程输入组件响应无效'); return; }
        let newline: number;
        while ((newline = output.indexOf('\n')) >= 0) {
          const line = output.slice(0, newline);
          output = output.slice(newline + 1);
          try {
            const message = JSON.parse(line) as {
              ready?: boolean; seq?: number; error?: boolean; reason?: string; desktopPaused?: boolean;
              relativeMouse?: boolean;
            };
            if (message.error) {
              this.fail(helper, message.reason === 'higher_integrity_window'
                ? HIGHER_INTEGRITY_NOTICE
                : 'Windows 拒绝了远程输入，控制已终止。');
              return;
            }
            if (typeof message.desktopPaused === 'boolean') this.onDesktopChanged(sessionId, message.desktopPaused);
            if (this.desktopInput && typeof message.relativeMouse === 'boolean')
              this.onMouseMode(sessionId, message.relativeMouse);
            if (message.ready && this.resolveReadiness) {
              // The old helper's ReleaseAll must finish before a new helper
              // injects a press, otherwise that old release can undo the press.
              void previousStopped.then(() => {
                if (this.helper !== helper || !this.resolveReadiness) return;
                if (this.readyTimer !== null) clearTimeout(this.readyTimer);
                this.readyTimer = null;
                this.queue?.markReady();
                this.resolveReadiness?.(this.helper === helper);
                this.resolveReadiness = null;
              });
            } else if (typeof message.seq === 'number') this.queue?.acknowledge(message.seq);
          } catch {
            this.fail(helper, '远程输入组件响应无效');
            return;
          }
        }
      });
      this.readyTimer = setTimeout(() => this.fail(helper, '远程输入组件未就绪，控制已终止'), 2000);
      return readiness;
    } catch {
      this.stop();
      return Promise.resolve(false);
    }
  }

  private activateUacSession(
    sessionId: string,
    desktopSync: boolean,
    previousStopped: Promise<void>,
    token: number,
  ): Promise<boolean> {
    const uac = this.uacOptions!;
    this.sessionId = sessionId;
    this.desktopInput = true;
    this.desktopSync = desktopSync;
    this.uacControl = true;
    const readiness = new Promise<boolean>(resolve => { this.resolveReadiness = resolve; });
    this.readiness = readiness;
    this.readyTimer = setTimeout(() => {
      if (this.activationSeq === token) this.failActive('UAC 安全桌面服务未就绪，请检查设置中的服务状态。');
    }, 5000);

    let activeHandle: RemoteUacSessionHandle | null = null;
    const isCurrent = () => this.activationSeq === token && this.sessionId === sessionId && this.uacControl;

    void previousStopped.then(async () => {
      if (!isCurrent()) return;
      const handle = await uac.backend.startSession({
        sessionId,
        desktopInput: true,
        capture: uac.getCaptureFormat(),
        onControlMessage: (message: UacControlMessage) => {
          if (!isCurrent() || (activeHandle !== null && this.uacSession !== activeHandle)) return;
          if (message.emergencyStop) {
            this.failActive(
              message.onSecureDesktop
                ? '已在安全桌面通过紧急快捷键终止远程控制'
                : '已通过紧急快捷键终止远程控制',
            );
            return;
          }
          if (message.error) {
            this.failActive(
              message.reason === 'session_locked'
                ? '系统已锁定，UAC 远程控制已自动结束。'
                : 'UAC 远控服务异常，控制已终止。',
            );
            return;
          }
          if (typeof message.secureDesktop === 'boolean') {
            this.secureDesktopActive = message.secureDesktop;
            uac.onSecureDesktop?.({
              sessionId,
              active: message.secureDesktop,
              ...(message.secureDesktop && message.kind === 'uac' ? { kind: 'uac' as const } : {}),
            });
          }
          if (typeof message.desktopPaused === 'boolean') this.onDesktopChanged(sessionId, message.desktopPaused);
          if (typeof message.relativeMouse === 'boolean') this.onMouseMode(sessionId, message.relativeMouse);
          if (message.ready && this.resolveReadiness) {
            if (this.readyTimer !== null) clearTimeout(this.readyTimer);
            this.readyTimer = null;
            this.queue?.markReady();
            this.resolveReadiness(true);
            this.resolveReadiness = null;
          } else if (typeof message.seq === 'number') {
            this.queue?.acknowledge(message.seq);
          }
        },
        onSecureFrame: (frame: UacSecureFrame) => {
          if (!isCurrent() || (activeHandle !== null && this.uacSession !== activeHandle)) return;
          uac.onSecureFrame?.(frame);
        },
        onClose: (reason?: string) => {
          if (!isCurrent() || (activeHandle !== null && this.uacSession !== activeHandle)) return;
          this.failActive(reason ?? 'UAC 安全桌面服务连接已断开，控制已终止');
        },
      });
      if (!handle) {
        if (isCurrent()) this.failActive('无法连接 Cove UAC 安全桌面服务，请确认服务已启用并运行。');
        return;
      }
      if (!isCurrent()) {
        handle.stop();
        return;
      }
      activeHandle = handle;
      this.uacSession = handle;
      this.queue = new RemoteInputQueue(handle.writer, reason => {
        if (this.uacSession === handle) this.failActive(reason);
      });
    }).catch(() => {
      if (isCurrent()) this.failActive('无法启动 Cove UAC 安全桌面服务，控制已终止。');
    });

    return readiness;
  }

  private onDesktopChanged(sessionId: string, paused: boolean) {
    if (paused === this.desktopPaused) return;
    this.desktopPaused = paused;
    if (!this.desktopSync) {
      this.queue?.setDesktopPaused(paused);
      return;
    }
    if (paused) {
      this.queue?.setDesktopPaused(true);
      this.cancelFrame?.();
      this.cancelFrame = undefined;
      // A second switch before capture resumed is still one visible pause.
      if (this.waitingFor === 'capture') return;
      this.waitingFor = 'capture';
      this.onDesktopState({ sessionId, cycle: ++this.desktopCycle, phase: 'paused' });
      return;
    }
    const cycle = this.desktopCycle;
    const captured = () => {
      if (this.sessionId !== sessionId || this.desktopPaused || cycle !== this.desktopCycle ||
          this.waitingFor !== 'capture') return;
      this.cancelFrame = undefined;
      this.waitingFor = 'display';
      this.onDesktopState({ sessionId, cycle, phase: 'restoring' });
    };
    this.cancelFrame = this.waitForCapture(captured);
    if (!this.cancelFrame) captured();
  }

  send(sessionId: string, input: RemoteControlInput): boolean {
    if (!this.supported || sessionId !== this.sessionId) return false;
    const clean = sanitizeRemoteControlInput(input);
    if (!clean || clean.type === 'text' || (!this.desktopInput && needsDesktopInput(clean))) return false;
    if (clean.type === 'held' && clean.desktopResume !== undefined) {
      if (!this.desktopPaused && this.waitingFor === 'display' && clean.desktopResume === this.desktopCycle) {
        this.waitingFor = undefined;
        this.queue?.resumeAfterFrame();
      }
      return true;
    }
    if (this.waitingFor) return true;
    // Never pass extra renderer fields (including pipe control fields) to the helper.
    return this.queue?.enqueue(clean) ?? false;
  }

  stop() {
    const previousSessionId = this.sessionId;
    const wasSecureDesktop = this.secureDesktopActive;
    ++this.activationSeq;
    this.sessionId = null;
    this.desktopInput = false;
    this.uacControl = false;
    this.secureDesktopActive = false;
    this.cancelFrame?.();
    this.cancelFrame = undefined;
    this.desktopSync = this.desktopPaused = false;
    this.waitingFor = undefined;
    this.desktopCycle = 0;
    this.resolveReadiness?.(false);
    this.resolveReadiness = null;
    this.readiness = null;
    if (this.readyTimer !== null) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.queue?.close();
    this.queue = null;
    if (wasSecureDesktop && previousSessionId) {
      this.uacOptions?.onSecureDesktop?.({ sessionId: previousSessionId, active: false });
    }
    if (this.uacSession) {
      const uacHandle = this.uacSession;
      this.uacSession = null;
      this.stopped = Promise.all([this.stopped, uacHandle.closed]).then(() => {});
      uacHandle.stop();
    }
    if (!this.helper) return;
    const helper = this.helper;
    this.helper = null;
    const closed = new Promise<void>(resolve => helper.once('close', () => resolve()));
    this.stopped = Promise.all([this.stopped, closed]).then(() => {});
    // At most the already executing command precedes this stop. Pending moves
    // and edges were discarded above; the helper releases held input in finally.
    try { helper.stdin.end('{"type":"stop"}\n'); } catch { }
    setTimeout(() => { if (helper.exitCode === null && !helper.killed) helper.kill(); }, 500).unref();
  }

  private fail(helper: ChildProcessWithoutNullStreams, reason: string) {
    if (this.helper !== helper) return;
    this.stop();
    this.onFailure(reason);
  }

  private failActive(reason: string) {
    this.stop();
    this.onFailure(reason);
  }
}
