import { createBroadcastCues, firstFlacSample } from './broadcast-cues.mjs';
import { createSpectrumMeter } from './programme-spectrum.mjs';
import { browserName } from './client-info.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const second = 1000;
const retrySeconds = 2;
// A quiet FLAC passage can deliver very few bytes over several seconds.
// Keep all clients on one clock with enough future audio for native decoders.
const lead = 9 * second;
const retained = lead / second + 13; // Preserve the previous window behind playout.
// Allow normal Ogg page jitter, but never let a compressed history burst
// move the playhead outside the retained window.
const maxLead = lead + 1500;
const workerTimeout = 10 * second;
// Allow FFmpeg to acquire the source, build the lead and wait for the next
// join boundary. A stalled decoder still expires independently, after 10 s.
const startupTimeout = lead + 7 * second; // Below the public proxy's 18-second read timeout.
// Count the current partial second and one full stereo 16-bit FLAC block
// per second of maximum lead, including space for frame and HTTP overhead.
const mobileQueueLimit = (1 + Math.ceil(maxLead / second)) * 192 * 1024;
const stationTime = () => performance.timeOrigin + performance.now();
export const syncRelayAgent = 'L8Nite-TX-sync-relay/1';

// Each press of Play gets an ID. Audio delivery establishes a session.
// A heartbeat can renew that session on the same playable timeline.
export function createSyncAudience(now = () => performance.now(), capacity = 4096) {
  const clients = new Map();
  const stopped = new Map();
  const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  const lifetime = 12000;
  let nextConnection = 0;
  let totalBytes = 0;
  let unknownUntil = -Infinity, fullUntil = -Infinity, probeUntil = -Infinity;

  function expire(at) {
    for (const [id, client] of clients) {
      if (client.last + lifetime > at) break;
      clients.delete(id);
    }
    for (const [id, until] of stopped) {
      if (until > at) break;
      stopped.delete(id);
    }
  }

  return {
    renew(id, timeline) {
      const at = now();
      expire(at);
      const entry = clients.get(id);
      if (!entry || entry.timeline !== timeline) return false;
      clients.delete(id);
      entry.last = at;
      clients.set(id, entry);
      return true;
    },
    probe(bytes) {
      totalBytes += bytes;
      probeUntil = now() + lifetime;
    },
    block(id, agent, bytes, timeline) {
      if (!(bytes > 0)) return;
      const at = now();
      expire(at);
      totalBytes += bytes;
      if (!validId(id)) {
        unknownUntil = at + lifetime;
        return;
      }
      if (stopped.has(id)) return;
      const entry = clients.get(id);
      clients.delete(id);
      if (clients.size >= capacity) {
        fullUntil = at + lifetime;
        return;
      }
      const client = entry ?? { number: ++nextConnection, start: at, browser: browserName(agent), bytes: 0 };
      client.last = at;
      client.timeline = timeline;
      client.bytes += bytes;
      clients.set(id, client);
    },
    // A native player can reuse the same Play ID after losing its connection.
    disconnect(id) { clients.delete(id); },
    stop(id) {
      if (!validId(id)) return;
      const at = now();
      expire(at);
      clients.delete(id);
      // Stop can arrive before a pending GET finishes, even the first one.
      // Ignore late registrations for two heartbeat windows, keeping bytes.
      stopped.delete(id);
      stopped.set(id, at + 2 * lifetime);
      if (stopped.size > capacity) stopped.delete(stopped.keys().next().value);
    },
    read() {
      const at = now();
      expire(at);
      const rows = [...clients.values()].sort((a, b) => a.number - b.number).map(client => ({
        id: String(client.number), userAgent: client.browser,
        connectedSeconds: Math.floor((at - client.start) / 1000), bytesSent: client.bytes,
      }));
      return { ids: [...clients.keys()], complete: at >= unknownUntil && at >= fullUntil, rows, totalBytes,
        unattributed: at < unknownUntil, trackingFull: at < fullUntil, healthCheck: at < probeUntil };
    },
  };
}

// One decoder timestamps the actual broadcast samples for every listener.
// The segment muxer reports a file only after closing it. Readers share the
// finished bytes, including across track changes and live DJ handovers.
export function createBroadcastSync(input = 'http://127.0.0.1:8018/studio.ogg', {
  readCues, artworkFor, getStudioSource, maxMobile = 512, maxMobilePerAddress = 128, clock = stationTime,
} = {}) {
  let cues;
  let worker;
  let generation;
  let epoch;
  let latest = -1;
  let lastBlockAt = 0;
  let retryAt = 0;
  let idleTimer;
  const blocks = new Map();
  const audience = createSyncAudience();
  const studio = createSyncAudience();
  const mobileListeners = new Map();
  const spectrum = createSpectrumMeter(retained + 2);

  function reset(nextGeneration = randomBytes(12).toString('hex'), keepFrom = Infinity) {
    for (const listener of mobileListeners.values()) {
      clearTimeout(listener.joinTimer);
      listener.joinTimer = null;
    }
    for (const seq of blocks.keys()) if (seq < keepFrom) blocks.delete(seq);
    latest = -1;
    epoch = null;
    generation = nextGeneration;
  }

  function updateIdleTimer() {
    clearTimeout(idleTimer);
    if (worker && !mobileListeners.size && !spectrum.active) {
      idleTimer = setTimeout(() => worker?.kill(), 45000);
      idleTimer.unref();
    }
  }

  // A segment has its own FLAC metadata followed by complete encoded frames.
  // Send one open-ended STREAMINFO header per connection, then only frames.
  function mobileFrames(block) {
    let offset = 4;
    let last;
    do {
      last = block[offset] & 0x80;
      offset += 4 + block.readUIntBE(offset + 1, 3);
    } while (!last);
    return block.subarray(offset);
  }

  function writeMobileBlock(listener, block, frames, seq) {
    const { response } = listener;
    if (response.destroyed || response.writableEnded) return;
    if (response.writableLength + frames.length > mobileQueueLimit) {
      response.destroy();
      return;
    }
    if (!listener.secondsSent) {
      clearTimeout(listener.startTimer);
      const header = Buffer.from(block.subarray(0, 42));
      header[4] = 0x80;
      header.fill(0, 12, 18);
      header[21] &= 0xf0;
      header.fill(0, 22, 42);
      response.writeHead(200, { 'Content-Type': 'audio/flac', 'X-Accel-Buffering': 'no',
        'Accept-Ranges': 'none' });
      response.write(header);
    }
    // Media time zero is the first sample delivered to THIS connection.
    if (!listener.secondsSent) listener.mediaEpoch = epoch + seq * second;
    listener.secondsSent++;
    response.write(frames);
    if (listener.probe) audience.probe(frames.length);
    else audience.block(listener.id, listener.agent, frames.length, generation);
  }

  function sendInitialBlocks(listener, current) {
    if (listener.response.destroyed || listener.response.writableEnded || listener.secondsSent ||
        mobileListeners.get(listener.id) !== listener || !blocks.has(current)) return;
    // A boundary timer can fire even if the upstream stopped. Wait for
    // fresh data or the retryable startup failure instead of stranding a
    // native decoder on a partial burst with HTTP 200.
    if (latest <= current || performance.now() - lastBlockAt > 3 * second) return;
    if (listener.align !== null) listener.startAheadMs = epoch + current * second - clock();
    for (let seq = current; seq <= latest; seq++) {
      const block = blocks.get(seq);
      writeMobileBlock(listener, block, mobileFrames(block), seq);
    }
  }

  function primeMobile(listener) {
    if (epoch === null || listener.joinTimer || listener.response.destroyed || listener.response.writableEnded) return;
    const now = clock();
    const oldest = blocks.keys().next().value;
    if (oldest === undefined) return;
    if (listener.align === null && now >= epoch + oldest * second) {
      sendInitialBlocks(listener, Math.floor((now - epoch) / second));
      return;
    }
    // Deliver the first complete FLAC block just before its scheduled time.
    // Native players without seekable buffers otherwise start up to a second late.
    const ahead = listener.align ?? 0;
    const seq = Math.max(oldest, Math.ceil((now + ahead - epoch) / second));
    if (seq >= latest || !blocks.has(seq)) return;
    const expected = generation;
    const wait = epoch + seq * second - ahead - now;
    listener.joinTimer = setTimeout(() => {
      listener.joinTimer = null;
      if (generation !== expected) return primeMobile(listener);
      sendInitialBlocks(listener, seq);
    }, Math.max(0, Math.ceil(wait)));
    listener.joinTimer.unref();
  }

  function failMobileStart(listener) {
    const { response } = listener;
    if (response.destroyed || response.writableEnded || listener.secondsSent) return;
    response.writeHead(503, { 'Retry-After': String(retrySeconds) }).end();
  }

  function awaitMobileAudio(listener) {
    // Commit 200 only with audio. This also covers a stalled join on an
    // existing decoder whose first segment arrived before this request.
    primeMobile(listener);
    if (listener.secondsSent) return;
    listener.startTimer = setTimeout(() => failMobileStart(listener), startupTimeout);
    listener.startTimer.unref();
    listener.response.once('close', () => clearTimeout(listener.startTimer));
  }

  function spawnDecoder(directory) {
    return spawn('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-rw_timeout', '8000000',
      // During silence the studio Ogg stream can take seconds to accumulate
      // enough bytes for automatic format detection. Other inputs still probe.
      ...(/\.ogg$/i.test(String(input).split(/[?#]/, 1)[0]) ? ['-f', 'ogg'] : []),
      '-probesize', '32768', '-analyzeduration', '0',
      // Icecast already paces a live connection. After a burst join Ogg PTS
      // may jump from zero to hours of source uptime on its second page.
      ...(/^https?:\/\//i.test(input) ? ['-user_agent', syncRelayAgent] : ['-re']), '-i', input,
      // Copy exactly the first demuxed packet from this very connection.
      '-map', '0:a:0', '-c:a', 'copy', '-frames:a', '1', '-f', 'data', '-flush_packets', '1', 'pipe:3',
      // Count resampled frames directly in 44.1 kHz ticks. Converting via
      // floating-point seconds can put a packet one tick before a cut, making
      // adjacent segments 1.1 and 0.9 seconds long.
      '-map', '0:a:0', '-af', 'aresample=44100,asettb=1/44100,asetpts=N', '-ar', '44100', '-ac', '2',
      '-c:a', 'flac', '-sample_fmt', 's16', '-frame_size', '4410',
      '-f', 'segment', '-segment_time', '1', '-reset_timestamps', '1',
      '-segment_wrap', String(retained + 2), '-segment_list_type', 'csv',
      '-segment_list', 'pipe:1', '%02d.flac',
      // Read programme samples before the one-second listener segment closes.
      '-map', '0:a:0', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le',
      '-f', 's16le', '-flush_packets', '1', 'pipe:4',
    ], { cwd: directory, stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'] });
  }

  function readSegments(child, directory) {
    // An upstream trickle can keep FFmpeg's socket alive without ever
    // completing a segment. Only actual programme progress renews this timer.
    const watchdog = setTimeout(() => child.kill('SIGKILL'), workerTimeout);
    watchdog.unref();
    child.once('close', () => clearTimeout(watchdog));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      if (worker !== child) return;
      const [file, from, to] = line.split(',');
      const seq = Math.round(Number(from));
      if (!/^\d{2}\.flac$/.test(file) || !Number.isSafeInteger(seq) || seq < 0 || !Number.isFinite(Number(to)) ||
          Math.abs(Number(to) - seq - 1) > 0.0001 || Math.abs(Number(from) - seq) > 0.0001) return;
      const now = clock();
      // A delayed arrival can still play on time using the existing buffer.
      // Re-anchor if samples are missing or their playout deadline has passed.
      try {
        const deadline = epoch + seq * second;
        const contiguous = epoch !== null && seq === latest + 1;
        if (!contiguous || deadline <= now || deadline > now + maxLead) {
          // A continuous FLAC connection cannot signal a new playout clock.
          // Only connections that already received frames need a fresh decoder.
          for (const listener of mobileListeners.values()) {
            if (listener.secondsSent) listener.response.destroy();
          }
          // A burst already supplied usable buffered audio. Keep only whole
          // seconds at least one second ahead on the new clock. Never retain
          // old data across a gap or a missed deadline.
          const keepFrom = contiguous && deadline > now ? seq + 1 - lead / second : Infinity;
          reset(undefined, keepFrom);
          // Keep the decoder sequence numbers. Cues and spectrum samples
          // are relative to the first demuxed packet, not this clock reset.
          epoch = now + lead - seq * second;
        }
        const bytes = readFileSync(join(directory, file));
        watchdog.refresh();
        blocks.set(seq, bytes);
        latest = seq;
        lastBlockAt = performance.now();
        void cues.refresh(Math.max(0, seq - retained + 1));
        if (mobileListeners.size) {
          const frames = mobileFrames(bytes);
          for (const listener of mobileListeners.values()) {
            if (listener.secondsSent) writeMobileBlock(listener, bytes, frames, seq);
            else primeMobile(listener);
          }
        }
        blocks.delete(seq - retained);
      } catch {
        child.kill();
      }
    });
  }

  function activate() {
    if (worker) {
      updateIdleTimer();
      return true;
    }
    if (performance.now() < retryAt) return false;
    let directory;
    let child;
    const removeDirectory = () => rm(directory, { recursive: true, force: true }).catch(() => {});
    try {
      directory = mkdtempSync(join(tmpdir(), 'l8nite-sync-'));
      child = spawnDecoder(directory);
      child.on('error', () => { /* close also runs when ffmpeg cannot start */ });
      child.once('close', () => {
        void removeDirectory();
        if (worker !== child) return;
        worker = undefined;
        spectrum.reset();
        clearTimeout(idleTimer);
        retryAt = performance.now() + retrySeconds * second;
        reset(null);
        cues = undefined;
        for (const listener of mobileListeners.values()) {
          if (listener.secondsSent) listener.response.destroy();
          else failMobileStart(listener);
        }
      });
      // A failed spawn has no PID, and emits error/close on a later turn.
      if (!child.pid) throw new Error('Relay decoder failed to start.');
      cues = createBroadcastCues(readCues, artworkFor, () => child.kill());
      void cues.refresh();
      const journal = cues;
      let header = Buffer.alloc(0);
      child.stdio[3].on('data', bytes => {
        if (header.length >= 16) return;
        header = Buffer.concat([header, bytes.subarray(0, 16 - header.length)]);
        journal.anchor(firstFlacSample(header));
      });
      child.stdio[4].on('data', bytes => spectrum.write(bytes));
      readSegments(child, directory);
      reset();
      worker = child;
      updateIdleTimer();
      return true;
    } catch {
      retryAt = performance.now() + retrySeconds * second;
      if (child) child.kill();
      else if (directory) void removeDirectory();
      return false;
    }
  }

  function manifest() {
    const first = blocks.keys().next().value ?? 0;
    const tracks = cues?.window(first, latest) ?? [];
    // The operator can change the displayed source without marking a new track.
    for (const track of tracks) if (track.studio) track.studioSource = getStudioSource?.();
    return { serverMs: clock(), generation, epoch, first, last: latest, tracks };
  }

  function serve(request, response, path, { monitor = false, address, probe = false } = {}) {
    if (path !== '/radio-sync' && !path.startsWith('/radio-sync/')) return false;
    const mobile = /^\/radio-sync\/mobile-([a-f0-9]{32})\.(json|flac)$/.exec(path);
    const params = mobile ? new URLSearchParams(request.url?.split('?')[1]) : null;
    const connection = params?.get('connection') ?? null;
    const attemptText = params?.get('attempt') ?? null;
    const attempt = Number(attemptText); // Older clients omit the counter (zero).
    const alignText = params?.get('align') ?? null;
    const align = alignText === null ? null : Number(alignText);
    const meter = monitor ? studio : audience;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    } else if ((connection !== null && !/^[a-f0-9]{32}$/.test(connection)) ||
        (attemptText !== null && (!connection || !/^[1-9]\d{0,8}$/.test(attemptText))) ||
        (alignText !== null && (!/^(0|[1-9]\d{0,2})$/.test(alignText) || align > 900))) {
      response.writeHead(400).end();
    } else if (mobile?.[2] === 'json') {
      const listener = mobileListeners.get(mobile[1]);
      const active = listener && !listener.response.destroyed &&
        listener.connection === connection && listener.attempt === attempt;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        ...manifest(), mediaEpoch: active ? listener.mediaEpoch ?? null : null,
        startAheadMs: active ? listener.startAheadMs : undefined,
      }));
    } else if (mobile?.[2] === 'flac') {
      const id = mobile[1];
      if (request.method === 'HEAD') {
        response.writeHead(200, { 'Content-Type': 'audio/flac' }).end();
        return true;
      }
      const existing = mobileListeners.get(id);
      // Mobile networks may deliver an old GET after the new one has begun.
      // Only a newer attempt may displace an active, ordered connection.
      if (existing?.attempt && (attempt < existing.attempt ||
          (attempt === existing.attempt && (connection !== existing.connection || !existing.response.destroyed)))) {
        response.writeHead(409).end();
        return true;
      }
      const sameAddress = existing && existing.address === address;
      const addressFull = address && !sameAddress &&
        [...mobileListeners.values()].filter(listener => listener.address === address).length >= maxMobilePerAddress;
      if ((!existing && mobileListeners.size >= maxMobile) || addressFull || !activate()) {
        response.writeHead(503, { 'Retry-After': String(retrySeconds) }).end();
        return true;
      }
      const listener = { id, connection, attempt, align, response, address, probe, agent: request.headers['user-agent'], secondsSent: 0 };
      mobileListeners.set(id, listener);
      existing?.response.destroy();
      updateIdleTimer();
      response.once('close', () => {
        clearTimeout(listener.joinTimer);
        if (mobileListeners.get(id)?.response !== response) return;
        mobileListeners.delete(id);
        if (!probe) audience.disconnect(id);
        updateIdleTimer();
      });
      awaitMobileAudio(listener);
    } else if (path === '/radio-sync') {
      if (request.method === 'GET') {
        if (!activate()) {
          response.writeHead(503, { 'Retry-After': String(retrySeconds) }).end();
          return true;
        }
        const playing = request.headers?.['x-l8nite-session'];
        if (!probe && playing && (latest < 0 || clock() > epoch + (latest + 1) * second || !meter.renew(playing, generation))) {
          response.setHeader('X-L8Nite-Confirm-Delivery', 'required');
        }
      }
      if (!probe && request.method === 'HEAD') meter.stop(request.headers?.['x-l8nite-end-session']);
      const data = manifest();
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    } else {
      const match = /^\/radio-sync\/([a-f0-9]{24})\/(\d{1,10})\.(flac|spectrum)$/.exec(path);
      const seq = match ? Number(match[2]) : -1;
      const isSpectrum = match?.[3] === 'spectrum';
      const bytes = match && match[1] === generation && blocks.has(seq) &&
        (isSpectrum ? spectrum.block(seq) : blocks.get(seq));
      if (bytes) {
        if (!isSpectrum && request.method === 'GET') {
          const servedGeneration = generation;
          response.once?.('finish', () => {
            if (probe) audience.probe(bytes.length);
            else meter.block(request.headers?.['x-l8nite-session'], request.headers?.['user-agent'], bytes.length, servedGeneration);
          });
        }
        response.writeHead(200, { 'Content-Type': isSpectrum ? 'application/octet-stream' : 'audio/flac',
          'Content-Length': bytes.length, 'Cache-Control': monitor ? 'private, no-store' : 'public, max-age=30, immutable' }).end(bytes);
      } else response.writeHead(404).end();
    }
    return true;
  }
  serve.audience = () => {
    const listeners = audience.read();
    const monitors = studio.read();
    return { ...listeners, totalBytes: listeners.totalBytes + monitors.totalBytes, monitorRows: monitors.rows };
  };
  serve.spectrumEvents = (response, authorised) => {
    if (!activate()) {
      response.writeHead(503, { 'Retry-After': String(retrySeconds) }).end();
      return;
    }
    spectrum.subscribe(response, authorised);
    updateIdleTimer();
    response.once('close', updateIdleTimer);
  };
  // The studio reads the same completed programme samples without registering a listener.
  serve.spectrumBlock = () => {
    if (!activate() || latest < 0 || performance.now() - lastBlockAt > 2500) return null;
    return { tag: '"' + generation + '-' + latest + '"', bytes: blocks.get(latest) };
  };
  return serve;
}
