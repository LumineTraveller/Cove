import type { Transport } from '../desktopMediaSupport';

type Open = (current: () => boolean, fail: () => void) => Promise<Transport>;
const providers = new WeakMap<Transport, Open>();
const active = new WeakMap<Transport, {
  peerId: string;
  channel?: Transport;
  confirmed: boolean;
  close(): void;
}>();

/** Never send the extra request to an older server: it could replace voice. */
export function supportScreenDownlink(voice: Transport, open: Open) {
  providers.set(voice, open);
}

export function screenDownlink(voice: Transport | null, peerId: string) {
  const session = voice && active.get(voice);
  return session?.peerId === peerId ? session.channel ?? voice : voice;
}

// A concurrent announcement is picked up from the latest publication once
// the video is ready. Never put the two tracks on different connections.
export function awaitingScreenVideo(voice: Transport, peerId: string) {
  const session = active.get(voice);
  return session?.peerId === peerId && !session.confirmed;
}

/** A watch owns the pair across late audio, video decoder changes and
 * publication recovery. Its lifetime is independent of microphone traffic. */
export function openScreenDownlink(voice: Transport | null | undefined, peerId: string, retry: () => void) {
  if (!voice || voice.closed) return;
  const open = providers.get(voice);
  if (!open) return;
  active.get(voice)?.close();
  const current = () => !voice.closed && active.get(voice) === session;
  const session = {
    peerId,
    channel: undefined as Transport | undefined,
    confirmed: false,
    close() {
      if (active.get(voice) !== session) return;
      active.delete(voice);
      voice.observer.off('close', session.close);
      session.channel?.close();
    },
  };
  active.set(voice, session);
  voice.observer.once('close', session.close);
  const ready = open(current, () => {
    if (!current() || !session.confirmed) return;
    session.close();
    retry();
  }).then(channel => {
    if (!current() || channel.closed || channel === voice) {
      if (channel !== voice) channel.close();
      session.close();
      return false;
    }
    session.channel = channel;
    return true;
  }).catch(() => {
    session.close();
    return false;
  });
  return {
    ready,
    close: session.close,
    get confirmed() { return session.confirmed; },
    confirm() { if (current()) session.confirmed = true; },
  };
}
