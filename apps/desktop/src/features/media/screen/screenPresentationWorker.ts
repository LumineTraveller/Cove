import {
  screenAudioTargetMs, screenDeviceReserve, ScreenFrameCadence, ScreenInputRate, ScreenRefreshQueue, ScreenTimedFrames,
} from './screenFrameCadence';

interface PresentationInput {
  input: ReadableStream<VideoFrame> | null;
  output: WritableStream<VideoFrame>;
  outputDelayMs?: number;
  directAudio?: boolean;
  deviceGoalMs?: number;
  transitMs?: number;
  observeQueue?: boolean;
}

type FasterInput = { paced: MessagePort; goalMs: number };
type ReceivedFrame = { frame: VideoFrame; receivedAt?: number };
type QueuedFrame = ReceivedFrame & { close(): void };
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<PresentationInput | FasterInput | { goalMs: number } | 'original' | 'stop' | number>) => void;
  postMessage(message: 'ready' | 'timed' | 'native' | 'error' | 'closed' | 'resync-failed' |
    { heldMs: number; sampledAt: number; highRate: boolean }): void;
};

scope.onmessage = ({ data }) => {
  if (typeof data !== 'object' || !('input' in data)) return;
  const reader = data.input?.getReader();
  const writer = data.output.getWriter();
  const { outputDelayMs, directAudio } = data;
  let deviceGoalMs = data.deviceGoalMs;
  const cadence = new ScreenFrameCadence<VideoFrame>(deviceGoalMs ?? screenAudioTargetMs(outputDelayMs),
    data.observeQueue && !directAudio ? 20 : 0);
  const admitted = data.observeQueue ? new WeakMap<VideoFrame, number>() : undefined;
  const residence: number[] = [];
  let reported = -Infinity;
  // A live switch from interactive to smooth keeps the same RTP consumer.
  // Its negotiated zero-delay extension still applies. At ordinary frame
  // rates pace the already decoded pictures without starting another decoder.
  let local: ScreenTimedFrames<QueuedFrame> | ScreenRefreshQueue<QueuedFrame> | undefined;
  let localGoal = Math.max(15, (deviceGoalMs ?? screenAudioTargetMs(outputDelayMs) ?? 40) - (data.transitMs ?? 0));
  let disposed = false;
  let animation = 0;
  let alarm: ReturnType<typeof setTimeout> | undefined;
  let writing = 0;
  let started: false | 'ready' | 'timed' = false;
  let active = false;
  let lastTick = performance.now();
  let previousTick = 0;
  let lastPrimary = -Infinity;
  let refreshMs = 1_000 / 60;
  let lastWrite = lastTick;
  let windowStart = lastTick;
  const inputRate = new ScreenInputRate();
  let frames = 0;
  let ticks = 0;

  // If the native jitter buffer stays far behind audio after a burst, warm
  // a second queue from the same RTP stream. Only one frame is ever presented.
  let recovery: {
    port: MessagePort;
    queue: ScreenFrameCadence<QueuedFrame> | ScreenTimedFrames<QueuedFrame>;
    goal: number;
    selected: boolean;
    last: number;
    arrivals: number;
  } | undefined;

  function restore() {
    const hide = recovery?.selected && !active && !local && started && !disposed;
    recovery?.port.close();
    recovery?.queue.reset();
    recovery = undefined;
    if (hide) {
      started = false;
      scope.postMessage('native');
    }
  }

  function attach({ paced, goalMs }: FasterInput) {
    restore();
    const queue = active
      ? new ScreenFrameCadence<QueuedFrame>(goalMs)
      : new ScreenTimedFrames<QueuedFrame>(performance.timeOrigin);
    recovery = { port: paced, queue, goal: goalMs, selected: false, last: performance.now(), arrivals: 0 };
    if (!reader && !animation) {
      lastTick = lastWrite = performance.now();
      animation = requestAnimationFrame(tick);
    }
    paced.onmessage = ({ data: { frame, receivedAt } }: MessageEvent<ReceivedFrame>) => {
      if (!recovery || recovery.port !== paced || disposed) { frame.close(); return; }
      recovery.last = performance.now();
      recovery.arrivals++;
      queue.push({ frame, receivedAt, close: () => frame.close() }, recovery.last);
      paced.postMessage('credit');
    };
    paced.onmessageerror = () => {
      if (recovery?.port !== paced) return;
      restore();
      scope.postMessage('resync-failed');
    };
  }

  function stop() {
    if (disposed) return;
    disposed = true;
    restore();
    clearTimeout(alarm);
    cancelAnimationFrame(animation);
    cadence.reset();
    local?.reset();
    void Promise.allSettled([reader?.cancel(), writer.abort()]).then(() => scope.postMessage('closed'));
  }
  function fail() {
    if (!disposed) scope.postMessage('error');
    stop();
  }
  scope.onmessage = ({ data }) => {
    if (typeof data === 'number') {
      if (local instanceof ScreenRefreshQueue) localGoal = local.followAudio(localGoal, data);
      else if (local && Number.isFinite(data) && Math.abs(data) > 6 && Math.abs(data) < 160)
        localGoal = Math.max(15, Math.min(200, localGoal + Math.min(12, Math.max(-12, data))));
      else if (active) cadence.followAudio(data, performance.now());
    }
    else if (data === 'original') restore();
    else if (typeof data === 'object' && 'paced' in data) attach(data);
    else if (typeof data === 'object' && 'goalMs' in data) {
      if (recovery) recovery.goal = data.goalMs;
      else if (directAudio) deviceGoalMs = data.goalMs;
    }
    else stop();
  };

  async function present(frame: VideoFrame) {
    const entered = admitted?.get(frame);
    if (entered !== undefined && (active || local instanceof ScreenRefreshQueue) && !recovery) {
      const now = performance.now();
      if (now - reported >= 120) {
        residence.push(now - entered);
        if (residence.length === 5) {
          const heldMs = residence.sort((a, b) => a - b)[2];
          scope.postMessage({ heldMs, sampledAt: performance.timeOrigin + now, highRate: active });
          residence.length = 0;
          reported = now;
        }
      }
    }
    writing++;
    try {
      // A new timestamp removes the old playout deadline. The frame shares its
      // decoded GPU backing, so this does not convert or copy the picture.
      const current = new VideoFrame(frame, { timestamp: Math.round(performance.now() * 1_000) });
      try { await writer.write(current); }
      finally { current.close(); }
      lastWrite = performance.now();
      // A timed layer may have started while the primary rate was still
      // unknown. Resume its age feedback only after the first real write
      // from the paced primary, keeping the same generated track.
      if (!disposed && (!started || (started === 'timed' && !recovery?.selected)) &&
          (active || local || recovery?.selected)) {
        started = active || local ? 'ready' : 'timed';
        scope.postMessage(started);
      }
    } catch {
      fail();
    } finally {
      frame.close();
      writing--;
    }
  }
  function arm() {
    if (alarm !== undefined || !started || !active || recovery || disposed) return;
    const delay = cadence.checkIn(performance.now());
    if (delay !== undefined) alarm = setTimeout(checkRefresh, delay);
  }
  function checkRefresh() {
    alarm = undefined;
    if (!started || !active || recovery || disposed) return;
    // A fast display may have a refresh callback queued on the same turn.
    // Intervene only after it misses its measured refresh interval.
    const now = performance.now();
    if (!writing && (refreshMs > 5.8 || now - lastTick > refreshMs * 1.4)) {
      const frame = cadence.takeOverdue(now, lastTick, lastWrite);
      if (frame) void present(frame);
    }
    // A normal 120 Hz refresh usually beats its alarm by 1–2 ms. In that
    // case the previous alarm still owns the timer for the *next* slot.
    arm();
  }
  function tick(time: number) {
    if (disposed) return;
    const interval = time - previousTick;
    if (interval >= 2 && interval <= 22) refreshMs += (interval - refreshMs) * .1;
    previousTick = time;
    lastTick = performance.now();
    ticks++;
    // No decoded input may also mean the processor was suspended while the
    // native video is still rendering. Never leave an old frame on top.
    if (started && lastTick - lastWrite > 500) {
      if (writing) { fail(); return; }
      started = active = false;
      ticks = frames = 0;
      windowStart = lastTick;
      cadence.reset();
      local?.reset();
      local = undefined;
      scope.postMessage('native');
    }
    // A shared network interruption stops both decoders. Swapping then
    // would request another keyframe on the same recovering uplink.
    if (recovery?.selected && inputRate.shouldRestore(lastTick, recovery.last, lastPrimary,
        recovery.queue instanceof ScreenTimedFrames)) {
      restore();
      scope.postMessage('resync-failed');
    }
    if ((active || local || recovery) && writing < 2) {
      const original = active ? cadence.take(time) : local?.take(time, localGoal, refreshMs)?.frame;
      const early = recovery?.queue instanceof ScreenTimedFrames
        ? recovery.queue.take(time, recovery.goal, refreshMs)
        : recovery?.queue.take(time);
      if (early && recovery) {
        original?.close();
        recovery.selected = true;
        // Both workers use the viewer's performance clock. Leave one
        // presentation interval between writing and compositor display.
        if (early.receivedAt !== undefined && recovery.queue instanceof ScreenFrameCadence) {
          const age = performance.timeOrigin + lastTick - early.receivedAt + 1_000 / 120;
          recovery.queue.followAudio(recovery.goal - age, lastTick);
        }
        void present(early.frame);
      } else if (recovery?.selected) original?.close();
      else if (original) void present(original);
    }
    arm();
    animation = reader || recovery ? requestAnimationFrame(tick) : 0;
  }

  async function read() {
    if (!reader) return;
    while (!disposed) {
      const { done, value } = await reader.read();
      if (done) { fail(); return; }
      if (disposed) { value.close(); return; }
      const now = lastPrimary = performance.now();
      if ((active || local || recovery?.selected) && writing && now - lastWrite > 300) {
        // A stuck generated track must not mask a healthy incoming stream.
        value.close();
        fail();
        return;
      }
      frames++;
      inputRate.observe(now);
      // Only run the 120 FPS cadence for high-rate sources and displays.
      // Other rates keep native playback unless synchronization fails.
      const elapsed = now - windowStart;
      if (elapsed >= 500 || now - lastTick > 100) {
        // A stalled native jitter buffer must not evict a healthy replacement.
        // Count either stream, never sum the same pictures twice.
        if (inputRate.preferPrimary(frames, recovery?.arrivals ?? 0, elapsed,
            !!recovery?.selected && recovery.queue instanceof ScreenFrameCadence)) {
          restore();
          scope.postMessage('resync-failed');
        }
        const received = recovery?.selected ? Math.max(frames, recovery.arrivals) : frames;
        if (recovery) recovery.arrivals = 0;
        const highRate = inputRate.highRate(received, elapsed, now - lastTick <= 100 &&
          ticks * 1_000 / elapsed >= (active ? 100 : 110), active);
        if (highRate !== active) {
          active = highRate;
          lastWrite = now;
          cadence.reset();
          if (!active && started && !(recovery?.queue instanceof ScreenTimedFrames)) {
            started = false;
            scope.postMessage('native');
          }
        }
        // Keep measuring the original behind a timed replacement. The
        // replacement's arrivals cannot qualify a stalled original.
        const eligible = admitted && !active && now - lastTick <= 100 &&
          (!recovery || recovery.queue instanceof ScreenTimedFrames || local instanceof ScreenRefreshQueue);
        const regular = inputRate.regular(frames, elapsed, eligible ? ticks : 0,
          local instanceof ScreenRefreshQueue ? local.rate : undefined);
        if (directAudio && !active && !recovery && ticks && now - lastTick <= 100) {
          local ??= new ScreenTimedFrames<QueuedFrame>(performance.timeOrigin);
        } else if (regular) {
          if (local instanceof ScreenRefreshQueue) local.rate = regular;
          else {
            local?.reset();
            localGoal = regular === 30 ? 45 : 34;
            local = new ScreenRefreshQueue<QueuedFrame>(regular);
          }
        } else if (local) {
          local.reset();
          local = undefined;
          if (!active && started && !recovery?.selected) {
            started = false;
            scope.postMessage('native');
          }
        }
        ticks = frames = 0;
        windowStart = now;
      }
      if (active) {
        const extra = directAudio ? screenDeviceReserve(deviceGoalMs, value.codedWidth * value.codedHeight) : 0;
        admitted?.set(value, now);
        cadence.push(value, now, extra);
      }
      else if (local) {
        admitted?.set(value, now);
        if (local.push({ frame: value, close: () => value.close() }, now) === false) {
          local = undefined;
          if (!recovery?.selected) {
            started = false;
            scope.postMessage('native');
          }
        }
      } else value.close();
    }
  }
  if (reader) {
    animation = requestAnimationFrame(tick);
    void read().catch(fail);
  }
};
