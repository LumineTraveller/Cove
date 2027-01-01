import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as remoteInput from '@cove/client-core';
import { RemoteInputQueue } from '../electron/remote-input-queue';
import { HIGHER_INTEGRITY_NOTICE, type RemoteSecureDesktopState } from '../electron/remote-control-activation';
import type { RemoteInputController } from '../electron/remote-control';
import {
  UAC_FRAME_ACK_OK,
  UAC_FRAME_ACK_RESET_REF,
  UAC_FRAME_AUTH_MAGIC,
  UAC_FRAME_MAGIC,
  UAC_FRAME_PATCH_MAGIC,
  UacPipeSessionBackend,
  UacServiceManager,
  createUacFrameParser,
  parseUacStatusJson,
  type RemoteUacBackend,
  type RemoteUacSessionHandle,
  type UacControlMessage,
  type UacSecureFrame,
} from '../electron/uac-service-client';

function pipeName(prefix: string): string {
  const id = crypto.randomBytes(8).toString('hex');
  return process.platform === 'win32' ? `\\\\.\\pipe\\cove-test-${prefix}-${id}` : `/tmp/cove-test-${prefix}-${id}.sock`;
}

function buildBinaryFrame(width: number, height: number, pixelFormat: 'bgra' | 'nv12', colorCode: number, timestamp: bigint, data: Buffer): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(UAC_FRAME_MAGIC, 0);
  header.writeUInt32LE(width, 4);
  header.writeUInt32LE(height, 8);
  header.writeUInt32LE(pixelFormat === 'nv12' ? 1 : 0, 12);
  header.writeUInt32LE(colorCode, 16);
  header.writeUInt32LE(data.byteLength, 20);
  header.writeBigUInt64LE(timestamp, 24);
  return Buffer.concat([header, data]);
}

function buildBinaryPatchFrame(
  width: number,
  height: number,
  pixelFormat: 'bgra' | 'nv12',
  colorCode: number,
  timestamp: bigint,
  rect: readonly [number, number, number, number],
  data: Buffer,
): Buffer {
  const header = Buffer.alloc(48);
  header.writeUInt32LE(UAC_FRAME_PATCH_MAGIC, 0);
  header.writeUInt32LE(width, 4);
  header.writeUInt32LE(height, 8);
  header.writeUInt32LE(pixelFormat === 'nv12' ? 1 : 0, 12);
  header.writeUInt32LE(colorCode, 16);
  header.writeUInt32LE(data.byteLength, 20);
  header.writeBigUInt64LE(timestamp, 24);
  header.writeUInt32LE(rect[0], 32);
  header.writeUInt32LE(rect[1], 36);
  header.writeUInt32LE(rect[2], 40);
  header.writeUInt32LE(rect[3], 44);
  return Buffer.concat([header, data]);
}

function loadRemoteInputController(): typeof RemoteInputController {
  const compiled = ts.transpileModule(
    fs.readFileSync(new URL('../electron/remote-control.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
  ).outputText;
  const module = { exports: {} as { RemoteInputController: typeof RemoteInputController } };
  vm.runInNewContext(compiled, {
    exports: module.exports,
    require: (name: string) => {
      if (name === 'electron') return { app: { isPackaged: false, getAppPath: () => '/app' } };
      if (name === 'child_process') return { spawn: () => { throw new Error('ordinary helper must not spawn in UAC mode'); } };
      if (name === 'fs') return { existsSync: () => true };
      if (name === 'path') return path;
      if (name === './remote-input-queue') return { RemoteInputQueue };
      if (name === '@cove/client-core') return remoteInput;
      if (name === './remote-control-activation') return { HIGHER_INTEGRITY_NOTICE };
      throw new Error(`Unexpected dependency: ${name}`);
    },
    process: { platform: 'win32', pid: 4321 },
    Buffer,
    setTimeout,
    clearTimeout,
  });
  return module.exports.RemoteInputController;
}

test('createUacFrameParser decodes split BGRA and NV12 frames and rejects malformed headers', () => {
  const frames: UacSecureFrame[] = [];
  let errors = 0;
  const parser = createUacFrameParser(f => frames.push(f), () => { errors++; });

  const bgraBytes = Buffer.alloc(4 * 2 * 4, 0x7f);
  const packet1 = buildBinaryFrame(4, 2, 'bgra', 0, 12345n, bgraBytes);
  const nv12Bytes = Buffer.alloc((4 * 2 * 3) / 2, 0x42);
  const packet2 = buildBinaryFrame(4, 2, 'nv12', 1, 12346n, nv12Bytes);
  const combined = Buffer.concat([packet1, packet2]);

  // Feed in arbitrary chunks to test reassembly across pipe boundaries.
  parser.push(combined.subarray(0, 17));
  parser.push(combined.subarray(17, 50));
  parser.push(combined.subarray(50));

  assert.equal(errors, 0);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].pixelFormat, 'bgra');
  assert.equal(frames[0].colorSpace, 'srgb');
  assert.equal(frames[0].timestamp, 12345);
  assert.deepEqual(frames[0].data, bgraBytes);
  assert.equal(frames[1].pixelFormat, 'nv12');
  assert.equal(frames[1].colorSpace, 'bt709-limited');
  assert.equal(frames[1].timestamp, 12346);
  assert.deepEqual(frames[1].data, nv12Bytes);

  // Bad magic triggers fail-closed error callback.
  const bad = Buffer.alloc(40);
  bad.writeUInt32LE(0xdeadbeef, 0);
  parser.push(bad);
  assert.equal(errors, 1);
});

test('createUacFrameParser decodes split CVUP dirty-rect patches with standalone ArrayBuffers and rejects bad bounds', () => {
  const frames: UacSecureFrame[] = [];
  let errors = 0;
  const parser = createUacFrameParser(f => frames.push(f), () => { errors++; });

  const fullBgra = Buffer.alloc(8 * 6 * 4, 0x33);
  const bgraPatch = Buffer.alloc(4 * 2 * 4, 0x99);
  const nv12Patch = Buffer.alloc((4 * 2 * 3) / 2, 0x55);
  const stream = Buffer.concat([
    buildBinaryFrame(8, 6, 'bgra', 0, 100n, fullBgra),
    buildBinaryPatchFrame(8, 6, 'bgra', 0, 101n, [2, 2, 4, 2], bgraPatch),
    buildBinaryPatchFrame(8, 6, 'nv12', 1, 102n, [4, 2, 4, 2], nv12Patch),
  ]);

  // Feed in tiny 7-byte slices to stress header/payload boundary handling.
  for (let i = 0; i < stream.length; i += 7) {
    parser.push(stream.subarray(i, Math.min(stream.length, i + 7)));
  }

  assert.equal(errors, 0);
  assert.equal(frames.length, 3);
  assert.equal(frames[0].rect, undefined);
  assert.equal(frames[0].data.byteOffset, 0);
  assert.equal(frames[0].data.byteLength, frames[0].data.buffer.byteLength);
  assert.deepEqual(frames[1].rect, [2, 2, 4, 2]);
  assert.deepEqual(frames[1].data, bgraPatch);
  assert.equal(frames[1].data.byteOffset, 0);
  assert.equal(frames[1].data.byteLength, frames[1].data.buffer.byteLength);
  assert.deepEqual(frames[2].rect, [4, 2, 4, 2]);
  assert.equal(frames[2].pixelFormat, 'nv12');
  assert.deepEqual(frames[2].data, nv12Patch);

  // Odd rect coordinate must fail closed.
  const oddPatch = buildBinaryPatchFrame(8, 6, 'bgra', 0, 103n, [1, 2, 4, 2], bgraPatch);
  parser.push(oddPatch);
  assert.equal(errors, 1);
});

test('UacPipeSessionBackend authenticates over real local pipes, streams secure frames, and revokes on stop', async t => {
  const servicePipe = pipeName('svc');
  const ctrlPipe = pipeName('ctrl');
  const framePipe = pipeName('frm');
  const token = crypto.randomBytes(32).toString('hex');

  const serviceCommands: Record<string, unknown>[] = [];
  const ctrlReceived: Record<string, unknown>[] = [];
  let frameAuthOk = false;
  const frameAcks: number[] = [];
  let ctrlPeerSocket: net.Socket | null = null;
  let framePeerSocket: net.Socket | null = null;

  const ctrlServer = net.createServer(sock => {
    ctrlPeerSocket = sock;
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        buf = buf.slice(nl + 1);
        ctrlReceived.push(msg);
        if (msg.type === 'auth' && msg.token === token) {
          sock.write('{"ready":true,"uacActive":true}\n');
          sock.write('{"secureDesktop":true,"kind":"uac"}\n');
        } else if (typeof msg.seq === 'number') {
          sock.write(`${JSON.stringify({ seq: msg.seq })}\n`);
        }
      }
    });
  });

  const frameServer = net.createServer(sock => {
    framePeerSocket = sock;
    let authBuf: Buffer = Buffer.alloc(0);
    sock.on('data', chunk => {
      if (frameAuthOk) {
        for (const byte of chunk) frameAcks.push(byte);
        return;
      }
      authBuf = Buffer.concat([authBuf, chunk]);
      if (authBuf.length >= 68) {
        const magic = authBuf.readUInt32LE(0);
        const receivedToken = authBuf.subarray(4, 68).toString('ascii');
        frameAuthOk = magic === UAC_FRAME_AUTH_MAGIC && receivedToken === token;
        if (frameAuthOk) {
          for (const byte of authBuf.subarray(68)) frameAcks.push(byte);
          const pixels = Buffer.alloc(4 * 2 * 4, 0xaa);
          sock.write(buildBinaryFrame(4, 2, 'bgra', 0, 9999n, pixels));
        }
      }
    });
  });

  const serviceServer = net.createServer(sock => {
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const cmd = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      serviceCommands.push(cmd);
      if (cmd.cmd === 'start-session') {
        sock.end(`${JSON.stringify({ ok: true, controlPipe: ctrlPipe, framePipe, token })}\n`);
      } else if (cmd.cmd === 'stop-session') {
        sock.end('{"ok":true}\n');
      }
    });
  });

  await Promise.all([
    new Promise<void>(resolve => ctrlServer.listen(ctrlPipe, resolve)),
    new Promise<void>(resolve => frameServer.listen(framePipe, resolve)),
    new Promise<void>(resolve => serviceServer.listen(servicePipe, resolve)),
  ]);
  t.after(() => {
    ctrlPeerSocket?.destroy();
    framePeerSocket?.destroy();
    ctrlServer.close();
    frameServer.close();
    serviceServer.close();
  });

  const backend = new UacPipeSessionBackend(servicePipe);
  const controlMessages: UacControlMessage[] = [];
  const frames: UacSecureFrame[] = [];
  const closeReasons: (string | undefined)[] = [];

  const handle = await backend.startSession({
    sessionId: 'session-uac-1234',
    desktopInput: true,
    capture: { width: 4, height: 2, pixelFormat: 'bgra', colorSpace: 'srgb' },
    onControlMessage: msg => controlMessages.push(msg),
    onSecureFrame: frame => frames.push(frame),
    onClose: reason => closeReasons.push(reason),
  });
  assert.ok(handle);

  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(frameAuthOk, true);
  assert.ok(controlMessages.some(m => m.ready && m.uacActive));
  assert.ok(controlMessages.some(m => m.secureDesktop === true && m.kind === 'uac'));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].width, 4);
  assert.equal(frames[0].height, 2);
  assert.equal(frames[0].timestamp, 9999);

  handle.acknowledgeSecureFrame?.(false);
  handle.acknowledgeSecureFrame?.(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  handle.updateCaptureFormat({ width: 1280, height: 720, pixelFormat: 'nv12', colorSpace: 'bt709-limited' });
  handle.stop();
  await new Promise(resolve => setTimeout(resolve, 100));

  assert.deepEqual(frameAcks, [UAC_FRAME_ACK_OK, UAC_FRAME_ACK_RESET_REF]);

  assert.ok(ctrlReceived.some(m => m.type === 'capture-config' && m.pixelFormat === 'nv12'));
  assert.ok(ctrlReceived.some(m => m.type === 'stop'));
  assert.ok(serviceCommands.some(c => c.cmd === 'stop-session' && c.sessionId === 'session-uac-1234'));
  assert.equal(closeReasons.length, 0, 'explicit stop must not report an unexpected disconnect failure');
});

test('RemoteInputController UAC mode enforces fail-closed startup, emergency stop on secure desktop, and lock revocation', async () => {
  const RemoteInputControllerCtor = loadRemoteInputController();
  const failures: string[] = [];
  const mouseModes: Array<[string, boolean]> = [];
  const secureStates: RemoteSecureDesktopState[] = [];
  const receivedFrames: UacSecureFrame[] = [];
  let onControl!: (msg: UacControlMessage) => void;
  let onFrame!: (frame: UacSecureFrame) => void;
  let onClose!: (reason?: string) => void;
  let stoppedCount = 0;
  const writes: string[] = [];

  const mockBackend: RemoteUacBackend = {
    async startSession(opts) {
      onControl = opts.onControlMessage;
      onFrame = opts.onSecureFrame;
      onClose = opts.onClose;
      const writer = Object.assign(new EventEmitter(), {
        writableLength: 0,
        write(line: string) { writes.push(line); return true; },
      });
      const handle: RemoteUacSessionHandle = {
        writer,
        closed: Promise.resolve(),
        updateCaptureFormat() {},
        stop() { stoppedCount++; },
      };
      return handle;
    },
  };

  const controller = new RemoteInputControllerCtor(
    reason => failures.push(reason),
    (sid, relative) => mouseModes.push([sid, relative]),
    () => {},
    () => undefined,
    {
      backend: mockBackend,
      getCaptureFormat: () => ({ width: 1280, height: 720, pixelFormat: 'bgra', colorSpace: 'srgb' }),
      onSecureDesktop: state => secureStates.push(state),
      onSecureFrame: frame => receivedFrames.push(frame),
    },
  );

  // UAC control requires desktopInput === 1.
  assert.equal(await controller.setActive('session-uac-bad', undefined, undefined, 1), false);

  const readyPromise = controller.setActive('session-uac-good', 1, 1, 1);
  await new Promise(resolve => setTimeout(resolve, 10));
  onControl({ ready: true, uacActive: true });
  assert.equal(await readyPromise, true);
  assert.equal(controller.active, true);
  assert.equal(controller.usesUacControl, true);

  // Game relative mouse mode toggles propagate from UAC worker and reset when entering UAC.
  onControl({ relativeMouse: true });
  onControl({ relativeMouse: false });
  assert.deepEqual(JSON.parse(JSON.stringify(mouseModes)), [
    ['session-uac-good', true],
    ['session-uac-good', false],
  ]);

  // Secure desktop enters, delivers a frame, accepts input, then B triggers emergency stop ON secure desktop.
  onControl({ secureDesktop: true, kind: 'uac' });
  onFrame({ width: 4, height: 2, pixelFormat: 'bgra', colorSpace: 'srgb', timestamp: 100, data: Buffer.alloc(32) });
  assert.equal(receivedFrames.length, 1);
  assert.equal(controller.send('session-uac-good', { type: 'button', button: 'left', down: true, x: 0.4, y: 0.6 }), true);
  assert.equal(writes.length, 1);

  onControl({ emergencyStop: true, onSecureDesktop: true });
  assert.equal(controller.active, false);
  assert.equal(controller.usesUacControl, false);
  assert.equal(stoppedCount, 1);
  assert.match(failures[0], /安全桌面.*紧急快捷键/);
  assert.deepEqual(JSON.parse(JSON.stringify(secureStates)), [
    { sessionId: 'session-uac-good', active: true, kind: 'uac' },
    { sessionId: 'session-uac-good', active: false },
  ]);

  // Late frames and late inputs after emergency stop are completely ignored.
  onFrame({ width: 4, height: 2, pixelFormat: 'bgra', colorSpace: 'srgb', timestamp: 101, data: Buffer.alloc(32) });
  assert.equal(receivedFrames.length, 1);
  assert.equal(controller.send('session-uac-good', { type: 'key', code: 'Enter', down: true }), false);

  // Session lock error revokes immediately too.
  const ready2 = controller.setActive('session-uac-lock', 1, 1, 1);
  await new Promise(resolve => setTimeout(resolve, 10));
  onControl({ ready: true, uacActive: true });
  assert.equal(await ready2, true);
  onControl({ error: true, reason: 'session_locked' });
  assert.equal(controller.active, false);
  assert.match(failures[1], /系统已锁定/);
  void onClose;
});

test('UacServiceManager blocks changes while controlled, handles UAC cancellation, and verifies readiness', async () => {
  let installed = false;
  let running = false;
  let controlled = true;
  let confirmResult = true;
  let elevateReply = '{"ok":true}';

  const mgr = new UacServiceManager({
    supported: true,
    executablePath: () => 'C:\\Cove\\resources\\cove-uac-service.exe',
    coveExecutablePath: () => 'C:\\Cove\\Cove.exe',
    exists: () => true,
    controlled: () => controlled,
    waitForStop: async () => {},
    updating: () => false,
    confirmInstall: async () => confirmResult,
    confirmUninstall: async () => confirmResult,
    run: async (_exe, args) => {
      if (args[0] === '--status') {
        return {
          ok: true,
          stdout: JSON.stringify({
            installed, running, pipeReady: running, needsUpdate: false, exeAuthorized: installed, ready: installed && running, serviceVersion: 1,
          }),
        };
      }
      if (args[0] === '--elevate-install') {
        if (elevateReply === '{"ok":true}') { installed = true; running = true; }
        return { ok: true, stdout: elevateReply };
      }
      if (args[0] === '--elevate-uninstall') {
        installed = false; running = false;
        return { ok: true, stdout: '{"ok":true}' };
      }
      return { ok: false, stdout: '' };
    },
  });

  // Blocked while remote control is active.
  const blocked = await mgr.install(() => true);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason ?? '', /停止当前远程控制/);

  // User cancels Windows UAC prompt -> clean cancelled result.
  controlled = false;
  elevateReply = '{"ok":false,"cancelled":true}';
  const cancelled = await mgr.install(() => true);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);

  // Full install succeeds and reaches ready state.
  elevateReply = '{"ok":true}';
  const ok = await mgr.install(() => true);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.status.ready, true);

  // Uninstall removes service cleanly.
  const removed = await mgr.uninstall(() => true);
  assert.equal(removed.ok, true);
  if (removed.ok) assert.equal(removed.status.installed, false);

  // Malformed status JSON parses fail-closed.
  const malformed = parseUacStatusJson('not-json', true);
  assert.equal(malformed.ready, false);
  assert.equal(malformed.installed, false);
});
