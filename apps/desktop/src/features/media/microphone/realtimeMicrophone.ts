import wasmLoader from './rnnoiseWasmLoader.js?raw';
import wasmUrl from './rnnoise-v2.wasm?url';
import processorSource from './microphoneWorker.js?raw';
import { MICROPHONE_HEADROOM, type ProcessedMicrophone } from './microphoneProcessing';
import type { MicrophoneNoiseMode } from './microphoneCandidate';

type Capture = { readable: ReadableStream<AudioData> };
type Output = MediaStreamTrack & { writable: WritableStream<AudioData> };

async function loadModel() {
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error('RNNoise model unavailable');
  return response.arrayBuffer();
}

/** Chromium can transfer the capture and generator stream endpoints directly
 * to a worker. Keep the existing audio graph for other devices and engines. */
export async function createRealtimeMicrophone(
  raw: MediaStream,
  mode: MicrophoneNoiseMode,
  volume: number,
  onFailure: (owner: NonNullable<ProcessedMicrophone['context']>) => void,
): Promise<ProcessedMicrophone | undefined> {
  const { MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Generator } =
    globalThis as typeof globalThis & {
      MediaStreamTrackProcessor?: new (options: { track: MediaStreamTrack; maxBufferSize: number }) => Capture;
      MediaStreamTrackGenerator?: new (options: { kind: 'audio' }) => Output;
    };
  const track = raw.getAudioTracks()[0];
  if (!Processor || !Generator || typeof Worker !== 'function' || typeof AudioData !== 'function' ||
      track?.readyState !== 'live' || (track.getSettings().sampleRate ?? 48000) !== 48000) return;

  let worker: Worker | undefined;
  let output: Output | undefined;
  let input: Capture | undefined;
  let started = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const owner = {
    async close() {
      if (closed) return;
      closed = true;
      worker?.terminate();
      output?.stop();
      if (input && !input.readable.locked) await input.readable.cancel().catch(() => {});
    },
  };
  try {
    const wasmBinary = mode === 'rnnoise' ? await loadModel() : undefined;
    const url = URL.createObjectURL(new Blob([wasmBinary ? wasmLoader : '', '\n', processorSource],
      { type: 'text/javascript' }));
    try { worker = new Worker(url, { type: 'module', name: 'cove-microphone' }); }
    finally { URL.revokeObjectURL(url); }

    output = new Generator({ kind: 'audio' });
    input = new Processor({ track, maxBufferSize: 2 });
    const endpoint = worker;
    const stream = new MediaStream([output]);
    const readable = input.readable;
    const writable = output.writable;
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        if (closed) return;
        if (!started) reject(new Error('Microphone processor unavailable'));
        else onFailure(owner);
      };
      endpoint.onerror = endpoint.onmessageerror = fail;
      endpoint.onmessage = ({ data }) => {
        if (data === 'ready') resolve();
        else if (data === 'failed') fail();
      };
      timer = setTimeout(fail, 1100);
      endpoint.postMessage({ input: readable, output: writable, volume, wasmBinary,
        headroom: MICROPHONE_HEADROOM }, wasmBinary ? [readable, writable, wasmBinary] : [readable, writable]);
    });
    if (output.readyState !== 'live' || track.readyState !== 'live') throw new Error('Capture stopped');
    started = true;
    output.contentHint = 'speech';
    return {
      stream, context: owner,
      gain: { setVolume(value: number) { if (!closed) endpoint.postMessage({ volume: value }); } },
    };
  } catch {
    await owner.close();
    return;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
