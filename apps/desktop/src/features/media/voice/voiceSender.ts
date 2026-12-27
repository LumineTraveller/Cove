import type { Producer } from '../desktopMediaSupport';
import { voiceWorker, restoreVoiceRtp } from './voiceTransform';
import source from './voiceEncoder.js?raw';

type Processor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<AudioData>;
};

export function createVoiceSender() {
  const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: Processor })
    .MediaStreamTrackProcessor;
  if (!Processor || typeof RTCRtpScriptTransform !== 'function' || typeof AudioEncoder !== 'function') return;
  const Reader = Processor;
  let endpoint: Worker | undefined;
  let sender: RTCRtpSender | undefined;
  let transform: RTCRtpScriptTransform | undefined;
  let relay: Worker | undefined;
  let owner: Producer | undefined;
  let current: MediaStreamTrack | undefined;
  let closed = false;

  function stop() {
    if (!current) return;
    current = undefined;
    endpoint?.postMessage('reset');
  }
  function resume() {
    const track = owner?.track;
    if (closed || relay || !endpoint || !sender || !track || !track.enabled || owner?.paused ||
        track.readyState !== 'live' || sender.track !== track) return stop();
    if (current === track) return;
    stop();
    try {
      const input = new Reader({ track, maxBufferSize: 2 }).readable;
      endpoint.postMessage({ input }, [input]);
      current = track;
    } catch { /* The unmodified WebRTC encoder keeps sending. */ }
  }
  function forward() {
    if (closed || relay || !sender || sender.transform !== transform) return;
    relay = restoreVoiceRtp(sender);
    if (relay) endpoint?.terminate();
  }
  function dispose() {
    if (closed) return;
    closed = true;
    owner?.observer.off('pause', stop);
    owner?.observer.off('resume', resume);
    owner?.observer.off('trackended', stop);
    owner?.observer.off('close', dispose);
    endpoint?.terminate();
    relay?.terminate();
  }

  return {
    bind(rtp: RTCRtpSender) {
      if (closed || sender || rtp.transform) return;
      try {
        endpoint = voiceWorker(source);
        endpoint.onmessage = ({ data }) => { if (data === 'forward-error') forward(); };
        endpoint.onerror = endpoint.onmessageerror = forward;
        transform = new RTCRtpScriptTransform(endpoint);
        rtp.transform = transform;
        sender = rtp;
      } catch { dispose(); }
    },
    attach(producer: Producer) {
      if (closed || !sender || producer.closed) return dispose();
      owner = producer;
      producer.observer.on('close', dispose);
      producer.observer.on('pause', stop);
      producer.observer.on('trackended', stop);
      // syncMicrophoneMute also runs after every successful track switch.
      producer.observer.on('resume', resume);
      resume();
    },
    dispose,
  };
}
