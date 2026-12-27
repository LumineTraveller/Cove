import { needsDesktopInput, sanitizeRemoteControlInput, type RemoteControlInput } from '@cove/client-core';
import type { Socket } from 'socket.io-client';

export interface ReceiverScope {
  roomId: string;
  producerId: string;
  projectionId: string;
}

export type PhoneControlState =
  | { phase: 'off'; error?: string }
  | { phase: 'starting' | 'ready' }
  | { phase: 'pending' | 'active'; name: string };

export type ReceiverEvent =
  | { producerId: string; type: 'ended'; reason?: string }
  | { producerId: string; type: 'pulse'; sessionId: string; tick: number };

export interface PhoneInput {
  available(): Promise<boolean>;
  prepare(projectionId: string, producerId: string): Promise<boolean>;
  confirm(producerId: string, requestId: string, name: string): Promise<boolean>;
  dismiss(producerId: string, requestId: string): void;
  begin(producerId: string, requestId: string, sessionId: string): Promise<boolean>;
  input(sessionId: string, input: RemoteControlInput): void;
  renew(sessionId: string, tick: number): void;
  end(producerId: string): void;
}

type Invitation = {
  roomId: string;
  producerId: string;
  requestId: string;
  controllerSocketId: string;
  controllerName: string;
};
type Started = Invitation & { role: string; sessionId: string; textInput?: 1 };
type Ack = { ok?: boolean; error?: string };
type Target = {
  textInput?: boolean;
  scope: ReceiverScope;
  socket: Socket;
  native: PhoneInput;
  subscribe: (callback: (event: ReceiverEvent) => void) => () => void;
  update: (state: PhoneControlState) => void;
};

const message = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/** One instance per local full-screen opt-in. A server 'started' event on its
 * own is never sufficient to open the input bridge. */
export class MobileRemoteReceiver {
  private stopped = false;
  private advertised = false;
  private pending?: Invitation;
  private accepted?: Invitation;
  private active?: Started;
  private unsubscribe?: () => void;
  private ready = false;
  private dragging = false;

  constructor(private readonly target: Target) {}

  async start() {
    const { native, socket, scope, subscribe, update } = this.target;
    const { producerId, roomId, projectionId } = scope;
    if (this.stopped) return;
    if (!socket.connected) return this.stop('连接已断开，请重新开启远控');
    update({ phase: 'starting' });
    socket.on('disconnect', this.disconnected);
    this.unsubscribe = subscribe(this.onNative);
    try {
      const prepared = await native.prepare(projectionId, producerId);
      if (this.stopped) return;
      if (!prepared) return this.stop('请打开 Cove 远控无障碍服务，并共享整个屏幕');
      socket.on('remote-control:requested', this.requested);
      socket.on('remote-control:request-cancelled', this.cancelled);
      socket.on('remote-control:started', this.started);
      socket.on('remote-control:input', this.input);
      socket.on('remote-control:stopped', this.ended);
      this.advertised = true;
      socket.timeout(4500).emit('remote-control:mobile-receiver',
        { producerId, roomId, enabled: true }, (err: unknown, ack?: Ack) => {
          if (this.stopped) return;
          if (err || !ack?.ok) {
            this.stop(ack?.error || '服务器未启用手机被控，请更新服务端');
          } else if (!this.pending && !this.active) update({ phase: 'ready' });
        });
    } catch (error) {
      this.stop(message(error, '无法启用手机远控'));
    }
  }

  private readonly requested = async (request?: Invitation) => {
    const { native, socket, scope, update } = this.target;
    if (this.stopped || !this.advertised || this.pending || this.active ||
        !request || request.roomId !== scope.roomId || request.producerId !== scope.producerId ||
        typeof request.requestId !== 'string' || !request.requestId ||
        typeof request.controllerSocketId !== 'string' || !request.controllerSocketId ||
        request.controllerSocketId === socket.id) return;
    this.pending = request;
    const name = typeof request.controllerName === 'string'
      ? request.controllerName.replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 48)
      : '成员';
    update({ phase: 'pending', name });
    let accepted = false;
    try {
      accepted = await native.confirm(scope.producerId, request.requestId, name);
    } catch (error) {
      if (this.pending === request) this.stop(message(error, '无法确认远控请求'));
      return;
    }
    if (this.stopped || !socket.connected || this.pending !== request) return;
    if (accepted) this.accepted = request;
    socket.timeout(5000).emit('remote-control:respond', {
      requestId: request.requestId, accepted,
      ...(accepted && this.target.textInput && { textInput: 1 }),
    }, (err: unknown, ack?: Ack) => {
      if (this.stopped || this.pending !== request || this.active) return;
      if (err || !ack?.ok || accepted) {
        // Socket.IO sends 'started' before acknowledging acceptance.
        this.stop(ack?.error || '控制请求已失效，请重新申请');
      } else this.clearPending();
    });
  };

  private clearPending() {
    if (this.pending) this.target.native.dismiss(this.target.scope.producerId, this.pending.requestId);
    this.pending = this.accepted = undefined;
    if (!this.stopped) this.target.update({ phase: 'ready' });
  }

  private readonly cancelled = (event?: { requestId?: string }) => {
    if (this.pending && !this.active && event?.requestId === this.pending.requestId) this.clearPending();
  };

  private readonly started = async (event?: Started) => {
    const { socket, scope, native, update } = this.target;
    if (this.stopped || event?.role !== 'sharer' || typeof event.sessionId !== 'string' ||
        !event.sessionId || this.active?.sessionId === event.sessionId) return;
    const grant = this.accepted;
    if (!grant || this.active || !socket.connected || event.producerId !== scope.producerId ||
        event.roomId !== scope.roomId || event.requestId !== grant.requestId ||
        event.controllerSocketId !== grant.controllerSocketId) {
      if (socket.connected) socket.emit('remote-control:stop', { sessionId: event.sessionId });
      return;
    }
    this.active = event;
    this.pending = this.accepted = undefined;
    try {
      const ok = await native.begin(scope.producerId, grant.requestId, event.sessionId);
      if (this.stopped || this.active !== event) return;
      if (!ok) return this.stop('手机远控授权已失效，请重新开启');
      this.ready = true;
      update({ phase: 'active', name: grant.controllerName });
    } catch (error) {
      this.stop(message(error, '无法启动手机远控'));
    }
  };

  private readonly input = (event?: { sessionId?: string; input?: unknown }) => {
    if (!this.ready || !this.active || !this.target.socket.connected ||
        event?.sessionId !== this.active.sessionId) return;
    const input = sanitizeRemoteControlInput(event.input);
    if (input?.type === 'text' && (!this.target.textInput || this.active.textInput !== 1)) return;
    if (!input || needsDesktopInput(input) || input.type === 'touch' || (input.type === 'pointer' && !this.dragging)) return;
    if (input.type === 'button' && input.button === 'left') this.dragging = input.down;
    this.target.native.input(this.active.sessionId, input);
  };

  private readonly onNative = (event: ReceiverEvent) => {
    const { scope, native, socket } = this.target;
    if (this.stopped || event.producerId !== scope.producerId) return;
    if (event.type === 'ended') return this.stop(event.reason);
    if (!this.ready || this.active?.sessionId !== event.sessionId || !socket.connected) return;
    const { sessionId, tick } = event;
    // The Android main thread supplies the monotonic tick. A delayed ack must
    // never extend the lease past the period it was issued for.
    socket.timeout(2200).emit('remote-control:mobile-lease', { sessionId },
      (err: unknown, ack?: Ack) => {
        if (this.stopped || this.active?.sessionId !== sessionId || err) return;
        if (!ack?.ok) this.stop('远控连接已结束');
        else native.renew(sessionId, tick);
      });
  };

  private readonly ended = (event?: { sessionId?: string }) => {
    if (this.active && event?.sessionId === this.active.sessionId) this.stop(undefined, false);
  };
  private readonly disconnected = () => this.stop('连接已断开，远控已关闭');

  stop(error?: string, notify = true) {
    if (this.stopped) return;
    this.stopped = true;
    this.ready = false;
    const { scope: { producerId, roomId }, native, socket, update } = this.target;
    native.end(producerId);
    this.unsubscribe?.();
    socket.off('disconnect', this.disconnected);
    socket.off('remote-control:requested', this.requested);
    socket.off('remote-control:request-cancelled', this.cancelled);
    socket.off('remote-control:started', this.started);
    socket.off('remote-control:input', this.input);
    socket.off('remote-control:stopped', this.ended);
    if (socket.connected && this.advertised) {
      if (this.active && notify) socket.emit('remote-control:stop', { sessionId: this.active.sessionId });
      socket.timeout(3000).emit('remote-control:mobile-receiver',
        { producerId, roomId, enabled: false }, () => {});
    }
    this.active = this.accepted = this.pending = undefined;
    update({ phase: 'off', error });
  }
}
