import { withScreenEncodingPlan, type ScreenEncodingPlan } from './screenCapture';
import { selectedMediaPair } from '../diagnostics/mediaDiagnostics';

type ScreenEncodingSender = Pick<RTCRtpSender, 'getParameters' | 'setParameters'>;

export type ScreenEncodingParameterUpdate =
  | { readonly status: 'unavailable' }
  | { readonly status: 'unchanged' }
  | { readonly status: 'submitted'; readonly completion: Promise<void> };

// An earlier asynchronous submission can still overwrite a matching snapshot.
// Count all unsettled submissions for each sender, without retaining senders.
const inFlightUpdates = new WeakMap<ScreenEncodingSender, number>();

// Chromium 152 feeds a rolling input rate to Media Foundation. After a pause
// MFT multiplies its target by configured FPS / that lower rate, although
// capture is already back at full speed. Compensate only while the gap is
// inside libwebrtc's (1000 / 30) * 90 ms integer averaging window.
const FRAME_RATE_WINDOW_MS = 2_970;
interface RateRecovery {
  maximum: number;
  applied: number;
  pending?: number;
  resume?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}
const recovering = new WeakMap<ScreenEncodingSender, RateRecovery>();

export function cancelScreenRateRecovery(sender: ScreenEncodingSender) {
  clearTimeout(recovering.get(sender)?.timer);
  recovering.delete(sender);
}

export function recoverScreenRate(sender: RTCRtpSender, gapMs: number) {
  if (!Number.isFinite(gapMs) || gapMs < 250 || gapMs >= FRAME_RATE_WINDOW_MS || inFlightUpdates.has(sender)) return;
  const startedAt = performance.now();
  let initial: RTCRtpEncodingParameters;
  try {
    const params = sender.getParameters();
    if (params.encodings.length !== 1) return;
    initial = params.encodings[0];
  } catch { return; }
  const current = initial.maxBitrate;
  if (!current || !initial.maxFramerate || initial.maxFramerate < 25 || initial.active === false) return;
  const prior = recovering.get(sender);
  if (prior?.pending !== undefined) return;
  const maximum = prior?.applied === current ? prior.maximum : current;
  cancelScreenRateRecovery(sender);
  const state: RateRecovery = { maximum, applied: current };
  recovering.set(sender, state);
  const owned = () => recovering.get(sender) === state;
  const missingMs = Math.max(0, gapMs - 1_000 / initial.maxFramerate);
  let budget = 0;
  let attempts = 0;

  const adjust = async () => {
    if (!owned()) return;
    // A profile change takes precedence, but must have been accepted before
    // we relinquish the job of restoring a reduced cap.
    if (inFlightUpdates.has(sender)) {
      state.resume = adjust;
      return;
    }
    const elapsed = performance.now() - startedAt;
    const remaining = FRAME_RATE_WINDOW_MS - elapsed;
    const restore = !budget || remaining < 60;
    try {
      const params = sender.getParameters();
      const encoding = params.encodings[0];
      if (!encoding || params.encodings.length !== 1 || encoding.maxBitrate !== state.applied) {
        cancelScreenRateRecovery(sender);
        return;
      }
      const fraction = 1 - Math.min(missingMs, remaining) / FRAME_RATE_WINDOW_MS;
      const next = restore ? maximum : Math.min(maximum,
        Math.max(250_000, Math.floor(budget * fraction / 1_000) * 1_000));
      if (state.applied !== next) {
        encoding.maxBitrate = next;
        state.pending = next;
        await sender.setParameters(params);
        if (!owned()) return;
        state.applied = next;
        state.pending = undefined;
      }
      if (restore) { cancelScreenRateRecovery(sender); return; }
      // Hold the initial correction until the missing section begins to
      // leave the window, then release it in small steps. Never change FPS.
      const nextTick = Math.max(60, Math.min(remaining, Math.max(220, remaining - missingMs)));
      state.timer = setTimeout(adjust, nextTick);
    } catch {
      if (!owned()) return;
      state.pending = undefined;
      budget = 0;
      if (state.applied !== maximum && ++attempts <= 3) state.timer = setTimeout(adjust, 120 * attempts);
      else cancelScreenRateRecovery(sender);
    }
  };

  const readBudget = async () => {
    try {
      const stats = await sender.getStats();
      let target = 0;
      for (const row of stats.values()) {
        if (row.type === 'outbound-rtp' && (row.kind ?? row.mediaType) === 'video') target = row.targetBitrate;
      }
      const pair = selectedMediaPair(stats.values());
      const capacity = pair?.availableOutgoingBitrate;
      if (pair?.state === 'succeeded' && typeof capacity === 'number' && Number.isFinite(capacity) && capacity > 0)
        budget = capacity;
      if (!budget && Number.isFinite(target) && target > 0) budget = target;
    } catch { /* Do not invent network capacity when stats are unavailable. */ }
    if (!owned() || state.pending !== undefined) return;
    if (performance.now() - startedAt >= 250) budget = 0;
    clearTimeout(state.timer);
    void adjust();
  };
  state.timer = setTimeout(adjust, 250);
  void readBudget();
}

function releaseUpdate(sender: ScreenEncodingSender): void {
  const remaining = (inFlightUpdates.get(sender) ?? 1) - 1;
  if (remaining) { inFlightUpdates.set(sender, remaining); return; }
  inFlightUpdates.delete(sender);
  const state = recovering.get(sender);
  if (state?.resume) {
    const resume = state.resume;
    state.resume = undefined;
    resume();
  }
}

/** Request one key without changing the video profile. Never submit a
 * pre-update snapshot over an unsettled bitrate or resolution change. */
export async function requestScreenEncoderRefresh(sender: ScreenEncodingSender) {
  if (inFlightUpdates.has(sender) || recovering.get(sender)?.pending !== undefined) return;
  try {
    const current = sender.getParameters();
    if (current.encodings.length !== 1 || current.encodings[0].active === false) return;
    inFlightUpdates.set(sender, 1);
    try { await sender.setParameters(current, { encodingOptions: [{ keyFrame: true }] }); }
    finally { releaseUpdate(sender); }
  } catch { /* Ordinary RTCP feedback and the startup watchdog remain active. */ }
}

function controlledParametersMatch(
  current: RTCRtpSendParameters,
  planned: RTCRtpSendParameters,
): boolean {
  // With no encodings there is no actual encoding against which to verify the plan.
  if (!current.encodings.length || current.degradationPreference !== planned.degradationPreference)
    return false;

  return current.encodings.every((encoding, index) => {
    const target = planned.encodings[index];
    return (
      encoding.maxBitrate === target.maxBitrate &&
      encoding.maxFramerate === target.maxFramerate &&
      encoding.scaleResolutionDownBy === target.scaleResolutionDownBy
    );
  });
}

/** Submit the existing plan unless the sender already has it and no update is pending. */
export function updateScreenEncodingParametersIfNeeded(
  sender: ScreenEncodingSender,
  plan: ScreenEncodingPlan,
): ScreenEncodingParameterUpdate {
  const current = sender.getParameters();
  if (!current) return { status: 'unavailable' };
  const recovery = recovering.get(sender);
  const rate = current.encodings[0]?.maxBitrate;
  const baseline = recovery && current.encodings.length === 1 && rate !== undefined &&
      (rate === recovery.applied || rate === recovery.pending)
    ? { ...current, encodings: [{ ...current.encodings[0], maxBitrate: recovery.maximum }] } : current;
  const planned = withScreenEncodingPlan(baseline, plan);
  if (!inFlightUpdates.has(sender) && controlledParametersMatch(baseline, planned)) {
    return { status: 'unchanged' };
  }
  // Register before calling the sender so even a reentrant call sees this update.
  inFlightUpdates.set(sender, (inFlightUpdates.get(sender) ?? 0) + 1);
  try {
    const completion = sender.setParameters(planned).then(() => {
      if (recovery && recovering.get(sender) === recovery) cancelScreenRateRecovery(sender);
    }).finally(() => releaseUpdate(sender));
    return { status: 'submitted', completion };
  } catch (error) {
    releaseUpdate(sender);
    throw error;
  }
}
