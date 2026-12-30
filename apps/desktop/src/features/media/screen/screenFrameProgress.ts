/** Diagnose a frozen picture, not a static desktop. RTP counters describe
 * packets; framesReceived advances only after depacketization succeeds.
 * Do not require loss to have stopped before repairing a broken reference. */
export type ScreenProgress = {
  ssrc: number; timestamp: number; framesDecoded: number; framesReceived: number;
  packetsReceived: number; packetsLost: number; pliCount: number; nackCount: number;
};

export class ScreenFrameProgress {
  private start?: ScreenProgress;
  private populated = 0;
  private changedLoss = 0;
  private changedPli = 0;

  reset() {
    this.start = undefined;
    this.populated = this.changedLoss = this.changedPli = 0;
  }

  // One faster observation while a busy stream has not completed a
  // frame. An idle or very low rate desktop keeps the normal timer.
  get verifying() { return this.populated > 0 && this.populated < 6; }

  sample(row: ScreenProgress | undefined, prev: ScreenProgress | undefined, working: boolean) {
    if (!row || !prev || working || row.ssrc !== prev.ssrc ||
        !Number.isFinite(row.timestamp - prev.timestamp) ||
        row.timestamp - prev.timestamp > 2_500 || row.timestamp <= prev.timestamp ||
        !Number.isFinite(row.framesDecoded) || row.framesDecoded !== prev.framesDecoded ||
        !Number.isFinite(row.framesReceived) || row.framesReceived < prev.framesReceived ||
        !Number.isFinite(row.packetsReceived) || row.packetsReceived < prev.packetsReceived ||
        row.pliCount < prev.pliCount || row.nackCount < prev.nackCount) {
      this.reset();
      return;
    }
    const base = this.start ??= prev;
    const elapsed = row.timestamp - base.timestamp;
    const packets = row.packetsReceived - base.packetsReceived;
    if (row.packetsReceived > prev.packetsReceived) this.populated++;
    if (row.packetsLost > prev.packetsLost || row.nackCount >= prev.nackCount + 2) this.changedLoss++;
    if (row.pliCount > prev.pliCount) this.changedPli++;
    if (this.populated < 2 || packets < 8 || elapsed < 1_800) return;
    if (row.framesReceived === base.framesReceived) {
      // The usual failure has only ~10 packets/s at the collapsed send rate.
      // A single loss or one unsolicited PLI is not sufficient.
      if ((this.changedLoss >= 2 && this.changedPli >= 1) || this.changedPli >= 2 ||
          (this.changedLoss >= 3 && elapsed >= 5_000) ||
          (packets >= 96 && this.populated >= 3 &&
            (elapsed >= 3_500 || (base.framesDecoded > 0 && elapsed >= 1_850 && packets >= 144)))) return 'assembly';
    } else if (row.framesReceived - base.framesReceived >= 5 && elapsed >= 2_500) {
      return 'decoder';
    }
  }
}

// Scope retries to a single publication / watch, including replacement tracks.
// If the path stays broken, leave the working audio alone between retries.
export class ScreenRepairBudget {
  private last = -Infinity;
  private retries = 0;
  take(now: number) {
    if (now - this.last >= 30_000) this.retries = 0;
    if (now - this.last < Math.min(20_000, 2_500 * 2 ** this.retries)) return false;
    this.last = now;
    this.retries = Math.min(this.retries + 1, 3);
    return true;
  }
}
