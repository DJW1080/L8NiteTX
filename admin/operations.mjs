import { execFile } from 'node:child_process';
import { createRecordings, libraryFileId, syncDirectory } from './playlist-recordings.mjs';
import { link, lstat, mkdtemp, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, extname, join } from 'node:path';
import { trackMetadata } from './broadcast-cues.mjs';
import { promisify } from 'node:util';
import { OperationError } from './operation-error.mjs';
import { uploadIdleMs } from './http-server.mjs';
import { createPlaylists } from './playlists.mjs';
import { createCommandReceipts } from './skip-receipts.mjs';
import { createCommitQueue } from './operation-queue.mjs';
import { createArtwork } from './artwork.mjs';
import { createHistoryArtwork } from './history-artwork.mjs';
import { audioDemuxer, audioFileFingerprint, checkSamples, countSamples } from './audio-tags.mjs';
import { createLibraryMetadata } from './library-metadata.mjs';
import { createLibraryLevels, levelLimits } from './library-levels.mjs';

export { OperationError } from './operation-error.mjs';

const run = promisify(execFile);
const uploadLimitMiB = 150;
const maxBytes = uploadLimitMiB * 1024 * 1024;
const audioExtensions = /\.(?:mp3|flac|ogg|oga|opus|wav|aac|m4a)$/i;
const uploadTypes = new Set(['audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/flac', 'audio/x-flac', 'application/octet-stream']);
const mp4Brand = /^(?:M4[ABP] |isom|iso[2-9]|mp4[12]|avc1|mp4a|MSNV|dash|cmf[cs])$/;
const storageUnavailable = new Set(['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'EROFS', 'EXDEV']);
const commands = new Map([['start', 'tx.start'], ['stop', 'tx.stop'], ['skip', 'tx.skip'], ['level', 'tx.level']]);

function mediaType(request) {
  return request.headers['content-type']?.split(';')[0].trim().toLowerCase();
}

async function readBody(request, limit, receive) {
  if (Number(request.headers['content-length']) > limit) {
    throw new OperationError(413, 'The request is too large.');
  }

  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new OperationError(413, 'The request is too large.');
    await receive(chunk);
  }
  return size;
}

export async function readOperationJson(request, limit = 8192) {
  if (mediaType(request) !== 'application/json') {
    throw new OperationError(415, 'Submit a JSON request.');
  }
  const pieces = [];
  await readBody(request, limit, (chunk) => pieces.push(chunk));
  try {
    return JSON.parse(Buffer.concat(pieces));
  } catch {
    throw new OperationError(400, 'Submit a valid JSON request.');
  }
}

function validName(name) {
  return typeof name === 'string' && name.length > 4 && !name.startsWith('.') &&
    !/[\\/\u0000-\u001f\u007f]/u.test(name) && audioExtensions.test(name);
}

function uploadName(request) {
  const header = request.headers['x-track-name'];
  let name;
  if (typeof header === 'string') {
    try {
      name = decodeURIComponent(header).trim();
    } catch {
      // A malformed header is treated as an invalid filename.
    }
  }

  if (!validName(name) || !/\.(?:mp3|m4a|flac)$/i.test(name) || Buffer.byteLength(name) > 200 || /[<>:"|?*]/u.test(name)) {
    throw new OperationError(400, 'Choose an MP3, M4A, or FLAC file with a filename of up to 200 bytes.');
  }
  return name;
}

function trackInfo(name, stats) {
  const modifiedAt = stats.mtime.toISOString();
  return {
    id: libraryFileId(name, stats), name, bytes: Number(stats.size), modifiedAt,
    addedAt: stats.birthtimeNs > 0n ? stats.birthtime.toISOString() : modifiedAt,
  };
}

async function fileInfo(path) {
  try {
    const stats = await lstat(path, { bigint: true });
    return stats.isFile() ? stats : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkDirectory(path) {
  if (!(await lstat(path)).isDirectory()) {
    throw new OperationError(503, 'The music library is unavailable on this host.');
  }
}

function storageError(error) {
  if (storageUnavailable.has(error.code)) {
    return new OperationError(503, 'The music library is unavailable on this host.');
  }
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
    return new OperationError(507, 'The radio server is out of space.');
  }
  return error;
}

function isM4a(data, audioStreams) {
  const { major_brand: major, compatible_brands: compatible } = data.format?.tags ?? {};
  const brands = [major, ...(compatible?.match(/.{4}/g) ?? [])];
  return data.format?.format_name?.split(',').includes('m4a') && brands.some((brand) => mp4Brand.test(brand)) &&
    audioStreams.every(({ codec_name }) => codec_name === 'aac' || codec_name === 'alac') &&
    !data.streams.some(({ codec_type, disposition }) => codec_type === 'video' && disposition?.attached_pic !== 1);
}

async function validateAudio(path) {
  const format = extname(path).slice(1);
  const input = format === 'm4a' ? ['-f', 'mov', '-enable_drefs', '0'] : ['-f', format];
  const invalid = new OperationError(422, `The upload could not be read as ${format.toUpperCase()} audio.`);
  let data;
  try {
    const { stdout } = await run(process.env.L8NITE_FFPROBE || 'ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', ...input,
      '-show_entries', 'stream=codec_type,codec_name,duration_ts:stream_disposition=attached_pic:format=duration,format_name:format_tags=major_brand,compatible_brands',
      '-of', 'json', path,
    ], { timeout: 10000, maxBuffer: 65536, windowsHide: true });
    data = JSON.parse(stdout);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') {
      throw new OperationError(503, 'The server’s audio validator is unavailable.');
    }
    throw invalid;
  }

  const duration = Number(data.format?.duration);
  const audioStreams = data.streams?.filter(({ codec_type }) => codec_type === 'audio');
  if (!Number.isFinite(duration) || duration <= 0 || !audioStreams?.length) throw invalid;
  const valid = format === 'm4a' ? isM4a(data, audioStreams) : data.format?.format_name === format &&
    audioStreams.some(({ codec_name }) => codec_name === format);
  if (!valid) {
    throw invalid;
  }

  // A header can claim a duration even when the file has no samples. Decode
  // outside the commit queue. Count samples without keeping a decoded copy.
  try {
    const { stdout } = await run(process.env.L8NITE_FFMPEG || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-nostats', '-xerror', '-abort_on', 'empty_output',
      '-threads', '1', '-filter_threads', '1', '-err_detect', 'crccheck+explode',
      '-protocol_whitelist', 'file', ...input, '-i', path, '-map', '0:a:0',
      ...countSamples,
    ], { timeout: 90_000, maxBuffer: 65536, windowsHide: true });
    checkSamples(stdout, format === 'flac' ? audioStreams[0].duration_ts : undefined);
  } catch (error) {
    if (error.killed || error.code === 'ENOENT' || error.code === 'EACCES') {
      throw new OperationError(503, 'The server could not complete audio validation. Please retry.');
    }
    throw invalid;
  }
}

async function publishTrack(path, libraryPath, name) {
  const extension = extname(name);
  const stem = name.slice(0, -extension.length);
  for (let number = 1; number <= 1000; number += 1) {
    const candidate = number === 1 ? name : `${stem} (${number})${extension}`;
    try {
      await link(path, join(libraryPath, candidate));
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new OperationError(409, 'Too many tracks have that name. Rename the file and try again.');
}

// Older music may predate full upload validation. A surviving name alone
// does not prove that the transmitter can start the recording.
async function canStartRecording(path) {
  const format = audioDemuxer(path);
  if (!format) return false;
  const input = format === 'mov' ? ['-enable_drefs', '0'] : [];
  try {
    await run(process.env.L8NITE_FFMPEG || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-nostats', '-xerror', '-abort_on', 'empty_output',
      '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'file', '-f', format,
      ...input, '-i', path, '-map', '0:a:0', '-frames:a', '1', '-f', 'null', '-',
    ], { timeout: 3000, maxBuffer: 65536, windowsHide: true });
    return true;
  } catch (error) {
    if (error.killed || error.code === 'ENOENT' || error.code === 'EACCES') {
      throw new OperationError(503, 'Could not check the remaining recordings. Retry deletion shortly.');
    }
    return false;
  }
}

// Each upload owns a single file in a private mkdtemp folder. Only remove
// these known files. Never recurse into unexpected content or follow links.
async function cleanUpload(folder, stagingPath) {
  try {
    await checkDirectory(folder);
    const entries = await readdir(folder, { withFileTypes: true });
    let keepFolder = false;
    for (const entry of entries) {
      if (entry.isFile() && /^audio\.(mp3|flac|m4a)$/.test(entry.name)) await unlink(join(folder, entry.name));
      else keepFolder = true;
    }
    await syncDirectory(folder);
    if (!keepFolder) await rmdir(folder);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await syncDirectory(stagingPath);
}

function sendCommand(path, command, limit = 4096, deadline = Infinity) {
  return new Promise((answer, reject) => {
    const socket = createConnection({ path });
    let output = '';
    const timeout = setTimeout(() => finish(new Error('Transmitter timed out')), 2000);
    function finish(error, value) {
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else answer(value);
    }

    socket.setEncoding('utf8');
    socket.once('connect', () => {
      if (Date.now() >= deadline) return finish(null, 'expired');
      socket.write(`${command}\n`);
    });
    socket.once('error', finish);
    socket.once('close', () => finish(new Error('Transmitter disconnected')));
    socket.on('data', (data) => {
      output += data;
      if (output.length > limit) {
        finish(new Error('Invalid transmitter response'));
        return;
      }
      const end = output.match(/\r?\nEND\r?\n/);
      if (end) finish(null, output.slice(0, end.index).trim());
    });
  });
}

export function createOperations({
  libraryPath = process.env.L8NITE_MUSIC_DIR || '/var/lib/l8nite-tx/music',
  stagingPath = join(dirname(libraryPath), 'uploads'),
  playlistsPath = process.env.L8NITE_PLAYLISTS_DIR || join(dirname(libraryPath), 'playlists'),
  controlSocket = process.env.L8NITE_CONTROL_SOCKET || '/run/l8nite-tx/control.sock',
  artworkDirectory,
  levelsFile = join(dirname(libraryPath), 'admin', 'library-levels.json'),
  probe = validateAudio,
  allowOfflineLibrary = false,
} = {}) {
  let uploads = 0;
  const enqueue = createCommitQueue();
  let pendingLibrary;
  let libraryVersion = 0;
  let rotationPending = false;
  let retryRotation;
  const command = (value) => sendCommand(controlSocket, value);
  const recordings = createRecordings(playlistsPath, libraryPath, stagingPath);
  let uploadsInspected = false;
  const cleanupPending = new Set();
  let retryCleanup;
  async function finishUpload(folder) {
    try {
      await syncDirectory(libraryPath);
      await cleanUpload(folder, stagingPath);
      cleanupPending.delete(folder);
    } catch (error) {
      console.warn('Upload cleanup pending:', error.code ?? error.message);
      cleanupPending.add(folder);
      if (!retryCleanup) retryCleanup = setTimeout(() => {
        retryCleanup = undefined;
        void enqueue(recoverDeletions).catch(error => console.warn('Storage cleanup pending:', error.message));
      }, 15_000).unref();
    }
  }
  async function recoverDeletions() {
    // Serialise this single startup scan with every writer, including the
    // creation of the first upload. Later retries only touch closed uploads.
    if (!uploadsInspected) {
      const staging = await lstat(stagingPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (staging) {
        if (!staging.isDirectory()) throw new OperationError(503, 'Invalid upload storage.');
        for (const entry of await readdir(stagingPath, { withFileTypes: true })) {
          if (entry.isDirectory() && /^track-[A-Za-z0-9]{6}$/.test(entry.name)) cleanupPending.add(join(stagingPath, entry.name));
        }
      }
    }
    for (const folder of cleanupPending) await finishUpload(folder);
    await recordings.recoverDeletions(playlists.active);
    uploadsInspected = true;
  }
  const commit = task => enqueue(async () => {
    await recoverDeletions();
    return task();
  });
  // Use the existing ledger so a lost skip response remains queryable across upgrades.
  const controls = createCommandReceipts(join(dirname(levelsFile), 'skip-receipts.json'), commit,
    (deadline, { action, level }) => sendCommand(controlSocket,
      commands.get(action) + (action === 'level' ? ' ' + level : ''), 4096, deadline));
  const artwork = createArtwork(libraryPath, { cacheDirectory: artworkDirectory, playoutRoot: recordings.root });
  const historyArtwork = createHistoryArtwork({ libraryPath, listTracks, artwork });
  const libraryMetadata = createLibraryMetadata(libraryPath, fileInfo);
  const levels = createLibraryLevels(libraryPath, levelsFile, fileInfo);

  // Called inside the library mutation queue. Retrying only reconciles the
  // transmitter's file list. It never repeats the upload or removal.
  async function syncRotation() {
    clearTimeout(retryRotation);
    rotationPending = await command('tx.sync_library').catch(() => null) !== 'ok';
    if (rotationPending) retryRotation = setTimeout(reconcileRotation, 15_000).unref();
    return !rotationPending;
  }

  async function listTracks(includeSource = false) {
    try {
      await checkDirectory(libraryPath);
      const entries = await readdir(libraryPath, { withFileTypes: true });
      const tracks = [];
      for (const entry of entries) {
        if (!entry.isFile() || !validName(entry.name)) continue;
        const info = await fileInfo(join(libraryPath, entry.name));
        if (!info) continue;
        const track = trackInfo(entry.name, info);
        if (includeSource) track.source = audioFileFingerprint(info);
        tracks.push(track);
      }
      tracks.sort((a, b) => a.name.localeCompare(b.name));
      return { tracks };
    } catch (error) {
      throw storageError(error);
    }
  }

  async function currentLibrary() {
    await levels.ready();
    let snapshot;
    let version;
    do {
      version = libraryVersion;
      snapshot = await listTracks(true);
    } while (version !== libraryVersion);
    const readings = levels.describe(snapshot.tracks);
    const { tracks, metadataPending } = libraryMetadata.describe(snapshot.tracks);
    return { tracks: tracks.map(t => ({ ...t, levels: readings.get(t.id) })), metadataPending, levelLimits, maxBytes, rotationPending };
  }

  function list() {
    pendingLibrary ??= currentLibrary().finally(() => { pendingLibrary = undefined; });
    return pendingLibrary;
  }

  async function upload(request) {
    if (!uploadTypes.has(mediaType(request))) {
      throw new OperationError(415, 'Upload an MP3, M4A, or FLAC audio file.');
    }
    if (Number(request.headers['content-length']) > maxBytes) {
      throw new OperationError(413, `The audio file exceeds the ${uploadLimitMiB} MiB upload limit.`);
    }
    const name = uploadName(request);
    if (uploads >= 2) throw new OperationError(429, 'Two files are already uploading. Try again shortly.');
    uploads += 1;
    let folder;
    let file;
    let added = false;

    try {
      await checkDirectory(libraryPath);
      await checkDirectory(stagingPath);
      if (!uploadsInspected) await enqueue(recoverDeletions);
      folder = await mkdtemp(join(stagingPath, 'track-'));
      const staged = join(folder, `audio${extname(name).toLowerCase()}`);
      file = await open(staged, 'wx', 0o640);
      const onStall = () => request.destroy();
      request.setTimeout?.(uploadIdleMs, onStall);
      let size;
      try {
        size = await readBody(request, maxBytes, (chunk) => file.writeFile(chunk));
      } finally {
        request.removeListener('timeout', onStall);
        request.setTimeout?.(0);
      }
      await file.sync();
      await file.close();
      file = null;
      if (size === 0) throw new OperationError(422, 'The upload is empty.');

      await probe(staged);
      const info = await lstat(staged, { bigint: true });
      return await commit(async () => {
        const candidate = await publishTrack(staged, libraryPath, name);
        added = true;
        libraryVersion += 1;
        await finishUpload(folder);
        folder = undefined;
        const rotationConfirmed = await syncRotation();
        return { track: trackInfo(candidate, info), rotationConfirmed,
          message: rotationConfirmed ? 'Track added to rotation.' : 'Track saved. Rotation refresh is pending.' };
      });
    } catch (error) {
      throw storageError(error);
    } finally {
      uploads -= 1;
      if (file) await file.close().catch(() => {});
      if (folder) await finishUpload(folder);
      if (added) refreshLevels();
    }
  }

  async function checkSelection(track, tracks) {
    const [active, live] = await Promise.all([playlists.active(), playlists.liveSelection()]);
    if (!live && allowOfflineLibrary && !active.id && !active.revision) return;
    if (!live || live.id !== active.id || live.revision !== active.revision || live.repeat !== active.repeat) {
      throw new OperationError(409, 'The transmitter selection is unconfirmed. Confirm the active playlist before deleting a recording.');
    }
    if (!active.id && (await status()).transmitter === 'disabled') return;
    const paths = active.id ? active.tracks : tracks.map(t => join(libraryPath, t.name));
    const deadline = Date.now() + 5000;
    const safe = await recordings.protectsSelection(track, paths, path => {
      if (Date.now() > deadline) throw new OperationError(503, 'Could not check the remaining recordings in time.');
      return canStartRecording(path);
    });
    if (!safe) throw new OperationError(409, active.id
      ? 'This is the last playable recording in the selected playlist. Switch to another playlist or the library before deleting it.'
      : 'This is the last playable recording in the library. Add another recording or stop the transmitter before deleting it.');
  }

  async function remove(id, readSchedule) {
    try {
      return await commit(async () => {
        if (cleanupPending.size) throw new OperationError(503, 'An upload still needs storage cleanup. Retry deletion shortly.');
        const { tracks } = await listTracks();
        const track = tracks.find((candidate) => candidate.id === id);
        if (!track) throw new OperationError(404, 'The track is no longer in the rotation.');
        if (readSchedule) await playlists.ensureScheduledTracks((await readSchedule()).entries, id);
        await checkSelection(track, tracks);
        try {
          await recordings.retire(track);
        } catch (error) {
          void reconcileRotation();
          if (error.code === 'ENOENT') throw new OperationError(404, 'The track is no longer in the rotation.');
          throw error;
        } finally {
          libraryVersion += 1;
        }
        const rotationConfirmed = await syncRotation();
        refreshLevels();
        return { rotationConfirmed, message: rotationConfirmed ? 'Track permanently deleted.' :
          'Track permanently deleted. Rotation refresh is pending.' };
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async function control(request, onStop) {
    const input = await readOperationJson(request, 1024);
    const check = typeof input?.action === 'string' && input.action.endsWith('-status');
    const action = check ? input.action.slice(0, -7) : input?.action;
    if (!commands.has(action)) throw new OperationError(400, 'Choose a supported transmitter action.');
    const requestData = { action };
    if (action === 'level') {
      if (!Number.isInteger(input.level) || input.level < 0 || input.level > 100) {
        throw new OperationError(400, 'Choose an output level from 0 to 100 percent.');
      }
      requestData.level = input.level;
    }
    return check ? controls.status(input.operationId, requestData) : controls.start(input.operationId, requestData, onStop);
  }

  async function status() {
    const answer = await command('tx.status').catch(() => null);
    if (answer === 'stopped') return { transmitter: 'disabled', source: null };
    if (answer === 'waiting') return { transmitter: 'enabled', source: null };
    if (answer === 'studio' || answer === 'rotation') return { transmitter: 'enabled', source: answer };
    return { transmitter: 'unavailable', source: null };
  }

  async function masterLevel() {
    const answer = await command('tx.level').catch(() => '');
    return /^(?:100|[1-9]?\d)$/.test(answer) ? Number(answer) : null;
  }

  async function broadcastStartedAt() {
    try {
      const start = JSON.parse(await command('tx.uptime'));
      if (start === null) return null;
      if (Number.isFinite(start) && start > 0) return new Date(start * 1000).toISOString();
    } catch {
      // An unavailable control socket or an older transmitter has no session clock.
    }
    return undefined;
  }

  async function trackTiming() {
    const result = await command('tx.now').catch(() => 'null');
    try {
      const value = JSON.parse(result);
      if (!value || !Number.isFinite(value.elapsed) || value.elapsed < 0) return null;
      const duration = Number.isFinite(value.duration) && value.duration > 0 ? value.duration : null;
      const path = typeof value.path === 'string' ? value.path : null;
      return { elapsed: value.elapsed, duration, path, studio: value.studio === true,
        ...trackMetadata(value.title, value.artist, path) };
    } catch {
      return null;
    }
  }

  async function broadcastCues(history = false) {
    return JSON.parse(await sendCommand(controlSocket, history ? 'tx.cues history' : 'tx.cues', (history ? 512 : 256) * 1024));
  }

  const playlists = createPlaylists({ directory: playlistsPath, libraryPath, listTracks, getLibraryVersion: () => libraryVersion, commit, command, recordings });
  function refreshLevels() {
    void list().catch(error => console.warn('Library scan could not list tracks:', error.message));
  }

  function reconcileRotation() {
    rotationPending = true;
    return commit(syncRotation).catch(error => {
      console.warn('Library reconciliation pending:', error.code ?? error.message);
      clearTimeout(retryRotation);
      retryRotation = setTimeout(reconcileRotation, 15_000).unref();
      return false;
    });
  }

  return { artwork, broadcastCues, broadcastStartedAt, control, historyArtwork, list, masterLevel, playlists, recoverDeletions: () => enqueue(recoverDeletions), reconcileRotation, refreshLevels, remove, status, trackTiming, upload };
}
