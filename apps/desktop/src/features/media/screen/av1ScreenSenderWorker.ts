import {
  createAv1SequenceHeaderRepeater,
  isAv1StartupKeyFrame,
  type Av1KeyFrameObservation,
  type Av1SequenceConfiguration,
} from './av1SequenceHeader';

export type Av1SenderWorkerOptions = { configuration?: Av1SequenceConfiguration; recovering: boolean };
export type Av1SenderWorkerMessage =
  'ready' | 'attached' | 'failed' | 'inspection-error' | 'keyframe-with-sequence'
  | { type: 'resumed'; gapMs: number }
  | { type: 'configuration'; value?: Av1SequenceConfiguration }
  | { type: 'keyframe'; value: Av1KeyFrameObservation };

// The renderer uses the DOM lib. Declare only the worker-side WebRTC members.
interface WorkerScope {
  onrtctransform: ((event: { transformer: {
    readable: ReadableStream<RTCEncodedVideoFrame>;
    writable: WritableStream<RTCEncodedVideoFrame>;
    options?: Av1SenderWorkerOptions;
    generateKeyFrame?(): Promise<unknown>;
  } }) => void) | null;
  postMessage(message: Av1SenderWorkerMessage): void;
}

const scope = globalThis as unknown as WorkerScope;
scope.onrtctransform = ({ transformer }) => {
  const repeatHeader = createAv1SequenceHeaderRepeater(transformer.options?.configuration,
    value => scope.postMessage({ type: 'configuration', value }));
  scope.postMessage('attached');
  let sentFirstKeyFrame = false;
  let requestedMissingHeader = false;
  let requestedAfterConfiguration = false;
  let lastTimestamp: number | undefined;
  let lastDelivery = 0;
  let continuous = 0;
  const forwarding = transformer.readable.pipeThrough(new TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>({
    transform(frame, output) {
      // RTP and delivery must agree. A reordered timestamp or a burst of
      // callbacks alone is not an interruption of the capture clock.
      const now = performance.now();
      const interval = lastTimestamp === undefined ? 0 : ((frame.timestamp - lastTimestamp) | 0) / 90;
      if (continuous >= 8 && interval >= 250 && interval < 2_970 &&
          Math.abs(now - lastDelivery - interval) < 160)
        scope.postMessage({ type: 'resumed', gapMs: interval });
      continuous = interval > 0 && interval < 80 ? Math.min(8, continuous + 1) : 0;
      lastDelivery = now;
      lastTimestamp = frame.timestamp;
      let observation: Av1KeyFrameObservation | undefined;
      try {
        observation = repeatHeader(frame);
      } catch {
        scope.postMessage('inspection-error');
      }
      output.enqueue(frame);
      if (!observation) return;
      if (frame.type === 'key') scope.postMessage({ type: 'keyframe', value: observation });
      if (sentFirstKeyFrame) return;
      if (isAv1StartupKeyFrame(observation)) {
        sentFirstKeyFrame = true;
        scope.postMessage('keyframe-with-sequence');
      } else if (observation.action === 'missing-sequence' && !requestedMissingHeader) {
        requestedMissingHeader = true;
        void transformer.generateKeyFrame?.().catch(() => {});
      } else if (observation.action === 'configuration-only' && !requestedAfterConfiguration) {
        requestedAfterConfiguration = true;
        void transformer.generateKeyFrame?.().catch(() => {});
      }
    },
  })).pipeTo(transformer.writable);
  const ended = () => scope.postMessage('failed');
  void forwarding.then(ended, ended);
  if (transformer.options?.recovering) void transformer.generateKeyFrame?.().catch(() => {});
};
scope.postMessage('ready');
