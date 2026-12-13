import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { after } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { audioFileFingerprint } from '../admin/audio-tags.mjs';
import { createHistoryArtwork } from '../admin/history-artwork.mjs';
import { measureLevels } from '../admin/library-levels.mjs';
import { createLibraryMetadata } from '../admin/library-metadata.mjs';
import { createOperations } from '../admin/operations.mjs';
import { libraryFileId } from '../admin/playlist-recordings.mjs';

const info = path => lstat(path, { bigint: true });
const roots = [];
after(async () => {
  if (!roots.length) return;
  await wait(1400); // Allow the background loudness cache to finish its deferred write.
  await Promise.all(roots.map(path => rm(path, { recursive: true, force: true })));
});
function upload(bytes, name = 'audio.flac') {
  const req = Readable.from([bytes]);
  req.headers = { 'content-type': 'application/octet-stream', 'x-track-name': name };
  return req;
}

function audio(path, source = 'sine=duration=2', metadata = {}) {
  const tags = Object.entries(metadata).flatMap(([key, value]) => ['-metadata', key + '=' + value]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, ...tags, path]);
  return readFile(path);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'l8-library-'));
  roots.push(root);
  const music = join(root, 'music'), staging = join(root, 'uploads'), lists = join(root, 'playlists');
  await Promise.all([music, staging, lists].map(path => mkdir(path)));
  const radio = { selection: { id: '', revision: '', repeat: true }, status: 'rotation' };
  const controlSocket = join(root, 'control.sock');
  const socket = createServer(connection => connection.once('data', async data => {
    const command = data.toString().trim();
    if (command === 'tx.playlist') radio.selection = JSON.parse(await readFile(join(lists, 'active.json')));
    if (command === 'tx.sync_library') await radio.refresh?.();
    const reply = command === 'tx.selection' ? JSON.stringify(radio.selection) : command === 'tx.status' ? radio.status : 'ok';
    connection.end(reply + '\nEND\n');
  }));
  socket.listen(controlSocket);
  await once(socket, 'listening');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const ops = createOperations({ libraryPath: music, controlSocket });
  async function add(name, bytes) {
    const path = join(music, name);
    await writeFile(path, bytes);
    const stats = await info(path);
    return { name, id: libraryFileId(name, stats), source: audioFileFingerprint(stats) };
  }
  return { root, music, staging, lists, ops, radio, add };
}

test('last playable item is protected during concurrent selection, repeats, aliases and scheduled playout', async t => {
  const { ops, root, music, radio, add } = await fixture(t);
  const bytes = await audio(join(root, 'tone.flac'));
  const one = await add('one.flac', bytes);
  const two = await add('two.flac', bytes);
  const { id } = await ops.playlists.save({ name: 'Repeats', trackIds: [one.id, one.id] });
  const play = ops.playlists.activate({ playlistId: id });
  const deletion = ops.remove(one.id);
  await assert.rejects(deletion, /last playable/);
  assert.equal((await play).confirmed, true);
  for (const pin of radio.selection.tracks) assert.deepEqual(await readFile(pin), bytes);
  const { id: pair } = await ops.playlists.save({ name: 'Independent', trackIds: [one.id, two.id] });
  await ops.playlists.activate({ playlistId: pair });
  const confirmed = radio.selection;
  radio.selection = null;
  await assert.rejects(ops.remove(one.id), /unconfirmed/);
  radio.selection = confirmed;
  await ops.remove(one.id);
  await assert.rejects(lstat(join(music, one.name)), { code: 'ENOENT' });
  await assert.rejects(lstat(confirmed.tracks[0]), { code: 'ENOENT' });
  assert.deepEqual(await readFile(confirmed.tracks[1]), bytes);
  await assert.rejects(ops.remove(two.id), /last playable/);
  await ops.playlists.activate({ playlistId: null });
  await add('empty.flac', bytes.subarray(0, 100));
  await assert.rejects(ops.remove(two.id), /last playable/);
  radio.status = 'stopped';
  await assert.rejects(ops.remove(two.id, async () => ({ entries: [{ title: 'Morning', playlistId: id }] })), /Morning/);
  await ops.remove(two.id);
});

test('recovery removes abandoned uploads and published links without touching active uploads or unrelated files', async t => {
  const { root, music, staging, ops, radio, add } = await fixture(t);
  const bytes = await audio(join(root, 'tone.flac'));
  const old = await add('old.flac', bytes);
  const abandoned = await mkdtemp(join(staging, 'track-'));
  const linked = await mkdtemp(join(staging, 'track-'));
  const foreign = await mkdtemp(join(staging, 'other-'));
  await writeFile(join(abandoned, 'audio.mp3'), 'partial');
  await link(join(music, old.name), join(linked, 'audio.flac'));
  await writeFile(join(foreign, 'audio.mp3'), 'keep');
  await symlink(foreign, join(staging, 'track-abc123'));
  await writeFile(join(linked, 'notes'), 'keep');
  let pause, resume;
  const reading = new Promise(resolve => { pause = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const req = Readable.from((async function* () { yield bytes; pause(); await gate; })());
  req.headers = upload(bytes).headers;
  const inFlight = ops.upload(req);
  await reading;
  await ops.recoverDeletions();
  assert.equal((await lstat(join(music, old.name))).nlink, 1);
  await assert.rejects(lstat(abandoned), { code: 'ENOENT' });
  assert.deepEqual(await readdir(linked), ['notes']);
  assert.deepEqual(await readdir(foreign), ['audio.mp3']);
  radio.refresh = async () => {
    assert.equal((await lstat(join(music, 'audio.flac'))).nlink, 1);
    assert.equal((await readdir(staging)).length, 3);
  };
  resume();
  assert.equal((await inFlight).rotationConfirmed, true);
  await ops.remove(old.id);
  assert.deepEqual(await readdir(music), ['audio.flac']);
});

test('full decoding rejects empty, truncated and corrupt audio while accepting silence, MP3, M4A and FLAC', async t => {
  const { root, ops, music, staging } = await fixture(t);
  const bytes = await audio(join(root, 'tone.flac'));
  let offset = 4, last;
  do {
    last = bytes[offset] & 128;
    offset += 4 + bytes.readUIntBE(offset + 1, 3);
  } while (!last);
  const corrupt = Buffer.from(bytes);
  corrupt[offset + 50] ^= 0x4;
  for (const sample of [bytes.subarray(0, offset), bytes.subarray(0, bytes.length - 100), corrupt]) {
    await assert.rejects(ops.upload(upload(sample)), { status: 422 });
    const path = join(root, 'invalid.flac');
    await writeFile(path, sample);
    await assert.rejects(measureLevels(path));
  }
  assert.deepEqual(await readdir(music), []);
  assert.deepEqual(await readdir(staging), []);
  for (const name of ['silence.flac', 'tone.mp3', 'tone.m4a']) {
    const path = join(root, name);
    const file = await audio(path, name.startsWith('silence') ? 'anullsrc=d=2' : undefined);
    assert.equal((await ops.upload(upload(file, name))).track.name, name);
    if (name.startsWith('silence')) assert.equal((await measureLevels(path)).truePeak, null);
  }
});

test('bounded tag reads recover after a transient error and preserve artwork ambiguity checks', async t => {
  const { root, music, add } = await fixture(t);
  const large = await audio(join(root, 'large.flac'), undefined, { title: 'Track', artist: 'Artist', album: 'Music',
    track: '3/10', disc: '2', comment: 'x'.repeat(70000), lyrics: 'y'.repeat(70000) });
  const other = await audio(join(root, 'other.flac'), undefined, { title: 'Other', artist: 'Band' });
  const tracks = [await add('large.flac', large), await add('other.flac', other)];
  let retry = true, now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const library = createLibraryMetadata(music, path => {
    if (retry && path.endsWith('large.flac')) throw new Error('temporary error');
    return info(path);
  });
  async function collect() {
    for (let i = 0; i < 100; i++) {
      const result = library.describe(tracks);
      if (!result.metadataPending) return result.tracks[0];
      await wait(25);
    }
    assert.fail('Tag scan did not finish');
  }
  assert.equal((await collect()).title, undefined);
  retry = false;
  now += 31000;
  const track = await collect();
  assert.deepEqual([track.title, track.artist, track.album, track.trackNumber, track.discNumber], ['Track', 'Artist', 'Music', 3, 2]);
  const artwork = { forTrack: async () => '/radio-artwork/' + 'a'.repeat(64) + '.jpg' };
  const history = createHistoryArtwork({ libraryPath: music, listTracks: async () => ({ tracks }), artwork });
  const entries = [{ title: 'Other', artist: 'Band', endedAt: new Date().toISOString() }];
  assert.equal((await history.recover(entries)).length, 1);
  tracks.push(await add('duplicate.flac', other));
  assert.deepEqual(await history.recover(entries), []);
});

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});

test('returning to Library refreshes a second editor’s changes, retaining search and clamping only an empty page', {
  skip: playwright ? false : 'requires Playwright and Chrome',
}, async t => {
  const browser = await playwright.chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const modules = ['library.js', 'studio-pages.js', 'transmit-api.js', 'upload.js', 'track-search.js', 'pagination.js'];
  const track = id => ({ id: String(id), name: 'Jazz ' + id + '.flac', bytes: 4096, levels: { state: 'failed' } });
  const tracks = Array.from({ length: 11 }, (_, i) => track(i + 1));
  await context.route('http://station.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const name = path.split('/').at(-1);
    if (path === '/transmit') return route.fulfill({ contentType: 'text/html', body: dashboard });
    if (path === '/transmit/library') return route.fulfill({ json: { tracks, maxBytes: 1000 } });
    if (path === '/transmit/playlists') return route.fulfill({ json: { memberships: {} } });
    if (path === '/transmit/library/11' && route.request().method() === 'DELETE') {
      tracks.splice(tracks.findIndex(item => item.id === '11'), 1);
      return route.fulfill({ json: { message: 'Deleted.' } });
    }
    const body = modules.includes(name) ? await readFile(new URL('../public/assets/' + name, import.meta.url)) : '';
    return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body });
  });
  async function open() {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto('http://station.test/transmit#library');
    await page.locator('[data-library-search]').fill('jazz');
    await page.locator('[data-library-sort]').selectOption('title');
    await page.locator('[data-library-pager]').getByText('Next').click();
    await page.getByText('Jazz 11', { exact: true }).waitFor();
    return page;
  }
  const first = await open();
  await first.locator('a[href="#playlist"]').click();
  const second = await open();
  await second.locator('[data-remove-track="11"]').click();
  await second.locator('[data-operation-confirm]').click();
  await second.getByText('Jazz 1', { exact: true }).waitFor();
  await first.locator('a[href="#library"]').click();
  await first.getByText('Jazz 1', { exact: true }).waitFor();
  assert.equal(await first.locator('[data-library-search]').inputValue(), 'jazz');
  assert.equal(await first.locator('[data-library-sort]').inputValue(), 'title');
  tracks.push(track(12));
  await first.evaluate(() => window.dispatchEvent(new Event('focus')));
  await first.locator('[data-library-pager]').getByText('Next').click();
  tracks.push(track(13));
  await first.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await first.getByText('Jazz 13', { exact: true }).waitFor();
  assert.equal(await first.locator('[data-library-pager] span').textContent(), 'Page 2 of 2');
});
