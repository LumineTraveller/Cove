import type { Producer, Transport } from '../desktopMediaSupport';

export class ScreenTransportUnavailable extends Error {
  constructor() { super('屏幕共享通道未能连通'); }
}

/** The signalling ACK alone does not prove that the additional ICE/DTLS
 * connection can carry media. Wait before announcing a new share or attaching its viewer. */
export function waitForScreenTransport(transport: Transport) {
  if (transport.closed) return Promise.reject(new ScreenTransportUnavailable());
  if (transport.connectionState === 'connected') return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (connected: boolean) => {
      clearTimeout(timeout);
      transport.off('connectionstatechange', observe);
      transport.observer.off('close', failed);
      if (connected) resolve();
      else reject(new ScreenTransportUnavailable());
    };
    const failed = () => finish(false);
    const observe = (state: string) => {
      if (state === 'connected') finish(true);
      else if (state === 'failed' || state === 'disconnected' || state === 'closed') failed();
    };
    const timeout = setTimeout(failed, 3_500);
    transport.observer.once('close', failed);
    transport.on('connectionstatechange', observe);
    observe(transport.connectionState);
  });
}

type Factory = (isCurrent: () => boolean, fail: () => void) => Promise<Transport>;
const providers = new WeakMap<Transport, Factory>();
const active = new WeakMap<Transport, Transport>();

/** Advertised only by servers with distinct slots for the primary share and
 * the mobile compatibility stream. A previous voice-only bandwidth estimate
 * must not determine the startup rate of a newly published screen. */
export function supportScreenUplink(voice: Transport, open: Factory) {
  providers.set(voice, open);
  voice.observer.once('close', () => providers.delete(voice));
}

/** Video, system audio, and sender diagnostics must resolve the same transport. */
export function screenUplink(voice: Transport | null) {
  return voice && (active.get(voice) ?? voice);
}

/** The owner of an uncommitted offer is the start operation. After commit
 * the video producer owns both its upload connection and the paired audio. */
export function prepareScreenUplink(
  voice: Transport, signal: AbortSignal, current: () => boolean, onFailure: () => void,
) {
  const begin = providers.get(voice);
  if (!begin || voice.closed || signal.aborted || !current()) return;
  const valid = () => !signal.aborted && !voice.closed && current();
  let transport: Transport | undefined;
  let owner: Producer | undefined;
  let released = false;

  function release() {
    if (released) return;
    released = true;
    signal.removeEventListener('abort', release);
    voice.observer.off('close', release);
    owner?.observer.off('close', release);
    if (active.get(voice) === transport) active.delete(voice);
    transport?.close();
  }

  const fail = () => {
    try {
      if (!released && owner && valid() && !owner.closed && active.get(voice) === transport) onFailure();
    } finally { release(); }
  };
  return begin(valid, fail).then(candidate => {
    transport = candidate;
    if (released) { candidate.close(); return; }
    if (!valid() || candidate.closed) {
      release();
      return;
    }
    voice.observer.once('close', release);
    signal.addEventListener('abort', release, { once: true });
    return {
      transport: candidate,
      release,
      commit(video: Producer) {
        if (released || owner || !valid() || candidate.closed || video.closed) {
          release();
          throw new Error('屏幕共享连接已关闭');
        }
        owner = video;
        active.set(voice, candidate);
        video.observer.once('close', release);
      },
    };
  });
}
