/**
 * 远程控制授权结果。与 remote-control.ts 分开存放是刻意的：渲染进程要引用这个
 * 类型，而 remote-control.ts 会 import child_process / fs；一旦被渲染进程的类型图
 * 拉进来，Node 的全局 setTimeout 重载会覆盖 DOM 的，连带破坏其它文件的类型。
 */
export type RemoteControlActivation =
  | { ok: true }
  | { ok: false; reason: string };

export type CoveWindowsAccess = 'standard' | 'administrator' | 'unavailable' | 'unsupported';
export type CoveReopenResult = { ok: true } | { ok: false; reason?: string };

export interface CoveUacServiceStatus {
  supported: boolean;
  binaryAvailable: boolean;
  installed: boolean;
  running: boolean;
  pipeReady: boolean;
  needsUpdate: boolean;
  exeAuthorized: boolean;
  ready: boolean;
  serviceVersion?: number;
  lowIntegrity?: boolean;
  pipeError?: number;
}

export type CoveUacServiceActionResult =
  | { ok: true; status: CoveUacServiceStatus }
  | { ok: false; cancelled?: boolean; reason?: string; status?: CoveUacServiceStatus };

export interface RemoteSecureDesktopState {
  sessionId: string;
  active: boolean;
  kind?: 'uac';
}

export const HIGHER_INTEGRITY_NOTICE =
  '当前窗口需要更高权限，远程控制已停止。请由被控方以管理员身份重新打开 Cove，再发起共享。';
