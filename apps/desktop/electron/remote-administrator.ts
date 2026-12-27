import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoveReopenResult, CoveWindowsAccess } from './remote-control-activation';

type Action = 'status' | 'reopen';
interface LocalOptions {
  supported: boolean;
  run: (action: Action) => Promise<string>;
  controlled: () => boolean;
  waitForStop: () => Promise<void>;
  updating: () => boolean;
  confirm: () => Promise<boolean>;
  suspendInstall: () => () => void;
  quit: () => void;
}

const unavailable = '无法启用管理员权限，请检查 Cove 安装是否完整。';

// Only the shipped local document may request the native confirmation. Hash
// changes are normal room navigation. A web origin or a child frame is not.
export function isCoveDocument(url: string, document: string): boolean {
  try {
    const current = new URL(url);
    return current.protocol === 'file:' && !current.host && !current.search &&
      path.relative(document, fileURLToPath(current)) === '';
  } catch { return false; }
}

export function runLocalCoveAction(resources: string, action: Action): Promise<string> {
  const helper = path.join(resources, 'remote-input-helper.exe');
  const probe = action === 'status';
  const args = probe ? ['--cove-admin-status'] : ['--cove-admin-reopen', String(process.pid)];
  return new Promise(resolve => {
    // The system UAC prompt can outlive a normal command timeout. Never
    // assume it succeeded, or quit the running instance on cancellation.
    execFile(helper, args, {
      shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 256,
      timeout: probe ? 5000 : 0,
    }, (err, output) => resolve(err ? 'failed' : output.trim()));
  });
}

export class RemoteAdministration {
  private checking?: Promise<CoveWindowsAccess>;
  private switching = false;
  get busy() { return this.switching; }

  constructor(private readonly options: LocalOptions) {}

  async access(): Promise<CoveWindowsAccess> {
    if (!this.options.supported) return 'unsupported';
    // A Windows process keeps its access token for its lifetime. Never infer
    // privileges from an argument, a previous grant, or the success of runas.
    if (!this.checking) {
      this.checking = this.options.run('status').then(value =>
        value === 'administrator' || value === 'standard' ? value : 'unavailable',
      ).catch(() => 'unavailable' as const);
    }
    const result = await this.checking;
    if (result === 'unavailable') this.checking = undefined;
    return result;
  }

  private blocked(valid: () => boolean): string | undefined {
    if (!this.options.supported || !valid()) return '请在本机的 Cove 窗口中操作。';
    if (this.options.controlled()) return '请先停止远程控制，再以管理员身份重新打开 Cove。';
    if (this.options.updating()) return '更新或修复正在进行，请稍后重试。';
  }

  async reopen(valid: () => boolean): Promise<CoveReopenResult> {
    if (this.switching) return { ok: false, reason: '正在等待 Windows 确认。' };
    const blocked = this.blocked(valid);
    if (blocked) return { ok: false, reason: blocked };
    this.switching = true;
    let restore: (() => void) | undefined;
    let started = false;
    try {
      await this.options.waitForStop();
      const access = await this.access();
      if (access !== 'standard') return {
        ok: false, reason: access === 'administrator' ? 'Cove 已以管理员身份运行。' : unavailable,
      };
      const changed = this.blocked(valid);
      if (changed) return { ok: false, reason: changed };
      if (!(await this.options.confirm())) return { ok: false };
      const conflict = this.blocked(valid);
      if (conflict) return { ok: false, reason: conflict };
      restore = this.options.suspendInstall();
      const result = await this.options.run('reopen');
      if (result === 'cancelled') return { ok: false };
      if (result !== 'started') return { ok: false, reason: unavailable };
      started = true;
      this.options.quit();
      return { ok: true };
    } catch {
      return { ok: false, reason: unavailable };
    } finally {
      if (!started) {
        this.switching = false;
        restore?.();
      }
    }
  }
}

// The new instance must leave the profile and server connection to its
// predecessor until the latter has shut down. Signal 0 only checks existence.
export async function previousCoveExited(
  value: string,
  alive: (pid: number) => boolean = pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  },
  pause: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 100)),
): Promise<boolean> {
  if (!/^[1-9][0-9]{0,9}$/.test(value)) return true;
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff || pid === process.pid) return true;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (!alive(pid)) return true;
    await pause();
  }
  return !alive(pid);
}
