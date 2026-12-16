import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSkipReceipts } from '../admin/skip-receipts.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
const options = { skip: playwright ? false : 'requires Playwright and Chrome', timeout: 60000 };
const assets = new URL('../public/assets/', import.meta.url);

async function fixture(t, html, handle, fakeMicrophone = false) {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    if (/^\/assets\/[\w-]+\.js$/.test(path)) {
      return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(await readFile(new URL(path.slice(8), assets)));
    }
    await handle(request, response, path);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const args = ['--mute-audio'];
  if (fakeMicrophone) args.push('--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream');
  const browser = await playwright.chromium.launch({ channel: 'chrome', args });
  t.after(() => browser.close());
  const page = await browser.newPage(fakeMicrophone ? { permissions: ['microphone'] } : {});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto('http://127.0.0.1:' + server.address().port);
  return page;
}

test('Chrome plays consecutive FLAC buffers through late or failed middle and last block requests', options, async t => {
  const blocks = Array.from({ length: 4 }, (_, seq) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'aevalsrc=' + (seq + 1) / 10 + ':s=44100:d=1', '-ac', '2', '-c:a', 'flac', '-f', 'flac', 'pipe:1']));
  for (const [slow, mode] of [[2, 'fail'], [2, 'delay'], [1, 'delay'], [1, 'expire']]) {
    await t.test(`${mode} block ${slow}`, async t => {
      let epoch, waiting, allow = false, extend = false;
      const requests = [];
      const page = await fixture(t, '<button>Play</button>', async (request, response, path) => {
        if (request.method === 'HEAD') return response.writeHead(200).end();
        if (path === '/radio-sync') {
          epoch ??= Date.now() + 150;
          return response.writeHead(200, extend ? { 'X-L8Nite-Confirm-Delivery': 'required' } : {}).end(
            JSON.stringify({ serverMs: Date.now(), epoch, generation: 'a'.repeat(24), first: 0, last: extend ? 3 : 2 }));
        }
        const seq = Number(path.match(/(\d+)\.flac$/)?.[1]);
        if (!Number.isInteger(seq)) return response.writeHead(404).end();
        requests.push({ seq, url: request.url });
        if (seq === slow && !allow) {
          if (mode === 'delay') await new Promise(resolve => { waiting = resolve; });
          else return response.writeHead(503).end();
        }
        response.writeHead(200, { 'Content-Type': 'audio/flac' }).end(blocks[seq]);
      });
      await page.evaluate(async () => {
        const { startBroadcastSync } = await import('/assets/broadcast-sync.js');
        document.querySelector('button').onclick = () => {
          const context = new AudioContext();
          window.scheduled = [];
          const create = context.createBufferSource.bind(context);
          context.createBufferSource = () => {
            const source = create();
            const start = source.start.bind(source);
            source.start = (...args) => {
              // ffmpeg mixes mono into stereo at -3 dB on each channel.
              const level = source.buffer.getChannelData(0)[100];
              window.scheduled.push(Math.round(level * Math.SQRT2 * 10) - 1);
              start(...args);
            };
            return source;
          };
          window.player = startBroadcastSync(context, new URL('/radio-sync', location.href), 0, 0, () => {},
            message => { throw new Error(message); });
        };
      });
      await page.getByRole('button').click();
      await page.waitForFunction(n => window.scheduled.length === n && window.player.position(), slow);
      assert.deepEqual(await page.evaluate(() => window.scheduled), slow === 1 ? [0] : [0, 1]);
      if (mode !== 'expire') {
        allow = true;
        waiting?.();
        await page.waitForFunction(() => window.scheduled.length === 3);
        assert.deepEqual(await page.evaluate(() => window.scheduled), [0, 1, 2]);
      } else {
        await page.waitForFunction(() => window.player.position()?.seconds >= 2);
        const error = await page.evaluate(epoch => window.player.position().seconds - (Date.now() - epoch) / 1000, epoch);
        assert.ok(Math.abs(error) < .15, 'rejoins at the current station sample');
        assert.deepEqual(await page.evaluate(() => window.scheduled), [0, 2]);
        assert.equal(requests.filter(r => r.seq === 2).length, 1);
      }
      assert.match(requests.find(r => r.seq === 0).url, /\?join=[a-f0-9]{32}$/);
      assert.ok(requests.filter(r => r.seq > 0).every(r => !r.url.includes('?join=')));
      extend = true;
      await page.waitForFunction(() => window.scheduled.includes(3));
      assert.match(requests.find(r => r.seq === 3).url, /\?join=[a-f0-9]{32}$/);
      await page.evaluate(() => window.player.stop());
    });
  }
});

test('Transmit meters follow the monitored stereo samples and clear when monitoring stops', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<style>.programme-spectrum{position:fixed;top:0;right:0;width:250px;pointer-events:none}</style>' +
    '<script type="module" src="/assets/transmit.js"></script>';
  const generation = 'a'.repeat(24);
  const flac = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'aevalsrc=0.5*lt(t\\,0.5)|0.5*gte(t\\,0.5):s=44100:d=1', '-c:a', 'flac', '-f', 'flac', 'pipe:1']);
  const levels = Buffer.alloc(30 * 72, 72);
  for (let frame = 0; frame < 30; frame++) levels[frame * 72 + (frame < 15 ? 0 : 36)] = 6;

  let epoch, sendAudio = false, spectrumRequests = 0, liveEventRequests = 0;
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.end(JSON.stringify({ state: 'on-air', transmitter: 'enabled' }));
    if (path === '/transmit/monitor') {
      if (request.method === 'HEAD') return response.end();
      epoch ??= Date.now() + 300;
      return response.end(JSON.stringify({ serverMs: Date.now(), epoch, generation, first: 0, last: 120 }));
    }
    if (path.startsWith('/transmit/monitor/' + generation + '/') && path.endsWith('.flac')) {
      if (!sendAudio) return response.writeHead(503).end();
      return response.writeHead(200, { 'Content-Type': 'audio/flac' }).end(flac);
    }
    if (path.startsWith('/radio-sync/' + generation + '/') && path.endsWith('.spectrum')) {
      spectrumRequests++;
      return response.end(levels);
    }
    if (path === '/transmit/spectrum') liveEventRequests++;
    return response.writeHead(404).end();
  });
  await page.evaluate(() => {
    window.monitorSources = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(when, offset) {
      window.monitorSources.push({ source: this, when, offset });
      return start.apply(this, arguments);
    };
  });
  const button = page.locator('[data-monitor]');
  const status = page.locator('[data-spectrum-status]');
  await page.waitForFunction(() => !document.querySelector('[data-monitor]').disabled);
  assert.equal(await status.textContent(), 'Standby');
  // The mic strip reflects the capture worklet's peak independently of monitoring.
  await page.evaluate(() => { document.querySelector('[data-mic-level]').value = 0.001; });
  assert.equal(await page.locator('[data-studio-meter="mic"]').evaluate(strip =>
    strip.style.getPropertyValue('--level')), '0%');
  await page.evaluate(() => { document.querySelector('[data-mic-level]').value = 0.1; });
  assert.equal(await page.locator('[data-studio-meter="mic"]').evaluate(strip =>
    strip.style.getPropertyValue('--level')), '67%');
  await page.evaluate(() => { document.querySelector('[data-mic-level]').value = 0; });
  assert.equal(spectrumRequests, 0);
  const firstBlock = page.waitForResponse(r => r.url().includes('.flac'));
  await button.click();
  await firstBlock;
  assert.equal(await status.textContent(), 'Buffering');
  await button.click();
  assert.equal(await status.textContent(), 'Standby');
  assert.equal(spectrumRequests, 0);

  sendAudio = true;
  await button.click();
  // The same half-scale tone must reach only the active programme channel.
  // A 0.5 peak is −6 dBFS (90% of the strip). Local volume only affects monitor.
  await page.evaluate(() => { document.querySelector('[data-monitor-audio]').volume = 0.5; });
  for (const channel of [0, 1, 0]) {
    await page.waitForFunction(channel => {
      const paths = [...document.querySelectorAll('[data-spectrum-bars]')];
      const level = name => document.querySelector(`[data-studio-meter="${name}"]`).style.getPropertyValue('--level');
      if (level(channel ? 'right' : 'left') !== '90%' || level(channel ? 'left' : 'right') !== '0%' ||
          level('monitor') !== '80%') return false;
      return window.monitorSources.some(({ source, when, offset }) => {
        const seconds = offset + (source.context.currentTime - when) * source.playbackRate.value;
        // Compare in the middle of each channel's pulse, away from the transition.
        const withinPulse = seconds - channel * 0.5;
        if (withinPulse < 0.15 || withinPulse > 0.35) return false;
        const sample = Math.floor(seconds * source.buffer.sampleRate);
        return source.buffer.getChannelData(channel)[sample] > 0.4 &&
          !!paths[channel].getAttribute('d') && !paths[1 - channel].getAttribute('d');
      });
    }, channel, { timeout: 8000 });
  }
  assert.ok(spectrumRequests > 0);
  await page.evaluate(() => { document.querySelector('[data-monitor-audio]').muted = true; });
  await page.waitForFunction(() => document.querySelector('[data-spectrum-status]').textContent === 'Standby');
  await page.waitForFunction(() =>
    document.querySelector('[data-studio-meter="monitor"]').style.getPropertyValue('--level') === '0%');
  await page.evaluate(() => { document.querySelector('[data-monitor-audio]').muted = false; });
  await page.waitForFunction(() => document.querySelector('[data-spectrum-status]').textContent === 'Live');
  await button.click();
  await page.evaluate(async () => { await (await import('/assets/transmit.js')).refreshStatus(); });
  assert.equal(await status.textContent(), 'Standby');
  assert.equal(await page.locator('[data-spectrum-bars][d]').count(), 0);
  assert.ok(await page.locator('[data-studio-meter]').evaluateAll(strips =>
    strips.every(strip => strip.style.getPropertyValue('--level') === '0%')));
  assert.equal(liveEventRequests, 0);
});

test('a latched microphone survives key release, focus changes and a failed poll until switched off, revoked or off-air', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  let state = 'on-air', revoked = false, rejectedFrames = 0;
  const frames = new Map(), ended = [];
  const page = await fixture(t, '', async (request, response, path) => {
    if (path === '/transmit/status') return response.writeHead(state === 'error' ? 503 : 200).end(JSON.stringify(
      { state, microphoneAvailable: true, transmitter: state === 'off-air' ? 'disabled' : 'enabled', source: 'rotation' }));
    if (path === '/transmit') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(revoked ? 'Sign in' : html);
    if (path === '/transmit/microphone') {
      const id = request.headers['x-talk-id'];
      if (request.method === 'POST') frames.set(id, 0);
      if (request.method === 'PUT') {
        if (revoked) {
          rejectedFrames++;
          return response.writeHead(401).end(JSON.stringify({ error: 'Session expired.' }));
        }
        assert.ok(Number(request.headers['content-length']) > 0);
        frames.set(id, frames.get(id) + 1);
      }
      if (request.method === 'DELETE') ended.push(id);
      return response.end('{}');
    }
    return response.writeHead(204).end();
  }, true);
  await page.goto(new URL('/transmit', page.url()).href);
  page.setDefaultTimeout(8000);
  const talk = page.locator('[data-mic-talk]');
  const label = talk.locator('[data-mic-label]');
  const muted = () => page.locator('[data-monitor-audio]').evaluate(el => el.muted);
  const turnOn = async key => {
    await page.waitForSelector('[data-mic-talk]:enabled');
    const first = page.waitForResponse(response => response.request().method() === 'PUT');
    if (key) await talk.press(key);
    else await talk.click();
    await first;
    assert.equal(await label.textContent(), 'Mic On');
    assert.equal(await muted(), true);
    return [...frames.keys()].at(-1);
  };
  const poll = () => page.evaluate(async () => { const { refreshStatus } = await import('/assets/transmit.js'); await refreshStatus(); });
  assert.equal(await label.textContent(), 'Mic Off');
  const first = await turnOn('Space');
  await page.locator('[data-mic-volume]').focus();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  state = 'error';
  await poll();
  const before = frames.get(first);
  await page.waitForResponse(response => response.request().method() === 'PUT');
  assert.ok(frames.get(first) > before);
  assert.equal(await talk.getAttribute('aria-pressed'), 'true');
  const release = page.waitForRequest(request => request.method() === 'DELETE');
  await talk.click();
  await release;
  assert.equal(await talk.getAttribute('aria-pressed'), 'false');
  assert.equal(await label.textContent(), 'Mic Off');
  assert.equal(await muted(), false);
  state = 'on-air';
  await poll();
  const second = await turnOn();
  state = 'off-air';
  const stopped = page.waitForResponse(response => response.request().method() === 'DELETE');
  await poll();
  await stopped;
  assert.ok(ended.includes(second));
  assert.equal(await talk.isDisabled(), true);
  assert.equal(await page.locator('[data-mic-state]').textContent(), 'Off');
  state = 'on-air';
  await poll();
  const third = await turnOn('Enter');
  revoked = true;
  await page.getByText('Sign in', { exact: true }).waitFor();
  await delay(500); // More than three capture intervals after the rejected frame.
  assert.ok(frames.get(third) > 0);
  assert.equal(rejectedFrames, 1);
});

test('a studio skip with a lost response becomes a status check across a reload', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  const actions = [];
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-studio-skip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let advances = 0;
  const skips = createSkipReceipts(join(directory, 'receipts'), createCommitQueue(), async () => { advances++; return 'ok'; });
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.end(JSON.stringify({
      state: 'on-air', transmitter: 'enabled', source: 'rotation', clock: { unixMs: Date.now(), processingMs: 0 },
    }));
    if (path !== '/transmit/control') return response.writeHead(404).end();
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes);
    actions.push(body);
    if (body.action === 'skip') {
      await skips.start(body.operationId);
      return response.destroy();
    }
    response.end(JSON.stringify(await skips.status(body.operationId)));
  });
  // The isolated fixture omits the studio tab switcher, so reveal its Transmit pane.
  await page.evaluate(() => document.querySelectorAll('[hidden]').forEach(el => el.removeAttribute('hidden')));
  const button = page.locator('[data-skip]');
  await button.click();
  await page.waitForFunction(() => document.querySelector('[data-skip]').textContent.includes('Check skip status'));
  await page.reload();
  await page.evaluate(() => document.querySelectorAll('[hidden]').forEach(el => el.removeAttribute('hidden')));
  await page.getByRole('button', { name: 'Check skip status' }).click();
  await page.waitForFunction(() => document.querySelector('[data-control-feedback]').textContent === 'Skipped the current track.');
  assert.equal(actions[0].action, 'skip');
  assert.equal(actions.at(-1).action, 'skip-status');
  assert.equal(new Set(actions.map(row => row.operationId)).size, 1);
  assert.equal(advances, 1, 'transport retries and the operator status check must never advance a second track');
});

async function simulateDevices(page, initiallyMuted = false) {
  await page.evaluate(async muted => {
    const audio = new AudioContext({sampleRate: 48000});
    await audio.resume();
    window.tracks = [];
    const devices = navigator.mediaDevices;
    devices.enumerateDevices = async () => ['A', 'B'].map(deviceId => ({deviceId, kind: 'audioinput', label: 'USB ' + deviceId}));
    devices.getUserMedia = async () => {
      const destination = audio.createMediaStreamDestination();
      const silent = audio.createConstantSource();
      silent.offset.value = 0;
      silent.connect(destination);
      silent.start();
      const track = destination.stream.getAudioTracks()[0];
      Object.defineProperty(track, 'muted', {writable: true, value: muted && !tracks.length});
      tracks.push(track);
      return destination.stream;
    };
    window.muteInput = (index, muted) => {
      const track = tracks[index];
      track.muted = muted;
      track.dispatchEvent(new Event(muted ? 'mute' : 'unmute'));
    };
  }, initiallyMuted);
}

test('AUX confirms handover after the first PCM acknowledgement and handles device mutes separately from silence', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  let source = 'rotation', acknowledge;
  const requests = [];
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.end(JSON.stringify({
      transmitter: 'enabled', state: 'on-air', source, lineInAvailable: true, microphoneAvailable: true,
    }));
    if (path === '/transmit/line-in' || path === '/transmit/microphone') {
      const action = path.split('/').pop() + ' ' + request.method;
      if (request.method === 'PUT') {
        const chunks = [];
        for await (const bytes of request) chunks.push(bytes);
        const pcm = Buffer.concat(chunks);
        assert.ok(pcm.length && pcm.every(value => value === 0), 'intentional silent frames are valid');
      }
      requests.push(action);
      if (action === 'line-in PUT' && !acknowledge) {
        acknowledge = () => response.end('{}');
        return;
      }
      return response.end('{}');
    }
    response.writeHead(204).end();
  });
  page.setDefaultTimeout(7000);
  await simulateDevices(page, true);
  const picker = page.locator('[data-pc-device]');
  const take = page.locator('[data-pc-take]');
  const current = page.locator('[data-pc-current]');
  const waitText = (selector, content) => page.waitForFunction(([target, value]) =>
    document.querySelector(target).textContent.includes(value), [selector, content]);
  const waitMethod = method => page.waitForRequest(req => req.method() === method && /\/(line-in|microphone)$/.test(req.url()));
  await page.locator('[data-pc-detect]').click();
  await picker.selectOption('A');
  await take.click();
  await waitText('[data-pc-feedback]', 'Waiting');
  assert.deepEqual(requests, [], 'no claim while initially muted');
  const first = waitMethod('PUT');
  await page.evaluate(() => muteInput(0, false));
  await first;
  assert.match(await current.innerText(), /Connecting.*Scheduled playback/);
  assert.ok(acknowledge);
  acknowledge();
  await waitText('[data-pc-current]', 'Scheduled playback');
  assert.match(await current.innerText(), /Sending USB A/);
  source = 'studio';
  await waitText('[data-pc-current]', 'Live encoder on air');
  await page.evaluate(() => muteInput(0, true));
  await waitText('[data-pc-feedback]', 'Device muted');
  await delay(90);
  const count = requests.length;
  await delay(250);
  assert.equal(requests.length, count, 'no silent keepalives from a muted device');
  const recovered = waitMethod('PUT');
  await page.evaluate(() => muteInput(0, false));
  await recovered;
  await picker.selectOption('B');
  await page.evaluate(() => muteInput(0, true));
  await take.click();
  await waitText('[data-pc-current]', 'Sending USB B');
  await delay(1100);
  assert.equal(requests.filter(action => action === 'line-in POST').length, 1);
  assert.ok(!requests.includes('line-in DELETE'), 'old mute timer was cancelled during a switch');
  const released = waitMethod('DELETE');
  await page.evaluate(() => muteInput(1, true));
  await released;
  assert.match(await current.innerText(), /Live encoder on air/, 'transmitter can still be draining buffered samples');
  source = 'rotation';
  await waitText('[data-pc-current]', 'Scheduled playback');
  assert.equal(await page.evaluate(() => tracks[1].readyState), 'ended');
  await take.click();
  await waitText('[data-pc-current]', 'Sending USB B');
  const unplugged = waitMethod('DELETE');
  await page.evaluate(() => tracks[2].dispatchEvent(new Event('ended')));
  await unplugged;
  await waitText('[data-pc-feedback]', 'disconnected');

  await page.locator('.mic-setup summary').click();
  await page.locator('[data-mic-enable]').click();
  await waitText('[data-mic-state]', 'Ready');
  assert.ok(!requests.includes('microphone POST'), 'configuring the microphone must not put it on air');
  const talk = page.locator('[data-mic-talk]');
  const spoken = waitMethod('PUT');
  await talk.click();
  await spoken;
  await page.evaluate(() => muteInput(3, true));
  await waitText('[data-mic-state]', 'Muted');
  const resumed = waitMethod('PUT');
  await page.evaluate(() => muteInput(3, false));
  await resumed;
  const stopped = waitMethod('DELETE');
  await page.evaluate(() => muteInput(3, true));
  await stopped;
  await waitText('[data-mic-state]', 'Off');
  assert.equal(await page.evaluate(() => document.querySelector('[data-monitor-audio]').muted), false);
});

test('track artwork backs off, caps retries, and ignores a superseded response', options, async t => {
  const cover = await readFile(new URL('station-cover.jpg', assets));
  const hits = new Map();
  let finishOld;
  const page = await fixture(t, '<img hidden alt="">', async (_, response, path) => {
    const count = (hits.get(path) ?? 0) + 1;
    hits.set(path, count);
    if (path === '/delayed') { finishOld = () => response.writeHead(404).end(); return; }
    if (path === '/missing') return response.writeHead(404).end();
    if (path === '/retry' && count === 1) return response.writeHead(503).end();
    response.writeHead(200, {'Content-Type': 'image/jpeg'}).end(cover);
  });
  await page.clock.install();
  await page.evaluate(async () => {
    const { mountTrackArtwork } = await import('/assets/track-artwork.js');
    window.cover = document.querySelector('img');
    window.show = mountTrackArtwork(window.cover);
    window.show('/retry');
  });
  const failed = () => page.waitForFunction(() => window.cover.hidden && !window.cover.hasAttribute('src'));
  await failed();
  await page.clock.fastForward(1000);
  await page.waitForFunction(() => !window.cover.hidden);
  assert.equal(hits.get('/retry'), 2);
  await page.evaluate(() => window.show('/missing'));
  await failed();
  for (const wait of [1000, 3000, 7000]) {
    await page.clock.fastForward(wait);
    await failed();
  }
  await page.evaluate(() => window.show('/missing'));
  await page.clock.fastForward(60000);
  assert.equal(hits.get('/missing'), 4);
  const older = page.waitForRequest(req => req.url().endsWith('/delayed'));
  await page.evaluate(() => window.show('/delayed'));
  await older;
  await page.evaluate(() => window.show('/current'));
  await page.waitForFunction(() => !window.cover.hidden);
  finishOld();
  await page.clock.fastForward(60000);
  assert.equal(await page.locator('img').getAttribute('src'), '/current');
  assert.equal(await page.locator('img').isVisible(), true);
});

async function sessionFixture(t) {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  const session = { documents: 0, logouts: 0, signedIn: true, pending: [], releases: [], status: {} };
  const page = await fixture(t, '', async (request, response, path) => {
    if (path === '/transmit') {
      session.documents++;
      return response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
        .end(session.signedIn ? html : '<h1>Login</h1>');
    }
    if (path === '/transmit/status') {
      response.end(JSON.stringify({ state: 'on-air', transmitter: 'enabled', source: 'studio',
        lineInAvailable: true, microphoneAvailable: true, ...session.status }));
      delete session.status.clock;
      return;
    }
    if (path === '/transmit/line-in' || path === '/transmit/microphone') {
      if (request.method === 'DELETE') session.releases.push(path);
      request.resume();
      return response.end('{}');
    }
    if (path === '/transmit/logout' && request.method === 'POST') {
      session.logouts++;
      session.signedIn = false;
      return response.writeHead(303, { Location: '/transmit' }).end();
    }
    if (path.includes('/transmit/expired-')) {
      session.pending.push(response);
      // Deliver three real 401 responses together while audio is still in flight.
      if (session.pending.length === 3) {
        session.signedIn = false;
        for (const reply of session.pending) reply.writeHead(401).end('{}');
      }
      return;
    }
    response.writeHead(404).end();
  });
  page.setDefaultTimeout(8000);
  return { session, page, url: new URL('/transmit', page.url()).href };
}

test('a delayed status cannot undo a confirmed master level or hide a newer operator change', options, async t => {
  const { session, page, url } = await sessionFixture(t);
  session.status.masterLevel = 80;
  await page.route('**/transmit/control', route => {
    const command = route.request().postDataJSON();
    session.status.masterLevel = command.level;
    return route.fulfill({ json: { operationId: command.operationId, state: 'confirmed',
      masterLevel: command.level, message: 'On-air level set to ' + command.level + '%.' } });
  });
  await page.goto(url);
  const fader = page.locator('[data-master-level]');
  const apply = page.locator('[data-master-apply]');
  const refresh = page.locator('[data-refresh]');
  const feedback = page.locator('[data-master-feedback]');
  await page.waitForFunction(() => document.querySelector('[data-master-value]').textContent === '80%');
  const captured = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route('**/transmit/status', async route => {
    const response = await route.fetch();
    captured.resolve();
    await held.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await refresh.click();
  await captured.promise;
  await fader.fill('35');
  await apply.click();
  await feedback.getByText('On-air level set to 35%.').waitFor();
  held.resolve();
  await page.waitForSelector('[data-refresh]:enabled');
  assert.equal(await fader.inputValue(), '35');
  assert.equal(await apply.isDisabled(), true);
  session.status.masterLevel = 61;
  await refresh.click();
  await page.waitForFunction(() => document.querySelector('[data-master-value]').textContent === '61%');
  assert.equal(await feedback.textContent(), '', 'an old confirmation should not contradict the new value');
});

test('mic setup stays private and the focused toggle waits for a delayed release before restarting', options, async t => {
  const { page, url } = await sessionFixture(t);
  const held = Promise.withResolvers();
  let starts = 0;
  await page.route('**/transmit/microphone', async route => {
    const method = route.request().method();
    if (method === 'POST') starts++;
    if (method === 'DELETE') await held.promise;
    await route.continue();
  });
  await page.goto(url);
  await simulateDevices(page);
  await page.locator('.mic-setup summary').click();
  await page.locator('[data-mic-enable]').click();
  await page.waitForFunction(() => document.querySelector('[data-mic-state]').textContent === 'Ready');
  assert.equal(await page.evaluate(() => tracks[0].enabled), false);
  assert.equal(await page.getByLabel('On-air mic level').isVisible(), true);
  assert.equal(starts, 0);
  const talk = page.locator('[data-mic-talk]');
  await talk.focus();
  const toggleOn = async () => {
    const frames = page.waitForResponse(r => r.url().endsWith('/microphone') && r.request().method() === 'PUT');
    await page.keyboard.press('Space');
    await frames;
    assert.equal(await talk.getAttribute('aria-pressed'), 'true');
  };
  await toggleOn();
  const release = page.waitForRequest(r => r.method() === 'DELETE');
  await page.keyboard.press('Space');
  await release;
  assert.equal(await page.evaluate(() => tracks[0].readyState), 'ended');
  assert.equal(await talk.getAttribute('aria-pressed'), 'false');
  assert.equal(await talk.isDisabled(), true);
  assert.equal(await talk.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Space');
  assert.equal(starts, 1);
  held.resolve();
  await page.waitForFunction(() => document.querySelector('[data-mic-state]').textContent === 'Off');
  await toggleOn();
  assert.equal(starts, 2);
  const released = page.waitForResponse(r => r.request().method() === 'DELETE');
  await page.keyboard.press('Space');
  await released;
});

test('a cancelled mic permission request cannot go live and leaving Transmit releases an active mic', options, async t => {
  const { session, page, url } = await sessionFixture(t);
  await page.goto(url + '#transmit');
  await simulateDevices(page);
  const talk = page.locator('[data-mic-talk]');
  const starts = [];
  page.on('request', req => {
    if (req.url().endsWith('/microphone') && req.method() === 'POST') starts.push(req);
  });
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const open = devices.getUserMedia;
    devices.getUserMedia = () => new Promise(resolve => {
      window.allowMic = () => resolve(open());
      devices.getUserMedia = open;
    });
  });
  await talk.click();
  await page.waitForFunction(() => Boolean(window.allowMic));
  assert.equal(await talk.locator('[data-mic-label]').textContent(), 'Cancel');
  await talk.click();
  await page.evaluate(() => window.allowMic());
  await page.waitForFunction(() => tracks[0]?.readyState === 'ended');
  assert.equal(starts.length, 0);
  assert.equal(await talk.getAttribute('aria-pressed'), 'false');
  const firstFrame = page.waitForResponse(res => res.url().endsWith('/microphone') && res.request().method() === 'PUT');
  await talk.click();
  await firstFrame;
  assert.equal(starts.length, 1);
  const released = page.waitForResponse(res => res.url().endsWith('/microphone') && res.request().method() === 'DELETE');
  await page.evaluate(() => { location.hash = '#library'; });
  await released;
  assert.equal(await page.evaluate(() => tracks[1].readyState), 'ended');
  assert.equal(await talk.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(session.releases, ['/transmit/microphone']);
});

test('the latest live source choice wins during a slow save and the studio names the input once', options, async t => {
  const { session, page, url } = await sessionFixture(t);
  session.status.studioSource = 'other';
  const saves = [];
  const held = Promise.withResolvers();
  await page.route('**/transmit/studio-source', async route => {
    const data = route.request().postDataJSON();
    saves.push(data.studioSource);
    await held.promise;
    session.status.studioSource = data.studioSource;
    await route.fulfill({ json: data });
  });
  await page.goto(url);
  await page.addStyleTag({ content: await readFile(new URL('studio-mixer.css', assets), 'utf8') });
  const artist = page.locator('[data-artist]');
  await page.waitForFunction(() => document.querySelector('[data-artist]').textContent === 'Line-in');
  const firstSave = page.waitForRequest('**/transmit/studio-source');
  await page.locator('[data-studio-source] [value="vinyl"]').click();
  await firstSave;
  await page.locator('[data-studio-source] [value="cd"]').click();
  await page.locator('[data-studio-source] [value="tape"]').click();
  held.resolve();
  await page.waitForFunction(() => !document.querySelector('[data-studio-source]').hasAttribute('aria-busy'));
  assert.deepEqual(saves, ['vinyl', 'tape']);
  assert.match(await page.locator('[data-source-feedback]').textContent(), /Tape/);
  await page.waitForFunction(() => document.querySelector('[data-artist]').textContent === 'Tape');
  assert.equal(await artist.evaluate(el => getComputedStyle(el, '::after').content), 'none');
});

test('studio source saves independently of PC input and restores the last choice on failure', options, async t => {
  const { session, page, url } = await sessionFixture(t);
  session.status = { studioSource: 'vinyl', lineInAvailable: false, transmitter: 'disabled', state: 'off-air' };
  let releaseStatus;
  const ready = new Promise(resolve => { releaseStatus = resolve; });
  await page.route('**/transmit/status', async route => { await ready; await route.continue(); }, { times: 1 });
  const saves = [];
  await page.route('**/transmit/studio-source', route => {
    const request = route.request();
    const data = request.postDataJSON();
    saves.push([request.method(), data]);
    if (data.studioSource === 'cd') return route.fulfill({ status: 503, json: { error: 'Save failed' } });
    session.status.studioSource = data.studioSource;
    return route.fulfill({ json: data });
  });
  await page.goto(url);
  const keys = page.locator('[data-studio-source] button');
  await keys.first().waitFor();
  assert.ok(await keys.first().isDisabled());
  releaseStatus();
  const selected = value => page.waitForFunction(expected => {
    const panel = document.querySelector('[data-studio-source]');
    const selected = panel.querySelectorAll('button[aria-pressed="true"]');
    return !panel.hasAttribute('aria-busy') && selected.length === 1 &&
      !selected[0].disabled && selected[0].value === expected;
  }, value);
  await selected('vinyl');
  assert.ok(await page.locator('[data-pc-detect]').isDisabled());
  assert.deepEqual(await keys.allTextContents(), ['Vinyl', 'Tape', 'CD', 'AUX', 'Line-in']);
  assert.equal(await keys.locator('img').count(), 5);
  const saved = page.waitForResponse('**/transmit/studio-source');
  await page.getByRole('button', { name: 'Tape', exact: true }).click();
  await saved;
  await selected('tape');

  Object.assign(session.status, { lineInAvailable: true, transmitter: 'enabled', state: 'on-air' });
  await page.reload();
  await selected('tape');
  await simulateDevices(page);
  await page.locator('[data-pc-detect]').click();
  await page.locator('[data-pc-device]').selectOption('A');
  const nextFrame = () => page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/line-in'));
  const started = nextFrame();
  await page.locator('[data-pc-take]').click();
  await started;
  await page.getByRole('button', { name: 'CD', exact: true }).click();
  await selected('tape');
  assert.equal(await page.locator('[data-source-feedback]').textContent(), 'Save failed');
  await nextFrame();
  assert.deepEqual(saves, [['PUT', { studioSource: 'tape' }], ['PUT', { studioSource: 'cd' }]]);
  assert.deepEqual(session.releases, []);
  assert.equal(await page.evaluate(() => tracks[0].readyState), 'live');
  await page.locator('[data-pc-stop]').click();
});

for (const hash of ['', '#transmit', '#library']) {
  test('parallel 401s release both browser inputs and reload /transmit' + hash + ' once', options, async t => {
    const { session, page, url } = await sessionFixture(t);
    await page.goto(url + hash);
    await simulateDevices(page);
    await page.locator('[data-pc-detect]').click();
    await page.locator('[data-pc-device]').selectOption('A');
    const active = path => page.waitForResponse(res => res.url().endsWith(path) && res.request().method() === 'PUT');
    const aux = active('/line-in');
    await page.locator('[data-pc-take]').click();
    await aux;
    const mic = active('/microphone');
    await page.locator('[data-mic-talk]').click();
    await mic;
    assert.deepEqual(await page.evaluate(() => window.tracks.map(t => t.readyState)), ['live', 'live']);
    await page.evaluate(async () => {
      const { transmitRequest } = await import('/assets/transmit-api.js');
      window.addEventListener('l8nite:session-expired', () => {
        // Capture state synchronously, before unloading could stop the devices by itself.
        sessionStorage.count = Number(sessionStorage.count || 0) + 1;
        sessionStorage.tracks = JSON.stringify(window.tracks.map(t => t.readyState));
        sessionStorage.talk = document.querySelector('[data-mic-talk]').getAttribute('aria-pressed');
      });
      void Promise.allSettled([1, 2, 3].map(n => transmitRequest('expired-' + n)));
    });
    await page.getByRole('heading', { name: 'Login' }).waitFor();
    await delay(250);
    assert.equal(session.documents, 2);
    assert.equal(session.pending.length, 3);
    assert.equal(page.url(), url + hash);
    assert.deepEqual(await page.evaluate(() => [sessionStorage.count, JSON.parse(sessionStorage.tracks), sessionStorage.talk]),
      ['1', ['ended', 'ended'], 'false']);
    assert.deepEqual(session.releases.sort(), ['/transmit/line-in', '/transmit/microphone']);
  });
}

for (const renew of [false, true]) {
  test('station time warns before expiry and ' + (renew ? 'offers a fresh login' : 'returns to login at the deadline'), options, async t => {
    const { page, session, url } = await sessionFixture(t);
    const station = Date.UTC(2026, 11, 13);
    // A wrong local wall clock must not expire a healthy studio session.
    await page.clock.install({ time: new Date(station + 43200000) });
    session.status = { clock: {unixMs: station, processingMs: 0}, sessionExpiresAt: station + 660000 };
    await page.goto(url + '#transmit');
    const warning = page.locator('[data-session-warning]');
    const remaining = page.locator('[data-session-remaining]');
    await remaining.waitFor();
    assert.match(await remaining.innerText(), /11 min/);
    assert.equal(await warning.isVisible(), false);
    await page.clock.fastForward(65000);
    await warning.waitFor();
    assert.match(await warning.innerText(), /10 min/);
    if (renew) {
      await warning.getByRole('button', { name: 'Sign in again' }).click();
    } else {
      await page.clock.fastForward(540000);
      assert.match(await warning.innerText(), /less than a minute/);
      assert.equal(session.documents, 1);
      session.signedIn = false;
      await page.clock.fastForward(56000);
    }
    await page.getByRole('heading', { name: 'Login' }).waitFor();
    assert.equal(session.documents, 2);
    assert.equal(session.logouts, Number(renew));
  });
}

test('overlapping confirmations cannot replace a Stop prompt or confirm two actions', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '');
  const page = await fixture(t, html, (req, res) => res.writeHead(404).end());
  const result = await page.evaluate(async () => {
    const { confirmOperation } = await import('/assets/transmit-api.js?v=studio-guard');
    const first = confirmOperation('Stop broadcasting?', 'Disconnect listeners?', 'Stop broadcast');
    const second = confirmOperation('Level outcome unknown', 'Check the level.', 'Clear this request');
    const title = document.querySelector('[data-operation-title]').textContent;
    document.querySelector('[data-operation-dialog]').close('confirm');
    const third = confirmOperation('Another prompt', '', 'Remove');
    return [title, await first, await second, await third];
  });
  assert.deepEqual(result, ['Stop broadcasting?', true, false, false]);
});
