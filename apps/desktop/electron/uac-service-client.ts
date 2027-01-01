import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { Writable } from 'node:stream';
import type {
  CoveUacServiceActionResult,
  CoveUacServiceStatus,
} from './remote-control-activation';

export const COVE_UAC_SERVICE_PIPE = '\\\\.\\pipe\\CoveUacServiceV1';
export const UAC_FRAME_MAGIC = 0x46555643; // 'CVUF' (full frame)
export const UAC_FRAME_PATCH_MAGIC = 0x50555643; // 'CVUP' (dirty-rect patch)
export const UAC_FRAME_AUTH_MAGIC = 0x41555643; // 'CVUA'
export const UAC_FRAME_ACK_OK = 0x01;
export const UAC_FRAME_ACK_RESET_REF = 0x02;
const UAC_FRAME_HEADER_BYTES = 32;
const UAC_FRAME_PATCH_HEADER_BYTES = 48;
const MAX_UAC_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_CONTROL_LINE_BYTES = 8 * 1024;

export interface UacCaptureFormat {
  width: number;
  height: number;
  pixelFormat: 'bgra' | 'nv12';
  colorSpace?: 'srgb' | 'bt709-limited' | 'bt601-limited';
}

export interface UacSecureFrame {
  width: number;
  height: number;
  pixelFormat: 'bgra' | 'nv12';
  colorSpace?: 'srgb' | 'bt709-limited' | 'bt601-limited';
  timestamp: number;
  data: Buffer;
  /** Even-aligned dirty sub-rectangle [x, y, w, h] when transmitted as a CVUP patch. */
  rect?: readonly [number, number, number, number];
}

export interface UacControlMessage {
  ready?: boolean;
  uacActive?: boolean;
  seq?: number;
  error?: boolean;
  reason?: string;
  desktopPaused?: boolean;
  relativeMouse?: boolean;
  secureDesktop?: boolean;
  kind?: string;
  emergencyStop?: boolean;
  onSecureDesktop?: boolean;
}

export interface RemoteUacSessionHandle {
  readonly writer: Pick<Writable, 'write' | 'on' | 'off' | 'writableLength'>;
  readonly closed: Promise<void>;
  updateCaptureFormat(format: UacCaptureFormat): void;
  acknowledgeSecureFrame?(resetReference?: boolean): void;
  stop(): void;
}

export interface RemoteUacBackend {
  startSession(options: {
    sessionId: string;
    desktopInput: boolean;
    capture: UacCaptureFormat;
    onControlMessage: (message: UacControlMessage) => void;
    onSecureFrame: (frame: UacSecureFrame) => void;
    onClose: (reason?: string) => void;
  }): Promise<RemoteUacSessionHandle | null>;
}

export function unsupportedUacStatus(): CoveUacServiceStatus {
  return {
    supported: false,
    binaryAvailable: false,
    installed: false,
    running: false,
    pipeReady: false,
    needsUpdate: false,
    exeAuthorized: false,
    ready: false,
  };
}

export function parseUacStatusJson(raw: string, binaryAvailable: boolean): CoveUacServiceStatus {
  const base: CoveUacServiceStatus = {
    supported: process.platform === 'win32' && process.arch === 'x64',
    binaryAvailable,
    installed: false,
    running: false,
    pipeReady: false,
    needsUpdate: false,
    exeAuthorized: false,
    ready: false,
  };
  try {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      ...base,
      installed: parsed.installed === true,
      running: parsed.running === true,
      pipeReady: parsed.pipeReady === true,
      needsUpdate: parsed.needsUpdate === true,
      exeAuthorized: parsed.exeAuthorized === true,
      ready: parsed.ready === true,
      ...(typeof parsed.serviceVersion === 'number' ? { serviceVersion: parsed.serviceVersion } : {}),
      ...(parsed.lowIntegrity === true ? { lowIntegrity: true } : {}),
      ...(typeof parsed.pipeError === 'number' && parsed.pipeError !== 0 ? { pipeError: parsed.pipeError } : {}),
    };
  } catch {
    return base;
  }
}

export function runUacHelperCli(
  executable: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve => {
    execFile(
      executable,
      args,
      { shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024, timeout: timeoutMs },
      (error, stdout) => {
        resolve({ ok: !error, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });
}

export class UacServiceManager {
  private switching = false;
  get busy(): boolean { return this.switching; }

  constructor(private readonly options: {
    supported: boolean;
    executablePath: () => string;
    coveExecutablePath: () => string;
    exists?: (file: string) => boolean;
    run?: (executable: string, args: string[], timeoutMs: number) => Promise<{ ok: boolean; stdout: string }>;
    controlled: () => boolean;
    waitForStop: () => Promise<void>;
    updating: () => boolean;
    confirmInstall: (update: boolean) => Promise<boolean>;
    confirmUninstall: () => Promise<boolean>;
    suspendInstall?: () => () => void;
  }) {}

  async status(): Promise<CoveUacServiceStatus> {
    if (!this.options.supported) return unsupportedUacStatus();
    const exe = this.options.executablePath();
    const exists = this.options.exists ?? fs.existsSync;
    if (!exe || !exists(exe)) {
      return { ...unsupportedUacStatus(), supported: true, binaryAvailable: false };
    }
    const run = this.options.run ?? runUacHelperCli;
    const result = await run(exe, ['--status', '--cove-exe', this.options.coveExecutablePath()], 4000);
    return parseUacStatusJson(result.stdout, true);
  }

  private blocked(valid: () => boolean): string | undefined {
    if (!this.options.supported || !valid()) return '请在本机的 Cove 窗口中操作。';
    if (this.options.controlled()) return '请先停止当前远程控制，再更改 UAC 安全桌面服务。';
    if (this.options.updating()) return '更新或修复正在进行，请稍后重试。';
    return undefined;
  }

  async install(valid: () => boolean): Promise<CoveUacServiceActionResult> {
    if (this.switching) return { ok: false, reason: '正在等待 Windows 确认。' };
    const blocked = this.blocked(valid);
    if (blocked) return { ok: false, reason: blocked };
    const exe = this.options.executablePath();
    const exists = this.options.exists ?? fs.existsSync;
    if (!exe || !exists(exe)) {
      return { ok: false, reason: '缺少 Cove UAC 服务组件（cove-uac-service.exe），请检查安装是否完整。' };
    }
    this.switching = true;
    let restore: (() => void) | undefined;
    try {
      await this.options.waitForStop();
      const before = await this.status();
      const conflict = this.blocked(valid);
      if (conflict) return { ok: false, reason: conflict, status: before };
      if (!(await this.options.confirmInstall(before.installed))) {
        return { ok: false, cancelled: true, status: before };
      }
      const afterConfirm = this.blocked(valid);
      if (afterConfirm) return { ok: false, reason: afterConfirm, status: before };
      restore = this.options.suspendInstall?.();
      const run = this.options.run ?? runUacHelperCli;
      const execResult = await run(
        exe,
        ['--elevate-install', '--cove-exe', this.options.coveExecutablePath()],
        0,
      );
      let parsed: { ok?: boolean; cancelled?: boolean; reason?: string } = {};
      try { parsed = JSON.parse(execResult.stdout.trim()) as typeof parsed; } catch { /* fallthrough */ }
      const next = await this.status();
      if (parsed.cancelled) return { ok: false, cancelled: true, status: next };
      if (!execResult.ok || !parsed.ok || !next.ready) {
        const reason = next.lowIntegrity
          ? '当前 Cove 目录带有低完整性（Low Mandatory Level）权限标签，Windows 阻止了与 UAC 服务通道通信；请将可执行文件恢复为中完整性后重启 Cove。'
          : '启用 UAC 安全桌面服务失败，请确认本机具有管理员权限后重试。';
        return {
          ok: false,
          reason,
          status: next,
        };
      }
      return { ok: true, status: next };
    } catch {
      return { ok: false, reason: '无法启用 UAC 安全桌面服务，请稍后重试。' };
    } finally {
      restore?.();
      this.switching = false;
    }
  }

  async uninstall(valid: () => boolean): Promise<CoveUacServiceActionResult> {
    if (this.switching) return { ok: false, reason: '正在等待 Windows 确认。' };
    const blocked = this.blocked(valid);
    if (blocked) return { ok: false, reason: blocked };
    const exe = this.options.executablePath();
    const exists = this.options.exists ?? fs.existsSync;
    if (!exe || !exists(exe)) {
      return { ok: false, reason: '缺少 Cove UAC 服务组件。' };
    }
    this.switching = true;
    try {
      await this.options.waitForStop();
      const before = await this.status();
      if (!before.installed) return { ok: true, status: before };
      const conflict = this.blocked(valid);
      if (conflict) return { ok: false, reason: conflict, status: before };
      if (!(await this.options.confirmUninstall())) {
        return { ok: false, cancelled: true, status: before };
      }
      const run = this.options.run ?? runUacHelperCli;
      const execResult = await run(exe, ['--elevate-uninstall'], 0);
      let parsed: { ok?: boolean; cancelled?: boolean } = {};
      try { parsed = JSON.parse(execResult.stdout.trim()) as typeof parsed; } catch { /* fallthrough */ }
      const next = await this.status();
      if (parsed.cancelled) return { ok: false, cancelled: true, status: next };
      if (!execResult.ok || !parsed.ok || next.installed) {
        return { ok: false, reason: '停用 UAC 安全桌面服务失败，请确认管理员权限后重试。', status: next };
      }
      return { ok: true, status: next };
    } catch {
      return { ok: false, reason: '无法停用 UAC 安全桌面服务，请稍后重试。' };
    } finally {
      this.switching = false;
    }
  }
}

function sendServiceCommandOnce(
  pipePath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ reply: Record<string, unknown> | null; retryable: boolean }> {
  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    const socket = net.createConnection(pipePath);
    const finish = (reply: Record<string, unknown> | null, retryable = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ reply, retryable });
    };
    const timer = setTimeout(() => finish(null, false), timeoutMs);
    timer.unref?.();
    socket.on('error', (err: NodeJS.ErrnoException) => {
      const retryable = err?.code === 'EBUSY' || err?.code === 'ENOENT';
      finish(null, retryable);
    });
    socket.on('connect', () => {
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish(null, false);
      }
    });
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_CONTROL_LINE_BYTES) { finish(null, false); return; }
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
        finish(parsed && typeof parsed === 'object' ? parsed : null, false);
      } catch {
        finish(null, false);
      }
    });
    socket.on('end', () => finish(null, false));
  });
}

async function sendServiceCommand(
  pipePath: string,
  payload: Record<string, unknown>,
  timeoutMs = 3500,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 4; ++attempt) {
    const remaining = Math.max(250, deadline - Date.now());
    const { reply, retryable } = await sendServiceCommandOnce(pipePath, payload, remaining);
    if (reply || !retryable || Date.now() >= deadline) return reply;
    await new Promise<void>(r => {
      const t = setTimeout(r, 60);
      t.unref?.();
    });
  }
  return null;
}

function connectPipeOnce(pipePath: string, timeoutMs: number): Promise<{ socket: net.Socket | null; retryable: boolean }> {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.createConnection(pipePath);
    const finish = (ok: boolean, retryable = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      if (!ok) { socket.destroy(); resolve({ socket: null, retryable }); }
      else resolve({ socket, retryable: false });
    };
    const onConnect = () => finish(true, false);
    const onError = (err: NodeJS.ErrnoException) => finish(false, err?.code === 'EBUSY' || err?.code === 'ENOENT');
    const timer = setTimeout(() => finish(false, false), timeoutMs);
    timer.unref?.();
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

async function connectPipe(pipePath: string, timeoutMs = 3000): Promise<net.Socket | null> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 5; ++attempt) {
    const remaining = Math.max(250, deadline - Date.now());
    const { socket, retryable } = await connectPipeOnce(pipePath, remaining);
    if (socket || !retryable || Date.now() >= deadline) return socket;
    await new Promise<void>(r => {
      const t = setTimeout(r, 50);
      t.unref?.();
    });
  }
  return null;
}

export function createUacFrameParser(onFrame: (frame: UacSecureFrame) => void, onError: () => void) {
  // Zero-reallocation streaming parser: header bytes accumulate into a 48-byte
  // scratch buffer, and each frame body writes directly into one exact-sized
  // ArrayBuffer (eliminating O(N^2) Buffer.concat copies across 64KB pipe chunks).
  const headerBuf = Buffer.alloc(UAC_FRAME_PATCH_HEADER_BYTES);
  let headerFill = 0;
  let headerNeeded = UAC_FRAME_HEADER_BYTES;
  let payloadBuf: Buffer | null = null;
  let payloadFill = 0;
  let payloadMeta: {
    width: number;
    height: number;
    pixelFormat: 'bgra' | 'nv12';
    colorSpace: 'srgb' | 'bt709-limited' | 'bt601-limited';
    timestamp: number;
    rect?: readonly [number, number, number, number];
  } | null = null;
  let failed = false;

  const fail = () => {
    failed = true;
    headerFill = 0;
    headerNeeded = UAC_FRAME_HEADER_BYTES;
    payloadBuf = null;
    payloadFill = 0;
    payloadMeta = null;
    onError();
  };

  return {
    push(chunk: Buffer) {
      if (failed || chunk.length === 0) return;
      let offset = 0;
      while (offset < chunk.length && !failed) {
        if (payloadBuf !== null && payloadMeta !== null) {
          const take = Math.min(chunk.length - offset, payloadBuf.length - payloadFill);
          chunk.copy(payloadBuf, payloadFill, offset, offset + take);
          payloadFill += take;
          offset += take;
          if (payloadFill === payloadBuf.length) {
            const meta = payloadMeta;
            const data = payloadBuf;
            payloadBuf = null;
            payloadMeta = null;
            payloadFill = 0;
            headerFill = 0;
            headerNeeded = UAC_FRAME_HEADER_BYTES;
            onFrame({
              width: meta.width,
              height: meta.height,
              pixelFormat: meta.pixelFormat,
              colorSpace: meta.colorSpace,
              timestamp: meta.timestamp,
              data,
              ...(meta.rect ? { rect: meta.rect } : {}),
            });
          }
          continue;
        }

        // First read at least 4 bytes to know whether this is a 32B full header or 48B patch header.
        const stageTarget = headerFill < 4 ? 4 : headerNeeded;
        const take = Math.min(chunk.length - offset, stageTarget - headerFill);
        chunk.copy(headerBuf, headerFill, offset, offset + take);
        headerFill += take;
        offset += take;

        if (headerFill === 4) {
          const magic = headerBuf.readUInt32LE(0);
          if (magic === UAC_FRAME_MAGIC) headerNeeded = UAC_FRAME_HEADER_BYTES;
          else if (magic === UAC_FRAME_PATCH_MAGIC) headerNeeded = UAC_FRAME_PATCH_HEADER_BYTES;
          else { fail(); return; }
          continue;
        }

        if (headerFill < headerNeeded) continue;

        const magic = headerBuf.readUInt32LE(0);
        const width = headerBuf.readUInt32LE(4);
        const height = headerBuf.readUInt32LE(8);
        const formatCode = headerBuf.readUInt32LE(12);
        const colorCode = headerBuf.readUInt32LE(16);
        const byteLength = headerBuf.readUInt32LE(20);
        const timestampBig = headerBuf.readBigUInt64LE(24);
        if (
          width < 2 || width > 4096 || height < 2 || height > 2560 ||
          (formatCode !== 0 && formatCode !== 1) ||
          byteLength === 0 || byteLength > MAX_UAC_FRAME_BYTES
        ) {
          fail();
          return;
        }
        let rect: readonly [number, number, number, number] | undefined;
        let expectedBytes: number;
        if (magic === UAC_FRAME_PATCH_MAGIC) {
          const rx = headerBuf.readUInt32LE(32);
          const ry = headerBuf.readUInt32LE(36);
          const rw = headerBuf.readUInt32LE(40);
          const rh = headerBuf.readUInt32LE(44);
          if (
            (rx & 1) !== 0 || (ry & 1) !== 0 || (rw & 1) !== 0 || (rh & 1) !== 0 ||
            rw < 2 || rh < 2 || rx + rw > width || ry + rh > height
          ) {
            fail();
            return;
          }
          rect = [rx, ry, rw, rh];
          expectedBytes = formatCode === 1 ? (rw * rh * 3) / 2 : rw * rh * 4;
        } else {
          expectedBytes = formatCode === 1 ? (width * height * 3) / 2 : width * height * 4;
        }
        if (byteLength !== expectedBytes) {
          fail();
          return;
        }
        const pixelFormat = formatCode === 1 ? 'nv12' : 'bgra';
        const colorSpace = colorCode === 2 ? 'bt601-limited' : colorCode === 1 ? 'bt709-limited' : 'srgb';
        const timestamp = Number(timestampBig <= BigInt(Number.MAX_SAFE_INTEGER) ? timestampBig : BigInt(Number.MAX_SAFE_INTEGER));
        // Back the Buffer with an exact-sized standalone ArrayBuffer so downstream IPC needs no extra copy.
        payloadBuf = Buffer.from(new ArrayBuffer(byteLength));
        payloadFill = 0;
        payloadMeta = { width, height, pixelFormat, colorSpace, timestamp, rect };
      }
    },
    reset() {
      headerFill = 0;
      headerNeeded = UAC_FRAME_HEADER_BYTES;
      payloadBuf = null;
      payloadFill = 0;
      payloadMeta = null;
    },
  };
}

export class UacPipeSessionBackend implements RemoteUacBackend {
  constructor(private readonly servicePipePath: string = COVE_UAC_SERVICE_PIPE) {}

  async startSession(options: {
    sessionId: string;
    desktopInput: boolean;
    capture: UacCaptureFormat;
    onControlMessage: (message: UacControlMessage) => void;
    onSecureFrame: (frame: UacSecureFrame) => void;
    onClose: (reason?: string) => void;
  }): Promise<RemoteUacSessionHandle | null> {
    const startReply = await sendServiceCommand(this.servicePipePath, {
      cmd: 'start-session',
      sessionId: options.sessionId,
      desktopInput: options.desktopInput ? 1 : 0,
      captureWidth: options.capture.width,
      captureHeight: options.capture.height,
      pixelFormat: options.capture.pixelFormat,
      colorSpace: options.capture.colorSpace ?? 'srgb',
    });
    if (
      !startReply ||
      startReply.ok !== true ||
      typeof startReply.controlPipe !== 'string' ||
      typeof startReply.framePipe !== 'string' ||
      typeof startReply.token !== 'string' ||
      startReply.token.length !== 64
    ) {
      return null;
    }

    const ctrlSocket = await connectPipe(startReply.controlPipe);
    if (!ctrlSocket) {
      void sendServiceCommand(this.servicePipePath, { cmd: 'stop-session', sessionId: options.sessionId }, 1000);
      return null;
    }
    try {
      ctrlSocket.write(`${JSON.stringify({ type: 'auth', token: startReply.token, sessionId: options.sessionId })}\n`);
    } catch {
      ctrlSocket.destroy();
      void sendServiceCommand(this.servicePipePath, { cmd: 'stop-session', sessionId: options.sessionId }, 1000);
      return null;
    }

    const frameSocket = await connectPipe(startReply.framePipe);
    if (!frameSocket) {
      ctrlSocket.destroy();
      void sendServiceCommand(this.servicePipePath, { cmd: 'stop-session', sessionId: options.sessionId }, 1000);
      return null;
    }
    try {
      const authBuf = Buffer.alloc(68);
      authBuf.writeUInt32LE(UAC_FRAME_AUTH_MAGIC, 0);
      authBuf.write(startReply.token, 4, 64, 'ascii');
      frameSocket.write(authBuf);
    } catch {
      ctrlSocket.destroy();
      frameSocket.destroy();
      void sendServiceCommand(this.servicePipePath, { cmd: 'stop-session', sessionId: options.sessionId }, 1000);
      return null;
    }

    let stopped = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    const finalize = (reason?: string) => {
      if (stopped) return;
      stopped = true;
      frameParser.reset();
      try { ctrlSocket.destroy(); } catch { /* ignore */ }
      try { frameSocket.destroy(); } catch { /* ignore */ }
      resolveClosed();
      options.onClose(reason);
    };

    const frameParser = createUacFrameParser(
      frame => { if (!stopped) options.onSecureFrame(frame); },
      () => finalize('安全桌面画面传输协议异常，控制已终止'),
    );
    frameSocket.on('data', (chunk: Buffer) => frameParser.push(chunk));
    frameSocket.on('error', () => { /* control channel owns session lifecycle; ignore trailing frame socket errors */ });

    let ctrlRemainder = '';
    ctrlSocket.on('data', (chunk: Buffer) => {
      if (stopped) return;
      ctrlRemainder += chunk.toString('utf8');
      if (ctrlRemainder.length > MAX_CONTROL_LINE_BYTES) {
        finalize('UAC 远控服务响应无效');
        return;
      }
      let nl: number;
      while (!stopped && (nl = ctrlRemainder.indexOf('\n')) >= 0) {
        const line = ctrlRemainder.slice(0, nl).trim();
        ctrlRemainder = ctrlRemainder.slice(nl + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line) as UacControlMessage;
          options.onControlMessage(message);
        } catch {
          finalize('UAC 远控服务响应无效');
          return;
        }
      }
    });
    ctrlSocket.on('error', () => finalize('UAC 远控服务连接已断开，控制已终止'));
    ctrlSocket.on('close', () => finalize('UAC 远控服务已退出，控制已终止'));

    const ackOkBuf = Buffer.from([UAC_FRAME_ACK_OK]);
    const ackResetBuf = Buffer.from([UAC_FRAME_ACK_RESET_REF]);
    const servicePipe = this.servicePipePath;
    const sessionId = options.sessionId;
    return {
      writer: ctrlSocket,
      closed,
      updateCaptureFormat(format: UacCaptureFormat) {
        if (stopped || ctrlSocket.destroyed) return;
        try {
          ctrlSocket.write(`${JSON.stringify({
            type: 'capture-config',
            width: format.width,
            height: format.height,
            pixelFormat: format.pixelFormat,
            colorSpace: format.colorSpace ?? 'srgb',
          })}\n`);
        } catch { /* best effort */ }
      },
      acknowledgeSecureFrame(resetReference = false) {
        if (stopped || frameSocket.destroyed) return;
        try {
          frameSocket.write(resetReference ? ackResetBuf : ackOkBuf);
        } catch { /* best effort */ }
      },
      stop() {
        if (stopped) return;
        stopped = true;
        frameParser.reset();
        try { ctrlSocket.end('{"type":"stop"}\n'); } catch { /* ignore */ }
        try { frameSocket.destroy(); } catch { /* ignore */ }
        setTimeout(() => { if (!ctrlSocket.destroyed) ctrlSocket.destroy(); }, 250).unref?.();
        void sendServiceCommand(servicePipe, { cmd: 'stop-session', sessionId }, 1000);
        resolveClosed();
      },
    };
  }
}
