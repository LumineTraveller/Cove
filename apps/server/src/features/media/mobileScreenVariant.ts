import type { types } from 'mediasoup';
import type { Server } from 'socket.io';

export const MOBILE_SCREEN_SOURCE = 'screen-mobile';

export function mobileParent(producer: types.Producer | undefined): string | undefined {
  return producer?.appData.type === MOBILE_SCREEN_SOURCE && typeof producer.appData.parentProducerId === 'string'
    ? producer.appData.parentProducerId : undefined;
}

export function mediaCodec(producer: types.Producer): string {
  return producer.rtpParameters.codecs.find(codec => !codec.mimeType.toLowerCase().endsWith('/rtx'))
    ?.mimeType.toLowerCase().split('/')[1] ?? '';
}

const pending = new WeakMap<types.Producer, Map<string, Promise<types.Producer | undefined>>>();

export async function requestMobileScreenVariant(
  io: Server,
  socketId: string,
  parent: types.Producer,
  producers: Map<string, types.Producer>,
  codec: 'h264' | 'vp8',
) {
  const find = () => [...producers.values()].find(producer =>
    !producer.closed && mobileParent(producer) === parent.id && mediaCodec(producer) === codec);
  const existing = find();
  if (existing) return existing;
  const publisher = io.sockets.sockets.get(socketId);
  if (!publisher || parent.closed) return;
  let requests = pending.get(parent);
  if (!requests) pending.set(parent, requests = new Map());
  const current = requests.get(codec);
  if (current) return current;

  const request = publisher.timeout(2800)
    .emitWithAck('screen:mobile-track', { producerId: parent.id, codec })
    .then(() => parent.closed ? undefined : find(), () => undefined)
    .finally(() => requests.delete(codec));
  requests.set(codec, request);
  return request;
}
