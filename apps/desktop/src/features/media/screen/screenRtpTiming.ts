/** Delay relative to the quickest delivery of this source. Allow small
 * sender/receiver clock drift. One late wake-up followed by a complete
 * batch in the same task is not sustained queue growth. */
class ArrivalDelay {
  private arrival?: number;
  private ms = 0;
  private since?: number;
  private count = 0;

  constructor(private limit: number, private windowMs: number, private minimum = 1) {}

  observe(now: number, mediaMs: number, playing = false) {
    this.ms = Math.max(0, this.ms + (now - (this.arrival ?? now)) - mediaMs * 1.001);
    this.arrival = now;
    if (this.ms <= this.limit) {
      this.since = undefined;
      this.count = 0;
      return false;
    }
    this.since ??= now;
    // A video keyframe can delay a complete series of Opus packets at
    // the same bottleneck. If the actual output confirms it is consuming
    // those packets, let this one train drain. No packet is held here.
    const horizon = playing && this.ms < 80 ? 320 : this.windowMs;
    return ++this.count >= this.minimum && now - this.since >= horizon;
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

  observe(timestamp: number, now: number, playing = false) {
    const ticks = this.last === undefined ? 0 : (timestamp - this.last) | 0;
    if (this.last !== undefined && (ticks <= 0 || ticks > this.ticksPerMs * 1_000)) return null;
    this.last = timestamp;
    const deltaMs = ticks / this.ticksPerMs;
    this.elapsed += deltaMs;
    if (this.audioDelay?.observe(now, deltaMs, playing)) return null;
    return { timestampUs: Math.round(this.elapsed * 1_000), ticks };
  }
}

/** Compressed AV1 references can arrive in a single task after a network
 * pause. Keep an already fast, hardware-paced decoder through that one
 * burst. The three-frame presentation limit and normal decode cap stay put. */
export class ScreenVideoDecodeBudget {
  private previous?: number;
  private steady = 0;
  private until = -Infinity;
  private extra = 0;

  accepts(now: number, queued: number, ticks: number) {
    const gap = now - (this.previous ?? now);
    this.previous = now;
    // Require eight live high-rate frames with a draining decoder. A
    // static source resuming at a new key frame has no burst to repay.
    const fast = ticks >= 360 && ticks <= 1_080;
    if (gap >= 140 && gap <= 320 && this.steady >= 8 && fast && queued <= 3) {
      this.extra = Math.min(10, Math.max(0, Math.ceil(gap * .12) + 1 - 20));
      this.until = now + 32;
    }
    this.steady = fast && gap >= 2 && gap <= 25 && queued <= 3 ? Math.min(8, this.steady + 1) : 0;
    return queued <= 20 || (now < this.until && queued <= 20 + this.extra);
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
  private firstAudioPacket?: T;
  private prerollEnd?: number;
  private readonly waiting: T[] = [];
  private readonly recent: number[] = [];
  private slot = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private endOfBatch?: ReturnType<typeof setTimeout>;
  private previousVideoAt?: number;
  private closed = false;

  constructor(
    private readonly audio: boolean,
    private readonly copy: (frame: T) => T,
    private readonly deliver: (frame: T) => void,
    private readonly shortOpus?: (frame: T) => boolean,
    private readonly audioHeadroom?: (frame: T, ticks: number, opened: number, next?: T) => number,
  ) {}

  // A running transform still forwards native audio while a decoder is
  // being reopened. Its latest timestamp disambiguates a missing first
  // packet from an intentional clock change. This is only a reorder
  // boundary; the decoder still starts its own timeline at zero.
  resumeAfter(timestamp: number) {
    if (this.closed || !this.audio || this.last !== undefined || this.firstAudioPacket) return;
    this.prerollEnd = this.last = timestamp;
    this.step = 480;
  }

  push(frame: T) {
    if (this.closed) return;
    if (this.prerollEnd !== undefined) {
      const ticks = (frame.timestamp - this.prerollEnd) | 0;
      // Same bounded history as duplicate detection. An older packet
      // from pre-roll must not rewind the new decoder during a restart.
      if (ticks >= -32 * 480 && ticks <= 0 && ticks % 480 === 0) return;
      if (ticks > 32 * 480 || ticks < 0) this.prerollEnd = undefined;
    }
    if (this.audio && this.last === undefined && this.shortOpus) {
      // A 10 ms stream needs two packets before the worklet can play.
      // Order that first pair before choosing a clock origin. Otherwise a
      // reversed first pair on resubscription looks like a clock reset.
      // A 20 ms packet can start on its own and must not wait.
      const first = this.firstAudioPacket;
      if (first) {
        const step = (frame.timestamp - first.timestamp) | 0;
        if (!step) return; // a duplicate cannot complete the pair
        this.firstAudioPacket = undefined;
        if (step < 0 && step >= -32 * 480 && step % 480 === 0 && this.shortOpus(frame)) {
          if (step >= -7 * 480) {
            this.prerollEnd = (frame.timestamp - 480) >>> 0;
            this.emit(frame);
            if (!this.closed) this.push(first);
          } else {
            // A held pre-roll batch can be released behind the first
            // current packet. Old samples still belong to WebRTC.
            this.prerollEnd = (first.timestamp - 480) >>> 0;
            this.emit(first);
          }
          return;
        }
        this.prerollEnd = (first.timestamp - 480) >>> 0;
        this.emit(first);
        if (this.closed) return;
      } else if (this.shortOpus(frame)) {
        this.step = 480;
        this.firstAudioPacket = this.copy(frame);
        return;
      }
    }
    const relative = this.last === undefined ? 0 : (frame.timestamp - this.last) | 0;
    // A retransmission can complete after one or more newer frames. Ignore
    // only a timestamp this decoder actually saw, not an unknown clock jump.
    if (relative <= 0 && this.recent.includes(frame.timestamp)) return;
    let burst = false;
    if (!this.audio) {
      // A large RTP step following an idle capture is real. Several
      // pictures arriving much earlier than their timestamp spacing can
      // instead be a packet batch released behind a late keyframe.
      const now = performance.now();
      burst = this.previousVideoAt !== undefined && this.step > 0 &&
        relative > this.step * 3.5 && relative <= this.step * 8.5 &&
        (now - this.previousVideoAt) * 90 + this.step * 1.5 < relative;
      this.previousVideoAt = now;
    }
    if (!this.waiting.length && !burst && !this.hole(relative)) {
      this.emit(frame);
      return;
    }
    if (this.waiting.some(pending => pending.timestamp === frame.timestamp)) return;
    if (relative > 0 && !this.hole(relative) &&
        this.waiting.length && ((this.waiting[0].timestamp - frame.timestamp) | 0) > 0) {
      this.emit(frame);
      while (this.waiting.length && !this.hole((this.waiting[0].timestamp - this.last!) | 0))
        this.emit(this.waiting.shift()!);
      if (!this.waiting.length) this.stopTimers();
      return;
    }
    // Keep the deadline of the first hole even when more packets arrive.
    if (!this.waiting.length) {
      // A missing pair can arrive in the same short reorder window as
      // a single slot. Larger gaps get only a turn to drain a packet batch.
      const timeout = this.audio ? (relative >= 4 * this.step ? 4 : 8) : burst ? 0 : 18;
      const room = this.audio && this.step === 480 && relative <= 1920 && this.audioHeadroom;
      if (room) {
        // Start with the ordinary loss deadline. Only use time already
        // gained when consecutive packets arrived ahead of the RTP clock.
        const opened = performance.now();
        this.timer = setTimeout(() => {
          const [head, next] = this.waiting;
          if (head && ((head.timestamp - this.last!) | 0) === relative) {
            const extra = room(head, relative, opened, next);
            const left = opened + Math.min(16, timeout + extra) - performance.now();
            if (extra > 0 && left >= 1) {
              this.timer = setTimeout(this.flush, left);
              return;
            }
          }
          this.flush();
        }, timeout);
      } else this.timer = setTimeout(this.flush, timeout);
    }
    this.waiting.push(this.copy(frame));
    this.waiting.sort((a, b) => (a.timestamp - b.timestamp) | 0);
    // A paced video burst can release four or more 10 ms audio
    // packets together, with the final packet first. Keep the original
    // deadline. Flush immediately when the missing head arrives.
    if (this.audio) {
      if (this.waiting.length >= (this.step === 480 ? 8 : 3)) this.flush();
    } else if (this.waiting.length >= 8) this.flush();
    else if (this.waiting.length === 3) {
      // A late head can be the fourth callback of this same delivery.
      // Give it the rest of this turn, never another reorder window.
      this.endOfBatch = setTimeout(this.flush, 0);
    }
  }

  private hole(ticks: number) {
    // Video can alternate between 720 and 810 ticks at 120 fps.
    // Opus has an exact sample count per packet.
    if (this.step <= 0) return false;
    if (this.audio) return ticks === 2 * this.step || (this.step === 480 &&
      ticks > 2 * 480 && ticks <= 8 * 480 && ticks % 480 === 0);
    return ticks >= this.step * 1.5 && ticks <= this.step * (this.waiting.length ? 8.5 : 3.5);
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

  private stopTimers() {
    clearTimeout(this.timer);
    clearTimeout(this.endOfBatch);
    this.timer = this.endOfBatch = undefined;
  }

  private readonly flush = () => {
    this.stopTimers();
    while (this.waiting.length) this.emit(this.waiting.shift()!);
  };

  close() {
    this.closed = true;
    this.stopTimers();
    this.firstAudioPacket = undefined;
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
  private proof?: { since: number; sequence: number; toc: number; packets: number };

  get verifyingAudio() { return this.proof !== undefined; }

  // The decoder already handed off to WebRTC. Only a short, verified
  // loss on an active 10 ms stream is eligible for one earlier retry.
  afterAudioGap(timestamp: number, sequence: number, toc: number) {
    if (timestamp === this.rtp && this.last !== undefined && this.spacing >= 960 &&
        this.spacing <= 2880 && this.spacing % 480 === 0 && opusPacketSamples(toc) === 480)
      this.proof = { since: this.last, sequence, toc, packets: 0 };
  }

  observe(now: number, audioTimestamp?: number, sequence?: number, toc?: number): boolean | 'audio-running' {
    const spacing = audioTimestamp !== undefined && this.rtp !== undefined ?
      (audioTimestamp - this.rtp) | 0 : 0;
    this.rtp = audioTimestamp;
    const proof = this.proof;
    let warm = false;
    if (proof) {
      const elapsed = now - proof.since;
      const count = ++proof.packets;
      // Require 100 ms of fresh packets at the source rate. A burst
      // draining in one task, format change or new gap cancels the proof.
      if (spacing !== 480 || sequence !== ((proof.sequence + count) & 0xffff) ||
          toc !== proof.toc || Math.abs(elapsed - count * 10) > 25) this.proof = undefined;
      else warm = elapsed >= 100 && count >= 10;
    }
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
    if (warm) {
      this.proof = undefined;
      this.resumeAt = undefined;
      return 'audio-running';
    }
    if (this.resumeAt === undefined || ++this.count < 3 || now < this.resumeAt) return false;
    this.proof = undefined;
    this.resumeAt = undefined;
    return true;
  }
}

// Opus TOC configuration numbers encode the duration of a single frame.
// Only 10 and 20 ms packets are eligible for the accelerated audio path.
export function opusPacketSamples(toc: number) {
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

  private deliveredAt = -Infinity;

  matchesGap(ticks: number, toc: number, sequence: number | undefined): sequence is number {
    return this.interval === 480 && ticks >= 960 && ticks <= 2880 &&
      sequence !== undefined && this.sequence !== undefined &&
      ((sequence - this.sequence) & 0xffff) * 480 === ticks &&
      toc === this.previousToc && opusPacketSamples(toc) === 480;
  }

  // Only a coalesced 10 ms Opus train can use this credit. Audio
  // format, sequence number and timestamp must all describe the gap.
  reorderHeadroom(ticks: number, toc: number, sequence: number | undefined,
    opened: number, coalesced: boolean) {
    if (ticks > 1920 || !this.matchesGap(ticks, toc, sequence) ||
        !Number.isFinite(opened) || opened < this.deliveredAt) return 0;
    const early = ticks / 48 + (coalesced ? 10 : 0) - (opened - this.deliveredAt);
    // Ignore sub-quantum clock jitter. Never wait beyond a normal packet
    // train's deadline, even if the receiver itself woke up late.
    return early >= 6 ? Math.floor(early) : 0;
  }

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
    this.deliveredAt = now;
    this.previousToc = toc;
    this.sequence = sequence;
    return missing;
  }
}
