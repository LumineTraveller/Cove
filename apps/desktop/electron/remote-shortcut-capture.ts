import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isRemoteShortcutEvent, RemoteKeyReleaseCheck, type RemoteKeyboardEvent, type RemoteShortcutEvent } from './remote-control-keys';

/** Lives only while the locally focused viewer owns the authorized remote input. */
export class RemoteShortcutCapture {
  private helper: ChildProcessWithoutNullStreams | null = null;
  private desktop = false;
  private winKeys = 0;
  private readonly keys = new RemoteKeyReleaseCheck();
  private poll?: ReturnType<typeof setInterval>;

  observe(input: RemoteKeyboardEvent) {
    if (!this.helper) return;
    this.keys.observe(input);
    if (!this.keys.active) return this.stopPolling();
    this.poll ??= setInterval(() => {
      const query = this.keys.request();
      if (query && this.helper?.stdin.writable) this.helper.stdin.write(query + '\n');
    }, 60);
  }

  private stopPolling() {
    clearInterval(this.poll);
    this.poll = undefined;
  }

  get forwardingWindows() { return this.winKeys !== 0; }

  start(nativeHandle: Buffer, desktop: boolean, deliver: (shortcut: RemoteShortcutEvent) => void, release: (code: string) => void) {
    if (this.helper && this.desktop !== desktop) this.stop();
    if (process.platform !== 'win32' || nativeHandle.length < 8 || this.helper) return;
    const executable = app.isPackaged
      ? join(process.resourcesPath, 'remote-shortcut-helper.exe')
      : join(app.getAppPath(), 'build', 'remote-shortcut-helper.exe');
    if (!existsSync(executable)) return;
    const args = [String(process.pid), nativeHandle.readBigUInt64LE().toString()];
    if (desktop) args.push('--desktop');
    const helper = spawn(executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.helper = helper;
    this.desktop = desktop;
    let ready = false;
    let remainder = '';
    const retire = () => {
      if (this.helper !== helper) return;
      const win = this.winKeys;
      this.stop();
      if (ready) deliver('AltTabReleased');
      if (win & 1) deliver('WinLeftUp');
      if (win & 2) deliver('WinRightUp');
    };
    helper.stdin.on('error', retire);
    helper.once('error', retire);
    helper.once('exit', retire);
    helper.stderr.resume();
    helper.stdout.setEncoding('utf8');
    helper.stdout.on('data', (chunk: string) => {
      if (this.helper !== helper) return;
      remainder += chunk;
      if (remainder.length > 4096) { retire(); return; }
      const lines = remainder.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        if (this.helper !== helper) return;
        const message = line.trim();
        if (!ready && message === 'ready') ready = true;
        else if (ready && /^held (-1|\d{1,8})$/.test(message)) {
          this.keys.complete(Number(message.slice(5)), release);
          if (!this.keys.active) this.stopPolling();
        }
        else if (ready && isRemoteShortcutEvent(message)) {
          if (message === 'WinLeftDown') this.winKeys |= 1;
          if (message === 'WinLeftUp') this.winKeys &= ~1;
          if (message === 'WinRightDown') this.winKeys |= 2;
          if (message === 'WinRightUp') this.winKeys &= ~2;
          deliver(message);
        }
        else { retire(); return; }
      }
    });
  }

  stop() {
    this.winKeys = 0;
    this.stopPolling();
    this.keys.clear();
    const helper = this.helper;
    this.helper = null;
    if (!helper || helper.exitCode !== null) return;
    helper.stdin.end();
    setTimeout(() => {
      if (helper.exitCode === null && !helper.killed) helper.kill();
    }, 250).unref();
  }
}
