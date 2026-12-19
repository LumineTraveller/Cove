import { PCM_FRAME_BYTES, PCM_SAMPLE_RATE, PcmChunkQueue, SCREEN_PCM_QUEUE_FRAMES } from '../../../../electron/pcmChunkQueue';

type GeneratedAudioTrack = MediaStreamTrack & { writable: WritableStream<AudioData> };
type AudioTrackGenerator = new (options: { kind: 'audio' }) => GeneratedAudioTrack;

const FRAMES_PER_PACKET = PCM_SAMPLE_RATE / 100;
const PACKET_BYTES = FRAMES_PER_PACKET * PCM_FRAME_BYTES;
const MAX_PENDING_BYTES = PACKET_BYTES * 6;
const US_PER_FRAME = 1_000_000 / PCM_SAMPLE_RATE;

export interface ScreenPcmHandoff {
  origin: number;
  nextUs: number;
  lastInputUs: number;
  gain: number;
  written: number;
  dropped: number;
  underflows: number;
}

type ScreenPcmStats = { bufferedMs: number; underflows: number; droppedFrames: number };

/**
 * Keep the WASAPI sample clock. Going through a scheduled Web Audio destination
 * would timestamp the samples a second time, after any local buffering.
 */
export class ScreenPcmSink {
  private readonly pending = new PcmChunkQueue(MAX_PENDING_BYTES);
  private writer: WritableStreamDefaultWriter<AudioData>;
  private writing = false;
  private writeStartedUs?: number;
  private closed = false;
  private interrupted = false;
  private written = 0;
  private nextTimestampUs: number | undefined;
  private lastArrivalUs = 0;
  private lastInputUs = 0;
  private paddedUntilUs?: number;
  private nextPadUs?: number;
  private accountedDrops = 0;
  private warmup = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private discontinuities = 0;
  private gain: number;

  private readonly previousDrops: number;

  constructor(
    private readonly stream: WritableStream<AudioData>,
    volume: number,
    private readonly onFailure: () => void,
    state?: ScreenPcmHandoff,
  ) {
    this.gain = volume;
    this.writer = this.lock();
    this.previousDrops = state?.dropped ?? 0;
    if (state) {
      // Chromium adds the writing realm's time origin to AudioData.
      // Rebase both clocks once, preserving the absolute sample time.
      const shiftUs = (performance.timeOrigin - state.origin) * 1000;
      this.nextTimestampUs = state.nextUs - shiftUs;
      this.written = state.written;
      this.discontinuities = state.underflows;
      this.lastInputUs = state.lastInputUs - shiftUs;
      this.idleTimer = setTimeout(this.keepAlive, 50);
    }
  }

  private lock() {
    const writer = this.stream.getWriter();
    const ended = () => { if (this.writer === writer) this.fail(); };
    void writer.closed.then(ended, ended);
    return writer;
  }

  private waiting?: () => void;

  private handoffTime() {
    if (this.writing || this.closed || this.interrupted || this.pending.byteLength ||
        this.warmup || this.paddedUntilUs !== undefined) return;
    return this.nextTimestampUs;
  }

  // Leave the existing IPC path running until a complete real packet has
  // settled. The main process stops that path as soon as it grants a port,
  // so no handshake or port timeout should be running during idle capture.
  onHandoffReady(callback?: () => void) {
    this.waiting = callback;
    this.notifyReady();
  }

  private notifyReady() {
    const ready = this.waiting;
    if (!ready || this.handoffTime() === undefined) return;
    this.waiting = undefined;
    ready();
  }

  handoff(move: (stream: WritableStream<AudioData>, state: ScreenPcmHandoff) => void) {
    const nextUs = this.handoffTime();
    if (nextUs === undefined) return false;
    this.writer.releaseLock();
    try {
      move(this.stream, {
        origin: performance.timeOrigin, nextUs, lastInputUs: this.lastInputUs,
        gain: this.gain, written: this.written, dropped: this.diagnostics.droppedFrames, underflows: this.discontinuities,
      });
    } catch {
      // Transferable streams are optional. A rejected structured clone
      // leaves ownership here, including the original sample cursor.
      try { this.writer = this.lock(); } catch { this.fail(); }
      return false;
    }
    this.closed = true;
    clearTimeout(this.idleTimer);
    return true;
  }

  get diagnostics() {
    return {
      bufferedMs: this.pending.byteLength / PCM_FRAME_BYTES * 1_000 / PCM_SAMPLE_RATE,
      underflows: this.discontinuities,
      droppedFrames: this.previousDrops + this.pending.droppedFrames,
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
    const due = this.nextPadUs ?? this.lastInputUs + 50_000;
    if (now >= due && !this.writing) {
      // Keep the 480-sample clock. A 15.6 ms timer can cover two adjacent
      // deadlines while the device stays silent. Emit that second period
      // only if the preceding fill was recent and neither contains live PCM.
      // A suspension starts a new schedule, never a run of catch-up packets.
      const late = now - due;
      const pair = this.paddedUntilUs !== undefined && !this.pending.byteLength &&
        late >= 10_000 && late < 20_000 && now - this.paddedUntilUs <= 20_000;
      const packets = pair ? 2 : 1;
      this.nextPadUs = (late >= 20_000 ? now : due) + packets * 10_000;
      this.pending.pushSilence(packets * FRAMES_PER_PACKET - this.pending.byteLength / PCM_FRAME_BYTES);
      this.lastArrivalUs = now;
      this.paddedUntilUs = now;
      void this.flush();
      this.warmup = true;
    }
    const delay = this.nextPadUs === undefined ? Math.max(10, 50 - idleMs)
      : Math.max(4, Math.ceil(this.nextPadUs / 1000 - performance.now()));
    this.idleTimer = setTimeout(this.keepAlive, delay);
  };

  push(pcm: Uint8Array) {
    if (this.closed || this.interrupted || pcm.byteLength < PCM_FRAME_BYTES) return;
    this.lastArrivalUs = performance.now() * 1_000;
    this.lastInputUs = this.lastArrivalUs;
    if (this.paddedUntilUs !== undefined) {
      this.nextPadUs = undefined;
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
      this.notifyReady();
    }
  }

  stopWriting() {
    if (this.closed || this.interrupted) return false;
    this.interrupted = true;
    this.waiting = undefined;
    clearTimeout(this.idleTimer);
    this.pending.clear();
    return true;
  }

  private readonly fail = () => {
    if (this.stopWriting()) this.onFailure();
  };

  close() {
    if (this.closed) return;
    this.closed = true;
    this.waiting = undefined;
    clearTimeout(this.idleTimer);
    this.pending.clear();
    void this.writer.abort().catch(() => {});
  }
}

/** Keep the track and the producer on the UI thread. Only the writable
 * end of an established screen publication may leave it. */
export class ScreenPcmWriter {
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

  private readonly local: ScreenPcmSink;
  private worker?: Worker;
  private transferred = false;
  private remoteEstablished = false;
  private remoteStats?: ScreenPcmStats;
  private relay?: PcmChunkQueue;
  private relaying = false;
  private closed = false;
  private interrupted = false;
  private cancel?: () => void;

  private constructor(
    readonly track: GeneratedAudioTrack,
    volume: number,
    private readonly onFailure: () => void,
  ) {
    this.local = new ScreenPcmSink(track.writable, volume, this.fail);
    track.addEventListener('ended', this.fail, { once: true });
  }

  get diagnostics() {
    const stats = this.remoteStats ?? this.local.diagnostics;
    if (!this.relay) return stats;
    return { ...stats, droppedFrames: stats.droppedFrames + this.relay.droppedFrames,
      bufferedMs: stats.bufferedMs + this.relay.byteLength / PCM_FRAME_BYTES * 1000 / PCM_SAMPLE_RATE };
  }
  get established() { return this.local.established || this.remoteEstablished; }
  get failed() { return this.interrupted || this.local.failed; }
  prime(mode?: 'publish' | 'replace') { this.local.prime(mode); }
  push(pcm: Uint8Array) {
    if (this.closed || this.interrupted) return;
    if (!this.transferred) return this.local.push(pcm);
    // A port can close while the generator is still healthy. Keep its
    // timestamps and its Opus stream. Forward the first and subsequent
    // callback packets with one credit, just like the direct route.
    (this.relay ??= new PcmChunkQueue(MAX_PENDING_BYTES)).push(pcm);
    this.forward();
  }

  private forward() {
    if (this.relaying || !this.worker) return;
    const pcm = this.relay?.drain();
    if (!pcm) return;
    this.relaying = true;
    try { this.worker.postMessage({ pcm }, [pcm.buffer]); }
    catch { this.fail(); }
  }

  setVolume(volume: number) {
    if (this.transferred) this.worker?.postMessage({ gain: volume });
    else this.local.setVolume(volume);
  }

  attach(
    worker: Worker,
    open: () => { ticket: string; close(): void },
    current: () => boolean,
  ) {
    if (this.closed || this.failed || this.worker) { worker.terminate(); return; }
    this.worker = worker;
    let port: MessagePort | undefined, lease: ReturnType<typeof open> | undefined;
    let watchdog: ReturnType<typeof setTimeout>;
    const release = this.cancel = () => {
      clearTimeout(watchdog);
      this.local.onHandoffReady();
      lease?.close();
      port?.close();
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      this.worker = undefined;
      this.cancel = undefined;
    };
    const failed = () => {
      if (this.worker !== worker) return;
      if (!current()) return this.close();
      release();
      if (this.transferred) this.fail();
    };
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(failed, 1500);
    };
    let ready = false;
    const connect = () => {
      if (this.worker !== worker || !current()) return failed();
      arm();
      try {
        const { port1, port2 } = new MessageChannel();
        port = port1;
        lease = open();
        port1.onmessageerror = failed;
        port1.onmessage = event => {
          if (this.worker !== worker || this.transferred) return;
          if (event.data !== 'ready' || !current()) return failed();
          const moved = this.local.handoff((stream, state) => {
            worker.postMessage({ stream, state, port: port1 }, [stream, port1]);
          });
          if (!moved) return failed();
          this.transferred = true;
          port = undefined;
          lease?.close();
          lease = undefined;
        };
        const target = window.origin === 'null' || window.location.protocol === 'file:' ? '*' : window.origin;
        window.postMessage({ screenInput: lease.ticket }, target, [port2]);
      } catch { failed(); }
    };
    arm();
    worker.onerror = worker.onmessageerror = failed;
    worker.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      if (!current()) return failed();
      if (data === 'ready' && !ready) {
        ready = true;
        clearTimeout(watchdog);
        this.local.onHandoffReady(connect);
      } else if (this.transferred && data === 'received' && this.relaying) {
        this.relaying = false;
        this.forward();
      } else if (this.transferred && data?.stats) {
        this.remoteEstablished = data.established;
        this.remoteStats = data.stats;
        arm();
      } else failed();
    };
  }

  private readonly fail = () => {
    if (this.closed || this.interrupted) return;
    this.interrupted = true;
    this.cancel?.();
    // The track can end while its writer still accepts silence. Stop
    // queuing now, but abort the stream only after replaceTrack settles.
    this.relay?.clear();
    this.local.stopWriting();
    this.onFailure();
  };

  close() {
    if (this.closed) return;
    this.closed = true;
    this.cancel?.();
    this.relay?.clear();
    this.local.close();
    this.track.removeEventListener('ended', this.fail);
    this.track.stop();
  }
}
