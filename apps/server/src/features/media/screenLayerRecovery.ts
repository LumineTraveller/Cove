import type { types as T } from 'mediasoup';

export const INITIAL_OUTGOING_BITRATE = 10_000_000;
const RECOVERY_MS = 1_800;
const BACKOFF_MS = 4_000;
const probing = new WeakSet<T.WebRtcTransport>();

// Probe only a previously healthy link. The minimum applies
// to this receiver's transport, so never borrow it from another video stream,
// override an existing reservation, or exceed an administrator's ceiling.
function healthy(link: T.WebRtcTransportStat, outgoing: T.ConsumerStat) {
  const loss = link.rtpPacketLossSent;
  return loss !== undefined && loss >= 0 && loss <= .02 &&
    outgoing.score >= 8 && outgoing.fractionLost <= 4 &&
    (outgoing.roundTripTime ?? 0) <= 160;
}

export function watchScreenLayers(
  transport: T.WebRtcTransport,
  producer: T.Producer,
  consumer: T.Consumer,
  isOnlyVideo: () => boolean,
) {
  if (consumer.type !== 'svc' || producer.appData.type !== 'screen' ||
      producer.rtpParameters.codecs[0]?.mimeType.toLowerCase() !== 'video/av1' ||
      producer.rtpParameters.encodings?.length !== 1 ||
      producer.rtpParameters.encodings[0].scalabilityMode !== 'L1T2') return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let floor = 0;
  let until = 0;
  let nextProbe = 0;
  let longBackoff = false;

  function live() {
    return !transport.closed && !producer.closed && !producer.paused &&
      !consumer.closed && !consumer.paused && !consumer.producerPaused;
  }
  function needsVideo() {
    return live() && !consumer.currentLayers && !probing.has(transport) && isOnlyVideo();
  }
  function schedule() {
    clearTimeout(timer);
    if (busy) return;
    if (!floor && !live()) return;
    if (floor && (!live() || !isOnlyVideo())) { void check(); return; }
    if (!floor && consumer.currentLayers) return;
    const ms = floor ? Math.min(300, Math.max(0, until - Date.now())) : Math.max(500, nextProbe - Date.now());
    timer = setTimeout(() => { void check(); }, ms);
    timer.unref?.();
  }
  async function release() {
    // Do not clear a later setting from a different transport owner.
    if (!transport.closed) {
      // If stats fail, retry cleanup instead of resetting an unknown owner's
      // setting. A closed transport has already discarded its reservation.
      const [current] = await transport.getStats();
      if (!transport.closed && current?.minOutgoingBitrate === floor)
        await transport.setMinOutgoingBitrate(0);
    }
    probing.delete(transport);
    floor = 0;
    nextProbe = Date.now() + (longBackoff ? BACKOFF_MS : 750);
  }

  async function check() {
    if (busy) return;
    busy = true;
    try {
      if (floor) {
        if (!live() || !isOnlyVideo() || Date.now() >= until) return;
        const [[link], [sent]] = await Promise.all([transport.getStats(), consumer.getStats()]);
        if (!link || !sent || !healthy(link, sent) || link.minOutgoingBitrate !== floor) {
          until = 0;
          longBackoff = true; // Use the full cooldown after loss or a policy change.
        }
        return;
      }
      if (!needsVideo() || Date.now() < nextProbe) return;
      const [[link], [sent], [source]] = await Promise.all([
        transport.getStats(), consumer.getStats(), producer.getStats(),
      ]);
      // When BWE disables every temporal layer there is no video traffic
      // left to measure. Briefly restore a decodable stream, then
      // give control back to congestion control even if no keyframe came.
      const base = source?.bitrateByLayer?.['0.0'];
      if (!needsVideo() || !link || !sent || !healthy(link, sent) || link.minOutgoingBitrate ||
          !Number.isFinite(base) || base <= 0 || !link.availableOutgoingBitrate || !sent.packetCount) return;
      // Avoid a second decoder resync midway through an AV1 GOP when both
      // temporal layers fit the normal startup budget. Leave room for audio.
      const full = source.bitrateByLayer['0.1'];
      const maximum = Math.min(INITIAL_OUTGOING_BITRATE, link.maxOutgoingBitrate || Infinity);
      const requested = consumer.preferredLayers?.temporalLayer === 1 &&
        full >= base && full + 100_000 <= maximum ? full : base;
      if (requested + 100_000 > maximum) return;
      const request = Math.min(maximum, Math.ceil(requested * 112 / 100) + 100_000);
      if (request <= link.availableOutgoingBitrate) return;
      probing.add(transport);
      longBackoff = false;
      floor = request;
      await transport.setMinOutgoingBitrate(request);
      until = Date.now() + RECOVERY_MS;
    } catch {
      until = 0;
    } finally {
      if (floor && (!live() || !isOnlyVideo() || Date.now() >= until)) {
        try { await release(); }
        catch {
          // A transient worker error during cleanup must not leave a floor.
          busy = false;
          timer = setTimeout(() => { void check(); }, 500);
          timer.unref?.();
          return;
        }
      }
      busy = false;
      schedule();
    }
  }
  consumer.observer.on('layerschange', layers => {
    if (layers && floor) longBackoff = true;
    schedule();
  });
  for (const event of ['resume', 'pause', 'close'] as const)
    consumer.observer.on(event, schedule);
  schedule();
}
