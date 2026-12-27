import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  RemoteInputRoute, type RemoteInputOffer, type RemoteInputSwitch, type RemoteControlInput,
} from '@cove/client-core';
import type { RemoteControlSession } from './remoteControl';

type Client = {
  session: RemoteControlSession;
  route: RemoteInputRoute;
  current: () => boolean;
  ticket?: string;
  admitted?: boolean;
  expires?: ReturnType<typeof setTimeout>;
};
type Listener = {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<boolean>;
  fingerprint?: string;
  close(): void;
};

export function remoteQuicBinary(server = resolve(__dirname, '../../..')) {
  const root = server.endsWith('.asar') ? server + '.unpacked' : server;
  return join(root, 'dist', 'remote-webtransport', process.platform + '-' + process.arch,
    'cove-remote-webtransport' + (process.platform === 'win32' ? '.exe' : ''));
}

/** All grants and input routing remain in the Cove process. The child only
 * terminates HTTP/3 and multiplexes bounded records over its private stdio. */
export class RemoteQuicHub {
  private readonly clients = new Map<string, Client>();
  private readonly tickets = new Map<string, Client>();
  private readonly links = new Map<string, Client>();
  private listener?: Listener;
  private idle?: ReturnType<typeof setTimeout>;
  readonly enabled: boolean;

  constructor(private readonly host: string,
    private readonly port = Number(process.env.COVE_REMOTE_QUIC_PORT ?? 40300),
    private readonly binary = remoteQuicBinary()) {
    try {
      accessSync(binary, constants.X_OK);
      this.enabled = Number.isInteger(port) && port >= 1024 && port <= 65535 && statSync(binary).isFile();
    } catch { this.enabled = false; }
  }

  async offer(session: RemoteControlSession, socketId: string, hooks: {
    current(): boolean;
    beforeSwitch?(): void;
    signal(message: RemoteInputSwitch): void;
    deliver(input: RemoteControlInput): void;
    unsafe(): void;
  }, probes = false): Promise<RemoteInputOffer | undefined> {
    if (!this.enabled || !hooks.current() || this.clients.has(socketId) ||
      (session.controllerSocketId !== socketId && session.sharerSocketId !== socketId)) return;
    clearTimeout(this.idle);
    this.idle = undefined;
    const route = new RemoteInputRoute({ ...hooks, sending: socketId === session.sharerSocketId });
    if (probes) route.enableProbes();
    const client: Client = { session, route, current: hooks.current };
    this.clients.set(socketId, client);
    const listener = this.listener ??= this.launch();
    if (!(await listener.ready) || !listener.fingerprint || this.listener !== listener ||
        this.clients.get(socketId) !== client || !client.current() || route.closed) return;
    const ticket = randomBytes(32).toString('hex');
    client.ticket = ticket;
    this.tickets.set(ticket, client);
    client.expires = setTimeout(() => this.expire(client), 6000);
    client.expires.unref();
    return { port: this.port, ticket, fingerprint: listener.fingerprint, ...(probes && { probes: 1 as const }) };
  }

  private expire(client: Client) {
    clearTimeout(client.expires);
    if (client.ticket) this.tickets.delete(client.ticket);
    client.ticket = undefined;
  }

  switch(socketId: string, sessionId: string, message: RemoteInputSwitch) {
    const client = this.clients.get(socketId);
    if (client?.admitted && client.session.sessionId === sessionId && client.current()) client.route.signal(message);
  }

  sending(session: RemoteControlSession) {
    const client = this.clients.get(session.sharerSocketId);
    return client?.session === session && client.route.active;
  }

  send(session: RemoteControlSession, input: RemoteControlInput) {
    const client = this.clients.get(session.sharerSocketId);
    return client?.session === session && client.current() && client.route.send(input);
  }

  end(session: RemoteControlSession) {
    for (const id of [session.sharerSocketId, session.controllerSocketId]) {
      const client = this.clients.get(id);
      if (client?.session !== session) continue;
      this.clients.delete(id);
      this.expire(client);
      client.route.close();
    }
    if (!this.clients.size && this.listener && !this.idle) {
      this.idle = setTimeout(() => {
        this.idle = undefined;
        if (!this.clients.size) this.listener?.close();
      }, 15000);
      this.idle.unref();
    }
  }

  close() {
    for (const client of this.clients.values()) this.end(client.session);
    clearTimeout(this.idle);
    this.idle = undefined;
    this.listener?.close();
  }

  private launch(): Listener {
    const address = (this.host.includes(':') ? '[' + this.host + ']' : this.host) + ':' + this.port;
    const child = spawn(this.binary, [address], { windowsHide: true, stdio: 'pipe',
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } });
    let ready!: (ok: boolean) => void;
    let closed = false;
    const startup = setTimeout(() => stop(), 3000);
    const stop = () => {
      if (closed) return;
      closed = true;
      clearTimeout(startup);
      ready(false);
      if (this.listener === listener) this.listener = undefined;
      for (const client of this.tickets.values()) this.expire(client);
      const previous = Array.from(this.links.values());
      this.links.clear();
      for (const client of previous) client.route.fail();
      child.stdin.end();
      if (child.exitCode === null && !child.killed)
        setTimeout(() => { if (child.exitCode === null && !child.killed) child.kill(); }, 800).unref();
    };
    const listener: Listener = { child, ready: new Promise(resolve => { ready = resolve; }), close: stop };
    child.once('error', stop);
    child.once('exit', stop);
    child.stdin.on('error', stop);
    child.stderr.resume();
    child.stdout.on('error', stop);
    child.stderr.on('error', stop);
    const output = createInterface({ input: child.stdout });
    output.on('error', stop);
    output.on('close', stop);
    const write = (line: string) => {
      if (closed || !child.stdin.writable || child.stdin.writableLength > 64 * 1024) { stop(); return; }
      child.stdin.write(line + '\n');
    };
    output.on('line', line => {
      if (closed) return;
      const parsed = /^([HARDX])(\d+)(?: ([ -~]{1,512}))?$/.exec(line);
      if (!parsed) return;
      const [, op, id, body] = parsed;
      if (op === 'H') {
        if (Number(id) !== this.port || !/^[0-9a-f]{64}$/.test(body)) return stop();
        clearTimeout(startup);
        listener.fingerprint = body;
        ready(true);
      } else if (op === 'A') {
        const client = this.tickets.get(body);
        if (!client || !client.current() || client.route.closed) return write('X' + id);
        this.expire(client);
        client.admitted = true;
        this.links.set(id, client);
        write('+' + id);
        if (closed) return;
        client.route.attach({
          write(payload, datagram) { write((datagram ? 'D' : 'R') + id + ' ' + payload); },
          close: () => {
            if (this.links.get(id) !== client) return;
            this.links.delete(id);
            write('X' + id);
          },
        });
      } else {
        const client = this.links.get(id);
        if (!client) return;
        if (op === 'X') {
          this.links.delete(id);
          client.route.fail();
        } else if (client.current() && body) client.route.receive(body, op === 'D');
      }
    });
    return listener;
  }
}
