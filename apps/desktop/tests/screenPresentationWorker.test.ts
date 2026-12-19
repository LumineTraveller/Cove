import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as yieldTask } from 'node:timers/promises';

test('a timed replacement returns to the paced primary only after it can present again', async t => {
  const scope = globalThis as any;
  const events: string[] = [];
  const frames: Frame[] = [];
  const displayed: string[] = [];
  let now = 0;
  let tick!: (now: number) => void;
  t.mock.method(performance, 'now', () => now);
  class Frame {
    closed = 0;
    readonly timestamp: number;
    readonly owner: string;
    constructor(frame: string | Frame, init: { timestamp: number }) {
      this.owner = typeof frame === 'string' ? frame : frame.owner;
      this.timestamp = init.timestamp;
      frames.push(this);
    }
    close() { this.closed++; }
  }
  const api = {
    onmessage: undefined, VideoFrame: Frame,
    requestAnimationFrame(callback: typeof tick) { tick = callback; return 1; },
    cancelAnimationFrame() {},
    postMessage(data: unknown) { if (typeof data === 'string') events.push(data); },
  };
  for (const [key, value] of Object.entries(api)) {
    const previous = Object.getOwnPropertyDescriptor(scope, key);
    Object.defineProperty(scope, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(scope, key, previous);
      else Reflect.deleteProperty(scope, key);
    });
  }
  await import('../src/features/media/screen/screenPresentationWorker');
  const initialize = scope.onmessage;
  const send = (data: unknown) => scope.onmessage({ data });
  let input!: ReadableStreamDefaultController;
  const source = new ReadableStream({ start(controller) { input = controller; } });
  const output = new WritableStream({ write(frame: Frame) { displayed.push(frame.owner); } });
  const port = {
    closed: false,
    onmessage(_event: unknown) {},
    close() { this.closed = true; },
    postMessage() {},
  };
  send({ input: source, output, observeQueue: true });
  let n = 0;
  async function run(ticks: number, original = true) {
    for (let i = 0; i < ticks; ++i, ++n) {
      now = n * 1000 / 120;
      if (!(n % 2)) {
        const init = { timestamp: Math.round(now * 1000) };
        if (original) input.enqueue(new Frame('original', init));
        if (n >= 12 && !port.closed)
          port.onmessage({ data: { frame: new Frame('temporary', init), receivedAt: performance.timeOrigin + now } });
        await yieldTask();
      }
      tick(now);
      await yieldTask();
    }
  }
  try {
    await run(12);
    send({ paced: port, goalMs: 48 });
    await run(180);
    assert.deepEqual(events, ['timed']);
    assert.equal(displayed.at(-1), 'temporary');
    send('original');
    assert.equal(port.closed, true);
    await run(40);
    assert.deepEqual(events, ['timed', 'ready']);
    assert.equal(displayed.at(-1), 'original');
    // No decoded input for over half a second must still clear the layer.
    await run(80, false);
    assert.equal(events.at(-1), 'native');
  } finally {
    send('stop');
    await yieldTask();
  }
  assert.equal(events.at(-1), 'closed');
  assert.ok(frames.every(frame => frame.closed === 1));

  // With no primary processor an ordinary screen must not run the
  // smoothing loop. Only the temporary clock owns a display callback.
  events.length = 0;
  const before = displayed.length;
  const repair = { ...port, closed: false };
  const writer = new WritableStream({ write(frame: Frame) { displayed.push(frame.owner); } });
  initialize({ data: { input: null, output: writer } });
  assert.deepEqual(events, []);
  try {
    send({ paced: repair, goalMs: 50 });
    for (let i = 0; i < 16; ++i) {
      now += 1000 / 60;
      repair.onmessage({ data: { frame: new Frame('repair', { timestamp: Math.round(now * 1000) }),
        receivedAt: performance.timeOrigin + now } });
      tick(now);
      await yieldTask();
    }
    assert.ok(displayed.length > before);
    assert.equal(displayed.at(-1), 'repair');
    assert.deepEqual(events, ['timed']);
    send('original');
    assert.deepEqual(events, ['timed', 'native']);
    assert.equal(repair.closed, true);
  } finally {
    send('stop');
    await yieldTask();
  }
  assert.equal(events.at(-1), 'closed');
  assert.ok(frames.every(frame => frame.closed === 1));
});
