export const av1ScreenCodec = 'av01.0.08M.08';

// A probe is only an availability check. Use the in-band SPS at decode time,
// since the SDP profile-level-id may describe a lower level than the screen.
export function screenVideoCodec(mime: string | undefined, android: boolean) {
  if (mime === 'video/av1') return av1ScreenCodec;
  if (!android) return;
  if (mime === 'video/h264') return 'avc1.42e033';
  if (mime === 'video/vp8') return 'vp8';
  if (mime === 'video/vp9') return 'vp09.00.51.08';
}

/** RTC supplies Annex B. Find the first SPS, allowing a leading AUD or SEI.
 * A malformed keyframe must never replace the working native stream. */
export function avcScreenCodec(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const end = Math.min(bytes.length - 6, 65_536);
  for (let i = 0; i < end; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0 || bytes[i + 2] !== 1 ||
        (bytes[i + 3] & 0x9f) !== 7) continue;
    const profile = bytes[i + 4] * 65536 + bytes[i + 5] * 256 + bytes[i + 6];
    return 'avc1.' + profile.toString(16).padStart(6, '0');
  }
}

/** Mobile frames can arrive in pairs even when the capture clock is regular.
 * Return an independent, bounded deadline for each frame. A late image always
 * goes out immediately and cannot leave an accumulating delay. */
export class MobileFramePacer {
  private previous = -1;
  private arrival = -1;
  private due = -1;
  private period = 0;
  private jitter = 0;

  wait(timestampUs: number, now: number) {
    const media = timestampUs / 1_000;
    const step = media - this.previous;
    const elapsed = now - this.arrival;
    const restart = this.previous < 0 || step <= 0 || step > 150 || elapsed > 180;
    this.previous = media;
    this.arrival = now;
    if (restart) {
      this.period = this.jitter = 0;
      this.due = now;
      return 0;
    }
    this.period = this.period ? this.period * .84 + step * .16 : step;
    this.jitter += (Math.min(60, Math.abs(elapsed - step)) - this.jitter) * .12;
    const reserve = Math.min(20, Math.max(0, this.jitter - 3), this.period * .42);
    const expected = this.due + step * .38 + this.period * .62;
    const deadline = expected * .89 + (now + reserve) * .11;
    const limit = Math.min(30, this.period * .65, reserve * 1.6);
    const wait = Math.max(0, Math.min(limit, Math.max(this.due + this.period * .45, deadline) - now));
    // Preserve decode order when a burst spans more than one timestamp.
    this.due = Math.max(this.due, now + wait);
    return this.due - now;
  }
}
