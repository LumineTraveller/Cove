import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { IpcMain, IpcMainEvent, MessagePortMain, WebContents } from 'electron';

const CHANNEL = 'cove:screen-audio:output';
const PACKET_FLOATS = 960; // One 10 ms packet of planar 48 kHz stereo.
const PACKET_BYTES = PACKET_FLOATS * 4 + 16;
type Launch = (helper: string, audioProcess: number) => ChildProcessWithoutNullStreams;
const launch: Launch = (helper, pid) => spawn(helper, ['--play-screen-audio', String(pid)], { windowsHide: true });
function header(op: number, value = 0, time = 0, audio?: Float32Array) {
  const bytes = Buffer.allocUnsafe(16 + (audio?.byteLength ?? 0));
  bytes.writeUInt32LE(op);
  bytes.writeUInt32LE(value, 4);
  bytes.writeDoubleLE(time, 8);
  if (audio) bytes.set(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength), 16);
  return bytes;
}
function volume(gain: unknown) {
  return typeof gain === 'number' && gain >= 0 && gain <= 4 ? Math.round(gain * 1000) : null;
}

// Arrival time minus the exact 10 ms Opus clock. A congestion ramp
// consumes presentation headroom before Windows reports a missed period.
// Ignore one late callback, fast packet reordering and fixed path delay.
class ScreenOutputPressure {
  private readonly ring = new Float64Array(24);
  private count = 0;

  observe(receivedAt: number) {
    const i = this.count++;
    const size = this.ring.length;
    const phase = receivedAt - 10 * i;
    this.ring[i % size] = phase;
    if (i < size - 1) return false;
    let baseline = Infinity;
    for (let n = 9; n < size; ++n) baseline = Math.min(baseline, this.ring[(i - n) % size]);
    if (phase - baseline < 19) return false;
    // A 70–100 ms interruption can release a batch of intact packets.
    // If two 10 ms slots arrived in <=10 ms the queue is already draining.
    // Keep watching the next packet. A plateau or a ramp still retires the
    // optional sink, even when it follows the same interruption.
    if (this.ring[(i - 2) % size] - phase >= 10) return false;
    let recent = 0, early = 0, warm = 0, deep = 0, peak = 0;
    let sustained = true;
    for (let n = 0; n < 9; ++n) {
      const delay = this.ring[(i - n) % size] - baseline;
      if (n < 3) {
        if (delay >= 19) ++recent;
        peak = Math.max(peak, delay);
      } else if (delay >= 6) ++early;
      if (n < 5 && delay < (n < 2 ? 19 : 14)) sustained = false;
      if (n < 8 && delay >= 8) ++warm;
      if (n < 8 && delay >= 12) ++deep;
    }
    // 30, 50 and 80 ms windows cover a steep jump, a persistent backlog
    // and a slower climb respectively. No per-packet timers or allocations.
    return (recent === 3 && peak >= 23 && early >= 4) || sustained || (warm === 8 && deep >= 5);
  }
}

/** One trusted main-frame owner. Only a fixed helper and a fixed output format
 * are allowed. Pipe pressure retires this optional sink, never the RTP stream. */
export function registerScreenAudioOutput(
  ipc: Pick<IpcMain, 'on' | 'off'>,
  trusted: (event: IpcMainEvent) => boolean,
  helper: string,
  audioProcess: () => number | undefined,
  open: Launch = launch,
) {
  type Session = {
    owner: WebContents;
    id: number;
    close(): void;
    write(command: unknown, sample: unknown, at: unknown, reference?: unknown): void;
  };
  let session: Session | undefined;
  function start(owner: WebContents, id: number, port: MessagePortMain) {
    session?.close();
    // The PID comes from this Electron instance, never from a renderer.
    // A missing service means the Windows mixer session cannot be verified.
    const pid = audioProcess();
    if (!pid || !Number.isSafeInteger(pid) || pid < 1 || pid >= 0xffffffff)
      throw new Error('No active audio service');
    const child = open(helper, pid);
    let pending = '';
    let sent = 0;
    let written = 0;
    let previousStandby = -Infinity;
    let latestStandby = -Infinity;
    const pressure = new ScreenOutputPressure();
    let warned = false;
    let awake = false;
    let stable = false;
    let selected = false;
    let lastPacket = Date.now();
    let burstUntil = 0;
    let burstBlocks = 0;
    let lastReport = lastPacket;
    const active: Session = { owner, id, close, write };
    session = active;
    const watchdog = setInterval(() => {
      const stalled = awake ? Date.now() - lastPacket > 350 || Date.now() - lastReport > 750 :
        Date.now() - lastReport > 3_500;
      if (stalled || owner.isDestroyed() ||
          owner.isAudioMuted()) close();
    }, 125);
    const navigating = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) close();
    };
    function close() {
      if (session !== active) return;
      session = undefined;
      clearInterval(watchdog);
      owner.off('destroyed', close);
      owner.off('render-process-gone', close);
      owner.off('did-start-navigation', navigating);
      try { port.postMessage('stop'); } catch { /* Already closed. */ }
      try { port.close(); } catch { /* The other endpoint can close first. */ }
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (!owner.isDestroyed()) {
        try { owner.send(CHANNEL, id, null); } catch { /* navigation */ }
      }
    }
    function write(command: unknown, sample: unknown, at: unknown, reference?: unknown) {
      if (session !== active) return;
      const now = Date.now();
      let bytes: Buffer;
      if (command === 'cover') {
        // A delayed standby block must not stall the primary output.
        if (!selected || !(sample instanceof Float32Array) || sample.length !== PACKET_FLOATS ||
            typeof at !== 'number' || !Number.isFinite(at) || at < now - 10 || at > now + 220 ||
            child.stdin.writableLength > PACKET_BYTES * (now < burstUntil ? burstBlocks + 2 : 2)) return;
        const through = typeof reference === 'number' && Number.isSafeInteger(reference) && reference > 0 &&
          reference < 0xffffffff && reference <= sent * 480 && reference >= (sent - 32) * 480 ? reference : 0;
        bytes = header(5, through, at, sample);
      } else if (command === 'pcm') {
        if (!awake) return;
        if (!(sample instanceof Float32Array) || sample.length !== PACKET_FLOATS ||
            typeof at !== 'number' || !Number.isFinite(at) || now - at > 100 || now - at < -10 ||
            sent >= 0xffffffff) return close();
        // An intact 10 ms Opus stream can catch up in one JS task. The
        // normal four-block pipe guard must not kill the sink halfway
        // through that task. Only repay time that has actually elapsed
        // on a previously flowing, drained pipe. A slow writer never
        // qualifies and all extra credit expires within one callback.
        const elapsed = now - lastPacket;
        if (sent >= 24 && elapsed >= 28 && elapsed <= 125 && child.stdin.writableLength <= PACKET_BYTES) {
          burstUntil = now + 10;
          burstBlocks = Math.min(10, Math.floor(elapsed / 10) - 1);
        }
        bytes = header(1, sent++, at, sample);
        lastPacket = now;
        if (!warned && pressure.observe(at) && selected) {
          warned = true;
          owner.send(CHANNEL, id, 'congestion');
        }
      } else if (command === 'enable' || command === 'gain') {
        const level = volume(sample);
        if (level === null) return close();
        if (command === 'enable') {
          if (!stable || selected || typeof at !== 'number' || !Number.isFinite(at) ||
              at - now < 40 || at - now > 300 || owner.isAudioMuted()) return close();
          const { packet, playedAt } = (reference ?? {}) as { packet?: unknown; playedAt?: unknown };
          if (typeof packet !== 'number' || !Number.isSafeInteger(packet) || packet < 0 ||
              packet >= sent || sent - packet > 48 || typeof playedAt !== 'number' ||
              !Number.isFinite(playedAt) || playedAt < now - 420 || playedAt > now + 260) return close();
          // One complete command. The endpoint aligns its read cursor to
          // this exact worklet packet before the fade begins.
          selected = true;
          const origin = Buffer.alloc(8);
          origin.writeDoubleLE(playedAt - packet * 10);
          bytes = Buffer.concat([header(2, level, at), origin]);
        } else bytes = header(3, level);
      } else if (command === 'retire' && selected && typeof at === 'number' &&
          Number.isFinite(at) && at > now && at < now + 300) {
        bytes = header(4, 0, at);
      } else return close();
      // A Windows wake can deliver two primary and two standby packets
      // together. Count only standby records still in this pipe, not data
      // already drained while write callbacks wait on the main loop.
      const pending = child.stdin.writableLength;
      const drained = written - pending;
      const reserved = (Number(latestStandby >= drained) + Number(previousStandby >= drained)) * PACKET_BYTES;
      const limit = 4 + (now < burstUntil ? burstBlocks : 0);
      if (!child.stdin.writable || pending - reserved >= limit * PACKET_BYTES) return close();
      if (command === 'cover') {
        previousStandby = latestStandby;
        latestStandby = written;
      }
      written += bytes.length;
      child.stdin.write(bytes);
    }
    port.on('close', close);
    port.on('message', ({ data }) => {
      if (session !== active) return;
      try {
        if (data?.cover) write('cover', data.cover, data.at, data.through);
        else write('pcm', data?.stereo, data?.receivedAt);
      } catch { close(); }
    });
    port.start();
    child.once('exit', close);
    child.on('error', close);
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    child.stderr.on('error', close);
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      if (session !== active) return;
      pending += data;
      if (pending.length > 512) return close();
      let newline = 0;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        const fields = /^([01]) (\d+\.\d+) (\d+)$/.exec(line);
        if (!fields) return close();
        if (!awake) {
          lastPacket = Date.now();
          awake = true;
          try { port.postMessage('ready'); } catch { return close(); }
        }
        lastReport = Date.now();
        stable = fields[1] === '1';
        try { owner.send(CHANNEL, id, { ready: stable, age: Number(fields[2]), gaps: Number(fields[3]) }); }
        catch { return close(); }
      }
    });
    owner.once('destroyed', close);
    owner.once('render-process-gone', close);
    owner.on('did-start-navigation', navigating);
  }
  const receive = (event: IpcMainEvent, id: unknown, command: unknown, value?: unknown, at?: unknown,
                   reference?: unknown) => {
    try {
      if (!trusted(event) || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
      if (command === undefined && event.ports?.length === 1) {
        const [port] = event.ports;
        if ((session?.owner === event.sender && id <= session.id) ||
            event.sender.isDestroyed() || event.sender.isAudioMuted()) return port.close();
        try { start(event.sender, id, port); }
        catch { port.close(); event.sender.send(CHANNEL, id, null); }
      } else if (session?.id === id && session.owner === event.sender && command !== 'pcm' && command !== 'cover') {
        if (command === 'close') session.close();
        else session.write(command, value, at, reference);
      }
    } catch { if (session?.owner === event.sender && session.id === id) session.close(); }
  };
  ipc.on(CHANNEL, receive);
  return () => { ipc.off(CHANNEL, receive); session?.close(); };
}
