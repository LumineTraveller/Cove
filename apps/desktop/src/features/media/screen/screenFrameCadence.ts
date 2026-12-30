const HIGH_RATE_PERIOD = 1_000 / 120;
const EARLY_TICK_MS = 1.6;
const LATE_TICK_MS = 1.2;
const PREFILL_FRAMES = 5;
// One Opus packet. Chasing smaller fluctuations spends the reserve
// needed by a late video frame even on otherwise steady clocks.
const SYNC_DEADBAND_MS = 10;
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

/** A single long packet train is not a switch from 120 to 60 fps. Preserve
 * the active display clock for one affected window only when the remaining
 * frames still have high-rate spacing and the display itself is healthy. */
export class ScreenInputRate {
  private last?: number;
  private short = 0;
  private largest = 0;
  private extended = false;
  private candidate?: ScreenRefreshRate;
  private slowerWindows = 0;

  // A hardware support query cannot predict contention after another
  // decoder starts. Compare independent inputs, never the paced output
  // against a nominal target on a variable-rate or stalled source.
  preferPrimary(original: number, replacement: number, elapsed: number, selected: boolean) {
    const slower = selected && elapsed >= 450 && elapsed <= 1_000 &&
      original * 1_000 >= 100 * elapsed && replacement < original * .87;
    this.slowerWindows = slower ? this.slowerWindows + 1 : 0;
    if (this.slowerWindows < 2) return false;
    this.slowerWindows = 0;
    return true;
  }

  shouldRestore(tick: number, replacement: number, original: number, timed: boolean) {
    const idle = tick - replacement;
    if (timed) return idle > 320;
    const progressing = original > replacement + 35 && tick - original < 80;
    return idle > 140 && (progressing || idle > 420);
  }

  // Require two consistent windows before leaving native presentation.
  // A partial startup window at 120 FPS may otherwise look like 30/60 FPS.
  regular(frames: number, elapsed: number, ticks: number, current?: ScreenRefreshRate) {
    const fps = frames * 1000 / elapsed;
    const display = ticks * 1000 / elapsed;
    const rate = display >= (current === 60 ? 76 : 85) && fps >= (current === 60 ? 48 : 54) && fps <= 68
      ? 60 : display >= 51 && fps >= (current === 30 ? 24 : 27) && fps <= 34 ? 30 : undefined;
    const confirmed = current !== undefined || rate === this.candidate;
    this.candidate = confirmed ? undefined : rate;
    return confirmed ? rate : undefined;
  }

  observe(at: number) {
    if (this.last !== undefined) {
      const step = at - this.last;
      if (step > 0 && step < 1.5 * HIGH_RATE_PERIOD) this.short++;
      this.largest = Math.max(this.largest, step);
    }
    this.last = at;
  }

  highRate(received: number, elapsed: number, display: boolean, active: boolean) {
    const fps = received * 1_000 / elapsed;
    const sustained = fps >= (active ? 80 : 100);
    this.extended = !sustained && active && display && !this.extended && this.largest >= 80 &&
      this.largest < 500 && fps >= 45 && this.short >= received * .65;
    this.short = 0;
    this.largest = 0;
    return display && (sustained || this.extended);
  }
}

export type ScreenRefreshRate = 30 | 60;

/** Regular 30/60 FPS sources can lose every fourth decoded picture when
 * the native video clock rounds its deadlines to a faster display. Use an
 * independent phase for the existing decoded frames. No duplicate decoder,
 * generated pictures or changes to the capture and network clocks. */
export class ScreenRefreshQueue<T extends { close(): void }> {
  private readonly pending: { value: T; at: number }[] = [];
  private next?: number;
  private shown = -Infinity;
  private lastArrival = -Infinity;

  constructor(public rate: ScreenRefreshRate) {}

  push(value: T, now: number) {
    // A sustained rate change can fill the queue before the next observation
    // window. Return ownership to the original, still-live video element.
    if (this.pending.length >= 6) {
      value.close();
      this.reset();
      return false;
    }
    if (now - this.lastArrival > 160 && this.next !== undefined) {
      this.reset();
      this.next = now;
    }
    this.lastArrival = now;
    this.next ??= now + Math.min(34, 1000 / this.rate + 2);
    this.pending.push({ value, at: now });
    return true;
  }

  followAudio(goal: number, delta: number) {
    // A five-sample median drives a target, never the next deadline itself.
    if (!Number.isFinite(delta) || Math.abs(delta) <= 6 || Math.abs(delta) >= 160) return goal;
    return Math.max(14, Math.min(75, goal + Math.min(4, Math.max(-4, delta * .45))));
  }

  take(tick: number, goal: number, refresh: number) {
    if (!this.pending.length || this.next === undefined) return;
    const period = 1000 / this.rate;
    const elapsed = tick - this.shown;
    // Normally use the nearest refresh. If a complete source period has
    // nearly elapsed, avoid spending a fourth refresh on a three-tick frame.
    const stretch = Number.isFinite(elapsed) && elapsed > period * .875 && elapsed + refresh > period * 1.18;
    if (this.next - tick > refresh * (stretch ? .82 : .46)) return;
    const { value, at } = this.pending.shift()!;
    const wait = Math.max(6, Math.min(58, goal - (6 + 1.75 * refresh)));
    const move = Math.min(.65, Math.max(-.65, (wait - (tick - at)) * .075));
    this.shown = tick;
    this.next = Math.max(this.next + period + move, tick + period * .68);
    return value;
  }

  reset() {
    for (const entry of this.pending) entry.value.close();
    this.pending.length = 0;
    this.next = undefined;
    this.shown = this.lastArrival = -Infinity;
  }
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
  private readonly hasClock: boolean;

  constructor(targetAgeMs?: number, nativeReserveMs = 0) {
    // Do not charge a second full prefill for frames already waiting in
    // the native receiver. Keep the original five-frame burst reserve.
    this.hasClock = targetAgeMs !== undefined;
    const upstream = Number.isFinite(nativeReserveMs) ? Math.max(0, Math.min(35, nativeReserveMs)) : 0;
    this.prefill = targetAgeMs !== undefined && targetAgeMs - upstream > 60 ? 7 : PREFILL_FRAMES;
  }

  followAudio(difference: number, now: number) {
    // Positive difference means the device will play sound after the picture.
    if (Number.isFinite(difference) && Math.abs(difference) < 200)
      this.feedback = { difference, at: now };
  }

  push(frame: T, now: number, extra = 0) {
    const gap = now - this.previousArrival;
    // When a large RTP frame arrives late, the display has already spent
    // its reserve waiting for it. Do not charge another startup prefill.
    // Actual suspension (>500 ms) still requires a fresh timeline.
    const drained = gap > 100 && gap < 500 && this.deadline !== null && !this.pending.length;
    if (gap > 100) this.reset();
    this.previousArrival = now;
    const reserve = this.prefill + extra;
    if (this.deadline === null) {
      this.deadline = drained ? now : now + HIGH_RATE_PERIOD * reserve;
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
      // The compositor normally returns a new median in about 200 ms.
      // Without another observation, don't chase the last few milliseconds.
      const deadband = sync && now - sync.at < 450 ? SYNC_DEADBAND_MS : 12;
      if (++this.arrivals >= (correcting ? 12 : 48)) {
        const mean = this.occupancy / this.arrivals;
        const fullRate = this.arrivals * 1000 >= 116 * (now - this.windowStart);
        // Keep enough real pictures for an isolated late packet train.
        // A quiet period is not proof the next decoder burst will be small.
        // Correct by at most half a frame per observation window.
        const extend = sync
          ? sync.difference > deadband && mean < 8 + extra && this.pending.length <= 8 + extra
          : mean < PREFILL_FRAMES - 1.25 && this.pending.length < PREFILL_FRAMES;
        const shorten = sync
          ? sync.difference < -(correcting || !this.hasClock ? deadband : 6) &&
              mean > 3.7 && this.pending.length >= 3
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
  private readonly queue: Array<{ value: T; deadline: number }> = [];
  private origin = 0;
  private previous?: number;
  private samples = 0;
  private interval = 0;
  private anchor = 0;
  private shownAt = -Infinity;
  private shownMedia = -Infinity;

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
      this.samples = Math.min(16, this.samples + 1);
      this.interval += (step - this.interval) / this.samples;
    }
    this.previous = media;
    // At 60 fps, decoder timestamps can bunch two pictures on one refresh,
    // even on a fast display. Track the media clock, correcting 1/16 of
    // the phase error per picture. Discontinuities and slow/fast streams
    // retain their source timing. No extra prefill or frame copies.
    const steady = this.samples >= 12 && this.interval > 14.5 && this.interval < 19 && step < 50;
    let deadline = media;
    if (steady) {
      const expected = this.anchor + (3 * (1_000 / 60) + this.interval) / 4;
      this.anchor = media + Math.max(-10, Math.min(14, (expected - media) * 15 / 16));
      // Spend part of the existing display reserve, bounding the correction
      // to one picture early or one 120 Hz refresh late.
      deadline = this.anchor - 6;
    } else this.anchor = media;
    if (this.queue.length >= 14) this.queue.shift()!.value.close();
    this.queue.push({ value, deadline });
  }

  take(tick: number, goal: number, period: number) {
    // Leave time for publishing the frame and for the next display refresh.
    const reserve = Math.min(32, 6 + period * 1.75);
    const due = tick - Math.max(0, goal - reserve) - this.origin;
    let frame: T | undefined;
    // A very short goal leaves no slack to correct both sides of a burst.
    const pace = goal - reserve >= 18;
    while (this.queue.length) {
      const head = this.queue[0];
      if ((pace ? head.deadline : head.value.frame.timestamp / 1_000) > due) break;
      frame?.close();
      frame = this.queue.shift()!.value;
    }
    // At one source frame per display refresh a small oscillation around
    // the deadline otherwise causes an empty refresh, then a double drop.
    // Accept an early picture only if both clocks agree.
    if (!frame && this.queue.length && period >= 14 && period <= 19 &&
        Math.abs(tick - this.shownAt - period) < period * .28) {
      const next = this.queue[0].value.frame.timestamp / 1_000;
      const slack = Math.min(5.5, period * .34);
      if (next <= due + slack && Math.abs(next - this.shownMedia - period) <= slack)
        frame = this.queue.shift()!.value;
    }
    if (frame) {
      this.shownAt = tick;
      this.shownMedia = frame.frame.timestamp / 1_000;
    }
    return frame;
  }

  reset() {
    for (const { value } of this.queue) value.close();
    this.queue.length = 0;
    this.shownAt = this.shownMedia = -Infinity;
    this.samples = this.interval = this.anchor = 0;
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
        // Measure one short group, then sleep between medians. Sampling
        // every fifth of a second *within* a group spans almost a second
        // and can mix the old and new output clocks across a handoff.
        if (checking || (mode === 'paced' && ages.length > 0)) sample();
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
  private localAt = -Infinity;
  private localHold = 0;

  private shrinking = 0;
  private lastGoal?: number;
  private lastGoalAt = -Infinity;

  priming(now: number) {
    this.startedAt = now;
  }
  private softwareAt = -Infinity;
  private softwareLate = 0;

  // Starting a software replacement costs a second decoder and a key
  // frame. Do it only for sustained local backlog, not 1–2 late frames
  // or the time a complete picture spent crossing the network.
  needsSoftwareCorrection(receiverMs: number | undefined, goalMs: number, now: number) {
    if (now < this.cooldownUntil || receiverMs === undefined || !Number.isFinite(receiverMs) ||
        !Number.isFinite(goalMs) || goalMs <= 0 || receiverMs < Math.max(120, goalMs + 60)) {
      this.softwareLate = 0;
      return false;
    }
    if (now <= this.softwareAt || now - this.softwareAt > 800) this.softwareLate = 0;
    this.softwareAt = now;
    if (++this.softwareLate < 3) return false;
    this.softwareLate = 0;
    this.startedAt = now;
    return true;
  }

  observeQueue(heldMs: number, now: number) {
    if (Number.isFinite(heldMs) && heldMs >= 0 && heldMs < 500) {
      this.localHold = heldMs;
      this.localAt = now;
    }
  }

  needsCorrection(ageMs: number, goalMs: number, now: number, ordinary = false, receiverMs?: number) {
    // Decoder replacement can recover only local delay. For a late picture
    // ask whether its *local* residence exceeds the entire sound budget.
    // For an early picture keep the full age, including the time in transit.
    if (ordinary && receiverMs !== undefined && Number.isFinite(receiverMs) &&
        receiverMs >= 0 && receiverMs <= ageMs && ageMs > goalMs)
      ageMs = Math.max(goalMs, receiverMs);
    // Restarting the decoder cannot remove time spent in our own pacing
    // queue. Exclude its adjustable portion before requesting a keyframe.
    // Keep two periods of protection and expire this estimate on stalls.
    const recent = !ordinary && now >= this.localAt && now - this.localAt < 400;
    // A fast audio endpoint catches up gradually. When the native jitter
    // buffer alone would consume the new budget, warm the replacement
    // while the local queue can still absorb the keyframe, not after it
    // has emptied. A stationary clock or a single spike cannot qualify.
    const draining = recent && this.localHold >= 3 * HIGH_RATE_PERIOD && this.localHold < 60 &&
      now > this.lastGoalAt && now - this.lastGoalAt <= 600 &&
      this.lastGoal !== undefined && this.lastGoal - goalMs >= .15 && goalMs < 70 &&
      ageMs > goalMs + 6 && ageMs - this.localHold + 4 * HIGH_RATE_PERIOD >= goalMs + 7;
    this.lastGoalAt = now;
    this.lastGoal = goalMs;
    this.shrinking = draining && now >= this.cooldownUntil ? this.shrinking + 1 : 0;
    if (recent) ageMs -= Math.max(0, this.localHold - 2 * HIGH_RATE_PERIOD);
    // Some receivers do not honour an increased jitter target. Give native
    // playback three full medians to follow the clock before replacing it.
    if (ordinary && now >= this.cooldownUntil && ageMs <= goalMs - 26) this.early++;
    else this.early = 0;
    if (now < this.cooldownUntil || ageMs < goalMs + 26) this.late = 0;
    else this.late++;
    if (this.shrinking < 3 && this.early < 3 && this.late < 2 && !(this.late === 1 && ageMs >= goalMs + 60)) return false;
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
    this.softwareLate = this.shrinking = 0;
    this.lastGoal = undefined;
    this.lastGoalAt = -Infinity;
    this.localAt = -Infinity;
    if (this.startedAt === undefined) return;
    const warm = now - this.startedAt >= 5_000;
    this.startedAt = undefined;
    this.cooldownUntil = now + (reason === 'native' || (warm && reason === 'interrupted') ? 250 : 8_000);
  }
}

function clockSink(context: AudioContext) {
  return (context as AudioContext & { sinkId?: unknown }).sinkId;
}

/** A primed high-rate decoder has its own RTP clock. A sound-device
 * re-prime must not tear it down or strand it on an old video buffer.
 * Hold the last measured target for a short gap, then follow the selected
 * output's estimate until fresh packet timestamps are available. */
export function followPacedSound(
  initial: number,
  read: () => number | undefined,
  estimate: () => number | undefined,
  update: (goal: number) => void,
) {
  let goal = initial;
  let misses = 0;
  const valid = (x: number | undefined): x is number =>
    x !== undefined && Number.isFinite(x) && x > 0 && x <= 250;
  const timer = setInterval(() => {
    const age = read();
    if (valid(age)) misses = 0;
    else if (++misses < 5) return;
    const next = valid(age) ? age : estimate();
    if (valid(next) && Math.abs(next - goal) >= 1) {
      goal = next;
      update(next);
    }
  }, 200);
  return () => clearInterval(timer);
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
      return stamp.receivedAt + age;
    } catch { /* Use the device estimate until its clock is ready. */ }
  }

  measuredTarget(context: AudioContext, delayMs?: number) {
    if (delayMs === undefined || context.state !== 'running' ||
        this.targets.length !== 5 || this.latency === undefined || this.sink !== clockSink(context) ||
        Math.abs(this.latency - delayMs) > 8 || performance.now() - this.sampledAt > 1200) return;
    return [...this.targets].sort((a, b) => a - b)[2];
  }

  target(context: AudioContext, delayMs?: number) {
    if (context.state !== 'running') return;
    return this.measuredTarget(context, delayMs) ?? screenAudioTargetMs(delayMs);
  }
}
