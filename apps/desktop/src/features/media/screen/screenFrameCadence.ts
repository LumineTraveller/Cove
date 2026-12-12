const HIGH_RATE_PERIOD = 1_000 / 120;
const EARLY_TICK_MS = 1.6;
const LATE_TICK_MS = 1.2;
const PREFILL_FRAMES = 5;
const SYNC_DEADBAND_MS = 12;
// The audio worklet starts after 20 ms, in 10 ms Opus packets. Account
// for half a packet of phase between the capture and device callbacks.
const AUDIO_RESERVE_MS = 20 + 10 / 2;
// Extra decoded pictures are needed only when a zero-delay RTP receiver
// switches to smooth playback on a slow output device. Budget by coded
// area as well as count so a 4K share cannot retain a 1080p-sized queue.
const DEVICE_PIXEL_BUDGET = 30 * 1024 * 1024;

export function screenDeviceReserve(goalMs: number | undefined, pixels: number) {
  if (goalMs === undefined || !Number.isFinite(goalMs) || goalMs <= 100 ||
      !Number.isFinite(pixels) || pixels <= 0) return 0;
  return Math.min(14, Math.floor(DEVICE_PIXEL_BUDGET / pixels), Math.ceil((goalMs - 85) / HIGH_RATE_PERIOD));
}

export function screenAudioTargetMs(outputDelayMs?: number) {
  if (outputDelayMs === undefined || !Number.isFinite(outputDelayMs) || outputDelayMs <= 0) return;
  // Do not build an unbounded video backlog for a slow external audio device.
  return Math.min(outputDelayMs + AUDIO_RESERVE_MS, 100);
}

/** Pace real decoded frames against display ticks. The queue owns every pending frame. */
export class ScreenFrameCadence<T extends { close(): void }> {
  private readonly pending: T[] = [];
  private deadline: number | null = null;
  private first = true;
  private previousArrival = 0;
  private arrivals = 0;
  private occupancy = 0;
  private windowStart = 0;
  private readonly prefill: number;
  private feedback?: { difference: number; at: number };

  constructor(targetAgeMs?: number) {
    this.prefill = targetAgeMs !== undefined && targetAgeMs > 60 ? 7 : PREFILL_FRAMES;
  }

  followAudio(difference: number, now: number) {
    // Positive difference means the device will play sound after the picture.
    if (Number.isFinite(difference) && Math.abs(difference) < 200)
      this.feedback = { difference, at: now };
  }

  push(frame: T, now: number, extra = 0) {
    if (now - this.previousArrival > 100) this.reset();
    this.previousArrival = now;
    const reserve = this.prefill + extra;
    if (this.deadline === null) {
      this.deadline = now + HIGH_RATE_PERIOD * reserve;
      this.windowStart = now;
    } else {
      // After a lost source frame the old cadence can run a frame ahead
      // indefinitely. Re-centre gradually, never by repeating a picture.
      this.occupancy += this.pending.length;
      const sync = this.feedback && now - this.feedback.at < 1_600 ? this.feedback : null;
      // When multiple frames are missing, 400 ms per half-frame can leave
      // sound behind for seconds. Only shorten the measurement window for
      // a confirmed offset. Keep the same step and reserve protections.
      const correcting = sync && now - sync.at < 1_000 && Math.abs(sync.difference) >= 16;
      if (++this.arrivals >= (correcting ? 12 : 48)) {
        const mean = this.occupancy / this.arrivals;
        const fullRate = this.arrivals * 1000 >= 116 * (now - this.windowStart);
        // Correct by one half-frame per window at most. Protect the reserve
        // during a burst and leave headroom for another two decoded frames.
        const extend = sync
          ? sync.difference > SYNC_DEADBAND_MS && mean < 8 + extra && this.pending.length <= 8 + extra
          : mean < PREFILL_FRAMES - 1.25 && this.pending.length < PREFILL_FRAMES;
        const shorten = sync
          ? sync.difference < -SYNC_DEADBAND_MS && mean > 3.5 && this.pending.length >= 3
          : mean >= PREFILL_FRAMES + 1 && this.pending.length > PREFILL_FRAMES;
        const adjustment = fullRate && extend ? HIGH_RATE_PERIOD / 2 : shorten ? -HIGH_RATE_PERIOD / 2 : 0;
        this.deadline += adjustment;
        if (sync) sync.difference -= adjustment;
        this.windowStart = now;
        this.occupancy = this.arrivals = 0;
      }
    }
    if (this.pending.length >= reserve + 5) {
      // Release stale pictures after suspension or a return to fast speakers.
      while (this.pending.length > reserve) this.pending.shift()!.close();
      this.first = true;
      this.feedback = undefined;
      this.occupancy = this.arrivals = 0;
      this.windowStart = now;
      this.deadline = now;
    }
    this.pending.push(frame);
  }

  take(tick: number): T | undefined {
    // Vsync timestamps can be a fraction of a millisecond before the deadline.
    if (this.deadline === null || tick < this.deadline - EARLY_TICK_MS) return;
    // Lock to the phase of the first real display tick, not the decoder's
    // arrival time. Otherwise a small clock drift can alternate one and three
    // refresh intervals on a 240 Hz display. At 144/150 Hz a normal display
    // tick can be >4 ms late. Keep that fractional remainder until an entire
    // source interval has elapsed, rather than dropping a beat each cycle.
    const late = tick - this.deadline;
    if (this.first || Math.abs(late) < .24 || late >= HIGH_RATE_PERIOD) this.deadline = tick;
    this.first = false;
    this.deadline += HIGH_RATE_PERIOD;
    return this.pending.shift();
  }

  // A refresh callback itself may stall under GPU load, even with frames
  // already decoded. Check once just after the next deadline. The alarm and
  // the display consume the same queue and advance the same deadline.
  checkIn(now: number) {
    if (this.deadline === null || !this.pending.length) return;
    // A rejected overdue alarm must wait for a real refresh. Only a future
    // deadline can be armed again, including after a display callback wins.
    const wait = Math.ceil(this.deadline + LATE_TICK_MS - now);
    if (wait > 0) return wait;
  }

  takeOverdue(now: number, lastRefresh: number, lastWrite: number) {
    if (this.deadline === null || !this.pending.length || now < this.deadline + LATE_TICK_MS ||
        now - lastRefresh <= 2 || now - lastRefresh >= 32 || now - lastWrite <= HIGH_RATE_PERIOD * .75)
      return;
    // After a longer stall re-anchor once, never flush a batch to catch up.
    return this.take(now);
  }

  reset() {
    for (const frame of this.pending) frame.close();
    this.pending.length = 0;
    this.deadline = null;
    this.feedback = undefined;
    this.occupancy = this.arrivals = 0;
    this.first = true;
  }
}

/** Timed recovery for a native receiver which accumulated video delay on
 * a variable-rate source or a slower display. The decoder's timestamps are
 * unwrapped RTP media time in microseconds. Drain at most once per refresh. */
export class ScreenTimedFrames<T extends { frame: { timestamp: number }; receivedAt?: number; close(): void }> {
  private readonly queue: T[] = [];
  private origin = 0;
  private previous?: number;

  constructor(private readonly timeOrigin: number) {}

  push(value: T, now: number) {
    const media = value.frame.timestamp / 1_000;
    const received = value.receivedAt === undefined ? now : value.receivedAt - this.timeOrigin;
    const sample = received <= now && received >= now - 500 ? received : now;
    const step = this.previous === undefined ? 0 : media - this.previous;
    if (step <= 0 || step > 500) {
      this.reset();
      this.origin = sample - media;
    } else {
      // Late frames never move all future deadlines by the same amount.
      this.origin = Math.min(sample - media, this.origin + step * .001);
    }
    this.previous = media;
    if (this.queue.length >= 14) this.queue.shift()!.close();
    this.queue.push(value);
  }

  take(tick: number, goal: number, period: number) {
    // Leave time for publishing the frame and for the next display refresh.
    const reserve = Math.min(32, 6 + period * 1.75);
    const due = tick - Math.max(0, goal - reserve) - this.origin;
    let frame: T | undefined;
    while (this.queue.length && this.queue[0].frame.timestamp / 1_000 <= due) {
      frame?.close();
      frame = this.queue.shift();
    }
    return frame;
  }

  reset() {
    for (const value of this.queue) value.close();
    this.queue.length = 0;
    this.previous = undefined;
  }
}

/** Large encoded frames can spend most of an interval on the wire. Track
 * extra transit relative to the best delivery of this source. The RTP clock
 * wraps and is not synchronized to performance.now(). */
export class ScreenTransit {
  private timestamp?: number;
  private received = 0;
  private extra = 0;

  recentDelay(now: number) {
    return now >= this.received && now - this.received <= 1_000 ? this.extra : 0;
  }

  sample(timestamp: number | undefined, received: number) {
    const ticks = timestamp === undefined || this.timestamp === undefined ? 0 : (timestamp - this.timestamp) | 0;
    const elapsed = received - this.received;
    if (timestamp !== undefined && this.timestamp !== undefined && ticks <= 0 && ticks > -9_000 &&
        elapsed > -100 && elapsed < 100) return this.extra;
    this.received = received;
    this.timestamp = timestamp;
    // A clock discontinuity or a suspended viewer requires a fresh baseline.
    // Allow 125 ppm of slow drift, independently of packet jitter.
    if (ticks <= 0 || ticks > 90_000 || elapsed < 0 || elapsed > 1_000) this.extra = 0;
    else this.extra = Math.min(100, Math.max(0, this.extra + elapsed - ticks / 90 * 1.000125));
    return this.extra;
  }

  /** Reordered decoder input may precede the most recent delivery. */
  reference(timestamp: number) {
    if (this.timestamp === undefined) return;
    const ticks = (timestamp - this.timestamp) | 0;
    if (Math.abs(ticks) <= 9_000) return this.received - this.extra + ticks / 90;
  }
}

/** Sample actual compositor playout, not time spent waiting for React. A small
 * median prevents a single late frame from moving an entire A/V stream. */
export function observeScreenVideoAge(
  video: HTMLVideoElement,
  observe: (ms: number, receiverMs: number) => void,
  mode: ScreenTransit | 'paced' | 'recovery' = 'recovery',
) {
  if (typeof video.requestVideoFrameCallback !== 'function' ||
      typeof video.cancelVideoFrameCallback !== 'function') return;
  let stopped = false;
  let callback: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastTime = 0;
  const ages: number[] = [];
  const local: number[] = [];
  const transit = mode instanceof ScreenTransit ? mode : undefined;
  let checking = false;
  let previous: number | undefined;

  const sample = () => {
    if (stopped) return;
    try {
      callback = video.requestVideoFrameCallback((_now, metadata) => {
        if (stopped) return;
        callback = undefined;
        const { expectedDisplayTime: at, receiveTime } = metadata;
        if (at - lastTime > 600) {
          local.length = ages.length = 0;
          previous = undefined;
          checking = false;
        }
        lastTime = at;
        if (receiveTime !== undefined && at >= receiveTime && at - receiveTime < 1_000) {
          const age = at - receiveTime + (transit?.sample(metadata.rtpTimestamp, receiveTime) ?? 0);
          const jump = mode === 'paced' && previous !== undefined && Math.abs(age - previous) >= 16;
          if (mode !== 'recovery' && (age >= 100 || jump) && !checking) {
            // Check the next frames immediately after a stall or a sudden
            // drop in reserve. Never steer the clock on a single outlier.
            local.length = ages.length = 0;
            checking = true;
          }
          if (transit) local.push(at - receiveTime);
          ages.push(age);
          if (ages.length === 5) {
            const median = ages.sort((a, b) => a - b)[2];
            previous = median;
            observe(median, transit ? local.sort((a, b) => a - b)[2] : median);
            local.length = ages.length = 0;
            checking = false;
          }
        } else checking = false;
        if (stopped) return;
        if (checking) sample();
        else timer = setTimeout(sample, 160);
      });
    } catch { /* Keep the cadence under local control if metadata is unavailable. */ }
  };
  sample();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
  };
}

/** Each observation is a median of five compositor samples. Do not start
 * another decoder for a single late callback or repeatedly renegotiate. */
export class ScreenDelayRecovery {
  private late = 0;
  private early = 0;
  private stable = 0;
  private cooldownUntil = 0;
  private startedAt?: number;

  needsCorrection(ageMs: number, goalMs: number, now: number, ordinary = false) {
    // Some receivers do not honour an increased jitter target. Give native
    // playback three full medians to follow the clock before replacing it.
    if (ordinary && now >= this.cooldownUntil && ageMs <= goalMs - 26) this.early++;
    else this.early = 0;
    if (now < this.cooldownUntil || ageMs < goalMs + 26) this.late = 0;
    else this.late++;
    if (this.early < 3 && this.late < 2 && !(this.late === 1 && ageMs >= goalMs + 60)) return false;
    this.startedAt = now;
    return true;
  }

  canReturn(nativeAgeMs: number, goalMs: number, ordinary = false) {
    // The native path must have room again for the pacing reserve.
    const ready = ordinary ? Math.abs(nativeAgeMs - goalMs) <= 16 : nativeAgeMs <= goalMs - 25;
    this.stable = ready ? this.stable + 1 : 0;
    return this.stable >= 4;
  }

  retired(now: number, reason: 'failed' | 'interrupted' | 'native' = 'failed') {
    // A transient fault after successful decoding must not pin the viewer
    // back to the late native stream. Cold failures retain the full backoff.
    this.stable = this.late = this.early = 0;
    if (this.startedAt === undefined) return;
    const warm = now - this.startedAt >= 5_000;
    this.startedAt = undefined;
    this.cooldownUntil = now + (reason === 'native' || (warm && reason === 'interrupted') ? 250 : 8_000);
  }
}

function clockSink(context: AudioContext) {
  return (context as AudioContext & { sinkId?: unknown }).sinkId;
}

export type PlayoutStamp = { sampleTime: number; receivedAt: number; samples: number };

/** Compare the exact decoded packet played by the worklet with the selected
 * output clock. The two are independent of when the JS event was delivered. */
export class ScreenOutputClock {
  private readonly targets: number[] = [];
  private sink?: unknown;
  private latency?: number;
  private sampledAt = -Infinity;

  observe(stamp: PlayoutStamp, context: AudioContext, delayMs?: number) {
    if (delayMs === undefined || context.state !== 'running' ||
        typeof context.getOutputTimestamp !== 'function' ||
        (stamp.samples !== 480 && stamp.samples !== 960)) return;
    try {
      const { contextTime, performanceTime } = context.getOutputTimestamp();
      if (!contextTime || !performanceTime) return;
      const age = performanceTime + (stamp.sampleTime - contextTime) * 1000 -
        (stamp.receivedAt - performance.timeOrigin);
      if (!Number.isFinite(age) || age <= 0 || age > 250) return;
      const now = performance.now();
      if (this.sink !== clockSink(context) || this.latency === undefined ||
          Math.abs(this.latency - delayMs) > 8 || now - this.sampledAt > 1200) {
        this.targets.length = 0;
      }
      this.latency = delayMs;
      this.sink = clockSink(context);
      this.sampledAt = now;
      // The first sample is captured a packet before publication. The
      // residual is the measured median offset between Opus and AV1 delivery.
      // A long device pipeline (for example, a wireless headset) can exceed
      // our startup estimate. Only extend it when the device delay agrees
      // with five measured packets, and never for an arbitrarily stale clock.
      const limit = Math.min(200, Math.max(100, delayMs + 40));
      this.targets.push(Math.min(limit, age + stamp.samples / 48 + 4));
      if (this.targets.length > 5) this.targets.shift();
    } catch { /* Use the device estimate until its clock is ready. */ }
  }

  target(context: AudioContext, delayMs?: number) {
    if (delayMs === undefined || context.state !== 'running') return;
    if (this.targets.length !== 5 || this.latency === undefined || this.sink !== clockSink(context) ||
        Math.abs(this.latency - delayMs) > 8 || performance.now() - this.sampledAt > 1200)
      return screenAudioTargetMs(delayMs);
    return [...this.targets].sort((a, b) => a - b)[2];
  }
}
