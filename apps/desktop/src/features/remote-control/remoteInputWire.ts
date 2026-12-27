import { RemoteInputRoute, type RemoteInputOffer } from '@cove/client-core';

export function remoteInputHost(server: string) {
  try {
    const address = new URL(server);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname);
    if (!address.username && !address.password &&
        (address.protocol === 'https:' || (local && address.protocol === 'http:'))) return address.hostname;
  } catch { /* Invalid URLs cannot negotiate a remote input transport. */ }
}

export function remoteInputEndpoint(server: string, offer: RemoteInputOffer) {
  const host = remoteInputHost(server);
  if (!host || !Number.isInteger(offer.port) || offer.port < 1024 || offer.port > 65535 ||
      typeof offer.ticket !== 'string' || !/^[a-f0-9]{64}$/.test(offer.ticket) ||
      typeof offer.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(offer.fingerprint))
    throw new Error('Invalid remote input endpoint');
  // A ticket response can select a port, never redirect input to another host.
  return 'https://' + host + ':' + offer.port + '/cove-input-v1';
}

/** Tie the browser connection to the same approved session as the Socket.IO
 * control plane. No shared cookies, persistent tokens, or browser trust changes. */
export function openRemoteInputWire(server: string, offer: RemoteInputOffer, route: RemoteInputRoute) {
  const endpoint = remoteInputEndpoint(server, offer);
  const value = Uint8Array.from(offer.fingerprint.match(/../g)!, pair => parseInt(pair, 16));
  const transport = new WebTransport(endpoint, {
    serverCertificateHashes: [{ algorithm: 'sha-256', value }],
    requireUnreliable: true, congestionControl: 'low-latency',
  });
  let finished = false;
  const close = () => {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    try { transport.close(); } catch { /* No connection to release. */ }
  };
  const fail = () => {
    if (!finished) { close(); route.fail(); }
  };
  const deadline = setTimeout(fail, 3700);
  void transport.closed.then(fail, fail);

  async function run() {
    await transport.ready;
    if (finished || route.closed) return close();
    const stream = await transport.createBidirectionalStream();
    const reliable = stream.writable.getWriter();
    const receive = stream.readable.getReader();
    const datagrams = transport.datagrams as WebTransportDatagramDuplexStream & {
      createWritable?: () => WritableStream<Uint8Array>;
    };
    datagrams.outgoingMaxAge = 40;
    datagrams.incomingMaxAge = 80;
    const fast = (datagrams.createWritable?.() ?? datagrams.writable).getWriter();
    const moves = datagrams.readable.getReader();
    const encode = new TextEncoder(), decode = new TextDecoder();
    let writing = false, newest: string | undefined;
    const sendMove = async (line: string) => {
      if (writing) { newest = line; return; }
      writing = true;
      let next: string | undefined = line;
      while (next && !finished) {
        newest = undefined;
        await fast.write(encode.encode(next));
        next = newest;
      }
      writing = false;
    };
    let open = false, partial = '';
    const readMoves = async () => {
      while (!finished) {
        const chunk = await moves.read();
        if (chunk.done) return fail();
        route.receive(decode.decode(chunk.value), true);
      }
    };
    if (finished || route.closed) return close();
    await reliable.write(encode.encode(offer.ticket + '\n'));
    while (!finished) {
      const chunk = await receive.read();
      if (chunk.done) return fail();
      const lines = (partial + decode.decode(chunk.value)).split('\n');
      partial = lines.pop()!;
      if (partial.length > 480) return fail();
      for (const line of lines) {
        if (finished) return;
        if (open) { route.receive(line, false); continue; }
        if (line !== 'ready') return fail();
        open = true;
        clearTimeout(deadline);
        route.attach({
          write(message, datagram) {
            if (finished) throw new Error('Remote input closed');
            if (datagram) void sendMove(message).catch(fail);
            else void reliable.write(encode.encode(message + '\n')).catch(fail);
          },
          close,
        });
        void readMoves().catch(fail);
      }
    }
  }
  void run().catch(fail);
  return close;
}
