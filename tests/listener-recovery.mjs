import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, get } from 'node:http';
import { extname, join } from 'node:path';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';
import { createAudienceHistory } from '../admin/audience-history.mjs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Set L8NITE_PLAYWRIGHT to an installed Playwright entry point on machines
// that keep browser QA dependencies outside the station (which ships no npm dependencies).
const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
const options = { skip: playwright ? false : 'requires Playwright and Chrome for native FLAC', timeout: 75000 };
const publicFiles = new URL('../public/', import.meta.url);

async function openStation(t, handle = () => false, device = 'Pixel 7') {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (handle(path, response, request)) return;
    const json = {
      '/radio-status': { icestats: { source: { mount: '/studio.ogg', title: 'Recovery test' } } },
      '/radio-program': { recentlyPlayed: [] }, '/radio-now-playing': {}, '/radio-visit': {},
    }[path];
    if (json) return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    try {
      const file = new URL('.' + (path === '/' ? '/index.html' : path), publicFiles);
      if (!file.href.startsWith(publicFiles.href)) throw new Error();
      const content = await readFile(file);
      const mime = { '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html',
        '.css': 'text/css', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' }[extname(file.pathname)];
      response.writeHead(200, { 'Content-Type': mime || 'application/octet-stream' }).end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await playwright.chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
  t.after(() => browser.close());
  const page = await browser.newPage(playwright.devices[device]);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return { page, origin: 'http://127.0.0.1:' + server.address().port };
}

test('station settings exhaust a bounded retry budget and a manual retry starts one status poll', options, async t => {
  let requests = 0;
  let recover;
  let status;
  let polls = 0;
  const { page, origin } = await openStation(t, (path, response) => {
    if (path === '/station.json') {
      requests++;
      if (requests <= 5) response.writeHead(503).end();
      else recover = () => response.end(JSON.stringify({ mode: 'live', mount: '/studio.ogg', statusUrl: './radio-status' }));
      return true;
    }
    if (path === '/radio-status') {
      polls++;
      status = () => response.end(JSON.stringify({ icestats: { source: { mount: '/studio.ogg' } } }));
      return true;
    }
  });
  await page.clock.install();
  await page.goto(origin);
  const retry = page.locator('#listen').getByRole('button', { name: 'Retry station settings' });
  // Each retry is scheduled after the previous fetch has settled.
  await retry.waitFor();
  for (const [i, backoff] of [1000, 2000, 4000, 8000].entries()) {
    await page.clock.fastForward(backoff);
    await page.waitForFunction(() => !document.querySelector('[data-retry]').disabled);
    assert.equal(requests, i + 2);
  }
  await page.clock.fastForward(60000);
  assert.equal(requests, 5);
  await retry.click();
  const wake = () => page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await wake();
  assert.equal(requests, 6, 'one settings fetch while the manual retry is pending');
  const statusRequest = page.waitForRequest(request => request.url().endsWith('/radio-status'));
  recover();
  await statusRequest;
  await page.waitForFunction(() => !document.querySelector('[data-play]').disabled);
  await wake();
  await wake();
  assert.equal(polls, 1, 'one pending status fetch across repeated visibility/page restore events');
  status();
  await page.getByText('On air', { exact: true }).waitFor();
  assert.equal(await retry.isVisible(), false);
});

function flac(seconds) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=44100', '-ac', '2', '-t', String(seconds),
    '-c:a', 'flac', '-sample_fmt', 's16', '-frame_size', '4410', '-f', 'flac', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

test('repeated native failures in the background stop at the retry limit', options, async t => {
  const { page, origin } = await openStation(t);
  await page.addInitScript(() => {
    window.playAttempts = 0;
    HTMLMediaElement.prototype.play = () => {
      window.playAttempts++;
      return Promise.reject(new DOMException('Synthetic transport failure', 'NetworkError'));
    };
  });
  await page.clock.install();
  await page.goto(origin);
  await page.getByText('On air', { exact: true }).waitFor();
  await page.locator('#listen [data-play]').click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  for (const [i, backoff] of [1000, 2000, 4000, 8000].entries()) {
    await page.clock.fastForward(backoff);
    assert.equal(await page.evaluate(() => window.playAttempts), i + 2);
  }
  await page.clock.fastForward(60000);
  assert.equal(await page.evaluate(() => window.playAttempts), 5);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#listen').getByRole('button', { name: 'Retry live audio' }).waitFor();
  assert.equal(await page.evaluate(() => window.playAttempts), 5);
});

test('two consecutive stalled native joins expose Retry after one automatic reconnect', options, async t => {
  const { page, origin } = await openStation(t, (path, response) => {
    if (!path.endsWith('.flac')) return false;
    response.writeHead(200, { 'Content-Type': 'audio/flac' });
    response.flushHeaders();
    return true;
  });
  await page.addInitScript(() => {
    window.players = [];
    HTMLMediaElement.prototype.play = function() {
      window.players.push(this);
      return new Promise(() => {});
    };
  });
  await page.clock.install();
  await page.goto(origin);
  const main = page.locator('#listen');
  const retry = main.locator('[data-retry=""]');
  await main.locator('[data-play]').click();
  for (let i = 0; i < 2; i++) {
    await page.clock.fastForward(20000);
    await page.clock.fastForward(1000);
    assert.equal(await page.evaluate(() => window.players.length), i * 2 + 2);
    assert.equal(await retry.isVisible(), false);
    await page.clock.fastForward(20000);
    assert.equal(await retry.isVisible(), true);
    await page.clock.fastForward(60000);
    assert.equal(await page.evaluate(() => window.players.length), i * 2 + 2, 'waits for a tap');
    if (!i) await retry.click();
  }
  assert.equal(await page.evaluate(() => new Set(window.players).size), 1);
  assert.equal(await page.evaluate(() => window.players[0].hasAttribute('src')), false);
});

test('a phone recovers settings and native FLAC, honors Stop, and accepts a gesture after OS rejection', options, async t => {
  const short = flac(3), long = flac(90);
  const streams = new Map();
  const timeReads = new Map();
  const listenerIds = [];
  const streamAttempts = new Map();
  let interrupt;
  let settings = 0;
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (path === '/station.json' && ++settings === 1) { response.writeHead(503).end(); return true; }
    const match = path.match(/^\/radio-sync\/mobile-([a-f0-9]{32})\.(flac|json)$/);
    if (!match) return false;
    const [, listener, extension] = match;
    const query = new URL(request.url, 'http://localhost').searchParams;
    const id = query.get('connection');
    assert.match(id, /^[a-f0-9]{32}$/);
    if (extension === 'json') {
      const mediaEpoch = streams.get(id);
      if (mediaEpoch) timeReads.set(id, query.get('attempt'));
      response.end(JSON.stringify({ mediaEpoch: mediaEpoch ?? null, serverMs: Date.now() }));
    } else {
      listenerIds.push(listener);
      // Some native decoders repeat an identical HTTP request after losing a socket.
      streamAttempts.set(id, query.get('attempt'));
      streams.set(id, Date.now());
      response.writeHead(200, { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'none' });
      // Exercise both a clean end and a destroyed socket, as on relay exit.
      if (streams.size === 1) response.end(short);
      else if (streams.size === 2) {
        response.write(short);
        interrupt = () => response.destroy();
      }
      else response.write(long);
    }
    return true;
  });
  await page.addInitScript(() => {
    window.attempts = [];
    window.disconnects = [];
    window.Audio = class extends Audio {
      play() {
        window.attempts.push(this);
        window.disconnects.push(this.onended);
        if (window.blockNextPlay) {
          window.blockNextPlay = false;
          return Promise.reject(new DOMException('Synthetic OS gesture requirement', 'NotAllowedError'));
        }
        return super.play();
      }
    };
    const media = navigator.mediaSession;
    window.mediaActions = {};
    const register = media.setActionHandler.bind(media);
    media.setActionHandler = (action, handler) => {
      window.mediaActions[action] = handler;
      register(action, handler);
    };
  });
  await page.goto(origin);
  assert.equal(new URL(page.url()).origin, origin);
  assert.equal(await page.title(), 'L8Nite TX — Live Online Radio');
  await page.locator('#listen').getByRole('button', { name: 'Retry station settings' }).waitFor();
  await page.getByText('On air', { exact: true }).waitFor();
  assert.equal(settings, 2);
  const main = page.locator('#listen');
  const play = main.locator('[data-play]');
  await play.click();
  const playing = attempt => page.waitForFunction(n => {
    const audio = window.attempts[n - 1];
    return audio && !audio.paused && audio.currentTime > .12;
  }, attempt);
  await playing(1);
  await play.click();
  await page.getByRole('dialog').waitFor();
  await playing(2);
  assert.equal(streams.size, 2, 'only the original stream and its replacement started');
  const secondId = [...streams.keys()][1];
  for (let i = 0; i < 25 && !timeReads.has(secondId); i++) await delay(100);
  assert.equal(timeReads.get(secondId), '2', 'replacement samples its own relay anchor');
  await page.waitForFunction(epoch => Math.abs(Date.now() - epoch - 1000 * window.attempts[1].currentTime) < 200,
    streams.get(secondId));
  const restored = await page.evaluate(() => {
    const [first, second] = window.attempts;
    window.disconnects[0]();
    return { reused: first === second, volume: second.volume,
      dialog: document.querySelector('dialog').open, state: navigator.mediaSession.playbackState,
      sources: [...new Set(window.attempts)].filter(audio => audio.hasAttribute('src')).length };
  });
  assert.deepEqual(restored, { reused: true, volume: .3, dialog: true, state: 'playing', sources: 1 });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForFunction(() => window.attempts[1].volume === .7);
  await main.locator('[data-mute]').click();
  await page.evaluate(() => { window.blockNextPlay = true; });
  interrupt();
  const retry = main.getByRole('button', { name: 'Retry live audio' });
  await retry.waitFor().catch(async error => {
    t.diagnostic(await page.locator('#listen [data-message]').textContent());
    t.diagnostic(JSON.stringify(await page.evaluate(() => window.attempts.map(audio => ({
      time: audio.currentTime, paused: audio.paused, ended: audio.ended, error: audio.error?.code,
      network: audio.networkState, ready: audio.readyState, source: audio.getAttribute('src'),
    })))));
    throw error;
  });
  assert.equal(await page.evaluate(() => window.attempts.length), 3);
  await retry.click();
  await playing(4);
  assert.equal(await page.evaluate(() => window.attempts.at(-1).muted), true);
  await play.click();
  await page.evaluate(() => window.attempts.at(-1).dispatchEvent(new Event('ended')));
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
  await delay(2200);
  assert.equal(await page.evaluate(() => window.attempts.length), 4, 'Stop canceled the queued reconnect');
  assert.equal(await play.getAttribute('aria-label'), 'Play');
  await page.evaluate(() => window.mediaActions.play());
  await playing(5);
  assert.equal(streams.size, 4, 'each successful transport gets its own timing anchor');
  assert.deepEqual([...streamAttempts.values()], ['1', '2', '4', '1'], 'OS rejection consumes an attempt, Stop resets the counter');
  assert.equal(await page.evaluate(() => new Set(window.attempts.slice(0, 4)).size), 1);
  assert.equal(await page.evaluate(() => window.attempts[4] !== window.attempts[0]), true);
  assert.equal(new Set(listenerIds.slice(0, -1)).size, 1, 'automatic and manual retries reuse the listening session');
  assert.notEqual(listenerIds.at(-1), listenerIds[0], 'Play after Stop starts a new tune-in');
  await page.evaluate(() => window.mediaActions.pause());
  assert.equal(await play.getAttribute('aria-label'), 'Play');
  assert.equal(await page.evaluate(() => window.attempts.filter(audio => !audio.paused).length), 0);
});

test('a native retry after 503 keeps its unlocked element and stereo balance despite a late rejection', options, async t => {
  const programme = flac(30);
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (!path.endsWith('.flac')) return false;
    if (new URL(request.url, 'http://localhost').searchParams.get('attempt') === '1') {
      response.writeHead(503).end();
    } else {
      response.writeHead(200, { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'none' });
      response.write(programme);
    }
    return true;
  });
  await page.addInitScript(() => {
    document.cookie = 'l8nite-balance=1; path=/';
    localStorage.setItem('l8nite-tx-balance', '0.25');
    const create = AudioContext.prototype.createMediaElementSource;
    window.sources = [];
    AudioContext.prototype.createMediaElementSource = function(element) {
      window.sources.push(element);
      window.context = this;
      return create.call(this, element);
    };
    window.Audio = class extends Audio {
      play() {
        if (!window.unlocked) {
          window.unlocked = this;
          // Let the media error start recovery while the first play promise remains pending.
          super.play().catch(() => {});
          return new Promise((_, reject) => {
            window.rejectFirst = () => reject(new DOMException('Old request', 'AbortError'));
          });
        }
        if (this !== window.unlocked) return Promise.reject(new DOMException('Tap required', 'NotAllowedError'));
        return super.play();
      }
    };
  });
  await page.goto(origin);
  const play = page.locator('#listen [data-play]');
  await play.click();
  await page.waitForFunction(() => window.unlocked?.currentTime > 0.1 && window.sources.length > 0);
  const position = await page.evaluate(() => {
    window.rejectFirst();
    return window.unlocked.currentTime;
  });
  await page.waitForFunction(pos => window.unlocked.currentTime > pos + 0.3, position);
  assert.equal(await play.getAttribute('data-state'), 'playing');
  assert.equal(await page.evaluate(() => window.sources.length), 1);
  assert.equal(await page.locator('.balance-reading output').innerText(), '25% right');
  await play.click();
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
  await page.waitForFunction(() => window.context.state === 'closed' && !window.unlocked.hasAttribute('src'));
});


test('the mobile player replaces its occupied relay slot and counts one tune-in across a network change', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-phone-relay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'programme.flac');
  await writeFile(source, flac(22));
  const relay = createBroadcastSync(source, { maxMobile: 1, maxMobilePerAddress: 1 });
  let sampleTime = Date.now();
  const stats = createAudienceHistory({ directory: dir, syncAudience: relay.audience, now: () => sampleTime,
    listenerTelemetry: { get: () => ({ listeners: [] }) } });
  const transports = [];
  const service = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    return relay(req, res, url.pathname, { address: transports.length < 2 ? 'wifi' : 'cellular' });
  });
  await new Promise(r => service.listen(0, '127.0.0.1', r));
  t.after(() => { service.closeAllConnections(); return new Promise(r => service.close(r)); });
  const upstream = 'http://127.0.0.1:' + service.address().port;
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (!path.startsWith('/radio-sync')) return false;
    if (path.endsWith('.flac')) transports.push(new URL(request.url, upstream));
    // Keep the old upstream socket alive after the simulated handset disconnects.
    // The relay must admit and retire it itself while the single slot is occupied.
    get(upstream + request.url, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
      response.once('close', () => { incoming.unpipe(response); incoming.resume(); });
    }).on('error', () => response.destroy());
    return true;
  });
  await page.addInitScript(() => {
    window.receivers = [];
    window.Audio = class extends Audio {
      play() { window.receivers.push(this); return super.play(); }
    };
  });
  await page.goto(origin);
  await page.getByText('On air', { exact: true }).waitFor();
  await page.locator('#listen [data-play]').click();
  const playing = n => page.waitForFunction(i => {
    const player = window.receivers[i];
    return player && !player.paused && player.currentTime > .2;
  }, n);
  await playing(0);
  const before = (await stats.get()).audience;
  assert.deepEqual([before.current, before.totalSessions], [1, 1]);
  const denied = await fetch(upstream + '/radio-sync/mobile-' + 'a'.repeat(32) + '.flac');
  assert.equal(denied.status, 503);
  await denied.body.cancel();
  await page.evaluate(() => window.receivers[0].dispatchEvent(new Event('ended')));
  await playing(1);
  assert.equal(transports.length, 2);
  const [first, second] = transports;
  assert.equal(first.pathname, second.pathname);
  assert.notEqual(first.search, second.search);
  assert.equal(first.searchParams.get('align'), '150');
  assert.equal(second.searchParams.get('align'), '150');
  async function anchor(url) {
    return (await fetch(upstream + url.pathname.replace('.flac', '.json') + url.search)).json();
  }
  const stale = await anchor(first);
  assert.equal(stale.mediaEpoch, null);
  assert.equal(stale.startAheadMs, undefined);
  const active = await anchor(second);
  assert.ok(Number.isFinite(active.mediaEpoch));
  assert.ok(Math.abs(active.startAheadMs - 150) < 100, 'response starts shortly before the selected block is due');
  assert.ok(Number.isInteger((active.mediaEpoch - active.epoch) / 1000));
  const invalid = new URL(second);
  invalid.searchParams.set('align', '901');
  assert.equal((await fetch(upstream + invalid.pathname + invalid.search)).status, 400);
  assert.equal((await anchor(second)).mediaEpoch, active.mediaEpoch);
  sampleTime += 6000;
  const after = (await stats.get()).audience;
  assert.deepEqual([after.current, after.totalSessions, after.peak], [1, 1, 1]);
  await page.locator('#listen [data-play]').click();
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
});

test('listener controls have distinct names and both views use the published schedule zone across midnight', options, async t => {
  const entries = [{ title: 'Late set', start: '18:00', end: '00:00' }, { title: 'Early set', start: '00:00', end: '06:00' }];
  const { page, origin } = await openStation(t, (path, res) => {
    if (path !== '/radio-program') return false;
    res.end(JSON.stringify({ schedule: { timeZone: 'UTC', entries } }));
    return true;
  });
  await page.clock.install({ time: new Date('2026-12-10T23:59:00Z') });
  await page.goto(origin);
  const mute = page.getByRole('button', { name: 'Mute', exact: true });
  assert.equal((await mute.innerText()).trim(), 'Mute');
  await mute.focus();
  await page.keyboard.press('Space');
  assert.equal(await mute.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Enter');
  assert.equal(await mute.getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('Tab');
  assert.ok(await page.getByRole('slider', { name: 'Volume', exact: true }).evaluate(el => el === document.activeElement));
  await page.getByRole('link', { name: 'Schedule', exact: true }).first().click();
  const caption = page.locator('[data-schedule-zone]');
  await page.waitForFunction(() => document.querySelector('[data-schedule-zone]').textContent.includes('UTC'));
  assert.match(await caption.innerText(), /Thursday,? 10 December 2026 · UTC/);
  await page.clock.fastForward(61000);
  assert.match(await caption.innerText(), /Friday,? 11 December 2026 · UTC/);
  assert.match(await page.locator('.schedule-row[data-active]').innerText(), /Early set/);
  await page.getByRole('link', { name: 'About', exact: true }).click();
  assert.equal(await page.locator('.about-copy > p').first().innerText(), 'L8Nite TX is an independent internet radio station broadcasting electronic music in lossless stereo.');
});

test('local phone diagnostics report only category, retry, and elapsed time, and expire', options, async t => {
  const programme = flac(10);
  const { page, origin } = await openStation(t, (path, response) => {
    if (!path.endsWith('.flac')) return false;
    response.writeHead(200, { 'Content-Type': 'audio/flac' });
    response.write(programme);
    return true;
  });
  const panel = page.locator('[data-playback-diagnostics]');
  await page.goto(origin);
  assert.equal(await panel.count(), 0);
  await page.addInitScript(() => {
    const errors = ['NetworkError', 'EncodingError', 'NotSupportedError', 'NotAllowedError'];
    window.Audio = class extends Audio {
      play() {
        if (errors.length) return Promise.reject(new DOMException('private ' + this.src, errors.shift()));
        return super.play();
      }
    };
  });
  await page.clock.install();
  await page.goto(origin + '/?x=private#audio-check');
  await page.locator('#listen [data-play]').click();
  for (const backoff of [1000, 2000, 4000]) await page.clock.fastForward(backoff);
  const text = await panel.innerText();
  for (const event of ['policy', 'network', 'decoder', 'source']) assert.ok(text.includes(event), text);
  assert.doesNotMatch(text, /http|private|connection|flac/i);
  await page.locator('#listen [data-retry=""]').click();
  await page.waitForFunction(() => document.querySelector('[data-playback-diagnostics]').textContent.includes('first progress'));
  assert.match(await panel.innerText(), /\d+ ms · first progress · retries 4/);
  await page.clock.fastForward(600000);
  assert.equal(await panel.count(), 0);
});

function appleFeed(allowContinuous = false, tracks = [
  { startSample: 0, title: 'Studio mix', artist: 'L8Nite TX', duration: 600 },
]) {
  const block = flac(1);
  const epoch = Date.now() - 1000;
  const generation = 'a'.repeat(24);
  const calls = { continuous: 0, monitor: 0, blocks: 0, releases: 0 };
  function handle(path, response, request) {
    if (path.startsWith('/transmit/monitor')) calls.monitor++;
    if (path === '/radio-sync') {
      if (request.method === 'HEAD') {
        if (request.headers['x-l8nite-end-session']) calls.releases++;
        response.writeHead(204).end();
      } else {
        const serverMs = Date.now();
        response.end(JSON.stringify({ epoch, generation, serverMs, first: 0,
          last: Math.floor((serverMs - epoch) / 1000) + 9, tracks }));
      }
    } else if (path.startsWith('/radio-sync/' + generation + '/')) {
      if (path.endsWith('.spectrum')) response.end(Buffer.alloc(30 * 72, 28));
      else {
        calls.blocks++;
        response.writeHead(200, { 'Content-Type': 'audio/flac' }).end(block);
      }
    } else if (path.startsWith('/radio-sync/mobile-') && path.endsWith('.flac')) {
      calls.continuous++;
      if (!allowContinuous) response.writeHead(503).end();
      else response.writeHead(200, { 'Content-Type': 'audio/flac' }).write(flac(30));
    } else if (path.startsWith('/radio-sync/mobile-')) {
      response.end(JSON.stringify({ serverMs: Date.now(), mediaEpoch: epoch }));
    } else return false;
    return true;
  }
  return { handle, calls };
}

test('listener switches the studio cover with idle metadata and the audible cue during playback', options, async t => {
  const { handle } = appleFeed(false, [{ startSample: 0, studio: true, studioSource: 'tape' }]);
  const artworkUrl = '/radio-artwork/' + 'a'.repeat(64) + '.jpg';
  const album = await readFile(new URL('assets/station-cover.jpg', publicFiles));
  let metadata = { studio: true };
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (path === '/radio-status') response.end(JSON.stringify({ icestats: { source: { mount: '/studio.ogg' } } }));
    else if (path === '/radio-now-playing') response.end(JSON.stringify(metadata));
    else if (path === artworkUrl) response.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(album);
    else return handle(path, response, request);
    return true;
  }, 'Desktop Chrome');
  const main = page.locator('#listen');
  const cover = main.locator('.player-cover img:first-child');
  const art = main.locator('[data-now-artwork]');
  const label = main.locator('[data-studio-label]');
  async function check(title, image, source) {
    await main.getByRole('heading', { name: title, exact: true }).waitFor({ timeout: 5000 });
    if (source) await label.getByText(source, { exact: true }).waitFor({ timeout: 5000 });
    else assert.ok(await label.isHidden());
    assert.equal(await cover.getAttribute('src'), './assets/' + image + '.webp');
    await cover.evaluate(img => img.decode());
    assert.ok(await art.isHidden());
  }
  async function refresh(next) {
    metadata = next;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  }
  await page.goto(origin);
  await check('Live from the studio', 'midnight-vinyl', 'Vinyl');
  await refresh({ studio: true, studioSource: 'tape' });
  await check('Live from the studio', 'studio-tape', 'Tape');
  await refresh({ studio: true, studioSource: 'aux' });
  await check('Live from the studio', 'studio-aux', 'AUX');
  await refresh({ studio: true, title: 'Side A' });
  await check('Side A', 'midnight-vinyl', 'Vinyl');
  await refresh({ title: 'Side A', artworkUrl });
  await art.waitFor({ state: 'visible' });
  assert.equal(await art.getAttribute('src'), artworkUrl);
  assert.ok(await label.isHidden());
  assert.equal(await cover.getAttribute('src'), './assets/moonlit-tower.webp');
  await refresh({});
  await check('L8Nite Radio', 'moonlit-tower');

  // Buffered studio audio is still playing even though the idle feed has moved on.
  await main.locator('[data-play]').click();
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 8000 });
  await check('Live from the studio', 'studio-tape', 'Tape');
  await main.locator('[data-play]').click();
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
  await check('L8Nite Radio', 'moonlit-tower');
});

for (const device of ['Desktop Chrome', 'iPhone 13', 'Pixel 7']) {
  test(device + ' unlocks EQ during playback, filters the signal and bypasses on the same feed', options, async t => {
    const { handle, calls } = appleFeed(true);
    const { page, origin } = await openStation(t, handle, device);
    await page.addInitScript(() => {
      const connect = AudioNode.prototype.connect;
      window.level = () => 0;
      window.filterOutputs = 0;
      AudioNode.prototype.connect = function (target, ...args) {
        if (this instanceof BiquadFilterNode && !(target instanceof BiquadFilterNode)) {
          window.filterOutputs++;
          const meter = this.context.createAnalyser();
          const samples = new Float32Array(meter.fftSize);
          connect.call(this, meter);
          window.level = () => {
            meter.getFloatTimeDomainData(samples);
            return Math.max(...samples);
          };
        }
        return connect.call(this, target, ...args);
      };
    });
    await page.goto(origin);
    const eq = page.locator('[data-equaliser]');
    const play = page.locator('#listen [data-play]');
    await play.click();
    await page.locator('#listen [data-play][data-state=playing]').waitFor({ timeout: 8000 });
    assert.equal(await eq.isVisible(), false);
    await page.evaluate(() => {
      document.cookie = 'l8nite-equaliser=1; path=/';
      window.dispatchEvent(new Event('focus'));
    });
    await eq.waitFor();
    assert.equal(await page.evaluate(() => window.filterOutputs), 0, 'flat starts on the original audio path');
    const mid = eq.getByRole('slider', { name: '500 Hz', exact: true });
    await mid.press('Home');
    assert.equal(await eq.locator('select').inputValue(), 'Custom');
    await page.waitForFunction(() => window.level() > .01 && window.level() < .04, null, { timeout: 5000 });
    const power = eq.getByRole('switch');
    await power.click();
    await page.waitForFunction(() => window.level() > .05);
    await power.click();
    await page.waitForFunction(() => window.level() > .01 && window.level() < .04);
    assert.equal(await page.evaluate(() => window.filterOutputs), 1);
    assert.equal(calls.continuous, device === 'Pixel 7' ? 1 : 0);
    assert.equal(calls.releases, 0);
    assert.equal(calls.monitor, 0);
    await play.click();
    await page.getByRole('button', { name: 'Stop listening' }).click();
    await page.reload();
    await eq.waitFor();
    assert.equal(await mid.inputValue(), '-12');
    await eq.locator('.eq-reset').click();
    assert.equal(await mid.inputValue(), '0');
    await page.context().clearCookies();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await eq.isVisible(), false);
  });
}

test('iPhone plays public FLAC blocks through one media stream even if continuous FLAC fails', options, async t => {
  const { handle, calls } = appleFeed();
  const { page, origin } = await openStation(t, handle, 'iPhone 13');
  await page.context().addCookies([{ name: 'l8nite-balance', value: '1', url: origin }]);
  await page.addInitScript(() => {
    window.outputs = [];
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.srcObject) window.outputs.push({ audio: this, stream: this.srcObject, tap: navigator.userActivation.isActive });
      return play.call(this);
    };
    window.directOutputs = 0;
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (destination, ...args) {
      if (destination === this.context.destination) window.directOutputs++;
      return connect.call(this, destination, ...args);
    };
  });
  await page.goto(origin + '/#audio-check');
  const main = page.locator('#listen');
  const play = main.locator('[data-play]');
  await play.tap();
  await page.waitForFunction(() => window.outputs.length || document.querySelector('[data-message]').textContent.includes('Reconnecting'));
  assert.equal(calls.continuous, 0, 'does not join the failing open-ended FLAC stream');
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 8000 });
  await main.getByText('Studio mix', { exact: true }).waitFor();
  await main.locator('[data-spectrum-status]').getByText('Live', { exact: true }).waitFor();
  assert.ok(calls.blocks > 0);
  assert.equal(calls.monitor, 0);
  assert.deepEqual(await page.evaluate(async () => {
    const { audio, stream, tap } = window.outputs[0];
    // Meter the stream sent to the media element, with no second speaker output.
    const meter = window.meter = new AudioContext();
    await meter.resume();
    const source = meter.createMediaStreamSource(stream);
    const split = meter.createChannelSplitter(2);
    source.connect(split);
    const analysers = [0, 1].map(channel => {
      const analyser = meter.createAnalyser();
      split.connect(analyser, channel);
      return analyser;
    });
    window.levels = () => analysers.map(analyser => {
      const data = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(data);
      return Math.max(...data);
    });
    return [window.outputs.length, window.directOutputs, !audio.paused, stream.active, tap];
  }), [1, 0, true, true, true]);
  await page.waitForFunction(() => window.levels().every(v => v > 0.04));
  await main.locator('[data-mute]').tap();
  await page.waitForFunction(() => window.levels().every(v => v < 0.001));
  await main.locator('[data-mute]').tap();
  await main.locator('#speaker-balance').press('End');
  await page.waitForFunction(() => window.levels()[0] < 0.001 && window.levels()[1] > 0.04);
  await play.tap();
  await page.waitForFunction(() => window.levels()[1] > 0.01 && window.levels()[1] < 0.03);
  await page.getByRole('button', { name: 'Cancel' }).tap();
  await page.waitForFunction(() => window.levels()[1] > 0.04);
  await play.tap();
  await page.getByRole('button', { name: 'Stop listening' }).tap();
  await page.waitForFunction(() => !window.outputs[0].stream.active && !window.outputs[0].audio.srcObject);
  await page.evaluate(() => window.meter.close());
  assert.equal(await play.getAttribute('data-state'), 'idle');
  await play.tap();
  await page.waitForFunction(() => window.outputs.length === 2 && window.outputs[1].audio.currentTime > 0);
  assert.equal(await page.evaluate(() => window.outputs.filter(item => item.stream.active).length), 1);
  assert.equal(calls.releases, 1);
});

for (const device of ['iPhone 13', 'Desktop Safari']) {
  test(device + ' recovers from a broken system FLAC decoder on the public feed', options, async t => {
    const { handle, calls } = appleFeed();
    const { page, origin } = await openStation(t, handle, device);
    await page.addInitScript(stall => {
      window.failedDecodes = 0;
      AudioContext.prototype.decodeAudioData = () => {
        window.failedDecodes++;
        if (stall) return new Promise(() => {});
        return Promise.reject(new DOMException('Unsupported block', 'EncodingError'));
      };
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        if (this.buffer?.numberOfChannels === 2 && [0, 1].every(i =>
          this.buffer.getChannelData(i).some(sample => sample > 0.04))) window.stereoSignal = true;
        return start.apply(this, args);
      };
    }, device === 'Desktop Safari');
    await page.goto(origin + '/#audio-check');
    const main = page.locator('#listen');
    await main.locator('[data-play]').click();
    await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 8500 });
    await page.waitForFunction(() => window.stereoSignal, null, { timeout: 2500 });
    assert.match(await main.locator('[data-playback-diagnostics]').innerText(), /relay decoder/i);
    assert.ok(await page.evaluate(() => window.failedDecodes <= 10));
    assert.equal(calls.continuous, 0);
    assert.equal(calls.monitor, 0);
    assert.ok(calls.blocks < 25, 'failed decoding does not cause a download loop');
  });
}

test('slow iPhone audio downloads can complete past the old 1.8 second deadline', options, async t => {
  const { handle, calls } = appleFeed();
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (!path.endsWith('.flac')) return handle(path, response, request);
    setTimeout(() => !response.destroyed && handle(path, response, request), 2200);
    return true;
  }, 'iPhone 13');
  await page.goto(origin);
  await page.locator('#listen [data-play]').tap();
  await page.locator('#listen [data-play][data-state=playing]').waitFor({ timeout: 8500 });
  assert.ok(calls.blocks > 0);
  assert.equal(calls.continuous, 0);
});

test('touch iPad uses the already activated speaker output if the media stream is rejected', options, async t => {
  const { handle, calls } = appleFeed(true);
  const { page, origin } = await openStation(t, handle, 'Desktop Chrome');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5 });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!this.srcObject) return play.call(this);
      window.failedOutput = this.srcObject;
      return Promise.reject(new DOMException('Synthetic output failure', 'NotSupportedError'));
    };
  });
  await page.goto(origin);
  const main = page.locator('#listen');
  await main.locator('[data-play]').click();
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.failedOutput.active), false);
  assert.equal(calls.continuous, 0);
  assert.ok(calls.blocks > 0);
  assert.equal(calls.monitor, 0);
});

test('iPhone switches a stalled media output to a single direct speaker route', options, async t => {
  const { handle, calls } = appleFeed();
  const { page, origin } = await openStation(t, handle, 'iPhone 13');
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    window.directOutputs = 0;
    AudioNode.prototype.connect = function (target, ...args) {
      if (target === this.context.destination) window.directOutputs++;
      return connect.call(this, target, ...args);
    };
    HTMLMediaElement.prototype.play = function () {
      window.firstSink = this.srcObject;
      return new Promise(resolve => { window.latePlay = resolve; });
    };
  });
  await page.goto(origin + '/#audio-check');
  const main = page.locator('#listen');
  await main.locator('[data-play]').tap();
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 7500 });
  assert.match(await main.locator('[data-playback-diagnostics]').innerText(), /direct speaker output/);
  await page.evaluate(() => window.latePlay());
  assert.deepEqual(await page.evaluate(() => [window.firstSink.active, window.directOutputs]), [false, 1]);
  assert.equal(calls.continuous, 0);
  await main.locator('[data-play]').tap();
  await page.getByRole('button', { name: 'Stop listening' }).tap();
  await main.locator('[data-play][data-state=idle]').waitFor();
});

test('a failed station clock gives a specific error and keeps the manual iPhone alternate', options, async t => {
  const { handle, calls } = appleFeed(true);
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (path !== '/radio-sync' || request.method !== 'GET') return handle(path, response, request);
    response.writeHead(503).end();
    return true;
  }, 'iPhone 13');
  await page.goto(origin + '/#audio-check');
  const main = page.locator('#listen');
  await main.locator('[data-play]').tap();
  const retry = main.getByRole('button', { name: 'Retry live audio' });
  await retry.waitFor({ timeout: 27000 });
  assert.match(await main.locator('[data-message]').innerText(), /station clock/);
  assert.equal(calls.continuous, 0);
  await retry.tap();
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 6000 });
  assert.equal(calls.continuous, 1);
  assert.equal(calls.monitor, 0);
});

test('an iPhone Stop cancels a pending output and its late rejection cannot affect the next tap', options, async t => {
  const { handle, calls } = appleFeed();
  const { page, origin } = await openStation(t, handle, 'iPhone 13');
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!this.srcObject || window.oldStream) return play.call(this);
      window.oldStream = this.srcObject;
      return new Promise((_, reject) => { window.failOldPlay = reject; });
    };
  });
  await page.goto(origin);
  const main = page.locator('#listen');
  const play = main.locator('[data-play]');
  await play.tap();
  await page.waitForFunction(() => window.oldStream?.active);
  await play.tap();
  await page.getByRole('button', { name: 'Stop listening' }).tap();
  assert.equal(await page.evaluate(() => window.oldStream.active), false);
  await play.tap();
  await main.locator('[data-play][data-state=playing]').waitFor({ timeout: 8000 });
  await page.evaluate(() => window.failOldPlay(new Error('stale start')));
  assert.equal(await play.getAttribute('data-state'), 'playing');
  assert.equal(await main.locator('[data-retry=""]').isVisible(), false);
  assert.equal(calls.continuous, 0);
});
