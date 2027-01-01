import type { RemoteControlInput } from './remoteControl';
import type { RemoteControlActivation, RemoteSecureDesktopState } from '../../../electron/remote-control-activation';
import { needsDesktopInput, RemoteInputRoute, type RemoteDesktopState, type RemoteInputOffer, type RemoteInputSwitch } from '@cove/client-core';
import { DesktopInputSender } from './desktopInput';
import { interactionTiming } from '../media/diagnostics/interactionTiming';
import { openRemoteInputWire, remoteInputHost } from './remoteInputWire';

export interface ApprovedController {
  uacControl?: 1;
  requestId: string;
  controllerSocketId: string;
  controllerUserId?: string;
}

export interface RemoteControlSession {
  desktopInput?: 1;
  desktopSync?: 1;
  uacControl?: 1;
  requestId?: string;
  controllerSocketId?: string;
  nativeTouch?: 1;
  textInput?: 1;
  quic?: 1;
  sessionId: string;
  roomId: string;
  role: 'controller' | 'sharer';
  sharerSocketId?: string;
  sharerUserId?: string;
  controllerName?: string;
  controllerUserId?: string;
}

export interface RemoteDesktopWait extends RemoteDesktopState {
  sharerSocketId: string;
  onPresented: () => void;
}

type Listener = (...args: any[]) => void;
interface InputEngine {
  transport?: { writable: boolean };
  writeBuffer?: readonly unknown[];
  on(event: 'drain' | 'upgrade', listener: () => void): unknown;
  off(event: 'drain' | 'upgrade', listener: () => void): unknown;
}
interface SessionSocket {
  connected: boolean;
  readonly volatile?: Pick<SessionSocket, 'emit'>;
  on(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
  emit(event: string, ...args: any[]): unknown;
  io?: { engine?: InputEngine };
}
interface InputBridge {
  setActive(sessionId: string | null, desktopInput?: 1, desktopSync?: 1, uacControl?: 1): Promise<RemoteControlActivation>;
  onDesktopState?(listener: (state: RemoteDesktopState) => void): () => void;
  onSecureDesktopState?(listener: (state: RemoteSecureDesktopState) => void): () => void;
  sendInput(sessionId: string, input: RemoteControlInput): Promise<boolean>;
  onEmergencyStop(listener: (reason?: string) => void): () => void;
  onMouseMode?(listener: (sessionId: string, relative: boolean) => void): () => void;
}

/** Own synchronous authorization state outside React's deferred render/effects. */
export class RemoteControlLifecycle {
  private current: RemoteControlSession | null = null;
  private pending: RemoteControlSession | null = null;
  private expected: {
    role: RemoteControlSession['role']; sharerSocketId?: string; approval?: ApprovedController;
  } | null = null;
  private generation = 0;
  private connectionEpoch = 0;
  private connected: boolean;
  private disposed = false;
  private pendingMove: { sessionId: string; input: Extract<RemoteControlInput, { type: 'pointer' }> } | null = null;
  private waitingEngine: InputEngine | null = null;
  private inputRoute: RemoteInputRoute | null = null;
  private desktopSender?: DesktopInputSender;
  private closeWire?: () => void;
  private readonly removeEmergencyListener: (() => void) | undefined;
  private readonly removeMouseListener: (() => void) | undefined;
  private readonly removeDesktopListener: (() => void) | undefined;
  private readonly removeSecureDesktopListener: (() => void) | undefined;
  private desktopWait: RemoteDesktopWait | null = null;
  private secureDesktopActive = false;
  private desktopCycle = 0;
  private relativeMouse = false;

  constructor(
    private readonly options: {
      roomId: string;
      socket: SessionSocket;
      serverURL?: string;
      bridge?: InputBridge;
      onSession: (session: RemoteControlSession | null) => void;
      onInputTransport?: (transport: 'QUIC' | 'Socket.IO') => void;
      onMouseMode?: (relative: boolean) => void;
      onDesktopWait?: (wait: RemoteDesktopWait | null) => void;
      onSecureDesktop?: (active: boolean) => void;
      onPlaybackPeer?: (sharerSocketId: string | null) => void;
      onNotice: (reason: string) => void;
    },
  ) {
    this.connected = options.socket.connected;
    options.socket.on('remote-control:started', this.onStarted);
    options.socket.on('remote-control:input', this.onInput);
    options.socket.on('remote-control:mouse-mode', this.onRemoteMouseMode);
    options.socket.on('remote-control:desktop-state', this.onRemoteDesktopState);
    options.socket.on('remote-control:secure-desktop', this.onRemoteSecureDesktop);
    this.removeDesktopListener = options.bridge?.onDesktopState?.(state => {
      const grant = this.current ?? this.pending;
      if (this.canUseConnection() && grant?.role === 'sharer' && grant.desktopSync === 1 &&
          grant.sessionId === state.sessionId)
        options.socket.emit('remote-control:desktop-state', state);
    });
    this.removeSecureDesktopListener = options.bridge?.onSecureDesktopState?.(state => {
      const grant = this.current ?? this.pending;
      if (this.canUseConnection() && grant?.role === 'sharer' && grant.uacControl === 1 &&
          grant.sessionId === state.sessionId) {
        this.secureDesktopActive = state.active;
        this.options.onSecureDesktop?.(state.active);
        options.socket.emit('remote-control:secure-desktop', state);
      }
    });
    this.removeMouseListener = options.bridge?.onMouseMode?.((sessionId, relative) => {
      const grant = this.current ?? this.pending;
      if (!this.canUseConnection() || grant?.role !== 'sharer' || grant.sessionId !== sessionId ||
          grant.desktopInput !== 1 || typeof relative !== 'boolean' || relative === this.relativeMouse) return;
      this.relativeMouse = relative;
      if (this.current) options.socket.emit('remote-control:mouse-mode', { sessionId, relative });
    });
    options.socket.on('remote-control:quic-state', this.onRouteSignal);
    options.socket.on('remote-control:stopped', this.onStopped);
    options.socket.on('disconnect', this.onDisconnect);
    options.socket.on('connect', this.onConnect);
    this.removeEmergencyListener = options.bridge?.onEmergencyStop((reason) => {
      if ((this.current ?? this.pending ?? this.expected)?.role === 'sharer')
        this.stop(true, reason ?? '已通过紧急快捷键终止远程控制');
    });
  }

  expectStart(role: RemoteControlSession['role'], peer?: string | ApprovedController): boolean {
    if (!this.canUseConnection() || this.current || this.pending) return false;
    const previous = this.expected?.sharerSocketId;
    const target = role === 'controller' && typeof peer === 'string' ? peer : undefined;
    const approval = role === 'sharer' && peer && typeof peer === 'object' ? peer : undefined;
    if (role === 'sharer' && (!approval || typeof approval.requestId !== 'string' || !approval.requestId ||
        typeof approval.controllerSocketId !== 'string' || !approval.controllerSocketId)) return false;
    this.expected = {
      role, sharerSocketId: target,
      approval: approval && { ...approval },
    };
    // Let the receiver release extra buffering while the sharer decides.
    if (previous !== target) this.options.onPlaybackPeer?.(target ?? null);
    return true;
  }

  cancelExpectedStart() {
    const restorePlayback = this.expected?.sharerSocketId;
    this.expected = null;
    if (restorePlayback) this.options.onPlaybackPeer?.(null);
    return true;
  }

  private canUseConnection() {
    return !this.disposed && this.connected && this.options.socket.connected;
  }

  private readonly onConnect = () => {
    // Socket.IO emits recovered packets before connect. Until this event they
    // cannot restore a remote-control session that disconnect revoked.
    this.connected = true;
  };

  private readonly onDisconnect = () => {
    this.connected = false;
    this.connectionEpoch++;
    this.stop(false, '连接已断开，远程控制已停止');
  };

  private readonly onStarted = async (session: RemoteControlSession) => {
    if (session?.roomId !== this.options.roomId || !this.canUseConnection() || typeof session.sessionId !== 'string') return;
    const expected = this.expected;
    const approval = expected?.approval;
    if (!expected || expected.role !== session.role ||
        (session.role === 'sharer' && (!approval || approval.requestId !== session.requestId ||
          approval.controllerSocketId !== session.controllerSocketId ||
          (approval.controllerUserId && approval.controllerUserId !== session.controllerUserId) ||
          (session.uacControl === 1) !== (approval.uacControl === 1))) ||
        (expected.sharerSocketId && session.sharerSocketId && expected.sharerSocketId !== session.sharerSocketId)) {
      // A start arriving after a local cancellation must not re-enable input.
      if (
        this.current?.sessionId !== session.sessionId &&
        this.pending?.sessionId !== session.sessionId
      )
        this.options.socket.emit('remote-control:stop', { sessionId: session.sessionId });
      return;
    }
    this.expected = null;
    const generation = ++this.generation;
    this.pending = session;
    let failure: string | null = null;
    if (session.role === 'sharer') {
      try {
        const activation = await this.options.bridge?.setActive(
          session.sessionId,
          session.desktopInput,
          session.desktopSync,
          session.uacControl,
        );
        if (!activation?.ok) failure = activation?.reason ?? '本机远程输入组件不可用，控制已终止';
      } catch {
        failure = '本机远程输入组件不可用，控制已终止';
      }
    }
    if (generation !== this.generation || !this.canUseConnection()) return;
    // 直接转发主进程给出的原因：只说“组件不可用”会掩盖
    // 「紧急停止快捷键被其他 Cove 实例占用」这类用户可自行解决的问题。
    if (failure !== null) {
      this.stop(true, failure);
      return;
    }
    this.pending = null;
    this.current = session;
    if (session.role === 'sharer' && session.desktopInput === 1 && this.relativeMouse)
      this.options.socket.emit('remote-control:mouse-mode', { sessionId: session.sessionId, relative: true });
    if (session.role === 'controller' && session.desktopInput === 1) {
      this.desktopSender = new DesktopInputSender(input => {
        if (this.current === session) this.transmit(input);
      });
    }
    if (session.role === 'controller' && !expected.sharerSocketId)
      this.options.onPlaybackPeer?.(session.sharerSocketId ?? null);
    this.options.onInputTransport?.('Socket.IO');
    this.options.onSession(session);
    if (session.quic === 1 && this.current === session) this.openRoute(session);
  };

  private readonly onRemoteDesktopState = (data?: RemoteDesktopState) => {
    const session = this.current;
    if (!this.canUseConnection() || session?.role !== 'controller' || !session.sharerSocketId ||
        session.desktopSync !== 1 || !this.desktopSender || data?.sessionId !== session.sessionId) return;
    const { sessionId, cycle, phase } = data;
    if (phase === 'paused') {
      if (cycle !== this.desktopCycle + 1 || this.desktopWait?.phase === 'paused') return;
      this.desktopCycle = cycle;
      this.pendingMove = null;
      this.clearTransportWait();
      this.desktopSender.resetDesktop();
      interactionTiming.endMotion();
    } else if (phase !== 'restoring' || this.desktopWait?.phase !== 'paused' || cycle !== this.desktopCycle) return;
    const wait: RemoteDesktopWait = {
      sessionId, cycle, phase, sharerSocketId: session.sharerSocketId,
      onPresented: () => {
        if (phase !== 'restoring' || this.desktopWait !== wait || this.current !== session || !this.canUseConnection()) return;
        // Use the same reliable edge order as keyboard input. A separate
        // Socket.IO acknowledgement could overtake an old QUIC button-down.
        this.transmit({ type: 'held', keys: [], buttons: 0, desktopResume: cycle });
        if (this.desktopWait !== wait) return;
        this.desktopWait = null;
        this.options.onDesktopWait?.(null);
      },
    };
    this.desktopWait = wait;
    this.options.onDesktopWait?.(wait);
  };

  private readonly onRemoteSecureDesktop = (data?: RemoteSecureDesktopState) => {
    const session = this.current;
    if (!this.canUseConnection() || session?.role !== 'controller' || session.uacControl !== 1 ||
        data?.sessionId !== session.sessionId || typeof data.active !== 'boolean') return;
    if (this.secureDesktopActive === data.active) return;
    this.secureDesktopActive = data.active;
    this.options.onSecureDesktop?.(data.active);
  };

  private readonly onRemoteMouseMode = (data?: { sessionId: string; relative: boolean }) => {
    if (!this.canUseConnection() || this.current?.role !== 'controller' || this.current.desktopInput !== 1 ||
        this.current.sessionId !== data?.sessionId || typeof data.relative !== 'boolean' ||
        this.relativeMouse === data.relative) return;
    this.relativeMouse = data.relative;
    this.options.onMouseMode?.(data.relative);
  };

  private readonly onRouteSignal = (data: { sessionId: string; message: RemoteInputSwitch }) => {
    if (this.canUseConnection() && this.current && data?.sessionId === this.current.sessionId)
      this.inputRoute?.signal(data.message);
  };

  private openRoute(session: RemoteControlSession) {
    const { serverURL, socket } = this.options;
    if (!serverURL || !globalThis.isSecureContext || typeof WebTransport !== 'function' ||
        !remoteInputHost(serverURL)) return;
    const { sessionId } = session;
    const current = () => this.current === session && this.canUseConnection();
    const route = this.inputRoute = new RemoteInputRoute({
      sending: session.role === 'controller',
      beforeSwitch: () => this.flushPendingMove(true),
      signal: message => {
        if (!current()) return;
        const target = message.kind === 'repair' ? socket.volatile : socket;
        target?.emit('remote-control:quic-state', { sessionId, message });
      },
      deliver: input => { if (current()) this.onInput({ sessionId, input }); },
      unsafe: () => { if (current()) this.stop(true, '输入连接中断，请重新申请远程控制'); },
      onActive: active => {
        if (!current()) return;
        this.options.onInputTransport?.(active ? 'QUIC' : 'Socket.IO');
        console.info('[remote-input]', session.role, active ? 'WebTransport' : 'Socket.IO');
      },
    });
    socket.emit('remote-control:quic-ticket', { sessionId, probes: 1 }, (offer?: RemoteInputOffer | null) => {
      if (!offer || !current() || route.closed || this.inputRoute !== route) return;
      if (offer.probes === 1) route.enableProbes();
      try { this.closeWire = openRemoteInputWire(serverURL, offer, route); }
      catch { route.fail(); }
    });
  }

  private readonly onInput = ({
    sessionId,
    input,
  }: {
    sessionId: string;
    input: RemoteControlInput;
  }) => {
    const session = this.current ?? this.pending;
    if (!this.canUseConnection() || session?.role !== 'sharer' || session.sessionId !== sessionId)
      return;
    if (!input || typeof input !== 'object' || input.type === 'text' ||
        (input.type === 'touch' && session.nativeTouch !== 1) ||
        (needsDesktopInput(input) && session.desktopInput !== 1)) return;
    if (input.type === 'pointer' && session.desktopInput === 1)
      interactionTiming.move('receive', input.relative === 1, this.inputRoute?.active ? 'QUIC' : 'Socket.IO');
    // While the helper starts it accepts input only into its bounded ready queue.
    void this.options.bridge?.sendInput(sessionId, input).then(
      (accepted) => {
        if (!accepted) this.inputFailed(sessionId);
      },
      () => this.inputFailed(sessionId),
    );
  };

  private inputFailed(sessionId: string) {
    if ((this.current ?? this.pending)?.sessionId === sessionId)
      this.stop(true, '远程输入不可用，已停止控制');
  }

  private readonly onStopped = ({ sessionId, reason }: { sessionId: string; reason?: string }) => {
    if ((this.current ?? this.pending)?.sessionId === sessionId)
      this.stop(false, reason ?? '远程控制已结束');
  };

  send(input: RemoteControlInput) {
    if (!this.canUseConnection() || this.current?.role !== 'controller' || this.desktopWait) return;
    if (input.type === 'touch' || input.type === 'held' || (input.type === 'text' && this.current.textInput !== 1)) return;
    if (this.desktopSender) this.desktopSender.send(input);
    else if (!needsDesktopInput(input)) this.transmit(input);
  }

  private transmit(input: RemoteControlInput) {
    if (!this.canUseConnection() || this.current?.role !== 'controller') return;
    const sessionId = this.current.sessionId;
    if (this.inputRoute?.send(input)) {
      if (input.type === 'pointer' && this.desktopSender)
        interactionTiming.move('send', input.relative === 1, 'QUIC');
      return;
    }
    if (!this.canUseConnection() || this.current?.sessionId !== sessionId) return;
    if (input.type === 'pointer') {
      // Socket.IO's reliable write buffer otherwise retains every old position
      // during polling, transport upgrades or backpressure. Keep the newest
      // unsent move here; send its final tail on drain even if motion stops.
      this.pendingMove = { sessionId, input };
      this.flushPendingMove();
      return;
    }
    // Edges are reliable ordering barriers, including a preceding final move.
    this.flushPendingMove(true);
    if (!this.canUseConnection() || this.current?.sessionId !== sessionId) return;
    this.options.socket.emit('remote-control:input', { sessionId, input });
  }

  private readonly onTransportReady = () => {
    // Engine.IO emits upgrade just before finishing its transport transition.
    queueMicrotask(() => this.flushPendingMove());
  };

  private clearTransportWait() {
    this.waitingEngine?.off('drain', this.onTransportReady);
    this.waitingEngine?.off('upgrade', this.onTransportReady);
    this.waitingEngine = null;
  }

  private flushPendingMove(force = false) {
    const move = this.pendingMove;
    if (!move) return;
    if (!this.canUseConnection() || this.current?.role !== 'controller' || this.current.sessionId !== move.sessionId) {
      this.pendingMove = null;
      this.clearTransportWait();
      return;
    }
    const engine = this.options.socket.io?.engine;
    if (!force && engine && (engine.transport?.writable === false || (engine.writeBuffer?.length ?? 0) > 0)) {
      if (this.waitingEngine !== engine) {
        this.clearTransportWait();
        this.waitingEngine = engine;
        engine.on('drain', this.onTransportReady);
        engine.on('upgrade', this.onTransportReady);
      }
      return;
    }
    this.pendingMove = null;
    this.clearTransportWait();
    this.options.socket.emit('remote-control:input', move);
    if (this.desktopSender) interactionTiming.move('send', move.input.relative === 1, 'Socket.IO');
  }

  stop(notifyServer = true, reason?: string) {
    const session = this.current ?? this.pending;
    // Revoke before any callbacks (including route.close) can deliver more input.
    this.current = null;
    this.pending = null;
    this.generation += 1;
    if (session?.role === 'sharer') void this.options.bridge?.setActive(null).catch(() => {});
    if (session && notifyServer && this.canUseConnection()) {
      const epoch = this.connectionEpoch;
      const { socket } = this.options;
      const { sessionId } = session;
      // A final stop still belongs to this socket when the room unmounts.
      // Never let Socket.IO buffer it across a disconnect.
      queueMicrotask(() => {
        if (epoch !== this.connectionEpoch || !socket.connected) return;
        try {
          socket.emit('remote-control:stop', { sessionId });
        } catch {
          console.warn('[remote-control] stop notification failed after local revocation');
        }
      });
    }
    this.cancelExpectedStart();
    if (this.relativeMouse && session?.role === 'controller') this.options.onMouseMode?.(false);
    this.relativeMouse = false;
    if (this.desktopWait) this.options.onDesktopWait?.(null);
    this.desktopWait = null;
    if (this.secureDesktopActive) this.options.onSecureDesktop?.(false);
    this.secureDesktopActive = false;
    this.desktopCycle = 0;
    this.desktopSender?.close();
    if (session?.desktopInput === 1) interactionTiming.endMotion();
    this.desktopSender = undefined;
    this.pendingMove = null;
    this.clearTransportWait();
    this.inputRoute?.close();
    this.inputRoute = null;
    this.closeWire?.();
    this.closeWire = undefined;
    if (session?.role === 'controller') this.options.onPlaybackPeer?.(null);
    if (!this.disposed) {
      this.options.onSession(null);
      if (session && reason) this.options.onNotice(reason);
    }
  }

  dispose() {
    this.stop();
    this.disposed = true;
    const socket = this.options.socket;
    socket.off('remote-control:started', this.onStarted);
    socket.off('remote-control:input', this.onInput);
    socket.off('remote-control:mouse-mode', this.onRemoteMouseMode);
    socket.off('remote-control:desktop-state', this.onRemoteDesktopState);
    socket.off('remote-control:secure-desktop', this.onRemoteSecureDesktop);
    socket.off('remote-control:quic-state', this.onRouteSignal);
    socket.off('remote-control:stopped', this.onStopped);
    socket.off('disconnect', this.onDisconnect);
    socket.off('connect', this.onConnect);
    this.removeEmergencyListener?.();
    this.removeMouseListener?.();
    this.removeDesktopListener?.();
    this.removeSecureDesktopListener?.();
  }
}
