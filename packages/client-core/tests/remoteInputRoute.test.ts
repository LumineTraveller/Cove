import test from 'node:test';
import { RemoteInputLatency } from '../src/remoteInputLatency';
import assert from 'node:assert/strict';
import { RemoteInputRoute, type RemoteInputSwitch } from '../src/remoteInputRoute';
import type { RemoteControlInput } from '../src/remoteInput';
import { setTimeout as sleep } from 'node:timers/promises';

const move = (x: number): RemoteControlInput => ({ type: 'pointer', x, y: 0.5 });
const press = (down: boolean): RemoteControlInput => ({ type: 'button', x: 0.5, y: 0.5, button: 'left', down });
const key = (down: boolean): RemoteControlInput => ({ type: 'key', code: 'AltLeft', down });
const wheel: RemoteControlInput = { type: 'wheel', x: 0.6, y: 1, deltaX: 0, deltaY: -30 };

function fixture(t: test.TestContext, delayActivation = false) {
  const received: RemoteControlInput[] = [];
  const signals: RemoteInputSwitch[] = [];
  const data: Array<[string, boolean]> = [];
  const ack: string[] = [];
  const unsafe = () => assert.fail('unexpected loss of synchronization');
  const rx = new RemoteInputRoute({
    sending: false, unsafe, deliver: input => received.push(input), signal: m => tx.signal(m),
  });
  const tx = new RemoteInputRoute({
    sending: true, unsafe, deliver: () => assert.fail('unexpected reverse event'),
    signal: m => { signals.push(m); if (!delayActivation || m.kind !== 'begin') rx.signal(m); },
  });
  rx.attach({ close() {}, write: line => ack.push(line) });
  tx.attach({ close() {}, write: (line, datagram) => data.push([line, datagram]) });
  t.after(() => { tx.close(); rx.close(); });
  return { tx, rx, received, data, signals, ack };
}

test('relative coordinates survive datagram loss and state reports stay ordered on the reliable stream', t => {
  const {tx,rx,data,received} = fixture(t);
  const first={type:'pointer',relative:1,x:25,y:-10} as const;
  const drag={type:'button',button:'left',relative:1,x:26,y:-12,down:true} as const;
  const final={...first,x:78,y:-36};
  const held={type:'held' as const,keys:['KeyW'],buttons:1};
  for (const event of [first,drag,{...first,x:44},final,held]) assert.ok(tx.send(event));
  assert.deepEqual(data.map(d=>d[1]),[true,false,true,true,false,false]);
  // Lose both the first and last moves and deliver an old datagram late.
  for (const i of [1,4,5,2]) rx.receive(...data[i]);
  assert.deepEqual(received,[drag,final,held]);
});

test('the desktop resume boundary survives QUIC reordering and rejects pre-switch motion', t => {
  const { tx, rx, data, received } = fixture(t);
  const resume = { type: 'held', keys: [], buttons: 0, desktopResume: 2 } as const;
  const prior = { type: 'pointer', relative: 1, x: 1200, y: -100 } as const;
  const next = { ...prior, x: 3, y: -1 };
  tx.send(prior);
  tx.send({ ...resume, keys: [] });
  tx.send(next);
  assert.deepEqual(data.map(item => item[1]), [true, false, false, true]);
  rx.receive(...data[3]);
  rx.receive(...data[2]);
  rx.receive(...data[0]);
  rx.receive(...data[2]);
  assert.deepEqual(received, [resume, next]);
});

test('a late pointer cannot undo a click and a future drag cannot overtake a button', t => {
  const { tx, rx, data, received } = fixture(t);
  [move(0.1), press(true), move(0.4), move(0.8), press(false)].forEach(i => tx.send(i));
  assert.deepEqual(data.map(d => d[1]), [true, false, true, true, false]);
  rx.receive(...data[3]);
  rx.receive(...data[2]);
  assert.deepEqual(received, []);
  rx.receive(...data[1]);
  rx.receive(...data[4]);
  rx.receive(...data[0]);
  assert.deepEqual(received, [press(true), move(0.8), press(false)]);
});

test('QUIC cannot overtake Socket.IO activation and repeated movement is delivered once', t => {
  const { tx, rx, data, received, signals } = fixture(t, true);
  [move(0.7), key(true), key(false), wheel].forEach(i => tx.send(i));
  for (const item of data) rx.receive(...item);
  assert.deepEqual(received, []);
  rx.signal(signals[0]);
  assert.deepEqual(received, [move(0.7), key(true), key(false), wheel]);
});

test('a lost final movement gets one reliable position update after motion stops', async t => {
  const { tx, rx, data, received } = fixture(t);
  for (let i = 0; i < 80; i++) tx.send(move(i / 100));
  assert.equal(data.length, 80);
  rx.receive(...data[60]);
  await sleep(85);
  assert.equal(data.length, 81);
  assert.equal(data[80][1], false);
  rx.receive(...data[80]);
  rx.receive(...data[65]);
  assert.deepEqual(received, [move(0.6), move(0.79)]);
});

test('lost ACK and interrupted key-up recover over the original socket without duplicate edges', t => {
  const { tx, rx, data, received, ack, signals } = fixture(t);
  [press(true), press(false), key(true), key(false)].forEach(i => tx.send(i));
  rx.receive(...data[0]);
  tx.receive(ack[0], false);
  rx.receive(...data[1]);
  rx.receive(...data[2]);
  rx.fail();
  assert.deepEqual(received, [press(true), press(false), key(true), key(false)]);
  assert.equal(signals.at(-1)?.kind, 'resume');
  rx.receive(...data[3]);
  assert.equal(received.length, 4);
  assert.equal(tx.send(wheel), false);
});

test('an overdue edge can arrive via signaling first without duplicate clicks or a double release', async t => {
  const { tx, rx, data, received, signals } = fixture(t);
  tx.send(press(true));
  tx.send(press(false));
  await sleep(38);
  assert.equal(signals.filter(s => s.kind === 'repair').length, 2);
  assert.deepEqual(received, [press(true), press(false)]);
  for (const item of data) rx.receive(...item);
  tx.fail();
  assert.deepEqual(received, [press(true), press(false)]);
});

test('quick stream acknowledgements cancel signaling repairs', async t => {
  const { tx, rx, data, ack, received, signals } = fixture(t);
  tx.send(key(true));
  tx.send(key(false));
  for (const item of data) rx.receive(...item);
  for (const receipt of ack) tx.receive(receipt, false);
  await sleep(38);
  assert.deepEqual(signals, [{ kind: 'begin' }]);
  assert.deepEqual(received, [key(true), key(false)]);
});

test('missing ACK switches to the reliable socket; late and revoked inputs stay inert', async t => {
  const { tx, rx, data, received } = fixture(t);
  tx.send(key(true)); tx.send(key(false));
  await sleep(560);
  assert.equal(tx.closed, true);
  assert.deepEqual(received, [key(true), key(false)]);
  rx.receive(...data[0]); rx.receive(...data[1]);
  assert.equal(received.length, 2);
});

test('datagrams cannot inject key edges and a closed grant discards the pending tail', t => {
  const { tx, rx, data, received } = fixture(t);
  tx.send(key(true));
  tx.close();
  rx.receive(data[0][0], true);
  rx.close();
  rx.signal({ kind: 'resume', tail: [JSON.parse(data[0][0])] });
  assert.deepEqual(received, []);
});

test('negotiated paths leave input on the socket until the faster QUIC hop has been measured', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs: RemoteControlInput[] = [];
  let echo = false;
  let switched = 0;
  const unsafe = () => assert.fail('unexpected abort');
  const rx = new RemoteInputRoute({
    sending: false, unsafe, deliver: x => inputs.push(x), signal: m => tx.signal(m),
  });
  const tx = new RemoteInputRoute({
    sending: true, unsafe, deliver: () => assert.fail('reverse delivery'), signal: m => rx.signal(m),
    beforeSwitch() { ++switched; assert.equal(tx.active, false); },
  });
  t.after(() => { tx.close(); rx.close(); });
  rx.enableProbes();
  tx.enableProbes();
  rx.attach({ close() {}, write: (line, datagram) => { if (echo) tx.receive(line, datagram); } });
  tx.attach({ close() {}, write: (line, datagram) => rx.receive(line, datagram) });
  const round = (first = false) => {
    if (!first) t.mock.timers.tick(3000);
    t.mock.timers.tick(40);
    t.mock.timers.tick(40);
    t.mock.timers.tick(180);
  };
  assert.equal(tx.send(key(true)), false);
  round(true);
  assert.equal(tx.active, false);
  assert.equal(tx.send(key(false)), false);
  echo = true;
  round();
  assert.equal(switched, 1);
  assert.equal(tx.send(key(true)), true);
  assert.equal(tx.send(key(false)), true);
  echo = false;
  round();
  assert.equal(tx.closed, true);
  assert.equal(rx.closed, true);
  assert.equal(tx.send(move(0.8)), false);
  assert.deepEqual(inputs, [key(true), key(false)]);
});

test('paired RTT medians ignore duplicates, transient spikes and updates after revocation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes: boolean[] = [];
  let now = 0;
  let quic = 60;
  let socket = 10;
  let index = 0;
  const probe = new RemoteInputLatency((link, message) => {
    if (link === 'quic') index++;
    const base = now;
    now += link === 'socket' ? socket : index % 3 === 0 ? 155 : quic;
    probe.echo(link, message.id);
    now = base;
    probe.echo(link, message.id);
  }, choose => changes.push(choose), () => now);
  const round = () => {
    if (index) t.mock.timers.tick(3000);
    t.mock.timers.tick(40);
    t.mock.timers.tick(40);
    t.mock.timers.tick(180);
  };
  probe.start();
  probe.start();
  round();
  assert.deepEqual(changes, []);
  quic = 13;
  socket = 110;
  round();
  assert.deepEqual(changes, [true]);
  socket = 8;
  quic = 80;
  round();
  assert.deepEqual(changes, [true]);
  quic = 7;
  round();
  quic = 80;
  round();
  assert.deepEqual(changes, [true]);
  round();
  assert.deepEqual(changes, [true, false]);
  const count = index;
  probe.close();
  probe.start();
  t.mock.timers.tick(5000);
  assert.equal(index, count);
});
