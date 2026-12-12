import { PCM_FRAME_BYTES, PCM_SAMPLE_RATE, PcmChunkQueue, SCREEN_PCM_QUEUE_FRAMES } from '../../../../electron/pcmChunkQueue';

type GeneratedAudioTrack = MediaStreamTrack & { writable: WritableStream<AudioData> };
type AudioTrackGenerator = new (options: { kind: 'audio' }) => GeneratedAudioTrack;

const FRAMES_PER_PACKET = PCM_SAMPLE_RATE / 100;
const PACKET_BYTES = FRAMES_PER_PACKET * PCM_FRAME_BYTES;
const MAX_PENDING_BYTES = PACKET_BYTES * 6;
const US_PER_FRAME = 1_000_000 / PCM_SAMPLE_RATE;

/**
 * Keep the WASAPI sample clock. Going through a scheduled Web Audio destination
 * would timestamp the samples a second time, after any local buffering.
 */
export class ScreenPcmWriter {
  private readonly pending = new PcmChunkQueue(MAX_PENDING_BYTES);
  private readonly writer: WritableStreamDefaultWriter<AudioData>;
  private writing = false;
  private writeStartedUs?: number;
  private closed = false;
  private interrupted = false;
  private written = 0;
  private nextTimestampUs: number | undefined;
  private lastArrivalUs = 0;
  private lastInputUs = 0;
  private paddedUntilUs?: number;
  private accountedDrops = 0;
  private warmup = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private discontinuities = 0;
  private gain: number;

  static open(volume: number, onFailure: () => void): ScreenPcmWriter | null {
    const Generator = (globalThis as typeof globalThis & {
      MediaStreamTrackGenerator?: AudioTrackGenerator;
    }).MediaStreamTrackGenerator;
    if (!Generator || typeof AudioData !== 'function') return null;
    let track: GeneratedAudioTrack | undefined;
    try {
      track = new Generator({ kind: 'audio' });
      return new ScreenPcmWriter(track, volume, onFailure);
    } catch {
      track?.stop();
      return null;
    }
  }

  private constructor(
    readonly track: GeneratedAudioTrack,
    volume: number,
    private readonly onFailure: () => void,
  ) {
    this.gain = volume;
    this.writer = track.writable.getWriter();
    void this.writer.closed.then(this.fail, this.fail);
    track.addEventListener('ended', this.fail, { once: true });
  }

  get diagnostics() {
    return {
      bufferedMs: this.pending.byteLength / PCM_FRAME_BYTES * 1_000 / PCM_SAMPLE_RATE,
      underflows: this.discontinuities,
      droppedFrames: this.pending.droppedFrames,
    };
  }

  get established() { return this.written >= PCM_SAMPLE_RATE; }
  get failed() { return this.interrupted; }

  setVolume(volume: number) { this.gain = volume; }

  prime(mode: 'publish' | 'replace' = 'publish') {
    // Establish the format and keep the capture clock moving even when there
    // are no active WASAPI sessions at the time of publication.
    if (this.closed || this.interrupted || this.idleTimer !== undefined) return;
    // The previous track already established this producer's format. On a
    // hot swap the next genuine sample should follow it without a silent gap.
    if (mode === 'publish') this.push(new Uint8Array(PACKET_BYTES));
    else this.lastInputUs = performance.now() * 1_000;
    this.warmup = true;
    this.idleTimer = setTimeout(this.keepAlive, 50);
  }

  private readonly keepAlive = () => {
    if (this.closed || this.interrupted) return;
    const now = performance.now() * 1_000;
    // Some devices leave an in-flight write pending during a device switch.
    // The track still reports live, so waiting for 'ended' alone loses sound.
    if (this.writeStartedUs !== undefined && now - this.writeStartedUs >= 500_000) {
      this.fail();
      return;
    }
    const idleMs = (now - this.lastInputUs) / 1_000;
    if (idleMs >= 50 && !this.writing) {
      // Complete a partial packet before inserting silence. Never enqueue a
      // burst to make up for a delayed timer or a suspended desktop.
      this.pending.pushSilence(FRAMES_PER_PACKET - this.pending.byteLength / PCM_FRAME_BYTES);
      this.lastArrivalUs = now;
      this.paddedUntilUs = now;
      void this.flush();
      this.warmup = true;
    }
    this.idleTimer = setTimeout(this.keepAlive, Math.max(10, 50 - idleMs));
  };

  push(pcm: Uint8Array) {
    if (this.closed || this.interrupted || pcm.byteLength < PCM_FRAME_BYTES) return;
    this.lastArrivalUs = performance.now() * 1_000;
    this.lastInputUs = this.lastArrivalUs;
    if (this.paddedUntilUs !== undefined) {
      // On wakeup WASAPI may report the entire silent gap again. Remove
      // only complete, silent packets already covered by our keep-alive.
      // Never remove a nonzero sample or the last live packet.
      const frames = Math.floor(pcm.byteLength / PCM_FRAME_BYTES);
      const overlap = frames - Math.round((this.lastArrivalUs - this.paddedUntilUs) / US_PER_FRAME);
      const limit = Math.min(frames - FRAMES_PER_PACKET, overlap) * PCM_FRAME_BYTES;
      let skip = 0;
      while (skip + PACKET_BYTES <= limit && !pcm.subarray(skip, skip + PACKET_BYTES).some(Boolean))
        skip += PACKET_BYTES;
      if (skip) pcm = pcm.subarray(skip);
      this.paddedUntilUs = undefined;
    }
    this.pending.push(pcm);
    if (!this.writing) void this.flush();
  }

  private async flush() {
    this.writing = true;
    try {
      while (!this.closed && !this.interrupted) {
        const pcm = this.pending.drain(PACKET_BYTES);
        if (!pcm) break;
        const frames = pcm.byteLength / PCM_FRAME_BYTES;
        const captureUs = this.lastArrivalUs -
          (frames + this.pending.byteLength / PCM_FRAME_BYTES) * US_PER_FRAME;
        // The first IPC packet following a scheduling stall may contain just
        // 10 ms. Advancing to its arrival time would push the rest of the
        // same batch into the future. WASAPI already fills position gaps.
        const dropped = this.pending.droppedFrames !== this.accountedDrops;
        this.accountedDrops = this.pending.droppedFrames;
        const canRebase = this.warmup || dropped || this.paddedUntilUs !== undefined;
        const thresholdUs = canRebase ? 20_000 : SCREEN_PCM_QUEUE_FRAMES * US_PER_FRAME;
        if (this.nextTimestampUs === undefined || captureUs - this.nextTimestampUs > thresholdUs) {
          if (this.nextTimestampUs !== undefined && !this.warmup) this.discontinuities++;
          this.nextTimestampUs = captureUs;
        }
        this.warmup = false;
        const samples = new Int16Array(pcm.buffer, pcm.byteOffset, frames * 2);
        const gain = this.gain;
        if (gain !== 1) {
          for (let i = 0; i < samples.length; i++)
            samples[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * gain)));
        }
        for (let offset = 0; offset < pcm.byteLength && !this.closed && !this.interrupted; offset += PACKET_BYTES) {
          const data = pcm.subarray(offset, offset + PACKET_BYTES);
          const count = data.byteLength / PCM_FRAME_BYTES;
          const block = new AudioData({
            format: 's16', sampleRate: PCM_SAMPLE_RATE, numberOfChannels: 2, numberOfFrames: count,
            timestamp: Math.round(this.nextTimestampUs), data,
          });
          this.nextTimestampUs += count * US_PER_FRAME;
          this.writeStartedUs = performance.now() * 1_000;
          try { await this.writer.write(block); }
          finally { this.writeStartedUs = undefined; block.close(); }
          this.written += count;
        }
      }
    } catch {
      this.fail();
    } finally {
      this.writing = false;
    }
  }

  private readonly fail = () => {
    if (this.closed || this.interrupted) return;
    this.interrupted = true;
    clearTimeout(this.idleTimer);
    this.pending.clear();
    this.onFailure();
  };

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.pending.clear();
    this.track.removeEventListener('ended', this.fail);
    this.track.stop();
    void this.writer.abort().catch(() => {});
  }
}
