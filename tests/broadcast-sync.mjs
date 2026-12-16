import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const moduleSource = await readFile(new URL('../public/assets/broadcast-sync.js', import.meta.url), 'utf8');
const { createPlaybackClock, planBlock, followNativeClock, startBroadcastSync } =
  await import('data:text/javascript,' + encodeURIComponent(moduleSource));
const close = (a, b, epsilon = 0.00001) => assert.ok(Math.abs(a - b) < epsilon, `${a} vs ${b}`);

// Drive both timers and the speaker from one clock. Each timer tick includes
// the microtasks for any manifest, block requests and decoder work it starts.
function syncFixture(t, { epoch = 0, available = () => true, decode = true, duration = 1, maxSeq = Infinity } = {}) {
  let now = 0, taskId = 0;
  const tasks = new Map();
  const requests = [], failures = [];
  if (!globalThis.crypto) {
    globalThis.crypto = webcrypto;
    t.after(() => { delete globalThis.crypto; });
  }
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Math, 'random', () => 0.5);
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    tasks.set(++taskId, { fn, at: now + delay });
    return taskId;
  });
  t.mock.method(globalThis, 'clearTimeout', id => tasks.delete(id));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'HEAD') return {};
    const block = String(url).match(/\/(\d+)\.flac/);
    if (block) {
      const seq = Number(block[1]);
      requests.push({ seq, at: now });
      return { ok: available(seq, now), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const last = Math.min(maxSeq, Math.floor((now - epoch) / 1000) + 9);
    return { ok: true, headers: { get: () => null }, json: async () =>
      ({ serverMs: now, epoch, generation: 'a'.repeat(24), first: Math.max(0, last - 21), last }) };
  });
  const context = {
    state: 'running', resume: async () => {}, close: async () => {},
    get currentTime() { return now / 1000; },
    createGain: () => ({ gain: {}, connect() {}, disconnect() {} }),
    createBufferSource: () => ({ playbackRate: {}, connect() {}, start() {}, stop() {}, disconnect() {} }),
    async decodeAudioData() {
      if (!decode) throw new Error('Invalid audio');
      return { duration };
    },
  };
  const player = startBroadcastSync(context, new URL('https://example.invalid/radio-sync'), 1, 0, () => {},
    (_, stage) => failures.push(stage));
  t.after(() => player.stop());
  async function advance(target) {
    await new Promise(resolve => setImmediate(resolve));
    while (tasks.size) {
      const [id, { fn, at }] = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
      if (at > target) break;
      tasks.delete(id);
      now = at;
      fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    now = target;
  }
  return { player, requests, advance, failures };
}

test('the buffer excludes the cold start wait and only counts unplayed audio', async t => {
  const { player, advance } = syncFixture(t, { epoch: 9000, maxSeq: 0 });
  await advance(0);
  close(player.buffered(), 1);
  await advance(4500);
  close(player.buffered(), 1);
  await advance(9500);
  close(player.buffered(), 0.5);
  await advance(10500);
  close(player.buffered(), 0);
});

test('the buffer excludes silent gaps between scheduled sources', async t => {
  const { player, advance } = syncFixture(t, { epoch: 8000, maxSeq: 1, duration: 0.5 });
  await advance(0);
  close(player.buffered(), 1);
  await advance(8750);
  close(player.buffered(), 0.5);
  await advance(9250);
  close(player.buffered(), 0.25);
});

for (const [stage, mode] of [['audio download', { available: () => false }], ['FLAC decoding', { decode: false }]]) {
  test('fast ' + stage + ' failures have a bounded retry budget', async t => {
    const { requests, advance, failures } = syncFixture(t, mode);
    await advance(22500);
    assert.deepEqual(failures, [stage]);
    assert.ok(requests.length < 60, 'repeated failures use occasional recovery requests');
    assert.deepEqual(requests.filter(r => !r.at).map(r => r.seq), [0, 1, 2, 3, 4]);
    assert.ok(requests.every(({ seq, at }) => at < (seq + 1) * 1000), 'no expired requests');
  });
}

test('a five-second outage recovers in sync and fills the buffer again', async t => {
  const { player, requests, advance, failures } = syncFixture(t, { available: (_, at) => at >= 5000 });
  await advance(7000);
  assert.deepEqual(failures, []);
  assert.ok(requests.filter(r => r.at < 5000).length < 20);
  close(player.position().seconds, 7);
  assert.ok(player.buffered() >= 7);
});

test('an isolated missing block backs off, keeps a final attempt near playout and skips the expired hole', async t => {
  const { player, requests, advance, failures } = syncFixture(t, { available: seq => seq !== 9 });
  await advance(10500);
  assert.deepEqual(failures, []);
  const tries = requests.filter(r => r.seq === 9).map(r => r.at);
  assert.equal(tries.length, 4);
  assert.ok(tries[1] - tries[0] >= 250 && tries[2] - tries[1] > tries[1] - tries[0]);
  assert.ok(tries[3] >= 8000 && tries[3] < 10000);
  assert.equal(requests.filter(r => r.seq === 10).length, 1);
  close(player.position().seconds, 10.5);
});

test('listeners on separate networks render the same sample despite different join times and output delays', () => {
  // Model the device's actual speaker separately from its scheduling clock.
  const origin = 1700000000000;
  const blockDue = origin + 5800;
  for (const device of [
    { sinceBoot: 50000, requestMs: 11, responseMs: 11, join: 1100, speakerLag: .015 },
    { sinceBoot: 82, requestMs: 145, responseMs: 145, join: 5920, speakerLag: .159 },
  ]) {
    const clock = createPlaybackClock();
    const ticks = t => device.sinceBoot + t;
    clock.sample(origin + 400 + device.requestMs, ticks(400), ticks(400 + device.requestMs + device.responseMs));
    // A jittery, asymmetric response must not displace the better sample.
    clock.sample(origin + 510, ticks(500), ticks(1050));
    const now = device.join;
    const ctx = { currentTime: now / 1000, baseLatency: .01, outputLatency: device.speakerLag - .01 };
    const plan = planBlock(ctx, blockDue, clock.at(ticks(now)), 0, 1);
    const heardAt = .6 + plan.start - plan.offset + device.speakerLag;
    close(heardAt, 6.4);
    if (device.join > 5800) assert.ok(plan.offset > .1);
  }
});

test('recover from a long stall at the current sample, ignoring obsolete blocks', () => {
  const context = { currentTime: 80, outputLatency: .04 };
  assert.equal(planBlock(context, 12000, 20500, 73, 1), null);
  const rejoin = planBlock(context, 20000, 20500, 73, 1);
  close(rejoin.offset, .565);
  close(rejoin.start, 80.025);
});

test('the end of each block touches the next while clock drift is corrected', () => {
  let end = 0;
  for (let n = 0; n < 240; n++) {
    // A device sample clock running 80 ppm fast.
    const context = { currentTime: n * 1.00008, baseLatency: .02 };
    const plan = planBlock(context, 4000 + n * 1000, n * 1000, end, 1);
    if (n) close(plan.start, end);
    assert.ok(Math.abs(plan.end - (context.currentTime + 4.98)) < .001);
    end = plan.end;
  }
});

test('clock samples expire so a device can recover its mapping after sleep', () => {
  const clock = createPlaybackClock();
  clock.sample(1200, 100, 102);
  assert.equal(clock.sample(5000, 200, 6000), false);
  assert.equal(clock.sample(NaN, 200, 201), false);
  clock.sample(104020, 24000, 24040);
  assert.equal(clock.at(24040), 104040);
});

test('native playback coasts through hidden callbacks and reacquires timing on return', async t => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  t.mock.method(globalThis.performance, 'now', () => 1000);
  const previousDocument = globalThis.document;
  globalThis.document = page;
  let stop;
  t.after(() => {
    stop?.();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const audio = Object.assign(new EventTarget(), {
    paused: false, readyState: 4, currentTime: 0.6, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    seekable: { length: 1, start: () => 0, end: () => 10 },
  });
  const pending = [];
  stop = followNativeClock(audio, () => new Promise(resolve => pending.push(resolve)));
  const visible = value => {
    page.hidden = !value;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  async function answer(resolve, serverMs) {
    resolve({ mediaEpoch: 10000, serverMs });
    await Promise.resolve();
  }
  audio.onloadeddata();
  await answer(pending.shift(), 11000);
  assert.ok(audio.playbackRate > 1, 'catching up before lock');
  visible(false);
  audio.ontimeupdate();
  assert.equal(audio.playbackRate, 1, 'late timeupdate cannot accelerate background audio');
  audio.currentTime = 0.1;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 0.1, 'hidden audio never seeks');
  visible(true);
  assert.equal(pending.length, 1, 'return samples the clock immediately');
  const stale = pending.shift();
  visible(false);
  await answer(stale, 18000);
  assert.equal(audio.currentTime, 0.1, 'a previous foreground response cannot seek while hidden');
  visible(true);
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 0.1, 'wait for a fresh timing anchor');
  await answer(pending.shift(), 12000);
  assert.equal(audio.currentTime, 2, 'resumes alignment on the same element');
  visible(false);
  visible(true);
  stop();
  await answer(pending.shift(), 15000);
  assert.equal(audio.currentTime, 2, 'stop ignores an outstanding timing request');
});

test('native sync holds a gentle correction, coasts through clock jitter and avoids buffer holes', async t => {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const ranges = entries => ({
    length: entries.length, start: i => entries[i][0], end: i => entries[i][1],
  });
  const audio = Object.assign(new EventTarget(), {
    paused: false, readyState: 4, currentTime: 0.6, playbackRate: 1,
    buffered: ranges([[0, 3]]), seekable: ranges([]),
  });
  const stop = followNativeClock(audio, async () => ({ mediaEpoch: 0, serverMs: now }));
  t.after(() => {
    stop();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  audio.onloadeddata();
  await Promise.resolve();
  assert.equal(audio.playbackRate, 1.02);
  for (const [position, rate] of [[0.75, 1.02], [0.9, 1.02], [0.99, 1], [0.975, 1], [1.03, 1], [1.08, 0.98]]) {
    audio.currentTime = position;
    audio.ontimeupdate();
    assert.equal(audio.playbackRate, rate);
  }
  now = 4000;
  audio.seekable = ranges([[0, 12]]);
  audio.buffered = ranges([[0, 1.2], [5, 12]]);
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 1.08, 'a seekable but unbuffered target does not interrupt playback');
  assert.equal(audio.playbackRate, 1, 'do not speed up at the end of playable audio');
  now = 6000;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 6, 'rejoin the station in the second buffered range');
  audio.currentTime = 5.3;
  now += 200;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 5.3, 'do not repeat a seek while the decoder settles');
  assert.equal(audio.playbackRate, 1);
});

test('a phone returning with audio buffered from an old generation requests one fresh connection', async t => {
  const previous = globalThis.document;
  const page = Object.assign(new EventTarget(), { hidden: false });
  globalThis.document = page;
  let stop, joins = 0;
  t.after(() => {
    stop?.();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const audio = Object.assign(new EventTarget(), { paused: false, readyState: 4, currentTime: 0, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 6 }, seekable: { length: 0 } });
  let info = { generation: 'old', epoch: 1000, mediaEpoch: 1000, serverMs: 1000 };
  stop = followNativeClock(audio, async () => info, () => joins++);
  await Promise.resolve();
  audio.onloadeddata();
  assert.equal(stop.position().generation, 'old');
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  info = { generation: 'new', epoch: 6000, mediaEpoch: null, serverMs: 2000 };
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(stop.position(), null);
  assert.equal(joins, 1);
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(joins, 1);
});

test('live audio with no ranges only speeds up after sustained progress, coasts on stalls and polls less', async t => {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let scheduled;
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => { scheduled = { callback, ms }; });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0, playbackRate: 1, paused: false, readyState: 4,
    buffered: { length: 0 }, seekable: { length: 0 },
  });
  const stop = followNativeClock(audio, async () => ({ mediaEpoch: 0, serverMs: now }));
  t.after(() => {
    stop();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  audio.onloadeddata();
  await Promise.resolve();
  assert.equal(scheduled.ms, 2000);
  function advance(time, movement) {
    now += time;
    const position = audio.currentTime + movement;
    audio.currentTime = position;
    audio.ontimeupdate();
    assert.equal(audio.currentTime, position, 'an unknown buffer is never seeked');
  }
  advance(500, 0.5);
  advance(500, 0.5);
  assert.equal(audio.playbackRate, 1);
  advance(500, 0.5);
  assert.equal(audio.playbackRate, 1.02);
  audio.dispatchEvent(new Event('waiting'));
  assert.equal(audio.playbackRate, 1);
  advance(500, 0);
  await scheduled.callback();
  advance(1000, 0.9);
  assert.equal(audio.playbackRate, 1);
  advance(600, 0.6);
  assert.equal(audio.playbackRate, 1.02);
  advance(1500, 0);
  assert.equal(audio.playbackRate, 1);
  audio.readyState = 3;
  advance(800, 0.8);
  advance(800, 0.8);
  advance(800, 0.8);
  assert.equal(audio.playbackRate, 1);
  audio.readyState = 4;
  await scheduled.callback();
  for (let tick = 0; tick < 340; tick++) {
    if (tick % 4 === 0) await scheduled.callback();
    advance(500, 0.5 * audio.playbackRate);
  }
  assert.ok(Math.abs(now / 1000 - audio.currentTime) < 0.025, 'catches up without reconnecting');
  assert.equal(audio.playbackRate, 1);
});

test('a clock that ignores rate changes offers a manual rejoin without cycling the stream', async t => {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  let now = 3100;
  t.mock.method(performance, 'now', () => now);
  let read;
  t.mock.method(globalThis, 'setTimeout', callback => { read = callback; });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0, playbackRate: 1, paused: false, readyState: 4,
    buffered: { length: 0 }, seekable: { length: 0 },
  });
  const stop = followNativeClock(audio, async () => ({ mediaEpoch: 0, serverMs: now }),
    () => assert.fail('do not automatically abandon a playing stream'));
  t.after(() => {
    stop();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  audio.onloadeddata();
  await Promise.resolve();
  assert.equal(stop.needsRejoin(), false);
  for (let tick = 0; tick < 26; tick++) {
    now += 500;
    audio.currentTime += 0.5;
    audio.ontimeupdate();
    if (tick % 4 === 3) await read();
  }
  assert.equal(stop.needsRejoin(), true);
  audio.currentTime = now / 1000;
  audio.ontimeupdate();
  assert.equal(stop.needsRejoin(), false);
  assert.equal(audio.playbackRate, 1);
});

test('persistent five-second lag needs fresh foreground checks and rejoins once even if the decoder stays slow', async t => {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  let now = 5100, read, joins = 0, stop;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', callback => { read = callback; });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0, playbackRate: 1, paused: false, readyState: 4,
    buffered: { length: 0 }, seekable: { length: 0 },
  });
  t.after(() => { stop(); if (!previous) delete globalThis.document; else globalThis.document = previous; });
  async function attach() {
    const mediaEpoch = now - 5100;
    audio.currentTime = 0;
    stop = followNativeClock(audio, async () => ({ mediaEpoch, serverMs: now }), () => { joins++; });
    audio.onloadeddata();
    await Promise.resolve();
  }
  async function run(seconds) {
    for (let s = 0; s < seconds; s++) {
      now += 1000;
      audio.currentTime += 1;
      audio.ontimeupdate?.();
      if (s % 2) await read();
    }
  }
  await attach();
  await run(8);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await run(30);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  await run(8);
  assert.equal(joins, 0);
  await run(6);
  assert.equal(joins, 1);
  await attach();
  await run(330);
  assert.equal(joins, 1);
  assert.equal(stop.needsRejoin(), true);
});

// Exercise actual clock replies independently of browser timeupdate events.
function mobileClock(t, rateMode, delayMs = 420) {
  let now = 0, next, stop, desired = 1, writes = 0;
  const page = Object.assign(new EventTarget(), { hidden: false });
  const previous = globalThis.document;
  globalThis.document = page;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', callback => { next = callback; });
  const corrections = [];
  const audio = Object.assign(new EventTarget(), {
    paused: false, currentTime: 0, readyState: 4, buffered: { length: 0 }, seekable: { length: 0 },
  });
  Object.defineProperty(audio, 'playbackRate', {
    get: () => desired,
    set(rate) {
      writes++;
      if (rateMode === 'throws') throw new Error('Unsupported speed');
      if (rateMode !== 'clamps') desired = rate;
    },
  });
  t.after(() => {
    stop?.();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  async function connect() {
    const mediaEpoch = now - delayMs;
    audio.currentTime = 0;
    stop = followNativeClock(audio, async () => ({ generation: 'live', mediaEpoch, epoch: 0,
      startAheadMs: 150, serverMs: now }), ahead => corrections.push(ahead));
    audio.onloadeddata();
    await Promise.resolve();
  }
  async function run(seconds) {
    for (let tick = 0; tick < seconds * 2; tick++) {
      now += 500;
      audio.currentTime += 0.5 * (rateMode === 'works' ? desired : 1);
      audio.ontimeupdate?.();
      if ((tick + 1) % 4 === 0) await next();
    }
  }
  return { connect, run, audio, page, corrections, writes: () => writes, rejoin: () => stop.needsRejoin() };
}

for (const mode of ['ignores', 'clamps', 'throws']) {
  test('a decoder that ' + mode + ' speed corrections gets one calibrated join, then manual control', async t => {
    const m = mobileClock(t, mode);
    await m.connect();
    await m.run(8);
    assert.deepEqual(m.corrections, []);
    m.audio.dispatchEvent(new Event('waiting'));
    await m.run(6);
    assert.deepEqual(m.corrections, []);
    await m.run(6);
    assert.deepEqual(m.corrections, [570]);
    assert.ok(m.writes() <= 4, 'should not repeatedly write rejected rates');
    await m.connect();
    await m.run(325);
    assert.deepEqual(m.corrections, [570], 'a persistent fault must not cycle a healthy connection');
    assert.equal(m.rejoin(), true);
  });
}

test('an effective native correction stays on one connection', async t => {
  const m = mobileClock(t, 'works');
  await m.connect();
  await m.run(30);
  assert.ok(Math.abs(m.audio.currentTime - 30.42) < 0.025);
  assert.deepEqual(m.corrections, []);
  assert.equal(m.rejoin(), false);
});

test('a hidden player cannot use a stale progress trial to trigger a corrective join', async t => {
  const m = mobileClock(t, 'ignores', -180);
  await m.connect();
  await m.run(6);
  m.page.hidden = true;
  m.page.dispatchEvent(new Event('visibilitychange'));
  await m.run(40);
  m.page.hidden = false;
  m.page.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  await m.run(6);
  assert.deepEqual(m.corrections, []);
  await m.run(6);
  assert.deepEqual(m.corrections, [0], 'the server should never receive a negative advance');
});
