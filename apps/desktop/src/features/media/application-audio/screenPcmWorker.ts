import { ScreenPcmSink, type ScreenPcmHandoff } from './screenPcmWriter';
import { SCREEN_PCM_QUEUE_MAX_BYTES } from '../../../../electron/pcmChunkQueue';

type Handoff = { state: ScreenPcmHandoff; stream: WritableStream<AudioData>; port: MessagePort };
const scope = self as unknown as {
  postMessage(data: unknown): void;
  onmessage: (event: MessageEvent<Handoff | { gain: number } | { pcm: Uint8Array }>) => void;
};
let sink: ScreenPcmSink | undefined;
let input: MessagePort | undefined;
let reporter: ReturnType<typeof setInterval> | undefined;
let stopped = false;

function failed() {
  if (stopped) return;
  stopped = true;
  clearInterval(reporter);
  input?.close();
  sink?.close();
  scope.postMessage('failed');
}

scope.onmessage = ({ data }) => {
  if (stopped) return;
  if ('gain' in data) { sink?.setVolume(data.gain); return; }
  if ('pcm' in data) {
    if (!sink) return failed();
    sink.push(data.pcm);
    scope.postMessage('received');
    return;
  }
  if (sink) return failed();
  const { stream, state, port } = data;
  input = port;
  sink = new ScreenPcmSink(stream, state.gain, failed, state);
  port.onmessageerror = failed;
  port.onmessage = ({ data: message }) => {
    if (!Array.isArray(message)) return failed();
    const [chunk, sequence] = message;
    if (!(chunk instanceof Uint8Array) || !chunk.byteLength || chunk.byteLength > SCREEN_PCM_QUEUE_MAX_BYTES ||
        chunk.byteLength % 4 || !Number.isSafeInteger(sequence)) return failed();
    sink!.push(chunk);
    port.postMessage(sequence);
  };
  const report = () => scope.postMessage({ stats: sink!.diagnostics, established: sink!.established });
  reporter = setInterval(report, 300);
  port.postMessage('reading');
  report();
};
scope.postMessage(typeof AudioData === 'function' ? 'ready' : 'unsupported');
