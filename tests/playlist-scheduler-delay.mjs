import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlaylistScheduler } from '../admin/playlist-scheduler.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createRecordings, libraryFileId } from '../admin/playlist-recordings.mjs';
import { createPlaylists } from '../admin/playlists.mjs';
import { createCommandReceipts } from '../admin/skip-receipts.mjs';

const noon = Date.parse('2026-12-08T12:00:00Z');
const minute = 60_000;

function gate() {
  let open;
  const waiting = new Promise((resolve) => { open = resolve; });
  return { waiting, open };
}

async function fixture(t, starts) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-delayed-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clock = { time: noon - minute };
  const startsSent = [];
  const schedule = {
    get: async () => ({
      timeZone: 'UTC', entries: starts.map((start) => ({ start, title: start, playlistId: start })),
    }),
  };
  const createWorker = (options = {}) => createPlaylistScheduler({
    directory, now: () => clock.time, schedule, log: () => {},
    playlists: { withScheduledPlayout: run => run(async ({ playlistId }) => {
      startsSent.push(playlistId);
      return { confirmed: true, message: 'Started.' };
    }) }, ...options,
  });
  function withDelayedRead() {
    const entered = gate();
    const release = gate();
    let first = true;
    const worker = createWorker({ schedule: { async get() {
      if (first) {
        first = false;
        entered.open();
        await release.waiting;
      }
      return schedule.get();
    } } });
    return { worker, reading: entered.waiting, resume: release.open };
  }
  return { clock, startsSent, createWorker, withDelayedRead, directory };
}

for (const workers of [1, 2]) {
  test(`a delayed 11:59 check retains noon and starts it once with ${workers} worker(s)`, async (t) => {
    const { clock, startsSent, createWorker, withDelayedRead } = await fixture(t, ['12:00']);
    const delayed = Array.from({ length: workers }, withDelayedRead);
    const earlier = delayed.map(({ worker }) => worker.tick());
    await Promise.all(delayed.map(({ reading }) => reading));
    clock.time = noon;
    const queued = delayed.map(({ worker }) => worker.tick());
    clock.time = noon + minute - 1;
    for (const [index, { worker, resume }] of delayed.entries()) {
      assert.equal(worker.tick(), queued[index]); // Duplicate checks of the same minute coalesce.
      resume();
    }
    await Promise.all([...earlier, ...queued]);
    assert.deepEqual(startsSent, ['12:00']);
    const restarted = createWorker();
    await restarted.tick();
    assert.deepEqual(startsSent, ['12:00']);
    assert.equal((await restarted.status()).state, 'started');
  });
}

test('expired minutes get persistent missed claims across workers and restarts', async (t) => {
  const { clock, startsSent, createWorker, withDelayedRead, directory } = await fixture(t, ['11:59', '12:00']);
  const delayed = [withDelayedRead(), withDelayedRead()];
  const earlier = delayed.map(({ worker }) => worker.tick());
  await Promise.all(delayed.map(({ reading }) => reading));
  clock.time = noon;
  const queued = delayed.map(({ worker }) => worker.tick());
  clock.time = noon + minute;
  const current = delayed.map(({ worker }) => worker.tick());
  delayed.forEach(({ resume }) => resume());
  await Promise.all([...earlier, ...queued, ...current]);

  const runs = join(directory, 'schedule-runs');
  const files = await readdir(runs);
  const records = await Promise.all(files.sort().map(async (name) => JSON.parse(await readFile(join(runs, name)))));
  assert.deepEqual(records.map(({ title, state }) => [title, state]), [['11:59', 'missed'], ['12:00', 'missed']]);
  const restarted = createWorker();
  assert.equal((await restarted.status()).state, 'missed');
  assert.match((await restarted.status()).message, /start minute has passed/);
  clock.time = noon; // Even a clock rollback into the start minute cannot replay a missed slot.
  await restarted.tick();
  assert.deepEqual(startsSent, []);
});

test('expiry during playlist preparation is visible as a missed start', async (t) => {
  const { clock, createWorker } = await fixture(t, ['12:00']);
  clock.time = noon;
  const worker = createWorker({ playlists: { withScheduledPlayout: run => run(async (input, { canStart }) => {
    assert.equal(canStart(), true);
    clock.time += minute;
    assert.equal(canStart(), false);
    return { missed: true, confirmed: false };
  }) } });
  await worker.tick();
  assert.equal((await createWorker().status()).state, 'missed');
});

async function slowPlayout(t, lostReply = false) {
  const { directory, clock, createWorker } = await fixture(t, []);
  clock.time = noon;
  const libraryPath = join(directory, 'music');
  await mkdir(libraryPath);
  const name = 'last-light.mp3';
  const song = join(libraryPath, name);
  await copyFile(new URL('../samples/' + name, import.meta.url), song);
  const stat = await lstat(song, { bigint: true });
  const track = { name, id: libraryFileId(name, stat), bytes: Number(stat.size) };
  const commit = createCommitQueue();
  const calls = [];
  const controls = createCommandReceipts(join(directory, 'commands.json'), commit, async (_, request) => {
    calls.push(request.action);
    if (lostReply) throw new Error('Lost Stop acknowledgement');
    return 'ok';
  }, () => clock.time);
  const recordings = createRecordings(directory, libraryPath);
  const copying = gate(), release = gate();
  let copies = 0;
  const playlists = createPlaylists({ directory, libraryPath, commit,
    listTracks: async () => ({ tracks: [track] }),
    command: async line => { calls.push(line.split(' ')[0]); return 'ok'; },
    recordings: { ...recordings, async pin(...args) {
      copies++;
      copying.open();
      await release.waiting;
      return recordings.pin(...args);
    } },
  });
  const { id } = await playlists.save({ name: 'Noon', trackIds: [track.id, track.id] });
  const schedule = { get: async () => ({
    timeZone: 'UTC', entries: [{ start: '12:00', title: 'Noon', playlistId: id }],
  }) };
  const worker = createWorker({ playlists, schedule });
  return { worker, playlists, playlistId: id, controls, calls, clock, directory, commit, copies: () => copies,
    copying: copying.waiting, release: release.open };
}

for (const lost of [false, true]) {
  test('Stop interrupts a blocked scheduled copy and cancels the claimed start' +
      (lost ? ' even with a lost acknowledgement' : ''), async t => {
    const s = await slowPlayout(t, lost);
    const run = s.worker.tick();
    await s.copying;
    let edit = false;
    const queued = s.commit(() => { edit = true; });
    const id = noon + '-' + randomUUID();
    try {
      const first = s.controls.start(id, { action: 'stop' });
      const retry = s.controls.start(id, { action: 'stop' });
      const result = await first;
      assert.equal(result.state, lost ? 'unconfirmed' : 'confirmed');
      assert.deepEqual(await retry, result);
      assert.deepEqual(s.calls, ['stop']);
      assert.equal(edit, false, 'other writers remain behind the playout lock');
    } finally {
      s.release();
      await Promise.all([run, queued]);
    }
    assert.equal(s.copies(), 1);
    const status = await s.worker.status();
    assert.equal(status.state, 'missed');
    assert.match(status.message, /cancelled by a Stop/);
    assert.deepEqual((await s.playlists.active()).tracks, []);
    assert.deepEqual(await readdir(join(s.directory, 'playout')), []);
    await s.worker.tick();
    assert.deepEqual(s.calls, ['stop']);
  });
}

test('the first slow copy crossing the deadline prevents starting the second one', async t => {
  const s = await slowPlayout(t);
  s.clock.time += minute - 1000;
  const run = s.worker.tick();
  await s.copying;
  s.clock.time += 4500;
  s.release();
  await run;
  assert.equal(s.copies(), 1);
  assert.equal((await s.worker.status()).state, 'missed');
  assert.deepEqual(s.calls, []);
});

test('duplicate and expired Stop requests cannot cancel a new scheduled start', async t => {
  const s = await slowPlayout(t);
  const stop = { action: 'stop' };
  const id = noon + '-' + randomUUID();
  await s.controls.start(id, stop);
  const run = s.worker.tick();
  await s.copying;
  try {
    assert.equal((await s.controls.start(id, stop)).state, 'confirmed');
    assert.equal((await s.controls.start((noon - minute) + '-' + randomUUID(), stop)).state, 'expired');
  } finally {
    s.release();
    await run;
  }
  assert.equal((await s.worker.status()).state, 'started');
  assert.deepEqual(s.calls, ['stop', 'tx.scheduled_start']);
});

test('a queued Stop takes precedence once scheduled preparation begins', async t => {
  const s = await slowPlayout(t);
  const run = s.playlists.withScheduledPlayout(activate =>
    activate({ playlistId: s.playlistId }, { deadline: noon + minute }));
  const stop = s.controls.start(noon + '-' + randomUUID(), { action: 'stop' });
  s.release();
  assert.equal((await run).missed, true);
  assert.equal((await stop).state, 'confirmed');
  assert.equal(s.copies(), 0);
  assert.deepEqual(s.calls, ['stop']);
});

test('an earlier manual Start cannot run after Stop when preparation completes', async t => {
  const s = await slowPlayout(t);
  const run = s.worker.tick();
  await s.copying;
  try {
    const start = s.controls.start(noon + '-' + randomUUID(), { action: 'start' });
    const stop = s.controls.start(noon + '-' + randomUUID(), { action: 'stop' });
    assert.equal((await stop).state, 'confirmed');
    assert.equal((await start).state, 'confirmed');
  } finally {
    s.release();
    await run;
  }
  assert.deepEqual(s.calls, ['start', 'stop']);
});
