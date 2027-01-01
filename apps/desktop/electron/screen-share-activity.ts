import type { IpcMain, IpcMainEvent, WebContents } from 'electron';
import { acquireNativeScreenRendererActivity } from './native-screen-renderer-activity';

export function registerScreenShareActivity(
  ipc: Pick<IpcMain, 'on' | 'off'>,
  isTrusted: (event: IpcMainEvent) => boolean,
  audioClock?: (rendererId: number) => { close(): void } | undefined,
) {
  const sharing = registerActivity(ipc, isTrusted, 'cove:screen-share:activity', acquireNativeScreenRendererActivity);
  const listening = audioClock && registerActivity(ipc, isTrusted, 'cove:screen-share:audio-clock', target => {
    // Only the browser chooses the renderer. IPC carries a lifetime token, never a PID.
    const lease = audioClock(target.getOSProcessId());
    return lease && (() => lease.close());
  });
  return () => { listening?.(); sharing(); };
}

function registerActivity(
  ipc: Pick<IpcMain, 'on' | 'off'>,
  isTrusted: (event: IpcMainEvent) => boolean,
  channel: string,
  acquire: (target: WebContents) => (() => void) | undefined,
) {
  const active = new Map<WebContents, { id: number; dispose(): void }>();
  const receive = (event: IpcMainEvent, id: unknown, enabled: unknown) => {
    try { if (!isTrusted(event)) return; } catch { return; }
    if (!Number.isSafeInteger(id) || (id as number) <= 0 || typeof enabled !== 'boolean') return;
    const target = event.sender, previous = active.get(target);
    if (!enabled) {
      if (previous && previous.id === id) previous.dispose();
      return;
    }
    // Transfer the existing policy to a successor without briefly restoring
    // it. A delayed release from the previous owner is ignored.
    if (previous) { previous.id = id as number; return; }
    let release: (() => void) | undefined;
    try { release = acquire(target); } catch { return; }
    if (!release) return;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      target.off('destroyed', dispose);
      target.off('render-process-gone', dispose);
      target.off('did-start-navigation', navigating);
      if (active.get(target)?.dispose === dispose) active.delete(target);
      try { release?.(); } catch { /* A renderer can already be gone. */ }
    };
    const navigating = (details: unknown, _url?: string, inPlace?: boolean, mainFrame?: boolean) => {
      const info = details && typeof details === 'object'
        ? details as { isMainFrame?: boolean; isSameDocument?: boolean }
        : undefined;
      const isMainFrame = typeof info?.isMainFrame === 'boolean' ? info.isMainFrame : Boolean(mainFrame);
      const isSameDocument = typeof info?.isSameDocument === 'boolean' ? info.isSameDocument : Boolean(inPlace);
      if (isMainFrame && !isSameDocument) dispose();
    };
    active.set(target, { id: id as number, dispose });
    target.once('destroyed', dispose);
    target.once('render-process-gone', dispose);
    target.on('did-start-navigation', navigating);
  };
  ipc.on(channel, receive);
  return () => { ipc.off(channel, receive); [...active.values()].forEach(entry => entry.dispose()); };
}
