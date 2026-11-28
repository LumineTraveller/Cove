import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isRemoteShortcutEvent, type RemoteShortcutEvent } from './remote-control-keys';

/** Lives only while the locally focused viewer owns the authorized remote input. */
export class RemoteShortcutCapture {
  private helper: ChildProcessWithoutNullStreams | null = null;

  start(nativeHandle: Buffer, deliver: (shortcut: RemoteShortcutEvent) => void) {
    if (process.platform !== 'win32' || nativeHandle.length < 8 || this.helper) return;
    const executable = app.isPackaged
      ? join(process.resourcesPath, 'remote-shortcut-helper.exe')
      : join(app.getAppPath(), 'build', 'remote-shortcut-helper.exe');
    if (!existsSync(executable)) return;
    const helper = spawn(executable, [String(process.pid), nativeHandle.readBigUInt64LE().toString()], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.helper = helper;
    let ready = false;
    let remainder = '';
    const retire = () => {
      if (this.helper !== helper) return;
      this.stop();
      if (ready) deliver('AltTabReleased');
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
        else if (ready && isRemoteShortcutEvent(message)) deliver(message);
        else { retire(); return; }
      }
    });
  }

  stop() {
    const helper = this.helper;
    this.helper = null;
    if (!helper || helper.exitCode !== null) return;
    helper.stdin.end();
    setTimeout(() => {
      if (helper.exitCode === null && !helper.killed) helper.kill();
    }, 250).unref();
  }
}
