export function voiceWorker(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try { return new Worker(url, { name: 'cove-voice' }); }
  finally { URL.revokeObjectURL(url); }
}

// Chromium does not reliably resume forwarding on transform=null. Replace
// the failed forwarder on the same RTP endpoint without renegotiating.
export function restoreVoiceRtp(rtp: RTCRtpSender | RTCRtpReceiver) {
  let relay: Worker | undefined;
  try {
    relay = voiceWorker('self.onrtctransform=({transformer:t})=>t.readable.pipeTo(t.writable).catch(()=>{})');
    rtp.transform = new RTCRtpScriptTransform(relay);
    return relay;
  } catch {
    relay?.terminate();
    return undefined;
  }
}
