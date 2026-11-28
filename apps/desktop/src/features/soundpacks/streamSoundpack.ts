import { createSoundpackPlayer, type SoundpackPlayerLease } from './soundpackPlayback';

function mediaEvent(
  target: EventTarget, success: string, failure: string, signal: AbortSignal, start?: () => void,
) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const listeners = new AbortController();
    const options = { once: true, signal: listeners.signal };
    const fail = (error: unknown) => { listeners.abort(); reject(error); };
    target.addEventListener(success, () => { listeners.abort(); resolve(); }, options);
    target.addEventListener(failure, () => fail(new Error('Unable to stream soundpack')), options);
    signal.addEventListener('abort', () => fail(signal.reason), options);
    try { start?.(); } catch (error) { fail(error); }
  });
}

/** The authenticated fetch has a second reader for the complete, reusable file. */
export function streamSoundpack(response: Response): SoundpackPlayerLease & { complete: Promise<void> } {
  const source = new MediaSource();
  const player = createSoundpackPlayer(source);
  const controller = new AbortController();
  const reader = response.body!.getReader();
  const cancelReader = () => { void reader.cancel().catch(() => undefined); };
  controller.signal.addEventListener('abort', cancelReader, { once: true });
  const complete = (async () => {
    try {
      if (source.readyState !== 'open')
        await mediaEvent(source, 'sourceopen', 'sourceclose', controller.signal);
      const buffer = source.addSourceBuffer('audio/mpeg');
      let chunk = await reader.read();
      while (!chunk.done) {
        const bytes = chunk.value;
        await mediaEvent(buffer, 'updateend', 'error', controller.signal, () => {
          buffer.appendBuffer(bytes);
        });
        chunk = await reader.read();
      }
      controller.signal.throwIfAborted();
      source.endOfStream();
    } catch (error) {
      cancelReader();
      throw error;
    } finally {
      controller.signal.removeEventListener('abort', cancelReader);
      reader.releaseLock();
    }
  })();
  return { ...player, complete, release: () => { controller.abort(); player.dispose(); } };
}
