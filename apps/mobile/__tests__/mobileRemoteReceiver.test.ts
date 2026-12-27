import type { Socket } from 'socket.io-client';
import {
  MobileRemoteReceiver, type PhoneControlState, type PhoneInput, type ReceiverEvent,
} from '../src/features/remote-control/mobileRemoteReceiver';
import { remoteTouchInteraction } from '../src/features/remote-control/remoteTouchInteraction';

async function fixture() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const emitted: { event: string; payload: any; callback?: (...args: any[]) => void }[] = [];
  const socket = {
    id: 'phone',
    connected: true,
    on(event: string, handler: any) { handlers.set(event, handler); },
    off(event: string) { handlers.delete(event); },
    timeout() { return this; },
    emit(event: string, payload: any, callback?: any) {
      emitted.push({ event, payload, callback });
    },
  };
  const native: jest.Mocked<PhoneInput> = {
    available: jest.fn().mockResolvedValue(true),
    prepare: jest.fn().mockResolvedValue(true),
    confirm: jest.fn().mockResolvedValue(true),
    dismiss: jest.fn(),
    begin: jest.fn().mockResolvedValue(true),
    input: jest.fn(),
    end: jest.fn(),
    renew: jest.fn(),
  };
  const scope = { projectionId: 'projection', producerId: 'screen', roomId: 'room' };
  const updates: PhoneControlState[] = [];
  let pulse: (event: ReceiverEvent) => void = () => {};
  const unsubscribe = jest.fn();
  const receiver = new MobileRemoteReceiver({
    socket: socket as unknown as Socket,
    scope, native, subscribe: cb => { pulse = cb; return unsubscribe; },
    update: state => { updates.push(state); },
  });
  const receive = (name: string, data?: any) => handlers.get('remote-control:' + name)?.(data);
  const last = (name: string) => emitted.slice().reverse().find(m => m.event === 'remote-control:' + name);
  const invite = {
    producerId: 'screen', requestId: 'ask', roomId: 'room',
    controllerName: 'Desktop', controllerSocketId: 'desktop',
  };
  const start = { ...invite, role: 'sharer', sessionId: 'control' };
  const press = { type: 'button', button: 'left', x: .2, y: .7, down: true };
  const input = (sessionId = 'control', data: object = press) => receive('input', { sessionId, input: data });
  await receiver.start();
  return { receiver, receive, emitted, invite, start, last, native, handlers, updates, socket,
    pulse, unsubscribe, press, input, ready: () => last('mobile-receiver')?.callback?.(null, { ok: true }) };
}

test('only an explicit local confirmation for this producer and controller enables touch', async () => {
  const f = await fixture();
  expect(f.last('mobile-receiver')?.payload).toEqual({ roomId: 'room', producerId: 'screen', enabled: true });
  f.ready();
  expect(f.updates.at(-1)?.phase).toBe('ready');
  await f.receive('requested', { ...f.invite, producerId: 'old' });
  expect(f.native.confirm).not.toHaveBeenCalled();
  await f.receive('started', f.start);
  expect(f.last('stop')?.payload.sessionId).toBe('control');
  f.input();
  expect(f.native.input).not.toHaveBeenCalled();
  await f.receive('requested', f.invite);
  expect(f.native.confirm).toHaveBeenCalledWith('screen', 'ask', 'Desktop');
  expect(f.last('respond')?.payload).toEqual({ requestId: 'ask', accepted: true });
  for (const bad of [{ roomId: 'other' }, { producerId: 'old' }, { requestId: 'old' }, { controllerSocketId: 'other' }])
    await f.receive('started', { ...f.start, ...bad });
  expect(f.native.begin).not.toHaveBeenCalled();
  f.input();
  expect(f.native.input).not.toHaveBeenCalled();
  await f.receive('started', f.start);
  expect(f.native.begin).toHaveBeenCalledWith('screen', 'ask', 'control');
  expect(f.updates.at(-1)?.phase).toBe('active');
  f.input('old');
  f.input('control', { ...f.press, x: 2 });
  f.input('control', { type: 'key', code: 'SystemPower', down: true });
  expect(f.native.input).not.toHaveBeenCalled();
  f.input();
  expect(f.native.input).toHaveBeenCalledWith('control', f.press);
  f.pulse({ type: 'pulse', producerId: 'screen', sessionId: 'control', tick: 500 });
  f.last('mobile-lease')?.callback?.(null, { ok: true });
  expect(f.native.renew).toHaveBeenCalledWith('control', 500);
  f.pulse({ type: 'ended', producerId: 'screen' });
  f.input();
  expect(f.native.end).toHaveBeenCalledWith('screen');
  expect(f.native.input).toHaveBeenCalledTimes(1);
  expect(f.last('mobile-receiver')?.payload.enabled).toBe(false);
  expect(f.unsubscribe).toHaveBeenCalledTimes(1);
  expect(f.handlers.size).toBe(0);
});

test('late consent after cancellation never responds or injects a gesture', async () => {
  const f = await fixture();
  f.ready();
  let resolve!: (allowed: boolean) => void;
  f.native.confirm.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const asking = f.receive('requested', f.invite);
  f.receive('request-cancelled', { requestId: 'ask' });
  resolve(true);
  await asking;
  expect(f.native.dismiss).toHaveBeenCalledWith('screen', 'ask');
  expect(f.last('respond')).toBeUndefined();
  await f.receive('started', f.start);
  expect(f.native.begin).not.toHaveBeenCalled();
  f.receiver.stop();
});

test('rejection keeps the phone available, but never enables remote input', async () => {
  const f = await fixture();
  f.ready();
  f.native.confirm.mockResolvedValueOnce(false);
  await f.receive('requested', f.invite);
  expect(f.last('respond')?.payload.accepted).toBe(false);
  f.last('respond')?.callback?.(null, { ok: true });
  await f.receive('started', f.start);
  expect(f.native.begin).not.toHaveBeenCalled();
  expect(f.updates.at(-1)?.phase).toBe('ready');
  f.receiver.stop();
});

test('disconnect closes the native guard before a late begin or heartbeat can complete', async () => {
  const f = await fixture();
  f.ready();
  await f.receive('requested', f.invite);
  let resolve!: (allowed: boolean) => void;
  f.native.begin.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const opening = f.receive('started', f.start);
  f.socket.connected = false;
  f.handlers.get('disconnect')?.();
  expect(f.native.end).toHaveBeenCalledTimes(1);
  resolve(true);
  await opening;
  f.input();
  expect(f.native.input).not.toHaveBeenCalled();
  expect(f.updates.at(-1)?.phase).toBe('off');
  expect(f.emitted.filter(m => m.event.endsWith(':stop'))).toHaveLength(0);
});

test('old server timeout and local denial fail closed', async () => {
  const f = await fixture();
  f.last('mobile-receiver')?.callback?.(new Error('timeout'));
  expect(f.updates.at(-1)).toMatchObject({ phase: 'off', error: expect.stringContaining('服务端') });
  expect(f.native.end).toHaveBeenCalledTimes(1);
  expect(f.handlers.size).toBe(0);
});

test('pinch cancels the first finger, a quick tap still clicks and a held drag releases once', () => {
  jest.useFakeTimers();
  try {
    const remote = { pointer: jest.fn(() => true), button: jest.fn(() => true) };
    const from = { x: .5, y: .5 }, to = { x: .8, y: .65 };
    const touch = remoteTouchInteraction(remote, { current: from });
    touch.onStart(from);
    touch.onCancel();
    touch.onEnd();
    jest.advanceTimersByTime(200);
    expect(remote.button).not.toHaveBeenCalled();
    touch.onStart(from);
    touch.onEnd();
    expect(remote.button.mock.calls).toEqual([['left', true, from], ['left', false, from]]);
    touch.onStart(from);
    jest.advanceTimersByTime(130);
    touch.onMove(to);
    touch.onCancel();
    touch.onEnd();
    expect(remote.button.mock.calls.slice(2)).toEqual([['left', true, from], ['left', false, to]]);
    expect(remote.pointer).toHaveBeenCalledWith(to);
  } finally { jest.useRealTimers(); }
});
