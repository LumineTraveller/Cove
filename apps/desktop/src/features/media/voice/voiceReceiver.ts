import type { createRemoteAudioOutput } from '../audio/audioDevices';
import { voiceWorker, restoreVoiceRtp } from './voiceTransform';
import { voiceDeviceSession } from './voiceDevice';
import { interactionTiming } from '../diagnostics/interactionTiming';
import decoderSource from './voiceDecoder.js?raw';
import processorSource from './voicePlayout.js?raw';

type VoiceOutput = ReturnType<typeof createRemoteAudioOutput>;
const modules = new WeakMap<BaseAudioContext, Promise<void>>();

async function addVoiceModule(context: BaseAudioContext) {
  const url = URL.createObjectURL(new Blob([processorSource], { type: 'text/javascript' }));
  try { await context.audioWorklet.addModule(url); }
  finally { URL.revokeObjectURL(url); }
}

/** Decode only the mic subscription. The SFU and the regular receiver continue
 * to see the original Opus packets, including if the worklet is unavailable. */
export function createVoiceReceiver() {
  if (typeof RTCRtpScriptTransform !== 'function' || typeof AudioDecoder !== 'function' ||
      typeof AudioWorkletNode !== 'function' || typeof Worker !== 'function') return;
  let worker: Worker | undefined;
  let relay: Worker | undefined;
  let receiver: RTCRtpReceiver | undefined;
  let transform: RTCRtpScriptTransform | undefined;
  let node: AudioWorkletNode | undefined;
  let restore: (() => void) | undefined;
  let closed = false;
  let native = false;
  let device: ReturnType<typeof voiceDeviceSession> | undefined;

  function stopDecoding() {
    if (native) return;
    native = true;
    device?.dispose();
    if (node) {
      node.onprocessorerror = null;
      node.port.close();
    }
    restore?.();
    restore = undefined;
    if (!closed) worker?.postMessage('native');
  }

  function forwardingFailed() {
    stopDecoding();
    if (closed || relay || !receiver || receiver.track.readyState === 'ended' ||
        receiver.transform !== transform) return;
    relay = restoreVoiceRtp(receiver);
    if (relay) worker?.terminate();
  }

  function dispose() {
    if (closed) return;
    closed = true;
    receiver?.track.removeEventListener('ended', dispose);
    stopDecoding();
    worker?.terminate();
    relay?.terminate();
  }

  return {
    bind(rtp: RTCRtpReceiver) {
      if (closed || receiver || rtp.transform) return;
      try {
        worker = voiceWorker(decoderSource);
        worker.onerror = worker.onmessageerror = forwardingFailed;
        worker.onmessage = ({ data }) => {
          if (closed) return;
          if (data?.voicePackets) interactionTiming.packets(data.voicePackets);
          if (data?.wasapi) interactionTiming.playback('wasapi', data.wasapi);
          if (data === 'device-ready') device?.ready();
          if (data === 'device-stop') device?.stop();
          if (data === 'native') stopDecoding();
          if (data === 'forward-error') forwardingFailed();
        };
        transform = new RTCRtpScriptTransform(worker);
        rtp.transform = transform;
        receiver = rtp;
        rtp.track.addEventListener('ended', dispose, { once: true });
      } catch { dispose(); }
    },
    async start(output: VoiceOutput, allowDevice?: (sink: string) => boolean) {
      const context = output.gain.context;
      if (closed || native || !receiver || !worker || context.sampleRate !== 48000 || !context.audioWorklet) return;
      try {
        let module = modules.get(context);
        if (!module) {
          module = addVoiceModule(context);
          modules.set(context, module);
          void module.catch(() => modules.delete(context));
        }
        await module;
        if (closed || native || output.closed || receiver.track.readyState !== 'live') return;
        node = new AudioWorkletNode(context, 'cove-voice-playout', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          channelCount: 1, channelCountMode: 'explicit',
        });
        node.onprocessorerror = stopDecoding;
        const gate = allowDevice && window.coveVoiceOutput ? context.createGain() : undefined;
        node.port.onmessage = ({ data }) => {
          // A muted worklet is the warm standby for the native device.
          if (!closed && !native && data?.voicePlayback && gate?.gain.value !== 0)
            interactionTiming.playback('worklet', data.voicePlayback);
        };
        if (gate && allowDevice)
          device = voiceDeviceSession(output, receiver.track, gate, worker, allowDevice);
        restore = output.insertProcessor(node, gate) ?? undefined;
        if (!restore) return stopDecoding();
        const { port1, port2 } = new MessageChannel();
        node.port.postMessage({ port: port1 }, [port1]);
        worker.postMessage({ port: port2 }, [port2]);
      } catch { stopDecoding(); }
    },
    dispose,
  };
}
