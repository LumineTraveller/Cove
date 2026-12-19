import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as yieldTask } from 'node:timers/promises';

test('only an interrupted AV1 transform waits briefly for an independently decodable picture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: unknown[] = [];
  const host = globalThis as any;
  for (const [name, value] of Object.entries({
    onrtctransform: undefined,
    postMessage: (value: unknown) => events.push(value),
  })) {
    const before = Object.getOwnPropertyDescriptor(host, name);
    Object.defineProperty(host, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(host, name, before);
      else Reflect.deleteProperty(host, name);
    });
  }
  await import('../src/features/media/screen/av1ScreenSenderWorker');

  type Receipt = { source: number; id: number; at: number };
  const start = (
    recovering: boolean, generateKeyFrame?: () => Promise<unknown>,
    options: { previous?: Receipt; trackWrites?: true } = {},
    beforeWrite?: (id: number) => Promise<void>,
  ) => {
    const output: number[] = [];
    let source!: ReadableStreamDefaultController<RTCEncodedVideoFrame>;
    const readable = new ReadableStream({ start(controller) { source = controller; } });
    const writable = new WritableStream<RTCEncodedVideoFrame>({
      async write(frame) {
        await beforeWrite?.(frame.timestamp);
        output.push(frame.timestamp);
      },
    });
    host.onrtctransform({ transformer: { readable, writable, options: { recovering, ...options }, generateKeyFrame } });
    const send = async (id: number, key = false, header = key, ssrc = 333, depends = id - 1) => {
      const data = Uint8Array.from([...(header ? [0x0a, 3, 1, 2, 3] : []), 0x32, 2, 6, 7]);
      source.enqueue({
        data: data.buffer, timestamp: id, type: key ? 'key' : 'delta',
        getMetadata: () => ({
          synchronizationSource: ssrc, payloadType: 45, width: 1920, height: 1080,
          frameId: id, dependencies: key ? [] : [depends],
        }),
      } as RTCEncodedVideoFrame);
      await yieldTask();
    };
    return { send, output, close: async () => { source.close(); await yieldTask(); } };
  };
  const count = () => events.filter(event => event === 'request-keyframe').length;

  const initial = start(false);
  await initial.send(10);
  await initial.send(20, true);
  await initial.send(30);
  assert.deepEqual(initial.output, [10, 20, 30]);
  assert.equal(count(), 0);
  await initial.close();

  const resumed = start(true);
  await resumed.send(100);
  await resumed.send(200);
  assert.equal(count(), 1);
  assert.deepEqual(resumed.output, []);
  await resumed.send(300, true);
  await resumed.send(400);
  t.mock.timers.tick(500);
  await yieldTask();
  assert.deepEqual(resumed.output, [300, 400]);
  await resumed.close();

  const stalled = start(true, async () => { throw Error('unsupported'); });
  await stalled.send(500);
  await stalled.send(600);
  assert.equal(count(), 2);
  // No further input is needed to release the guard.
  t.mock.timers.tick(100);
  await yieldTask();
  assert.deepEqual(stalled.output, [600]);
  await stalled.send(700);
  assert.deepEqual(stalled.output, [600, 700]);
  await stalled.close();

  const unavailable = start(false);
  await unavailable.send(710, true, false);
  await unavailable.send(720, true, false);
  assert.equal(count(), 3);
  await unavailable.close();

  let reject!: (e: Error) => void;
  const race = start(true, () => new Promise((_, fail) => { reject = fail; }));
  await race.send(800, true);
  reject(Error('late rejection'));
  await race.send(900);
  assert.equal(count(), 3);
  assert.deepEqual(race.output, [800, 900]);
  await race.close();

  const ended = start(true, async () => 0);
  await ended.send(1000);
  await ended.close();
  t.mock.timers.tick(500);
  await yieldTask();
  assert.deepEqual(ended.output, []);
  assert.equal(count(), 3);

  const receipts = () => (events as { type: string; value: Receipt }[])
    .filter(e => e.type === 'forwarded').map(e => e.value.id);
  assert.deepEqual(receipts(), [], 'ordinary streams do not post frame receipts');

  let accept!: () => void;
  const pending = new Promise<void>(yes => { accept = yes; });
  const original = start(false, undefined, { trackWrites: true }, async id => {
    if (id === 72) return pending;
    if (id === 73) throw Error('RTP writer stopped');
  });
  await original.send(71, true);
  await original.send(72);
  assert.deepEqual(receipts(), [71]);
  accept();
  await yieldTask();
  assert.deepEqual(receipts(), [71, 72]);
  await original.send(73);
  assert.deepEqual(receipts(), [71, 72], 'encoding a picture is not a completed write');
  assert.equal(events.at(-1), 'failed');

  const recent = (id: number, age = 0) => ({
    previous: { source: 333, id, at: performance.timeOrigin + performance.now() - age },
  });
  const intact = start(true, undefined, recent(72));
  await intact.send(73);
  await intact.send(74);
  t.mock.timers.tick(120);
  await yieldTask();
  assert.deepEqual(intact.output, [73, 74]);
  assert.equal(count(), 3);

  await intact.close();
  for (const [last, stream, dependency, age] of [
    [71, 333, 72, 0], [72, 1, 72, 0], [72, 333, 68, 0], [72, 333, 72, 140],
  ]) {
    const before = count();
    const lost = start(true, undefined, recent(last, age));
    await lost.send(73, false, false, stream, dependency);
    await lost.send(74);
    assert.deepEqual(lost.output, []);
    assert.equal(count(), before + 1);
    await lost.send(75, true);
    assert.deepEqual(lost.output, [75]);
    await lost.close();
  }

  const silent = start(true, undefined, recent(72));
  const before = count();
  t.mock.timers.tick(50);
  assert.equal(count(), before + 1);
  await silent.send(80, true);
  await silent.close();
});
