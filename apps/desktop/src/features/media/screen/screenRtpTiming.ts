/** Delay relative to the quickest delivery of this source. Allow small
 * sender/receiver clock drift. One late wake-up followed by a complete
 * batch in the same task is not sustained queue growth. */
class ArrivalDelay {
  private arrival?: number;
  private ms = 0;
  private since?: number;
  private count = 0;

  constructor(private limit: number, private windowMs: number, private minimum = 1) {}

  observe(now: number, mediaMs: number) {
    this.ms = Math.max(0, this.ms + (now - (this.arrival ?? now)) - mediaMs * 1.001);
    this.arrival = now;
    if (this.ms <= this.limit) {
      this.since = undefined;
      this.count = 0;
      return false;
    }
    this.since ??= now;
    return ++this.count >= this.minimum && now - this.since >= this.windowMs;
  }

  reset(now: number) {
    this.arrival = now;
    this.since = undefined;
    this.ms = this.count = 0;
  }
}

/** Observe the original AV1 stream even when its native buffer has slowed
 * below the high-rate renderer's activation threshold. Old video queued
 * upstream cannot be fixed by restarting a healthy local decoder. */
export class ScreenVideoRefresh {
  private readonly delay = new ArrivalDelay(85, 70, 3);
  private previous?: number;
  private nextRequest = 0;

  observe(timestamp: number, now: number, key: boolean) {
    const ticks = this.previous === undefined ? 0 : (timestamp - this.previous) | 0;
    if (!key && this.previous !== undefined && ticks <= 0 && ticks > -90_000) return false;
    this.previous = timestamp;
    if (key || ticks <= 0 || ticks >= 90_000) {
      // A key frame or a new source starts its own baseline. Keep a longer
      // cooldown from an earlier request, including across RTP restarts.
      this.delay.reset(now);
      this.nextRequest = Math.max(this.nextRequest, now + 1_200);
      return false;
    }
    if (!this.delay.observe(now, ticks / 90) || now < this.nextRequest) return false;
    this.nextRequest = now + 3_000;
    this.delay.reset(now);
    return true;
  }
}

/** Native WebRTC is already playing while the optional decoder starts. Do
 * not feed it a whole backlog of pre-roll if the worker woke up late. Only
 * trust local, recent observations, and never wait indefinitely for a clock. */
export function isScreenAudioPreroll(receiveTime: number | undefined, now: number, startedAt: number) {
  if (receiveTime === undefined || now - startedAt >= 350) return false;
  const age = now - receiveTime;
  return age > 32 && age <= 500;
}

/** One RTP clock per source. Timestamps wrap every 2^32 ticks, independently. */
export class ScreenRtpTiming {
  private last?: number;
  private elapsed = 0;
  private readonly audioDelay?: ArrivalDelay;

  constructor(private readonly ticksPerMs: number) {
    if (ticksPerMs === 48) this.audioDelay = new ArrivalDelay(36, 90);
  }

  observe(timestamp: number, now: number) {
    const ticks = this.last === undefined ? 0 : (timestamp - this.last) | 0;
    if (this.last !== undefined && (ticks <= 0 || ticks > this.ticksPerMs * 1_000)) return null;
    this.last = timestamp;
    const deltaMs = ticks / this.ticksPerMs;
    this.elapsed += deltaMs;
    if (this.audioDelay?.observe(now, deltaMs)) return null;
    return { timestampUs: Math.round(this.elapsed * 1_000), ticks };
  }
}

/**
 * Encoded transforms can see complete frames out of order. Wait only if
 * their RTP spacing indicates a hole. The normal path does no buffering,
 * and a genuine gap still reaches the clock and the native receiver.
 */
export class ScreenRtpReorder<T extends { timestamp: number }> {
  private last?: number;
  private step = 0;
  private previousStep = 0;
  private olderStep = 0;
  private readonly waiting: T[] = [];
  private readonly recent: number[] = [];
  private slot = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly audio: boolean,
    private readonly copy: (frame: T) => T,
    private readonly deliver: (frame: T) => void,
  ) {}

  push(frame: T) {
    if (this.closed) return;
    const relative = this.last === undefined ? 0 : (frame.timestamp - this.last) | 0;
    // A retransmission can complete after one or more newer frames. Ignore
    // only a timestamp this decoder actually saw, not an unknown clock jump.
    if (relative <= 0 && this.recent.includes(frame.timestamp)) return;
    if (!this.waiting.length && !this.hole(relative)) {
      this.emit(frame);
      return;
    }
    if (this.waiting.some(pending => pending.timestamp === frame.timestamp)) return;
    if (relative > 0 && !this.hole(relative) &&
        this.waiting.length && ((this.waiting[0].timestamp - frame.timestamp) | 0) > 0) {
      this.emit(frame);
      while (this.waiting.length && !this.hole((this.waiting[0].timestamp - this.last!) | 0))
        this.emit(this.waiting.shift()!);
      if (!this.waiting.length) clearTimeout(this.timer);
      return;
    }
    // Keep the deadline of the first hole even when more packets arrive.
    if (!this.waiting.length) {
      const timeout = this.audio ? (relative === 3 * this.step ? 4 : 8) : 18;
      this.timer = setTimeout(this.flush, timeout);
    }
    this.waiting.push(this.copy(frame));
    this.waiting.sort((a, b) => (a.timestamp - b.timestamp) | 0);
    if (this.waiting.length >= 3) this.flush();
  }

  private hole(ticks: number) {
    // Video can alternate between 720 and 810 ticks at 120 fps.
    // Opus has an exact sample count per packet.
    if (this.step <= 0) return false;
    if (this.audio) return ticks === 2 * this.step || (this.step === 480 && ticks === 3 * this.step);
    return ticks >= this.step * 1.5 && ticks <= this.step * 3.5;
  }

  private emit(frame: T) {
    const ticks = this.last === undefined ? 0 : (frame.timestamp - this.last) | 0;
    this.last = frame.timestamp;
    this.remember(frame.timestamp);
    if (ticks > 0) {
      // A delayed 120 Hz capture can produce 11, 6, 9 ms. Using only
      // the 6 ms interval makes the next picture look like a lost packet.
      // A rolling median ignores that outlier and follows a real rate switch
      // after two intervals. Opus has exact packet lengths.
      if (this.audio || !this.previousStep) this.step = ticks;
      else if (!this.olderStep) this.step = (this.previousStep + ticks) / 2;
      else {
        const lo = Math.min(this.olderStep, this.previousStep);
        const hi = Math.max(this.olderStep, this.previousStep);
        this.step = Math.max(lo, Math.min(hi, ticks));
      }
      this.olderStep = this.previousStep;
      this.previousStep = ticks;
    }
    this.deliver(frame);
  }

  private remember(timestamp: number) {
    this.recent[this.slot] = timestamp;
    // Cover a late retransmission up to a quarter second behind at 120 fps.
    this.slot = (this.slot + 1) % 32;
  }

  // A packet arriving after concealment has already consumed its slot.
  repairedPrevious(ticks: number, packets = 1) {
    if (!this.audio || this.last === undefined || this.closed) return;
    for (let i = 1; i <= packets; i++) this.remember((this.last - i * ticks) >>> 0);
    this.step = ticks;
  }

  private readonly flush = () => {
    clearTimeout(this.timer);
    while (this.waiting.length) this.emit(this.waiting.shift()!);
  };

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.waiting.length = 0;
    this.recent.length = 0;
  }
}

// Re-arm an exhausted retry budget only once media is actually flowing
// again. One event per interruption, with no polling while the stream is idle.
export class ScreenRtpFlow {
  private last?: number;
  private rtp?: number;
  private spacing = 0;
  private resumeAt?: number;
  private count = 0;

  observe(now: number, audioTimestamp?: number): boolean {
    const spacing = audioTimestamp !== undefined && this.rtp !== undefined ?
      (audioTimestamp - this.rtp) | 0 : 0;
    this.rtp = audioTimestamp;
    if (this.last === undefined || now - this.last >= 500) {
      this.count = 0;
      this.resumeAt = now + 200;
    } else if (spacing > 960 || spacing < 0 || (this.spacing === 480 && spacing > 480) ||
        (audioTimestamp !== undefined && now - this.last >= 120)) {
      // Head-of-line blocking can exhaust the worklet's 120 ms bridge and
      // both retries with *no* missing RTP timestamps. Require the same
      // clean run as for packet loss before probing the output again.
      this.count = 0;
      this.resumeAt = now + 5_000;
    }
    this.last = now;
    this.spacing = spacing;
    if (this.resumeAt === undefined || ++this.count < 3 || now < this.resumeAt) return false;
    this.resumeAt = undefined;
    return true;
  }
}

// Opus TOC configuration numbers encode the duration of a single frame.
// Only 10 and 20 ms packets are eligible for the accelerated audio path.
function opusPacketSamples(toc: number) {
  if ((toc & 3) !== 0) return 0;
  const config = toc >> 3;
  if (config >= 16) return 120 << (config & 3); // CELT
  if (config >= 12) return 480 << (config & 1); // Hybrid
  return [480, 960, 1920, 2880][config & 3]; // SILK
}

/** RFC 7845 §4.1: a single-frame Opus packet consisting only of its TOC
 * asks the decoder to conceal that exact time slot. Require both RTP clocks
 * to agree. Source discontinuities and repeated loss stay with WebRTC. */
export class ScreenOpusContinuity {
  private interval = 0;
  private previousToc?: number;
  private sequence?: number;
  private olderRepair = -Infinity;
  private newerRepair = -Infinity;

  // Conceal at most 20 ms in any second. A longer outage, a different TOC or
  // an unknown sequence belongs to the native decoder and its jitter buffer.
  observe(ticks: number, toc: number, sequence: number | undefined, now: number) {
    let missing = 0;
    if (this.interval && ticks !== this.interval) {
      if (this.sequence === undefined || sequence === undefined ||
          (this.interval !== 480 && this.interval !== 960) || toc !== this.previousToc ||
          opusPacketSamples(toc) !== this.interval) return null;
      const packets = ((sequence - this.sequence) & 0xffff) - 1;
      missing = packets * this.interval;
      // Each slot accounts for exactly ten milliseconds in the rolling
      // second. Two separated single losses use the same budget as one
      // double loss. A fixed cooldown would restart a working decoder.
      const occupiedAt = missing === 960 ? this.newerRepair : this.olderRepair;
      if (missing <= 0 || missing > 960 || ticks !== this.interval + missing ||
          !Number.isFinite(now) || now - occupiedAt < 1_000) return null;
      this.olderRepair = missing === 960 ? now : this.newerRepair;
      this.newerRepair = now;
    } else if (ticks) this.interval = ticks;
    this.previousToc = toc;
    this.sequence = sequence;
    return missing;
  }
}
