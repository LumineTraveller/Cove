import test from 'node:test';
import assert from 'node:assert/strict';

import { createScreenEncodingPlan, withScreenEncodingPlan } from '../src/features/media/screen/screenCapture';
import {
  cancelScreenRateRecovery, recoverScreenRate, updateScreenEncodingParametersIfNeeded,
  requestScreenEncoderRefresh,
  type ScreenEncodingParameterUpdate,
} from '../src/features/media/screen/screenEncodingParameterUpdate';

const activePlan = createScreenEncodingPlan({
  preset: '1080p',
  maxFps: 120,
  activity: 'active',
  sourceWidth: 3840,
  sourceHeight: 2160,
});
const motionPlan = createScreenEncodingPlan({
  preset: '1080p',
  maxFps: 120,
  activity: 'motion',
  sourceWidth: 3840,
  sourceHeight: 2160,
});

function matchingParameters(): RTCRtpSendParameters {
  return {
    transactionId: 'screen-transaction',
    codecs: [],
    headerExtensions: [],
    rtcp: { cname: 'screen-sender' },
    degradationPreference: 'maintain-resolution',
    encodings: [
      { rid: 'first', active: false, maxBitrate: 200_000_000, maxFramerate: 120, scaleResolutionDownBy: 2 },
      { rid: 'second', active: true, maxBitrate: 200_000_000, maxFramerate: 120, scaleResolutionDownBy: 2 },
    ],
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = () => resolvePromise();
    reject = (reason) => rejectPromise(reason);
  });
  return { promise, resolve, reject };
}

function completion(update: ScreenEncodingParameterUpdate): Promise<void> {
  assert.equal(update.status, 'submitted');
  if (update.status !== 'submitted') throw new Error('Expected a submitted update');
  return update.completion;
}

test('one-shot refresh preserves the single active encoding and yields to unsettled updates', async () => {
  const current = matchingParameters();
  const snapshot = structuredClone(current);
  const pending = deferred();
  const calls: unknown[] = [];
  const sender = {
    getParameters: () => current,
    setParameters: (value: RTCRtpSendParameters, options?: RTCSetParameterOptions) => {
      calls.push([value, options]);
      return pending.promise;
    },
  };
  await requestScreenEncoderRefresh(sender);
  current.encodings.pop();
  await requestScreenEncoderRefresh(sender);
  assert.equal(calls.length, 0);
  current.encodings = [snapshot.encodings[1]];
  const before = structuredClone(current);
  const first = requestScreenEncoderRefresh(sender);
  await requestScreenEncoderRefresh(sender);
  assert.deepEqual(calls, [[before, { encodingOptions: [{ keyFrame: true }] }]]);
  const update = updateScreenEncodingParametersIfNeeded(sender, motionPlan);
  assert.equal(calls.length, 2);
  pending.resolve();
  await Promise.all([first, completion(update)]);
  assert.deepEqual(current, before);
});

test('a rejected refresh never blocks the current profile or subsequent requests', async () => {
  const current = matchingParameters();
  current.encodings.shift();
  let calls = 0;
  const sender = {
    getParameters: () => current,
    setParameters: async () => { if (++calls === 1) throw new Error('unavailable'); },
  };
  await requestScreenEncoderRefresh(sender);
  await requestScreenEncoderRefresh(sender);
  assert.equal(calls, 2);
  const pending = deferred();
  const profile = { ...sender, setParameters: () => { calls++; return pending.promise; } };
  const update = updateScreenEncodingParametersIfNeeded(profile, motionPlan);
  await requestScreenEncoderRefresh(profile);
  assert.equal(calls, 3);
  pending.resolve();
  await completion(update);
});

test('matching sender parameters are skipped, with one read and no cached snapshot', async () => {
  let parameters = matchingParameters();
  let reads = 0;
  const submissions: RTCRtpSendParameters[] = [];
  const sender = {
    getParameters: () => { reads += 1; return parameters; },
    setParameters: (next: RTCRtpSendParameters) => { submissions.push(next); return Promise.resolve(); },
  };

  assert.equal(updateScreenEncodingParametersIfNeeded(sender, activePlan).status, 'unchanged');
  assert.equal(reads, 1);
  assert.equal(submissions.length, 0);

  // A later external change must be detected from the sender's actual parameters.
  parameters = matchingParameters();
  parameters.encodings[1].maxFramerate = 15;
  await completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  assert.equal(reads, 2);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].encodings[1].maxFramerate, 120);
});

test('every controlled field is compared and unrelated parameters are preserved', async (t) => {
  const cases: Array<[string, (parameters: RTCRtpSendParameters) => void]> = [
    ['degradation preference', (parameters) => { parameters.degradationPreference = 'maintain-framerate'; }],
    ['maximum bitrate', (parameters) => { parameters.encodings[1].maxBitrate = 10_000_000; }],
    ['maximum frame rate', (parameters) => { parameters.encodings[1].maxFramerate = 60; }],
    ['resolution scale', (parameters) => { parameters.encodings[1].scaleResolutionDownBy = 1; }],
  ];

  for (const [name, change] of cases) {
    await t.test(name, async () => {
      const parameters = matchingParameters();
      change(parameters);
      const before = structuredClone(parameters);
      const submissions: RTCRtpSendParameters[] = [];
      let reads = 0;
      const sender = {
        getParameters: () => { reads += 1; return parameters; },
        setParameters: (next: RTCRtpSendParameters) => { submissions.push(next); return Promise.resolve(); },
      };

      await completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
      assert.equal(reads, 1);
      assert.equal(submissions.length, 1);
      const sent = submissions[0];
      assert.notEqual(sent, parameters);
      assert.equal(sent.transactionId, parameters.transactionId);
      assert.equal(sent.codecs, parameters.codecs);
      assert.equal(sent.headerExtensions, parameters.headerExtensions);
      assert.equal(sent.rtcp, parameters.rtcp);
      assert.equal(sent.degradationPreference, 'maintain-resolution');
      assert.deepEqual(sent.encodings.map(({ rid, active }) => ({ rid, active })), [
        { rid: 'first', active: false },
        { rid: 'second', active: true },
      ]);
      for (const encoding of sent.encodings) {
        assert.equal(encoding.maxBitrate, 200_000_000);
        assert.equal(encoding.maxFramerate, 120);
        assert.equal(encoding.scaleResolutionDownBy, 2);
      }
      assert.deepEqual(parameters, before, 'the sender snapshot is not mutated');
    });
  }
});

test('an empty encoding list is submitted because its settings cannot be verified', async () => {
  const parameters = matchingParameters();
  parameters.encodings = [];
  let submissions = 0;
  const sender = {
    getParameters: () => parameters,
    setParameters: () => { submissions += 1; return Promise.resolve(); },
  };

  await completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  assert.equal(submissions, 1);
});

test('a pending update on another sender does not prevent skipping a matching sender', async () => {
  const oldSubmission = deferred();
  const first = {
    getParameters: matchingParameters,
    setParameters: () => oldSubmission.promise,
  };
  let secondSubmissions = 0;
  const second = {
    getParameters: matchingParameters,
    setParameters: () => { secondSubmissions += 1; return Promise.resolve(); },
  };

  const firstCompletion = completion(updateScreenEncodingParametersIfNeeded(first, motionPlan));
  assert.equal(updateScreenEncodingParametersIfNeeded(second, activePlan).status, 'unchanged');
  assert.equal(secondSubmissions, 0);
  oldSubmission.resolve();
  await firstCompletion;
});

test('matching snapshots still submit until every prior update on that sender settles', async () => {
  const pending = [deferred(), deferred(), deferred(), deferred()];
  const submissions: RTCRtpSendParameters[] = [];
  const sender = {
    getParameters: matchingParameters,
    setParameters: (next: RTCRtpSendParameters) => {
      submissions.push(next);
      return pending[submissions.length - 1].promise;
    },
  };

  const first = completion(updateScreenEncodingParametersIfNeeded(sender, motionPlan));
  assert.equal(submissions[0].degradationPreference, 'maintain-framerate');
  const second = completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  assert.equal(submissions[1].degradationPreference, 'maintain-resolution');

  pending[0].resolve();
  await first;
  const third = completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  const failure = new Error('second update failed');
  const rejected = assert.rejects(second, (error) => error === failure);
  pending[1].reject(failure);
  await rejected;
  const fourth = completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  assert.equal(submissions.length, 4);

  pending[2].resolve();
  pending[3].resolve();
  await Promise.all([third, fourth]);
  assert.equal(updateScreenEncodingParametersIfNeeded(sender, activePlan).status, 'unchanged');
});

test('a rejected update releases its in-flight count and preserves the rejection', async () => {
  let parameters = matchingParameters();
  parameters.encodings[0].maxFramerate = 15;
  const pending = deferred();
  let submissions = 0;
  const sender = {
    getParameters: () => parameters,
    setParameters: () => { submissions += 1; return pending.promise; },
  };

  const result = completion(updateScreenEncodingParametersIfNeeded(sender, activePlan));
  parameters = matchingParameters();
  const failure = new Error('setParameters rejected');
  const rejected = assert.rejects(result, (error) => error === failure);
  pending.reject(failure);
  await rejected;
  assert.equal(updateScreenEncodingParametersIfNeeded(sender, activePlan).status, 'unchanged');
  assert.equal(submissions, 1);
});

test('a synchronous setParameters throw releases its count and remains catchable', () => {
  let parameters = matchingParameters();
  parameters.encodings[0].maxFramerate = 15;
  const failure = new Error('setParameters threw');
  let submissions = 0;
  const sender = {
    getParameters: () => parameters,
    setParameters: (): Promise<void> => { submissions += 1; throw failure; },
  };

  assert.throws(() => updateScreenEncodingParametersIfNeeded(sender, activePlan), (error) => error === failure);
  parameters = matchingParameters();
  assert.equal(updateScreenEncodingParametersIfNeeded(sender, activePlan).status, 'unchanged');
  assert.equal(submissions, 1);
});

test('a reentrant call observes the submission before setParameters returns', async () => {
  let nested: ScreenEncodingParameterUpdate | undefined;
  let submissions = 0;
  const sender = {
    getParameters: matchingParameters,
    setParameters: (): Promise<void> => {
      submissions += 1;
      if (submissions === 1) nested = updateScreenEncodingParametersIfNeeded(sender, activePlan);
      return Promise.resolve();
    },
  };

  const outer = updateScreenEncodingParametersIfNeeded(sender, motionPlan);
  assert.ok(nested);
  await Promise.all([completion(outer), completion(nested)]);
  assert.equal(submissions, 2);
  assert.equal(updateScreenEncodingParametersIfNeeded(sender, activePlan).status, 'unchanged');
});

function interruptedSender() {
  const config = {
    ...activePlan, hardwareBitrateLimit: 35_700_000, fps: 120,
    degradationPreference: 'maintain-framerate-and-resolution' as const,
  };
  const input = matchingParameters();
  input.encodings = [{ active: true, rid: 'original' }];
  let current = withScreenEncodingPlan(input, config);
  const written: number[] = [];
  let fail = false;
  const sender = {
    getParameters: () => structuredClone(current),
    setParameters: async (next: RTCRtpSendParameters) => {
      if (fail) { fail = false; throw new Error('transient'); }
      current = structuredClone(next);
      written.push(current.encodings[0].maxBitrate!);
    },
    getStats: async () => new Map([
      ['video', { type: 'outbound-rtp', kind: 'video', targetBitrate: 16_000_000 }],
      ['pair', { id: 'pair', type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: 17_500_000 }],
      ['retired', { id: 'retired', type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: 1_000_000 }],
      ['link', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ]),
  } as unknown as RTCRtpSender;
  return { sender, written, config, failOnce: () => { fail = true; }, active: () => current.encodings[0] };
}

test('an AV1 capture pause corrects only the temporary rate overshoot, then restores the exact ceiling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const { sender, written, config, active, failOnce } = interruptedSender();
  for (const gap of [NaN, Infinity, 16.7, 200, 3_000, 8_000]) recoverScreenRate(sender, gap);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  assert.deepEqual(written, []);
  recoverScreenRate(sender, 1_600);
  await flush();
  assert.ok(written[0] > 8_000_000 && written[0] < 8_300_000);
  assert.equal(updateScreenEncodingParametersIfNeeded(sender, config).status, 'unchanged');
  time = 1_750;
  t.mock.timers.tick(1_750);
  await flush();
  assert.ok(written.at(-1)! > written[0]);
  assert.deepEqual({ ...active(), maxBitrate: undefined }, {
    active: true, rid: 'original', maxBitrate: undefined, maxFramerate: 120, scaleResolutionDownBy: config.scaleResolutionDownBy,
  });
  failOnce();
  time = 3_000;
  t.mock.timers.tick(1_250);
  await flush();
  time = 3_120;
  t.mock.timers.tick(120);
  await flush();
  assert.equal(active().maxBitrate, 35_700_000);
});

test('a real FPS change supersedes a temporary cap while retaining the hardware overflow guard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sender, written, config, active } = interruptedSender();
  recoverScreenRate(sender, 1_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(written.length, 1);
  await completion(updateScreenEncodingParametersIfNeeded(sender, { ...config, fps: 60, hardwareBitrateLimit: 71_500_000 }));
  t.mock.timers.tick(5_000);
  assert.equal(written.length, 2);
  assert.equal(active().maxFramerate, 60);
  assert.equal(active().maxBitrate, 35_700_000);
});

test('a rejected profile change cannot strand the sender at the temporary recovery bitrate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const { sender, config, active } = interruptedSender();
  recoverScreenRate(sender, 1_100);
  await new Promise(resolve => setImmediate(resolve));
  const limited = active().maxBitrate!;
  assert.ok(limited < 16_000_000);
  const previous = sender.setParameters;
  const pending = deferred();
  sender.setParameters = async () => { await pending.promise; throw new Error('profile rejected'); };
  const changed = completion(updateScreenEncodingParametersIfNeeded(sender, { ...config, fps: 60 }));
  time = 3_100;
  t.mock.timers.tick(3_100);
  assert.equal(active().maxBitrate, limited);
  pending.resolve();
  await assert.rejects(changed, /profile rejected/);
  sender.setParameters = previous;
  time += 120;
  t.mock.timers.tick(120);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active().maxFramerate, 120);
  assert.equal(active().maxBitrate, 35_700_000);
});

test('late and unavailable bandwidth snapshots never modify a retired or unmeasured sender', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sender, written } = interruptedSender();
  recoverScreenRate(sender, 1_300);
  cancelScreenRateRecovery(sender);
  await new Promise(resolve => setImmediate(resolve));
  const pending = deferred();
  const original = sender.getStats;
  sender.getStats = async () => { await pending.promise; return original.call(sender); };
  recoverScreenRate(sender, 1_300);
  t.mock.timers.tick(300);
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  sender.getStats = async () => { throw new Error('interrupted'); };
  recoverScreenRate(sender, 1_300);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written, []);
});
