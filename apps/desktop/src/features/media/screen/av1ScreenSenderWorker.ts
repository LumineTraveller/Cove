import {
  createAv1SequenceHeaderRepeater,
  isAv1StartupKeyFrame,
  type Av1KeyFrameObservation,
  type Av1SequenceConfiguration,
} from './av1SequenceHeader';

type ForwardedPicture = { source: number; id: number; at: number };
export type Av1SenderWorkerOptions = {
  configuration?: Av1SequenceConfiguration;
  recovering: boolean;
  trackWrites?: true;
  previous?: ForwardedPicture;
};
export type Av1SenderWorkerMessage =
  'ready' | 'attached' | 'failed' | 'inspection-error' | 'keyframe-with-sequence' | 'request-keyframe'
  | { type: 'forwarded'; value: ForwardedPicture }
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

function followsForwardedFrame(frame: RTCEncodedVideoFrame, previous: ForwardedPicture) {
  try {
    const info = frame.getMetadata();
    return info.synchronizationSource === previous.source && info.frameId === previous.id + 1 &&
      info.dependencies?.length === 1 && info.dependencies[0] === previous.id;
  } catch { return false; }
}

// framesSent can already include a picture that never left a failed
// transform. Commit the reference only after the real RTP writer accepts
// it. Do not retain a frame, or wrap the higher-rate streams.
function trackWrites(output: WritableStream<RTCEncodedVideoFrame>) {
  const writer = output.getWriter();
  return new WritableStream<RTCEncodedVideoFrame>({
    async write(frame) {
      let info: RTCEncodedVideoFrameMetadata | undefined;
      try { info = frame.getMetadata(); } catch { /* No positive evidence. */ }
      await writer.write(frame);
      if (info?.synchronizationSource !== undefined && info.frameId !== undefined &&
          Number.isSafeInteger(info.frameId) && info.frameId >= 0) {
        scope.postMessage({ type: 'forwarded', value: {
          source: info.synchronizationSource, id: info.frameId,
          at: performance.timeOrigin + performance.now(),
        } });
      }
    },
    close: () => writer.close(),
    abort: reason => writer.abort(reason),
  });
}

scope.onrtctransform = ({ transformer }) => {
  const repeatHeader = createAv1SequenceHeaderRepeater(transformer.options?.configuration,
    value => scope.postMessage({ type: 'configuration', value }));
  scope.postMessage('attached');
  let sentFirstKeyFrame = false;
  let askedSender = false;
  let finished = false;
  const requestKeyFrame = () => {
    // Some Chromium builds support one-shot refresh only on the sender.
    // Never re-request after a usable key won the race with the API.
    const fallback = () => {
      if (sentFirstKeyFrame || askedSender || finished) return;
      askedSender = true;
      scope.postMessage('request-keyframe');
    };
    try {
      if (!transformer.generateKeyFrame) fallback();
      else void transformer.generateKeyFrame().catch(fallback);
    } catch { fallback(); }
  };
  // Replacing a failed transform can lose reference pictures before RTP
  // assigns sequence numbers. Sending those dependent frames to a hardware
  // decoder can force a full decoder reset. Keep only the latest candidate
  // during recovery and release it if refresh is unsupported or stalls.
  let resuming = transformer.options?.recovering === true;
  let check = transformer.options?.previous;
  if (check && performance.timeOrigin + performance.now() - check.at > 40) check = undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let candidate: RTCEncodedVideoFrame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resume = () => {
    resuming = false;
    check = undefined;
    clearTimeout(grace);
    clearTimeout(timer);
    timer = undefined;
    candidate = undefined;
  };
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
      if (resuming && check !== undefined) {
        clearTimeout(grace);
        // A low-rate sender can reattach between two encoded pictures. Only
        // pass a delta directly if its exact reference was already sent.
        if (frame.type === 'delta') {
          if (followsForwardedFrame(frame, check)) resume();
          else requestKeyFrame();
        }
        check = undefined;
      }
      if (resuming) {
        if (frame.type === 'delta') {
          candidate = frame;
          timer ??= setTimeout(() => {
            const held = candidate;
            resume();
            try { if (held) output.enqueue(held); }
            catch { /* The original stream may have closed during recovery. */ }
          }, 90);
          return;
        }
        resume();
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
        requestKeyFrame();
      } else if (observation.action === 'configuration-only' && !requestedAfterConfiguration) {
        requestedAfterConfiguration = true;
        requestKeyFrame();
      }
    },
  })).pipeTo(transformer.options?.trackWrites ? trackWrites(transformer.writable) : transformer.writable);
  const ended = () => { finished = true; resume(); scope.postMessage('failed'); };
  void forwarding.then(ended, ended);
  if (resuming) {
    if (check === undefined) requestKeyFrame();
    else grace = setTimeout(() => {
      check = undefined;
      requestKeyFrame();
    }, 40);
  }
};
scope.postMessage('ready');
