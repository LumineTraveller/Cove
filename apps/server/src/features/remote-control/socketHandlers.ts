import { Server, type Socket } from 'socket.io';
import type { RemoteDesktopState, RemoteInputOffer, RemoteInputSwitch } from '@cove/client-core';
import type { RemoteQuicHub } from './remoteQuicHub';
import { isSecureSocket } from '../security/serverSecurity';

import {
  RemoteControlRegistry,
  sanitizeRemoteControlInput,
  type RemoteControlInput,
  type RemoteControlRequest,
  type RemoteControlSession,
} from './remoteControl';
import { cancelRemoteRequestExpiration, scheduleRemoteRequestExpiration } from './requestExpiration';
import { setScreenRemoteControlActive } from '../media/screenPublication';
import { mobileReceiver, registerMobileReceiver } from './mobileReceiver';

export interface RegisterRemoteControlSocketHandlersDependencies {
  readonly socket: Socket<
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    any
  >;
  readonly roomMembers: Map<string, Set<string>>;
  readonly remoteControlCapabilities: Set<string>;
  readonly userPlatforms?: ReadonlyMap<string, string>;
  readonly broadcastRoomMembers?: (roomId: string) => void;
  readonly isSharingScreen: (socketId: string, roomId: string) => boolean;
  readonly isRemoteControlAllowed: (roomId: string, sharerSocketId: string) => boolean;
  readonly remoteControls: RemoteControlRegistry;
  readonly remoteQuic?: RemoteQuicHub;
  readonly io: Server<
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    import('socket.io/dist/typed-events').DefaultEventsMap,
    any
  >;
  readonly userNames: Map<string, string>;
  readonly publicUserId: (socketId: string) => string;
  readonly emitRemoteRequestCancelled: (request: RemoteControlRequest, reason: string) => void;
  readonly emitRemoteControlStopped: (session: RemoteControlSession, reason: string) => void;
}

// The controller's socket owns pending motion. The sharer opens the outbound
// transport through a different socket, but both reference the same grant.
const flushBeforeSwitch = new WeakMap<RemoteControlSession, (force: boolean) => void>();
const discardBeforePause = new WeakMap<RemoteControlSession, () => void>();

export function registerRemoteControlSocketHandlers(
  deps: RegisterRemoteControlSocketHandlersDependencies,
) {
  const canControl = (socketId: string) =>
    deps.remoteControlCapabilities.has(socketId) ||
    deps.io.sockets.sockets.get(socketId)?.data.remoteControlControllerSupported === true;
  const phone = (socketId: string, roomId: string) =>
    deps.userPlatforms?.get(socketId) === 'mobile'
      ? mobileReceiver(deps.io.sockets.sockets.get(socketId), roomId)
      : undefined;
  const canReceive = (socketId: string, roomId: string) =>
    deps.remoteControlCapabilities.has(socketId) || !!phone(socketId, roomId);
  type PointerInput = Extract<RemoteControlInput, { type: 'pointer' | 'touch' }>;
  let pendingMove: {
    session: RemoteControlSession;
    input: PointerInput;
    connection: Socket['conn'];
    transport: Socket['conn']['transport'];
  } | null = null;

  const congested = (connection: Socket['conn']) => connection.transport.writable === false;
  const hasLiveParticipants = (session: RemoteControlSession) => {
    const members = deps.roomMembers.get(session.roomId);
    return canControl(session.controllerSocketId) && canReceive(session.sharerSocketId, session.roomId) &&
      members?.has(session.controllerSocketId) && members.has(session.sharerSocketId) &&
      deps.isSharingScreen(session.sharerSocketId, session.roomId);
  };
  const emitInput = (session: RemoteControlSession, input: RemoteControlInput) => {
    if (deps.remoteQuic?.send(session, input)) return;
    deps.io.to(session.sharerSocketId).emit('remote-control:input', { sessionId: session.sessionId, input });
  };
  const clearMove = () => {
    if (pendingMove) {
      flushBeforeSwitch.delete(pendingMove.session);
      discardBeforePause.delete(pendingMove.session);
    }
    pendingMove?.transport.off('ready', onRelayReady);
    pendingMove?.connection.off('drain', onRelayReady).off('upgrade', onRelayReady).off('close', clearMove);
    pendingMove = null;
  };
  const flushMove = (force = false) => {
    const move = pendingMove;
    if (!move) return;
    const { session } = move;
    if (deps.remoteControls.getSession(session.sessionId) !== session ||
      !hasLiveParticipants(session) || !deps.isRemoteControlAllowed(session.roomId, session.sharerSocketId)) {
      clearMove();
      return;
    }
    if (!force && congested(move.connection)) return;
    clearMove();
    emitInput(session, move.input);
  };
  function onRelayReady() {
    // Engine.IO socket drain fires when a write is handed to the transport.
    // Its next ready event can be the only notification after motion stops.
    queueMicrotask(() => {
      if (pendingMove && pendingMove.transport !== pendingMove.connection.transport) {
        pendingMove.transport.off('ready', onRelayReady);
        pendingMove.transport = pendingMove.connection.transport;
        pendingMove.transport.on('ready', onRelayReady);
      }
      flushMove();
    });
  }
  deps.socket.on('disconnect', clearMove);
  registerMobileReceiver(deps);
  // ── Remote control ────────────────────────────────────────────────────────

  deps.socket.on(
    'remote-control:request',
    (
      data: {
        roomId?: string; sharerSocketId?: string; desktopInput?: 1; desktopSync?: 1;
      } | null,
      cb?: (result: {
        ok: boolean;
        requestId?: string;
        expiresAt?: number;
        error?: string;
      }) => void,
    ) => {
      const { roomId, sharerSocketId, desktopInput, desktopSync } = data ?? {};
      const members = roomId ? deps.roomMembers.get(roomId) : undefined;
      if (
        !roomId ||
        !sharerSocketId ||
        !members?.has(deps.socket.id) ||
        !members.has(sharerSocketId)
      ) {
        cb?.({ ok: false, error: '双方必须在同一频道中' });
        return;
      }
      if (
        !canControl(deps.socket.id) ||
        !canReceive(sharerSocketId, roomId)
      ) {
        cb?.({ ok: false, error: '当前设备不支持远控，或共享者未开启远控' });
        return;
      }
      if (!deps.isSharingScreen(sharerSocketId, roomId)) {
        cb?.({ ok: false, error: '目标成员当前没有共享屏幕' });
        return;
      }
      if (!deps.isRemoteControlAllowed(roomId, sharerSocketId)) {
        cb?.({ ok: false, error: '共享者已关闭远程控制' });
        return;
      }
      const created = deps.remoteControls.createRequest(roomId, deps.socket.id, sharerSocketId);
      if (!created.ok) {
        cb?.({ ok: false, error: created.error });
        return;
      }
      const request = created.value;
      if (desktopInput === 1 && deps.userPlatforms?.get(deps.socket.id) === 'desktop')
        request.desktopInput = 1;
      if (request.desktopInput && desktopSync === 1) request.desktopSync = 1;
      const receiver = phone(sharerSocketId, roomId);
      const offer = {
        ...(receiver && { producerId: receiver.producerId }),
        requestId: request.requestId,
        roomId,
        controllerSocketId: deps.socket.id,
        controllerName: deps.userNames.get(deps.socket.id) ?? '成员',
        controllerUserId: deps.publicUserId(deps.socket.id),
        expiresAt: request.expiresAt,
      };
      deps.io.to(sharerSocketId).emit('remote-control:requested', offer);
      scheduleRemoteRequestExpiration(deps.remoteControls, request,
        expired => deps.emitRemoteRequestCancelled(expired, '远程控制请求已超时'));
      cb?.({ ok: true, requestId: request.requestId, expiresAt: request.expiresAt });
    },
  );

  deps.socket.on(
    'remote-control:cancel',
    (
      { requestId }: { requestId?: string },
      cb?: (result: { ok: boolean; error?: string }) => void,
    ) => {
      if (!requestId) {
        cb?.({ ok: false, error: '请求不存在' });
        return;
      }
      const cancelled = deps.remoteControls.cancelRequest(requestId, deps.socket.id);
      if (!cancelled.ok) {
        cb?.({ ok: false, error: cancelled.error });
        return;
      }
      cancelRemoteRequestExpiration(deps.remoteControls, requestId);
      deps.emitRemoteRequestCancelled(cancelled.value, '远程控制请求已取消');
      cb?.({ ok: true });
    },
  );

  deps.socket.on(
    'remote-control:respond',
    (
      { requestId, accepted, nativeTouch, textInput, desktopInput, desktopSync, uacControl }: {
        requestId?: string; accepted?: boolean; nativeTouch?: 1; textInput?: 1; desktopInput?: 1; desktopSync?: 1;
        uacControl?: 1;
      },
      cb?: (result: { ok: boolean; error?: string }) => void,
    ) => {
      if (!requestId || typeof accepted !== 'boolean') {
        cb?.({ ok: false, error: '确认信息无效' });
        return;
      }
      const pending = deps.remoteControls.getRequest(requestId);
      if (!pending || pending.sharerSocketId !== deps.socket.id) {
        cb?.({ ok: false, error: '远程控制请求不存在或已过期' });
        return;
      }
      const members = deps.roomMembers.get(pending.roomId);
      if (!deps.isRemoteControlAllowed(pending.roomId, pending.sharerSocketId)) {
        const cancelled = deps.remoteControls.respond(requestId, deps.socket.id, false);
        if (!deps.remoteControls.getRequest(requestId)) cancelRemoteRequestExpiration(deps.remoteControls, requestId);
        if (cancelled.ok) {
          deps.emitRemoteRequestCancelled(cancelled.value.request, '共享者已关闭远程控制');
        }
        cb?.({ ok: false, error: '共享者已关闭远程控制' });
        return;
      }
      if (
        !canControl(pending.controllerSocketId) ||
        !canReceive(pending.sharerSocketId, pending.roomId) ||
        !members?.has(pending.controllerSocketId) ||
        !members.has(pending.sharerSocketId) ||
        !deps.isSharingScreen(pending.sharerSocketId, pending.roomId)
      ) {
        const rejected = deps.remoteControls.respond(requestId, deps.socket.id, false);
        if (!deps.remoteControls.getRequest(requestId)) cancelRemoteRequestExpiration(deps.remoteControls, requestId);
        if (rejected.ok) {
          deps.emitRemoteRequestCancelled(rejected.value.request, '共享状态已变化，请重新申请');
        }
        cb?.({ ok: false, error: '共享状态已变化，请重新申请' });
        return;
      }
      const response = deps.remoteControls.respond(requestId, deps.socket.id, accepted);
      if (!deps.remoteControls.getRequest(requestId)) cancelRemoteRequestExpiration(deps.remoteControls, requestId);
      if (!response.ok) {
        cb?.({ ok: false, error: response.error });
        return;
      }
      const { request, session } = response.value;
      if (!session) {
        deps.io.to(request.controllerSocketId).emit('remote-control:request-result', {
          requestId,
          accepted: false,
          error: '共享者已拒绝远程控制',
        });
        cb?.({ ok: true });
        return;
      }
      setScreenRemoteControlActive(deps.io, session, true);
      const receiver = phone(session.sharerSocketId, session.roomId);
      receiver?.renew(session.sessionId);
      if (desktopInput === 1 && request.desktopInput === 1 && !receiver &&
          deps.userPlatforms?.get(session.controllerSocketId) === 'desktop' &&
          deps.userPlatforms?.get(session.sharerSocketId) === 'desktop' &&
          deps.remoteControlCapabilities.has(session.sharerSocketId)) session.desktopInput = 1;
      if (session.desktopInput && request.desktopSync === 1 && desktopSync === 1) session.desktopSync = 1;
      if (session.desktopInput && uacControl === 1 && !receiver) session.uacControl = 1;
      if (textInput === 1 && receiver &&
          deps.userPlatforms?.get(session.controllerSocketId) === 'desktop') session.textInput = 1;
      if (nativeTouch === 1 && !receiver && deps.remoteControlCapabilities.has(session.sharerSocketId) &&
          deps.userPlatforms?.get(session.sharerSocketId) !== 'mobile' &&
          deps.userPlatforms?.get(session.controllerSocketId) === 'mobile') session.nativeTouch = 1;
      const quic = !receiver && deps.userPlatforms?.get(session.controllerSocketId) !== 'mobile' &&
        deps.remoteQuic?.enabled;
      deps.io.to(session.controllerSocketId).emit('remote-control:started', {
        ...(session.desktopInput && { desktopInput: 1 }),
        ...(session.desktopSync && { desktopSync: 1 }),
        ...(session.uacControl && { uacControl: 1 }),
        ...(session.textInput && { textInput: 1 }),
        ...(session.nativeTouch && { nativeTouch: 1 }),
        ...(quic ? { quic: 1 } : {}),
        sessionId: session.sessionId,
        roomId: session.roomId,
        role: 'controller',
        requestId,
        sharerSocketId: session.sharerSocketId,
        sharerName: deps.userNames.get(session.sharerSocketId) ?? '共享者',
        sharerUserId: deps.publicUserId(session.sharerSocketId),
      });
      deps.io.to(session.sharerSocketId).emit('remote-control:started', {
        ...(session.desktopInput && { desktopInput: 1 }),
        ...(session.desktopSync && { desktopSync: 1 }),
        ...(session.uacControl && { uacControl: 1 }),
        ...(session.textInput && { textInput: 1 }),
        ...(session.nativeTouch && { nativeTouch: 1 }),
        ...(quic ? { quic: 1 } : {}),
        ...(receiver && { producerId: receiver.producerId }),
        sessionId: session.sessionId,
        roomId: session.roomId,
        role: 'sharer',
        requestId,
        controllerSocketId: session.controllerSocketId,
        controllerName: deps.userNames.get(session.controllerSocketId) ?? '成员',
        controllerUserId: deps.publicUserId(session.controllerSocketId),
      });
      cb?.({ ok: true });
    },
  );

  const relayInput = ({ sessionId, input }: { sessionId?: string; input?: unknown }) => {
    if (!sessionId) return;
    const safeInput = sanitizeRemoteControlInput(input);
    if (!safeInput) return;
    const session = deps.remoteControls.authorizeInput(
      sessionId,
      deps.socket.id,
      Date.now(),
      safeInput,
    );
    if (!session) return;
    if (!deps.isRemoteControlAllowed(session.roomId, session.sharerSocketId)) {
      const stopped = deps.remoteControls.stop(session.sessionId, deps.socket.id);
      if (stopped.ok) deps.emitRemoteControlStopped(stopped.value, '共享者已关闭远程控制');
      return;
    }
    if (!hasLiveParticipants(session)) {
      const stopped = deps.remoteControls.stop(session.sessionId, deps.socket.id);
      if (stopped.ok) deps.emitRemoteControlStopped(stopped.value, '共享状态已变化');
      return;
    }
    const connection = deps.io.sockets.sockets.get(session.sharerSocketId)?.conn;
    if (pendingMove && (pendingMove.session !== session || pendingMove.connection !== connection)) clearMove();
    if (safeInput.type === 'pointer' || (safeInput.type === 'touch' && safeInput.phase === 'move')) {
      // A contact set is fixed between touch edges. Only adjacent samples
      // of the same device can replace one another under backpressure.
      if (pendingMove && pendingMove.input.type !== safeInput.type) flushMove(true);
      if (connection && !deps.remoteQuic?.sending(session) && congested(connection)) {
        if (pendingMove) {
          pendingMove.input = safeInput;
        } else {
          pendingMove = { session, input: safeInput, connection, transport: connection.transport };
          flushBeforeSwitch.set(session, flushMove);
          discardBeforePause.set(session, clearMove);
          connection.transport.on('ready', onRelayReady);
          connection.on('drain', onRelayReady).on('upgrade', onRelayReady).once('close', clearMove);
        }
        return;
      }
      clearMove();
    } else {
      if (safeInput.type === 'touch' && safeInput.phase === 'cancel' &&
          pendingMove?.input.type === 'touch') clearMove();
      else flushMove(true);
    }
    emitInput(session, safeInput);
  };
  deps.socket.on('remote-control:input', relayInput);

  // Only the approved sharer can report cursor mode to their controller.
  // Coalesce rapid lock requests, but never delay an unlock.
  let locked: RemoteControlSession | undefined;
  let pendingLock: ReturnType<typeof setTimeout> | undefined;
  let lastLock = -Infinity;
  const clearLock = () => {
    clearTimeout(pendingLock);
    pendingLock = undefined;
  };
  const canReport = (s: RemoteControlSession) => s.desktopInput === 1 &&
    s.sharerSocketId === deps.socket.id && deps.remoteControls.getSession(s.sessionId) === s &&
    hasLiveParticipants(s) && deps.isRemoteControlAllowed(s.roomId, s.sharerSocketId);
  deps.socket.on('remote-control:desktop-state', (data?: RemoteDesktopState) => {
    if (typeof data?.sessionId !== 'string') return;
    const s = deps.remoteControls.getSession(data.sessionId);
    if (!s || !canReport(s) || !deps.remoteControls.reportDesktop(s, data)) return;
    if (data.phase === 'paused') discardBeforePause.get(s)?.();
    deps.io.to(s.controllerSocketId).emit('remote-control:desktop-state', {
      sessionId: s.sessionId, cycle: data.cycle, phase: data.phase,
    });
  });
  deps.socket.on('remote-control:secure-desktop', (data?: { sessionId?: string; active?: boolean; kind?: string }) => {
    if (typeof data?.sessionId !== 'string' || typeof data.active !== 'boolean') return;
    const s = deps.remoteControls.getSession(data.sessionId);
    if (!s || !canReport(s) || s.uacControl !== 1) return;
    deps.io.to(s.controllerSocketId).emit('remote-control:secure-desktop', {
      sessionId: s.sessionId,
      active: data.active,
      ...(data.active && data.kind === 'uac' ? { kind: 'uac' } : {}),
    });
  });
  const reportMode = (s: RemoteControlSession, relative: boolean) => {
    if (relative) lastLock = performance.now();
    locked = relative ? s : undefined;
    deps.io.to(s.controllerSocketId).emit('remote-control:mouse-mode', { sessionId: s.sessionId, relative });
  };
  deps.socket.on('remote-control:mouse-mode', (data?: { sessionId?: string; relative?: boolean }) => {
    if (typeof data?.sessionId !== 'string' || typeof data.relative !== 'boolean') return;
    const s = deps.remoteControls.getSession(data.sessionId);
    if (!s || !canReport(s)) return;
    clearLock();
    if ((locked === s) === data.relative) return;
    const wait = lastLock + 80 - performance.now();
    if (!data.relative || wait <= 0) return reportMode(s, data.relative);
    pendingLock = setTimeout(() => {
      pendingLock = undefined;
      if (canReport(s)) reportMode(s, true);
    }, wait);
    pendingLock.unref();
  });
  deps.socket.on('disconnect', clearLock);

  const hub = deps.remoteQuic;
  if (hub?.enabled) {
    // Tickets never appear in recoverable broadcasts or URLs. Only an approved
    // participant can request its own direction, after local activation.
    deps.socket.on('remote-control:quic-ticket', async (data: { sessionId?: string; probes?: number },
      ack?: (result: RemoteInputOffer | null) => void) => {
      if (typeof ack !== 'function') return;
      const session = data?.sessionId && deps.remoteControls.getSession(data.sessionId);
      const id = deps.socket.id;
      if (!session || !isSecureSocket(deps.socket) ||
          deps.userPlatforms?.get(session.controllerSocketId) === 'mobile' ||
          deps.userPlatforms?.get(session.sharerSocketId) === 'mobile' ||
          (session.sharerSocketId !== id && session.controllerSocketId !== id)) return ack(null);
      const current = () => deps.socket.connected && deps.io.sockets.sockets.get(id) === deps.socket &&
        deps.remoteControls.getSession(session.sessionId) === session && hasLiveParticipants(session) === true &&
        deps.isRemoteControlAllowed(session.roomId, session.sharerSocketId);
      const sessionId = session.sessionId;
      try {
        const offer = await hub.offer(session, id, {
          current,
          beforeSwitch: () => flushBeforeSwitch.get(session)?.(true),
          signal: message => {
            if (!current()) return;
            const target = message.kind === 'repair' ? deps.socket.volatile : deps.socket;
            target.emit('remote-control:quic-state', { sessionId, message });
          },
          deliver: input => { if (current()) relayInput({ sessionId, input }); },
          unsafe: () => {
            const stopped = deps.remoteControls.stop(sessionId, id);
            if (stopped.ok) deps.emitRemoteControlStopped(stopped.value, '输入连接中断，请重新申请远程控制');
          },
        }, data.probes === 1);
        if (current()) ack(offer ?? null);
      } catch { ack(null); }
    });
    deps.socket.on('remote-control:quic-state', (data: { sessionId?: string; message?: RemoteInputSwitch }) => {
      if (data?.sessionId && data.message) hub.switch(deps.socket.id, data.sessionId, data.message);
    });
  }

  deps.socket.on(
    'remote-control:stop',
    (
      { sessionId }: { sessionId?: string },
      cb?: (result: { ok: boolean; error?: string }) => void,
    ) => {
      if (!sessionId) {
        cb?.({ ok: false, error: '会话不存在' });
        return;
      }
      const stopped = deps.remoteControls.stop(sessionId, deps.socket.id);
      if (!stopped.ok) {
        cb?.({ ok: false, error: stopped.error });
        return;
      }
      deps.emitRemoteControlStopped(stopped.value, '远程控制已结束');
      cb?.({ ok: true });
    },
  );
  return {};
}
