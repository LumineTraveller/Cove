import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { IpcMain, IpcMainEvent, MessagePortMain, WebContents } from 'electron';

const channel = 'cove:voice:output';
const slots = 16;
type Start = (path: string, pid: number) => ChildProcessWithoutNullStreams;
type Member = { id: number; slot: number; port: MessagePortMain; enabled: boolean; confirmed: boolean; missed: boolean; offset: number };

function header(op: number, slot: number, value = 0, payload?: Buffer) {
  const bytes = Buffer.allocUnsafe(16 + (payload?.length ?? 0));
  bytes.writeUInt32LE(op);
  bytes.writeUInt32LE(slot, 4);
  bytes.writeDoubleLE(value, 8);
  payload?.copy(bytes, 16);
  return bytes;
}

/** One render-only mixer per window. Never accept an executable, process ID,
 * device ID or variable-length PCM from the web contents. */
export function registerVoiceOutput(
  ipc: Pick<IpcMain, 'on' | 'off'>,
  trusted: (event: IpcMainEvent) => boolean,
  helper: string,
  getAudioPid: () => number | undefined,
  start: Start = (file, pid) => spawn(file, [String(pid)], { windowsHide: true }),
) {
  let current: ReturnType<typeof create> | undefined;
  function create(owner: WebContents, label: string) {
    const pid = getAudioPid();
    if (!pid || !Number.isSafeInteger(pid) || pid < 1 || pid >= 0xffffffff)
      throw Error('Audio session unavailable');
    const child = start(helper, pid);
    const members = new Map<number, Member>();
    let pending = '';
    let lastReport = Date.now();
    let ready = false;
    let closed = false;
    const session = { owner, label, members, write, attach, drop, close };
    const watchdog = setInterval(() => {
      if (owner.isDestroyed() || owner.isAudioMuted() || Date.now() - lastReport > (ready ? 800 : 3000)) close();
    }, 125);

    function notify(id: number, lead: number | null) {
      if (!owner.isDestroyed()) {
        try { owner.send(channel, id, lead); } catch { /* Owner is leaving. */ }
      }
    }
    function write(bytes: Buffer) {
      if (closed) return;
      // Never grow a queue of old speech behind a stalled helper.
      if (child.stdin.destroyed || child.stdin.writableLength >= 1940 * slots * 2) return close();
      child.stdin.write(bytes);
    }
    function attach(id: number, port: MessagePortMain) {
      const taken = new Set(Array.from(members.values(), entry => entry.slot));
      let slot = 0;
      while (taken.has(slot)) slot++;
      if (slot >= slots || members.has(id) || closed) {
        port.close();
        notify(id, null);
        return;
      }
      const entry: Member = { id, slot, port, enabled: false, confirmed: false, missed: false, offset: Infinity };
      members.set(id, entry);
      port.on('close', () => drop(entry));
      port.on('message', ({ data }) => {
        if (closed || members.get(id) !== entry) return;
        if (owner.isDestroyed() || owner.isAudioMuted()) return close();
        const frame = data?.pcm;
        const at = data?.at;
        if (!(frame instanceof Float32Array) || (frame.length !== 480 && frame.length !== 960) ||
            typeof at !== 'number' || !Number.isFinite(at)) return drop(entry);
        const transit = performance.timeOrigin + performance.now() - at;
        if (Math.abs(transit) > 500) return drop(entry);
        entry.offset = Math.min(entry.offset, transit);
        const age = transit - entry.offset;
        if (age > 25) return;
        // A 20 ms Opus frame is one arrival. Do not split it into a pair
        // of apparently back-to-back 10 ms packets for the jitter estimator.
        write(header(frame.length === 480 ? 4 : 5, slot, age,
          Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)));
      });
      port.start();
    }
    function drop(entry: Member) {
      if (members.get(entry.id) !== entry) return;
      members.delete(entry.id);
      write(header(3, entry.slot));
      entry.port.close();
      notify(entry.id, null);
      if (!members.size) close();
    }
    function close() {
      if (closed) return;
      closed = true;
      if (current === session) current = undefined;
      clearInterval(watchdog);
      owner.off('destroyed', close);
      owner.off('render-process-gone', close);
      owner.off('did-start-navigation', onNavigation);
      for (const entry of members.values()) drop(entry);
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    function onNavigation(details: { isMainFrame: boolean; isSameDocument: boolean }) {
      if (details.isMainFrame && !details.isSameDocument) close();
    }
    child.once('exit', close);
    child.on('error', close);
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    child.stderr.on('error', close);
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      pending += data;
      if (pending.length > 512) return close();
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        const match = /^(\d{1,3}\.\d{3}) (\d{1,5})$/.exec(line);
        if (!match || Number(match[1]) > 400 || Number(match[2]) > 65535) return close();
        ready = true;
        lastReport = Date.now();
        // Do not silence the browser just because a sound device opened.
        // The helper must have received fresh PCM for this exact member.
        for (const member of members.values()) {
          if (Number.isFinite(member.offset) && (Number(match[2]) & (1 << member.slot))) {
            member.confirmed = true;
            member.missed = false;
            notify(member.id, Number(match[1]));
          } else if (member.enabled) {
            // A single 100 ms packet drought can overlap the 200 ms
            // heartbeat. Do not restart an otherwise live output for it.
            if (member.missed) drop(member);
            else member.missed = true;
          } else member.confirmed = false;
        }
      }
    });
    owner.once('destroyed', close);
    owner.once('render-process-gone', close);
    owner.on('did-start-navigation', onNavigation);
    write(header(0, label.length, 0, Buffer.from(label, 'utf16le')));
    return session;
  }

  function receive(event: IpcMainEvent, key: unknown, action?: unknown, value?: unknown) {
    const port = event.ports?.[0];
    if (!trusted(event)) return port?.close();
    const request = key as { id?: number; label?: string } | null;
    const id = typeof key === 'number' ? key : request?.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return port?.close();
    if (port) {
      const label = request?.label;
      try {
        if (typeof label !== 'string' || label.length > 256 || label.includes('\0') ||
            event.sender.isDestroyed() || event.sender.isAudioMuted() || event.ports.length !== 1)
          throw Error('Invalid output');
        if (current && (current.owner !== event.sender || current.label !== label)) current.close();
        current ??= create(event.sender, label);
        current.attach(id, port);
      } catch {
        port.close();
        if (!event.sender.isDestroyed()) event.sender.send(channel, id, null);
      }
      return;
    }
    const session = current;
    if (!session || session.owner !== event.sender) return;
    const member = session.members.get(id);
    if (!member) return;
    if (action === 'gain' && typeof value === 'number' && value >= 0 && value <= 4)
      session.write(header(2, member.slot, value));
    else if (action === 'enable' && typeof value === 'number' && member.confirmed && !member.enabled &&
             Math.abs(value - Date.now()) < 1000) {
      member.enabled = true;
      session.write(header(1, member.slot, value));
    } else session.drop(member);
  }
  ipc.on(channel, receive);
  return () => { ipc.off(channel, receive); current?.close(); };
}
