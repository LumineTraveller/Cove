import { randomUUID } from 'crypto';
import { needsDesktopInput, nextTouchMask, REMOTE_BUTTON_MASK, type RemoteControlInput, type RemoteDesktopState } from '@cove/client-core';
export { sanitizeRemoteControlInput, type RemoteControlInput } from '@cove/client-core';

export const REMOTE_CONTROL_REQUEST_TTL_MS = 30_000;
const MAX_INPUTS_PER_SECOND = 240;

export interface RemoteControlRequest {
  desktopInput?: 1;
  desktopSync?: 1;
  requestId: string;
  roomId: string;
  controllerSocketId: string;
  sharerSocketId: string;
  expiresAt: number;
}

export interface RemoteControlSession {
  desktopInput?: 1;
  desktopSync?: 1;
  uacControl?: 1;
  nativeTouch?: 1;
  textInput?: 1;
  sessionId: string;
  roomId: string;
  controllerSocketId: string;
  sharerSocketId: string;
  startedAt: number;
}

type RegistryResult<T> = { ok: true; value: T } | { ok: false; error: string };

export class RemoteControlRegistry {
  private readonly requests = new Map<string, RemoteControlRequest>();
  private readonly sessions = new Map<string, RemoteControlSession>();
  private readonly inputWindows = new Map<string, { startedAt: number; count: number }>();
  private readonly pressedInputs = new Map<string, Set<string>>();
  private readonly touches = new WeakMap<RemoteControlSession, number>();
  private readonly desktops = new WeakMap<RemoteControlSession, { cycle: number; phase: RemoteDesktopState['phase'] | 'active' }>();

  constructor(private readonly createId: () => string = randomUUID) {}

  createRequest(
    roomId: string,
    controllerSocketId: string,
    sharerSocketId: string,
    now = Date.now(),
  ): RegistryResult<RemoteControlRequest> {
    if (!roomId || !controllerSocketId || !sharerSocketId || controllerSocketId === sharerSocketId)
      return { ok: false, error: '远程控制请求无效' };
    if (
      [...this.sessions.values()].some(
        (session) =>
          session.controllerSocketId === controllerSocketId ||
          session.sharerSocketId === controllerSocketId ||
          session.controllerSocketId === sharerSocketId ||
          session.sharerSocketId === sharerSocketId,
      )
    )
      return { ok: false, error: '当前已有远程控制会话' };
    for (const [requestId, request] of this.requests) {
      if (request.expiresAt <= now) this.requests.delete(requestId);
      else if (
        request.controllerSocketId === controllerSocketId ||
        request.sharerSocketId === controllerSocketId ||
        request.controllerSocketId === sharerSocketId ||
        request.sharerSocketId === sharerSocketId
      )
        return { ok: false, error: '已有待确认的远程控制请求' };
    }
    const request: RemoteControlRequest = {
      requestId: this.createId(),
      roomId,
      controllerSocketId,
      sharerSocketId,
      expiresAt: now + REMOTE_CONTROL_REQUEST_TTL_MS,
    };
    this.requests.set(request.requestId, request);
    return { ok: true, value: request };
  }

  getRequest(requestId: string): RemoteControlRequest | undefined {
    return this.requests.get(requestId);
  }

  getSession(sessionId: string): RemoteControlSession | undefined {
    return this.sessions.get(sessionId);
  }

  expireRequest(requestId: string, now = Date.now()): RemoteControlRequest | null {
    const request = this.requests.get(requestId);
    if (!request || request.expiresAt > now) return null;
    this.requests.delete(requestId);
    return request;
  }

  cancelRequest(
    requestId: string,
    requesterSocketId: string,
  ): RegistryResult<RemoteControlRequest> {
    const request = this.requests.get(requestId);
    if (!request || request.controllerSocketId !== requesterSocketId)
      return { ok: false, error: '远程控制请求不存在或无权取消' };
    this.requests.delete(requestId);
    return { ok: true, value: request };
  }

  respond(
    requestId: string,
    responderSocketId: string,
    accepted: boolean,
    now = Date.now(),
  ): RegistryResult<{ request: RemoteControlRequest; session: RemoteControlSession | null }> {
    const request = this.requests.get(requestId);
    if (!request || request.expiresAt <= now) {
      if (request) this.requests.delete(requestId);
      return { ok: false, error: '远程控制请求已过期' };
    }
    if (request.sharerSocketId !== responderSocketId)
      return { ok: false, error: '只有共享者可以确认远程控制' };
    this.requests.delete(requestId);
    if (!accepted) return { ok: true, value: { request, session: null } };
    if (
      [...this.sessions.values()].some(
        (session) =>
          session.controllerSocketId === request.controllerSocketId ||
          session.sharerSocketId === request.controllerSocketId ||
          session.controllerSocketId === request.sharerSocketId ||
          session.sharerSocketId === request.sharerSocketId,
      )
    )
      return { ok: false, error: '当前已有远程控制会话' };
    const session: RemoteControlSession = {
      sessionId: this.createId(),
      roomId: request.roomId,
      controllerSocketId: request.controllerSocketId,
      sharerSocketId: request.sharerSocketId,
      startedAt: now,
    };
    this.sessions.set(session.sessionId, session);
    return { ok: true, value: { request, session } };
  }

  reportDesktop(session: RemoteControlSession, { cycle, phase }: RemoteDesktopState): boolean {
    if (session.desktopSync !== 1 || this.sessions.get(session.sessionId) !== session ||
        !Number.isInteger(cycle) || cycle < 1 || cycle > 0x7fffffff) return false;
    const previous = this.desktops.get(session);
    if (phase === 'paused') {
      if (cycle !== (previous?.cycle ?? 0) + 1 || previous?.phase === 'paused') return false;
      this.pressedInputs.delete(session.sessionId);
    } else if (phase !== 'restoring' || previous?.phase !== 'paused' || previous.cycle !== cycle) return false;
    this.desktops.set(session, { cycle, phase });
    return true;
  }

  authorizeInput(
    sessionId: string,
    controllerSocketId: string,
    now = Date.now(),
    input?: RemoteControlInput,
  ): RemoteControlSession | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.controllerSocketId !== controllerSocketId) return null;
    if (input && needsDesktopInput(input) && session.desktopInput !== 1) return null;
    if (input?.type === 'text' && session.textInput !== 1) return null;
    const desktop = session.desktopSync === 1 ? this.desktops.get(session) : undefined;
    if (input?.type === 'held' && input.desktopResume !== undefined) {
      // Admit exactly one empty fence per recovery even if a burst consumed
      // the input budget just before Windows changed desktops.
      if (desktop?.phase !== 'restoring' || desktop.cycle !== input.desktopResume ||
          input.keys.length || input.buttons) return null;
      desktop.phase = 'active';
      return session;
    }
    if (desktop && desktop.phase !== 'active') return null;
    let nextContacts: number | null = null;
    if (input?.type === 'touch') {
      if (session.nativeTouch !== 1) return null;
      nextContacts = nextTouchMask(this.touches.get(session) ?? 0, input);
      if (nextContacts === null) return null;
      // Only shrinking a previously admitted set can bypass the rate limit.
      if (input.phase === 'end' || input.phase === 'cancel') {
        this.touches.set(session, nextContacts);
        return session;
      }
    }
    const edge =
      input?.type === 'key'
        ? `key:${input.code}`
        : input?.type === 'button'
        ? `button:${input.button}`
        : null;
    if (edge && input && 'down' in input && !input.down) {
      // Only release a previously admitted press. This bounded exception keeps
      // key/button-up reliable without letting arbitrary release spam bypass limits.
      return this.pressedInputs.get(sessionId)?.delete(edge) ? session : null;
    }
    if (edge && input?.type === 'key' && input.repeatPress && !this.pressedInputs.get(sessionId)?.has(edge))
      return null;
    const window = this.inputWindows.get(sessionId);
    if (!window || now - window.startedAt >= 1000) {
      this.inputWindows.set(sessionId, { startedAt: now, count: 1 });
    } else {
      if (window.count >= MAX_INPUTS_PER_SECOND) return null;
      window.count += 1;
    }
    if (nextContacts !== null) this.touches.set(session, nextContacts);
    if (input?.type === 'held') {
      // Snapshots can drop stale ownership, never authorize another press.
      const pressed = this.pressedInputs.get(sessionId);
      if (pressed) {
        for (const id of pressed) {
          const held = id.startsWith('key:') ? input.keys.includes(id.slice(4))
            : input.buttons & REMOTE_BUTTON_MASK[id.slice(7) as keyof typeof REMOTE_BUTTON_MASK];
          if (!held) pressed.delete(id);
        }
      }
    }
    if (edge) {
      let pressed = this.pressedInputs.get(sessionId);
      if (!pressed) this.pressedInputs.set(sessionId, (pressed = new Set()));
      pressed.add(edge);
    }
    return session;
  }

  stop(sessionId: string, participantSocketId: string): RegistryResult<RemoteControlSession> {
    const session = this.sessions.get(sessionId);
    if (
      !session ||
      (session.controllerSocketId !== participantSocketId &&
        session.sharerSocketId !== participantSocketId)
    )
      return { ok: false, error: '远程控制会话不存在' };
    this.sessions.delete(sessionId);
    this.inputWindows.delete(sessionId);
    this.pressedInputs.delete(sessionId);
    return { ok: true, value: session };
  }

  clearSocket(socketId: string, role: 'either' | 'sharer' = 'either'): {
    requests: RemoteControlRequest[];
    sessions: RemoteControlSession[];
  } {
    const requests: RemoteControlRequest[] = [];
    const sessions: RemoteControlSession[] = [];
    for (const [requestId, request] of this.requests) {
      if (request.sharerSocketId !== socketId && (role === 'sharer' || request.controllerSocketId !== socketId)) continue;
      this.requests.delete(requestId);
      requests.push(request);
    }
    for (const [sessionId, session] of this.sessions) {
      if (session.sharerSocketId !== socketId && (role === 'sharer' || session.controllerSocketId !== socketId)) continue;
      this.sessions.delete(sessionId);
      this.inputWindows.delete(sessionId);
      this.pressedInputs.delete(sessionId);
      sessions.push(session);
    }
    return { requests, sessions };
  }

  clearRoom(roomId: string): {
    requests: RemoteControlRequest[];
    sessions: RemoteControlSession[];
  } {
    const requests: RemoteControlRequest[] = [];
    const sessions: RemoteControlSession[] = [];
    for (const [requestId, request] of this.requests) {
      if (request.roomId !== roomId) continue;
      this.requests.delete(requestId);
      requests.push(request);
    }
    for (const [sessionId, session] of this.sessions) {
      if (session.roomId !== roomId) continue;
      this.sessions.delete(sessionId);
      this.inputWindows.delete(sessionId);
      this.pressedInputs.delete(sessionId);
      sessions.push(session);
    }
    return { requests, sessions };
  }
}
