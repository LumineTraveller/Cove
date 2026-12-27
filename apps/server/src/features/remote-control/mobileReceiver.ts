import type { Socket } from 'socket.io';
import { peers } from '../media/ms';
import type { RegisterRemoteControlSocketHandlersDependencies } from './socketHandlers';

const LEASE_MS = 8_000;
interface Receiver {
  roomId: string;
  producerId: string;
  live(): boolean;
  revoke(): void;
  renew(sessionId: string): void;
}

// Never restore an input grant from Socket.IO recovery data, registration
// flags or the new producer of a replacement screen share.
const receivers = new WeakMap<Socket, Receiver>();

export function mobileReceiver(socket: Socket | undefined, roomId: string) {
  const receiver = socket && receivers.get(socket);
  return receiver?.roomId === roomId && receiver.live() ? receiver : undefined;
}

type Reply = (result: { ok: boolean; error?: string }) => void;

export function registerMobileReceiver(deps: RegisterRemoteControlSocketHandlersDependencies) {
  const { socket, userPlatforms, broadcastRoomMembers } = deps;
  if (!userPlatforms || !broadcastRoomMembers) return;
  socket.on('disconnect', () => receivers.get(socket)?.revoke());

  socket.on('remote-control:mobile-receiver', (
    payload: { roomId?: string; producerId?: string; enabled?: boolean } | null, ack?: Reply,
  ) => {
    if (typeof ack !== 'function') return;
    const { roomId, producerId, enabled } = payload ?? {};
    if (typeof roomId !== 'string' || !roomId || typeof producerId !== 'string' ||
        !producerId || typeof enabled !== 'boolean') return ack({ ok: false });
    const previous = receivers.get(socket);
    if (!enabled) {
      if (previous?.roomId === roomId && previous.producerId === producerId) previous.revoke();
      return ack({ ok: true });
    }
    const peer = peers.get(socket.id);
    const producer = peer?.producers.get(producerId);
    if (!socket.connected || userPlatforms.get(socket.id) !== 'mobile' ||
        !deps.roomMembers.get(roomId)?.has(socket.id) || !peer || peer.roomId !== roomId ||
        !producer || producer.closed || producer.kind !== 'video' || producer.appData.type !== 'screen' ||
        !deps.isRemoteControlAllowed(roomId, socket.id)) {
      return ack({ ok: false, error: '请在共享整个手机屏幕时开启远控' });
    }
    if (previous?.producerId === producerId && previous.live()) return ack({ ok: true });
    previous?.revoke();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const live = () => socket.connected && userPlatforms.get(socket.id) === 'mobile' &&
      deps.roomMembers.get(roomId)?.has(socket.id) === true && !producer.closed &&
      peers.get(socket.id) === peer && peer.roomId === roomId && peer.producers.get(producerId) === producer;
    const revoke = () => {
      if (receivers.get(socket) !== receiver) return;
      receivers.delete(socket);
      clearTimeout(timer);
      producer.observer.off('close', revoke);
      const { requests, sessions } = deps.remoteControls.clearSocket(socket.id, 'sharer');
      for (const pending of requests) deps.emitRemoteRequestCancelled(pending, '手机已关闭远控');
      for (const active of sessions) deps.emitRemoteControlStopped(active, '手机已关闭远控');
      broadcastRoomMembers(roomId);
    };
    const receiver: Receiver = {
      roomId, producerId, live, revoke,
      renew(sessionId) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (deps.remoteControls.getSession(sessionId)?.sharerSocketId === socket.id) revoke();
        }, LEASE_MS);
        timer.unref?.();
      },
    };
    receivers.set(socket, receiver);
    producer.observer.once('close', revoke);
    broadcastRoomMembers(roomId);
    ack({ ok: true });
  });

  socket.on('remote-control:mobile-lease', (payload: { sessionId?: string } | null, ack?: Reply) => {
    if (typeof ack !== 'function') return;
    const session = payload?.sessionId && deps.remoteControls.getSession(payload.sessionId);
    if (!session || session.sharerSocketId !== socket.id ||
        !deps.roomMembers.get(session.roomId)?.has(session.controllerSocketId) ||
        !deps.io.sockets.sockets.get(session.controllerSocketId)?.connected ||
        !deps.isRemoteControlAllowed(session.roomId, socket.id)) return ack({ ok: false });
    const receiver = mobileReceiver(socket, session.roomId);
    if (!receiver) return ack({ ok: false });
    receiver.renew(session.sessionId);
    ack({ ok: true });
  });
}
