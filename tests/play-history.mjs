import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createArtwork } from '../admin/artwork.mjs';
import { createPlayHistory } from '../admin/play-history.mjs';

const session = 1700000000;
const iso = seconds => new Date((session + seconds) * 1000).toISOString();
const zero = 4410;
const mark = (seconds, title, path) => ({ sample: zero + Math.round(seconds * 44100), title, path });
const journal = (cues, closedAt) => ({ session, zero, cues: [...cues].reverse(), closedAt });
async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('short jingles, same-tag replays and an untagged live takeover end on their source sample', async t => {
  const directory = await directoryFor(t);
  let history = createPlayHistory({ directory });
  const cues = [mark(-2, 'Before connection'), mark(-.05, 'Arrival', '/music/a.flac'),
    mark(0.3, 'Ident'), mark(0.45, 'Arrival', '/music/b.flac'), mark(.8, 'Arrival', '/music/c.flac'),
    mark(1.9, null), mark(2.2, 'DJ - Cut')];
  await history.observeJournal(journal(cues.slice(0, 2)));
  const [beforeArtwork] = await history.missingArtwork();
  await history.observeJournal(journal(cues));
  const artworks = (await history.missingArtwork()).filter(track => track.path);
  assert.equal(artworks.length, 3);
  assert.equal(artworks.at(-1).key, beforeArtwork.key);
  const artworkId = 'b'.repeat(64);
  await history.rememberArtwork([{ ...beforeArtwork, artworkId }]);
  const closed = journal(cues, session + 2.9);
  await history.observeJournal([closed]);
  history = createPlayHistory({ directory });
  await history.observeJournal([closed]);
  const after = await history.get();
  assert.deepEqual(after, [
    { title: 'Cut', artist: 'DJ', endedAt: iso(2.9) },
    { title: 'Arrival', artist: '', endedAt: iso(1.9) },
    { title: 'Arrival', artist: '', endedAt: iso(.8) },
    { title: 'Ident', artist: '', endedAt: iso(.45) },
    { title: 'Arrival', artist: '', endedAt: iso(.3), artworkId },
  ]);
  const reconnect = { ...journal([mark(-.05, 'Arrival'), mark(.25, 'Next')]), session: session + 12 };
  await history.observeJournal([closed, reconnect]);
  assert.deepEqual((await history.get()).slice(1), after);
  assert.equal((await history.get())[0].endedAt, iso(12.25));
});

test('v1 history survives upgrade and recovered source marks replace provisional status samples', async t => {
  const directory = await directoryFor(t);
  const old = { title: 'Archive', artist: 'DJ', endedAt: iso(-20), artworkId: 'a'.repeat(64) };
  await writeFile(join(directory, 'play-history.json'), JSON.stringify({ version: 1, recent: [old], active: null }));
  let history = createPlayHistory({ directory });
  assert.equal(await history.observeJournal(null), false);
  const status = title => ({ state: 'on-air', title, startedAt: iso(0) });
  await history.observe(status('Track One'), { elapsed: 2, path: '/music/one.flac' }, (session + 2) * 1000);
  await history.observe(status('Track Two'), { elapsed: 1 }, (session + 5) * 1000);
  assert.equal((await history.get())[0].endedAt, iso(4));
  const cues = [mark(-.05, 'Track One'), mark(3, 'Ident'), mark(3.25, 'Track Two')];
  await history.observeJournal(journal(cues));
  await history.observe(status('Track Three'), { elapsed: .2 }, (session + 8) * 1000);
  assert.equal((await history.get())[0].endedAt, iso(7.8));
  history = createPlayHistory({ directory });
  await history.observeJournal(journal([...cues, mark(7.5, 'Track Three')]));
  assert.deepEqual((await history.get()).map(track => [track.title, track.endedAt]), [
    ['Track Two', iso(7.5)], ['Ident', iso(3.25)], ['Track One', iso(3)], ['Archive', iso(-20)],
  ]);
  assert.equal(JSON.parse(await readFile(join(directory, 'play-history.json'))).sampled, undefined);
});

test('the service persists the next transition while a cover for the previous track is still loading', async t => {
  const { createAdminHandler } = await import('../admin/server.mjs');
  const directory = await directoryFor(t);
  const artworkId = 'c'.repeat(64);
  let snapshot = journal([mark(0, 'Slow cover', '/music/slow.flac')]);
  let finishCover, startedCover;
  const coverStarted = new Promise(resolve => { startedCover = resolve; });
  let nextPoll, polled;
  const scheduled = new Promise(resolve => { polled = resolve; });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (callback.name !== 'observeBroadcast') return timer(callback, delay, ...args);
    nextPoll = callback;
    polled();
    return { unref() {} };
  });
  createAdminHandler({ programDirectory: directory, runStudio: false, monitorHistory: true,
    operations: { broadcastCues: () => snapshot, artwork: { sourceAt: () => artworkId, forTrack: (_path, options) => {
      assert.equal(options.persist, true);
      startedCover();
      return new Promise(resolve => { finishCover = resolve; });
    } } } });
  await Promise.all([coverStarted, scheduled]);
  snapshot = journal([mark(0, 'Slow cover', '/music/slow.flac'), mark(.15, 'Ident'), mark(.28, null)]);
  await nextPoll();
  const read = () => createPlayHistory({ directory }).get();
  assert.deepEqual((await read()).map(track => track.endedAt), [iso(.28), iso(.15)]);
  finishCover('/radio-artwork/' + artworkId + '.jpg');
  const deadline = performance.now() + 2000;
  while ((await read())[1].artworkId !== artworkId && performance.now() < deadline) {
    await new Promise(resolve => timer(resolve, 10));
  }
  assert.equal((await read())[1].artworkId, artworkId);
});

test('history retries match the original file after restart and skip reused paths and unverified legacy paths', async t => {
  const { createAdminHandler } = await import('../admin/server.mjs');
  const directory = await directoryFor(t);
  const music = join(directory, 'music');
  await mkdir(music);
  const stable = join(music, 'stable.mp3');
  const reused = join(music, 'song.mp3');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'samples/last-light.mp3',
    '-i', 'public/assets/station-cover.jpg', '-map', '0:a', '-map', '1:v', '-c', 'copy',
    '-disposition:v', 'attached_pic', stable]);
  await copyFile('samples/last-light.mp3', reused);
  const artwork = createArtwork(music, { cacheDirectory: join(directory, 'covers') });
  const start = Math.ceil(Date.now() / 1000) + 1;
  const source = { session: start, zero, cues: [mark(2, 'Original', reused), mark(0, 'Stable', stable)],
    closedAt: start + 3 };
  const history = createPlayHistory({ directory, artwork });
  await history.observeJournal(source);
  const file = join(directory, 'play-history.json');
  const old = JSON.parse(await readFile(file));
  old.recent.unshift({ title: 'Legacy', artist: 'Artist', path: stable, endedAt: iso(-1) });
  await writeFile(file, JSON.stringify(old));
  await copyFile(stable, reused);
  assert.ok(await artwork.forTrack(reused), 'the replacement has a usable cover');
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) =>
    fn.name === 'observeBroadcast' || fn.name === 'recoverHistoryCovers' ? { unref() {} } : timer(fn, delay, ...args));
  let unverified;
  createAdminHandler({ programDirectory: directory, runStudio: false, monitorHistory: true,
    operations: { broadcastCues: () => source, artwork, historyArtwork: { recover(entries) {
      unverified = entries.filter(entry => entry.path);
      return [];
    } } } });
  const read = () => createPlayHistory({ directory }).get();
  const deadline = performance.now() + 3000;
  while (!(await read()).at(-1).artworkId && performance.now() < deadline) {
    await new Promise(resolve => timer(resolve, 10));
  }
  const rows = await read();
  assert.equal(rows[0].artworkId, undefined);
  assert.equal(rows[1].artworkId, undefined);
  assert.match(rows[2].artworkId, /^[0-9a-f]{64}$/);
  assert.deepEqual(unverified, []);
  assert.deepEqual(Object.keys(rows[1]).sort(), ['artist', 'endedAt', 'title']);
  assert.equal(await artwork.sourceAt(reused, session * 1000), null, 'a missed historical cue predates the new file');
});

test('status observations retain the original fingerprint and discard late mismatched cover results', async t => {
  const directory = await directoryFor(t);
  const first = '1'.repeat(64), second = '2'.repeat(64);
  let source = first;
  const history = createPlayHistory({ directory, artwork: { sourceAt: () => source } });
  const status = { state: 'on-air', title: 'Track' };
  const current = { path: '/music/song.mp3', elapsed: 1 };
  await history.observe(status, current);
  source = second;
  await history.observe(status, current);
  await history.observe({ state: 'off-air' });
  const [track] = await history.missingArtwork();
  assert.equal(track.artworkSource, first);
  await history.rememberArtwork([{ ...track, artworkId: second }]);
  assert.equal((await history.get())[0].artworkId, undefined);
  await history.rememberArtwork([{ ...track, artworkId: first }]);
  assert.equal((await history.get())[0].artworkId, first);
});
