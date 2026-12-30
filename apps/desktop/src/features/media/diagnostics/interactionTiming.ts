type PointerDirection = 'send' | 'receive';
type PointerRoute = 'QUIC' | 'Socket.IO';
interface PointerWindow {
  second: number;
  direction: PointerDirection;
  route: PointerRoute;
  relative: boolean;
  count: number;
  under2ms: number;
  overFrame: number;
  maxGapMs: number;
}
interface PacketWindow {
  packets: number;
  under2ms: number;
  late: number;
  outOfOrder: number;
  maxGapMs: number;
  maxDecodeQueue: number;
}
interface PlaybackWindow {
  underruns: number;
  missingSamples: number;
  silentSamples: number;
  discardedSamples: number;
  expiredSamples?: number;
  repairedSamples?: number;
}
type VoiceWindow = { second: number } & (
  ({ stage: 'receive' } & PacketWindow) |
  ({ stage: 'worklet' | 'wasapi' } & PlaybackWindow)
);

/** The video sampler is idle in a voice-only room. Keep separate, bounded
 * windows while diagnostics are enabled. No coordinates, keys, peer IDs,
 * PCM or packet contents enter the history. Times are Unix seconds. */
export class InteractionTiming {
  private active = false;
  private voice: VoiceWindow[] = [];
  private pointer: PointerWindow[] = [];
  private last?: { window: PointerWindow; at: number };

  start() {
    this.active = true;
    return () => {
      this.active = false;
      this.last = undefined;
      this.voice = [];
      this.pointer = [];
    };
  }

  move(direction: PointerDirection, relative: boolean, route: PointerRoute) {
    if (!this.active) return;
    const at = performance.now();
    const second = Math.floor(Date.now() / 1000);
    const prev = this.last?.window;
    const same = prev && prev.direction === direction && prev.relative === relative && prev.route === route;
    const gap = same ? at - this.last!.at : 0;
    if (!same || prev.second !== second) {
      const window = { second, direction, relative, route, count: 0, under2ms: 0, overFrame: 0, maxGapMs: 0 };
      this.last = { window, at };
      this.pointer.push(window);
      if (this.pointer.length > 180) this.pointer.shift();
    }
    const current = this.last!;
    current.at = at;
    current.window.count++;
    // A pause in user motion isn't evidence of a transport stall.
    if (same && gap >= 0 && gap < 250) {
      if (gap < 2) current.window.under2ms++;
      if (gap > 1000 / 60) current.window.overFrame++;
      current.window.maxGapMs = Math.max(current.window.maxGapMs, Math.round(gap * 10) / 10);
    }
  }

  endMotion() { this.last = undefined; }

  packets(p: PacketWindow) {
    if (!this.active) return;
    this.add({ second: Math.floor(Date.now() / 1000), stage: 'receive', packets: p.packets,
      under2ms: p.under2ms, late: p.late, outOfOrder: p.outOfOrder,
      maxGapMs: p.maxGapMs, maxDecodeQueue: p.maxDecodeQueue });
  }

  playback(stage: 'worklet' | 'wasapi', p: PlaybackWindow) {
    if (!this.active) return;
    this.add({ second: Math.floor(Date.now() / 1000), stage, underruns: p.underruns,
      missingSamples: p.missingSamples, silentSamples: p.silentSamples,
      discardedSamples: p.discardedSamples, expiredSamples: p.expiredSamples,
      ...(p.repairedSamples !== undefined && { repairedSamples: p.repairedSamples }) });
  }

  private add(sample: VoiceWindow) {
    this.voice.push(sample);
    if (this.voice.length > 720) this.voice.shift();
  }

  recentVoice() {
    const first = Math.floor(Date.now() / 1000) - 9;
    let maxGapMs: number | null = null;
    let underruns = 0, silentSamples = 0, playing = false;
    for (let i = this.voice.length - 1; i >= 0 && this.voice[i].second >= first; --i) {
      const sample = this.voice[i];
      if (sample.stage === 'receive') maxGapMs = Math.max(maxGapMs ?? 0, sample.maxGapMs);
      else {
        playing = true;
        underruns += sample.underruns;
        silentSamples += sample.silentSamples;
      }
    }
    return { maxGapMs, underruns: playing ? underruns : null, silentMs: playing ? Math.round(silentSamples / 48) : null };
  }

  snapshot() {
    return { sampleRate: 48000, voice: this.voice.map(row => ({ ...row })), pointer: this.pointer.map(row => ({ ...row })) };
  }
}

export const interactionTiming = new InteractionTiming();
