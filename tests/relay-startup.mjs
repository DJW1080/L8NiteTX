import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';

const rate = 44100;
const mobile = '/radio-sync/mobile-' + 'a'.repeat(32);
const token = '?connection=' + 'b'.repeat(32);

function ffmpeg(args, input) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { input, maxBuffer: 8 << 20 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr.toString());
  return result.stdout;
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function station(t, handler, options) {
  const upstream = await listen(t, handler);
  const serve = createBroadcastSync(upstream + '/studio.ogg', options);
  const origin = await listen(t, (req, res) => serve(req, res, req.url.split('?')[0]));
  return path => fetch(origin + path, { signal: AbortSignal.timeout(20000) });
}

async function expectBackoff(get) {
  const deadline = performance.now() + 1900;
  while ((await get('/radio-sync')).status !== 503) {
    assert.ok(performance.now() < deadline, 'failed worker should be cooling down');
    await delay(50);
  }
}

describe('cold relay through the listener endpoints', { concurrency: true }, () => {
  it('drops excess Icecast history and keeps native audio, desktop, cues and spectrum on the same sample timeline', async t => {
    const ogg = ffmpeg(['-f', 'lavfi', '-i',
      'anullsrc=r=44100:cl=stereo:d=39[s];anoisesrc=r=44100:d=12:seed=51[n];[s][n]concat=n=2:v=0:a=1',
      '-ac', '2', '-sample_fmt', 's16', '-c:a', 'flac', '-f', 'ogg', 'pipe:1']);
    const pages = [];
    for (let pos = 0; pos < ogg.length;) {
      const table = ogg.subarray(pos + 27, pos + 27 + ogg[pos + 26]);
      const end = pos + 27 + table.length + table.reduce((a, b) => a + b, 0);
      pages.push({ end, at: Number(ogg.readBigInt64LE(pos + 6)) / rate });
      pos = end;
    }
    const burst = pages.findLast(page => page.at <= 33);
    assert.ok(burst.at > 30 && burst.end < 65536);
    const get = await station(t, async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/ogg' });
      res.write(ogg.subarray(0, burst.end));
      let sent = burst.end;
      const start = performance.now();
      for (const { end, at } of pages.slice(pages.indexOf(burst) + 1)) {
        await delay(Math.max(0, start + (at - burst.at) * 1000 - performance.now()));
        if (res.destroyed) return;
        res.write(ogg.subarray(sent, end));
        sent = end;
      }
      res.end();
    }, { readCues: async () => ({ session: 8, zero: 0, cues: [
      { sample: 0, title: 'Quiet' }, { sample: 39 * rate, title: 'Music' },
    ] }) });
    const started = performance.now();
    const phone = await get(mobile + '.flac' + token);
    assert.equal(phone.status, 200);
    const reader = phone.body.getReader();
    t.after(() => reader.cancel());
    const { value } = await reader.read();
    assert.ok(performance.now() - started < 11500, 'first audio must beat the proxy read deadline');
    assert.equal(Buffer.from(value).toString('ascii', 0, 4), 'fLaC');
    const clock = await (await get(mobile + '.json' + token)).json();
    const seq = Math.round((clock.mediaEpoch - clock.epoch) / 1000);
    assert.ok(seq >= clock.first && seq <= clock.last && seq > 18);
    assert.ok(Math.abs(clock.serverMs - clock.mediaEpoch) < 1100);
    assert.ok(clock.epoch + 1000 * clock.last - clock.serverMs <= 10500);
    for (const block of [seq, seq + 1]) {
      assert.equal((await get('/radio-sync/' + clock.generation + '/' + block + '.spectrum')).status, 200);
    }
    const chunks = [value];
    // A Fetch chunk may end inside a FLAC frame. Wait for one full noisy
    // second plus part of the next, independent of HTTP chunk boundaries.
    let length = value.length;
    while (length < 100000) {
      const next = await reader.read();
      assert.equal(next.done, false);
      chunks.push(next.value);
      length += next.value.length;
    }
    const desktop = await (await get('/radio-sync')).json();
    assert.equal(desktop.generation, clock.generation);
    assert.equal(desktop.epoch, clock.epoch);
    assert.ok(desktop.last >= 39);
    assert.deepEqual(desktop.tracks.map(cue => [cue.title, cue.startSample]), [['Quiet', 0], ['Music', 39 * rate]]);
    const base = '/radio-sync/' + desktop.generation + '/39.';
    assert.equal((await get(base + 'spectrum')).status, 200);
    const block = Buffer.from(await (await get(base + 'flac')).arrayBuffer());
    const decode = (data, duration) => ffmpeg(['-f', 'flac', '-i', 'pipe:0', '-t', String(duration),
      '-f', 's16le', 'pipe:1'], data);
    const pcm = decode(Buffer.concat(chunks), 40 - seq);
    const offset = (39 - seq) * rate * 4;
    assert.ok(pcm.subarray(0, offset).every(byte => !byte));
    assert.ok(pcm.subarray(offset).some(Boolean));
    assert.ok(decode(block, 1).equals(pcm.subarray(offset, offset + rate * 4)));
  });

  it('returns a retryable response before the proxy deadline if no complete segment arrives', async t => {
    const get = await station(t, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/ogg' });
      // Keep the socket active without ever completing an Ogg page.
      const trickle = setInterval(() => res.write('OggS'), 500);
      res.once('close', () => clearInterval(trickle));
    });
    const started = performance.now();
    const response = await get(mobile + '.flac' + token);
    assert.ok(performance.now() - started < 11500, 'retry response must beat the proxy read deadline');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '2');
    assert.equal(await response.text(), '');
    await expectBackoff(get);
  });

  it('returns 503 for a join on a stalled live relay even after the decoder produced a segment', async t => {
    const partial = ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=r=44100:d=4:seed=3',
      '-c:a', 'flac', '-f', 'ogg', 'pipe:1']);
    const get = await station(t, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/ogg' });
      res.write(partial);
      const trickle = setInterval(() => res.write('OggS'), 500);
      res.once('close', () => clearInterval(trickle));
    });
    const started = performance.now();
    const waiting = get(mobile + '.flac' + token + '&attempt=1&align=150');
    await delay(1500);
    const first = await (await get('/radio-sync')).json();
    assert.ok(first.last >= 0, 'decoder produced an initial block');
    const response = await waiting;
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '2');
    assert.ok(performance.now() - started < 17500);
    await expectBackoff(get);
  });
});
