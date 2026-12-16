import { audioDemuxer, canStartRecording } from './audio-tags.mjs';
import { createRecordings } from './playlist-recordings.mjs';
import { createPlaylistSwitches } from './playlist-switches.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { OperationError } from './operation-error.mjs';

const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const trackIdPattern = /^[a-f0-9]{64}$/;
const maxTracks = 100;
const maxPlaylists = 100;
const maxStoredBytes = 8 * 1024 * 1024;
const libraryState = { id: '', revision: '', repeat: true, tracks: [] };

export function validPlaylistId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function validName(name) {
  return typeof name === 'string' && name.trim() === name && name.length >= 1 && name.length <= 80 &&
    !/[\u0000-\u001f\u007f]/u.test(name);
}

function validTrackName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' &&
    !/[\\/\u0000-\u001f\u007f]/u.test(name);
}

function validTrack(track) {
  return track && typeof track.id === 'string' && trackIdPattern.test(track.id) && validTrackName(track.name) &&
    (track.digest === undefined || (typeof track.digest === 'string' && trackIdPattern.test(track.digest))) &&
    (track.bytes === undefined || (Number.isSafeInteger(track.bytes) && track.bytes >= 0));
}

function validSaved(value) {
  return Array.isArray(value) && value.length <= maxPlaylists &&
    value.every((entry) => entry && validPlaylistId(entry.id) &&
      (entry.revision === undefined || validPlaylistId(entry.revision) ||
        (typeof entry.revision === 'string' && trackIdPattern.test(entry.revision))) &&
      (entry.creation === undefined || (validPlaylistId(entry.creation?.id) && trackIdPattern.test(entry.creation.hash))) &&
      validName(entry.name) && Array.isArray(entry.tracks) && entry.tracks.length <= maxTracks &&
      entry.tracks.every(validTrack)) && new Set(value.map(({ id }) => id)).size === value.length;
}

function missingPlaylist() {
  return new OperationError(404, 'This playlist no longer exists.');
}

function playlistRevision(entry) {
  // Legacy lists need a stable version even before the offline migration has run.
  return entry.revision ?? createHash('sha256').update(JSON.stringify([entry.name, entry.tracks])).digest('hex');
}

export function createPlaylists({ directory, libraryPath, listTracks, commit, command, getLibraryVersion = () => 0, recordings = createRecordings(directory, libraryPath) }) {
  const savedFile = join(directory, 'saved.json');
  const activeFile = join(directory, 'active.json');
  const scheduledFile = join(directory, 'scheduled.json');

  function validActive(value) {
    return value && (value.id === '' || validPlaylistId(value.id)) &&
      (value.revision === '' || validPlaylistId(value.revision)) &&
      typeof value.repeat === 'boolean' && Array.isArray(value.tracks) && value.tracks.length <= maxTracks &&
      (value.trackBytes === undefined || (Array.isArray(value.trackBytes) &&
        value.trackBytes.length === value.tracks.length &&
        value.trackBytes.every(size => size === null || (Number.isSafeInteger(size) && size >= 0)))) &&
      value.tracks.every((path) => typeof path === 'string' && isAbsolute(path) &&
        (validTrackName(relative(libraryPath, path)) || recordings.pinned(path)));
  }

  async function readState(file, fallback, validate) {
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid playlist directory');
      const info = await lstat(file).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!info) return fallback;
      if (!info.isFile() || info.size > maxStoredBytes) throw new Error('Invalid playlist file');
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (!validate(state)) throw new Error('Invalid playlist data');
      return state;
    } catch {
      throw new OperationError(503, 'The saved playlist storage could not be read.');
    }
  }

  async function writeState(file, value) {
    const temporary = join(directory, `.write-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o640 });
      await rename(temporary, file);
    } catch (error) {
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
        throw new OperationError(507, 'The radio server is out of space.');
      }
      throw new OperationError(503, 'The saved playlist storage could not be updated.');
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  const saved = () => readState(savedFile, [], validSaved);
  const active = () => readState(activeFile, libraryState, validActive);

  async function liveSelection() {
    try {
      const value = JSON.parse(await command('tx.selection'));
      if (value && (value.id === '' || validPlaylistId(value.id)) &&
          (value.revision === '' || validPlaylistId(value.revision)) && typeof value.repeat === 'boolean') return value;
    } catch {
      // A disconnected or older transmitter cannot identify its current selection.
    }
    return null;
  }

  function matchesSelection(current, live) {
    return live && live.id === current.id && live.revision === current.revision && live.repeat === current.repeat;
  }

  async function choices() {
    return (await saved()).map(({ id, name }) => ({ id, name }));
  }

  async function library() {
    const { tracks } = await listTracks();
    return { byId: new Map(tracks.map(track => [track.id, track])),
      byName: new Map(tracks.map(track => [track.name, track])) };
  }

  async function reference(track) {
    return { id: track.id, name: track.name, digest: await recordings.identify(track), bytes: track.bytes };
  }

  async function resolveTrack(ref, library, identify = recordings.identify) {
    if (!ref.digest) return library.byId.get(ref.id);
    const named = library.byName.get(ref.name);
    if (named && await identify(named) === ref.digest) return named;
    // Also recover a renamed byte-identical recording. Size avoids unrelated file reads.
    for (const candidate of library.byId.values()) {
      if (candidate !== named && candidate.bytes === ref.bytes &&
          await identify(candidate) === ref.digest) return candidate;
    }
  }

  // A local import can match its saved hash but still have no decodable audio.
  // Cache only successful checks, by content and decoder. Verify the bytes again
  // after FFmpeg returns so an external replacement cannot validate other audio.
  const decodable = new Set();
  async function playable(track) {
    const digest = await recordings.identify(track);
    const path = join(libraryPath, track.name);
    const key = audioDemuxer(path) + ':' + digest;
    if (decodable.has(key)) return true;
    if (!await canStartRecording(path)) return false;
    if (await recordings.identify(track) !== digest) {
      throw new OperationError(409, 'Recording changed while checking audio. Refresh and retry.');
    }
    if (decodable.size >= 4096) decodable.delete(decodable.values().next().value);
    decodable.add(key);
    return true;
  }

  // Called under the shared write lock. Resolve renamed and duplicate recordings
  // by the same identity rules as playout, without publishing any pins.
  async function ensureScheduledTracks(shows, excludingId, choices) {
    const assignments = new Map(shows.filter(s => s.playlistId).map(s => [s.playlistId, s.title]));
    if (!assignments.size) return;
    const available = await library();
    const excluded = available.byId.get(excludingId);
    if (excluded) {
      available.byId.delete(excludingId);
      available.byName.delete(excluded.name);
    }
    const digests = new Map();
    const identify = t => cached(digests, t.id, () => recordings.identify(t));
    for (const entry of choices ?? await saved()) {
      if (!assignments.has(entry.id)) continue;
      let ready = false, affected = !excludingId;
      for (const ref of entry.tracks) {
        const track = await resolveTrack(ref, available, identify);
        if (track && await playable(track)) { ready = true; break; }
        if (excluded && (ref.digest ? ref.bytes === excluded.bytes && ref.digest === await identify(excluded) : ref.id === excludingId)) affected = true;
      }
      if (affected && !ready) {
        throw new OperationError(409, `“${entry.name}” needs at least one available track for “${assignments.get(entry.id)}”. Add a track or change the schedule first.`);
      }
    }
  }

  // Only display reads share this snapshot. Playout still verifies the pinned bytes.
  let pendingIndex;
  let lastIndex;
  async function readIndex() {
    const version = getLibraryVersion();
    if (pendingIndex?.version === version) return pendingIndex.result;
    const result = (async () => {
      const { tracks } = await listTracks(true);
      if (version !== getLibraryVersion()) return readIndex();
      const revision = createHash('sha256').update(JSON.stringify(tracks.map(t => [t.id, t.source]))).digest('hex');
      if (lastIndex?.revision === revision) return lastIndex;
      lastIndex = { revision, byId: new Map(tracks.map(t => [t.id, t])),
        byName: new Map(tracks.map(t => [t.name, t])), digests: new Map(), rows: new Map() };
      return lastIndex;
    })();
    pendingIndex = { version, result };
    try { return await result; }
    finally { if (pendingIndex?.result === result) pendingIndex = undefined; }
  }

  function cached(map, key, calculate) {
    if (map.has(key)) return map.get(key);
    const result = calculate().catch(error => {
      if (map.get(key) === result) map.delete(key);
      throw error;
    });
    if (map.size >= maxPlaylists * maxTracks) map.delete(map.keys().next().value);
    map.set(key, result);
    return result;
  }

  function displayRow(ref, index) {
    const key = JSON.stringify([ref.id, ref.name, ref.digest, ref.bytes]);
    return cached(index.rows, key, async () => {
      const track = await resolveTrack(ref, index, candidate =>
        cached(index.digests, candidate.id, () => recordings.identify(candidate)));
      return { id: track?.id ?? ref.id, name: track?.name ?? ref.name, available: Boolean(track) };
    });
  }

  async function detailedPage(entries) {
    if (!entries.some(entry => entry.tracks.length)) return new Map(entries.map(entry => [entry.id, []]));
    const index = await readIndex();
    const page = new Map();
    for (const entry of entries) {
      const rows = [];
      for (const ref of entry.tracks) rows.push(await displayRow(ref, index));
      page.set(entry.id, rows);
    }
    return page;
  }

  // A poll resumes one snapshot, even if indexing alone takes longer than the response budget.
  const pendingReads = new Map();
  async function readDetails(requested, progressive, cursor) {
    let details, nextCursor;
    if (progressive) {
      const version = getLibraryVersion();
      const signature = JSON.stringify(requested.map(entry => [entry.id, playlistRevision(entry)]));
      const previous = pendingReads.get(cursor);
      const resume = previous?.version === version && previous.signature === signature && previous.expires > Date.now();
      const work = resume ? previous.work : detailedPage(requested);
      let timer;
      try {
        details = await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, 300, null); })]);
      } finally {
        clearTimeout(timer);
        if (resume) pendingReads.delete(cursor);
      }
      if (!details) {
        nextCursor = resume ? cursor : randomUUID();
        for (const [key, item] of pendingReads) {
          if (item.expires <= Date.now()) pendingReads.delete(key);
        }
        if (pendingReads.size >= 32) pendingReads.delete(pendingReads.keys().next().value);
        pendingReads.set(nextCursor, { work, signature, version, expires: Date.now() + 60000 });
      }
    } else {
      details = await detailedPage(requested);
    }
    return { details, nextCursor };
  }

  async function memberships(cursor) {
    const entries = await saved();
    const { details, nextCursor } = await readDetails(entries, true, cursor);
    if (!details) return { cursor: nextCursor };
    const memberships = Object.create(null);
    for (const entry of entries) {
      const availableIds = new Set(details.get(entry.id).filter(row => row.available).map(row => row.id));
      for (const id of availableIds) (memberships[id] ??= []).push(entry.name);
    }
    return { memberships };
  }

  async function list({ page, selected, progressive = false, cursor } = {}) {
    const [entries, current, live] = await Promise.all([saved(), active(), liveSelection()]);
    const offset = Math.min(page ?? 0, Math.max(0, Math.ceil(entries.length / 10) - 1)) * 10;
    const requested = entries.filter((entry, i) =>
      page === undefined || (i >= offset && i < offset + 10) || entry.id === selected);
    const { details, nextCursor } = await readDetails(requested, progressive, cursor);
    const playlists = entries.map(entry => ({
      id: entry.id, name: entry.name, revision: playlistRevision(entry), trackCount: entry.tracks.length,
      ...(details?.has(entry.id) && { tracks: details.get(entry.id) }),
    }));
    return { playlists, ...(progressive && { detailsPending: !details }), ...(nextCursor && { cursor: nextCursor }), activePlaylistId: live?.id || null, requestedPlaylistId: current.id || null,
      selectionStatus: !live ? 'unknown' : matchesSelection(current, live) ? 'confirmed' : 'unconfirmed',
      autoRepeat: live?.repeat ?? null };
  }

  async function save(input, id, readSchedule) {
    const name = typeof input?.name === 'string' ? input.name.trim() : null;
    const trackIds = input?.trackIds;
    if (!validName(name)) throw new OperationError(400, 'Choose a playlist name of up to 80 characters.');
    if (!Array.isArray(trackIds) || trackIds.length > maxTracks ||
      !trackIds.every((trackId) => typeof trackId === 'string' && trackIdPattern.test(trackId))) {
      throw new OperationError(400, 'Choose up to 100 valid tracks for the playlist.');
    }

    return commit(async () => {
      const entries = await saved();
      // Store the submission fingerprint with the playlist in one rename.
      // It survives a restart and later edits without exposing the creation key.
      let creation;
      if (!id && input.creationId !== undefined) {
        if (!validPlaylistId(input.creationId)) throw new OperationError(400, 'Invalid playlist creation ID.');
        creation = { id: input.creationId, hash: createHash('sha256').update(JSON.stringify([name, trackIds])).digest('hex') };
        const previous = entries.find(entry => entry.creation?.id === creation.id);
        if (previous) {
          if (previous.creation.hash !== creation.hash) {
            throw new OperationError(409, 'This submission already created a different version. Review the saved playlist before editing it.');
          }
          return { id: previous.id, message: 'Playlist saved.' };
        }
      }
      const index = entries.findIndex((entry) => entry.id === id);
      if (id && index === -1) throw missingPlaylist();
      if (id && input.revision !== playlistRevision(entries[index])) {
        throw new OperationError(409, 'This playlist changed since you opened it. Review the saved version before saving your draft.');
      }
      if (!id && entries.length >= maxPlaylists) {
        throw new OperationError(409, 'The station already has 100 saved playlists.');
      }

      const available = await library();
      const originals = entries[index]?.tracks ?? [];
      const previous = new Map(originals.map(track => [track.id, track]));
      // Positions refer to the revision checked above. Only a newly selected
      // row (null) should replace saved bytes when a library ID is reused.
      const retained = input.retained;
      if (retained !== undefined && (!id || !Array.isArray(retained) || retained.length !== trackIds.length ||
        !retained.every(i => i === null || (Number.isInteger(i) && i >= 0 && i < originals.length)))) {
        throw new OperationError(400, 'Invalid playlist positions. Reopen the playlist.');
      }
      const tracks = [];
      for (const [position, trackId] of trackIds.entries()) {
        const live = available.byId.get(trackId);
        const original = retained ? originals[retained[position]] : previous.get(trackId);
        if (original && original.id !== trackId &&
            (!live || !original.digest || await recordings.identify(live) !== original.digest)) {
          throw new OperationError(409, 'A playlist recording changed. Review the selection before saving.');
        }
        const track = original?.digest ? original : live ? await reference(live) : original;
        if (!track) throw new OperationError(409, 'A selected track is no longer in the library. Refresh and try again.');
        tracks.push(track);
      }
      const playlist = { id: id ?? randomUUID(), name, tracks, revision: randomUUID(),
        creation: creation ?? entries[index]?.creation };
      if (id && readSchedule) {
        const assigned = (await readSchedule()).entries.filter(show => show.playlistId === id);
        if (assigned.length) await ensureScheduledTracks(assigned, undefined, [playlist]);
      }
      const selected = id ? (await active()).id === id : false;
      if (index === -1) entries.push(playlist);
      else entries[index] = playlist;
      await writeState(savedFile, entries);
      return { id: playlist.id, message: selected ? 'Playlist saved. Play it again to apply the changes.' : 'Playlist saved.' };
    });
  }

  async function remove(id, readSchedule, revision) {
    return commit(async () => {
      const [entries, current, schedule] = await Promise.all([saved(), active(), readSchedule()]);
      const remaining = entries.filter((entry) => entry.id !== id);
      if (remaining.length === entries.length) throw missingPlaylist();
      const referenced = schedule.entries.filter(show => show.playlistId === id);
      if (referenced.length) {
        throw new OperationError(409, `Reassign or remove this playlist in the published schedule first: ${referenced.map(show => '“' + show.title + '”').join(', ')}.`);
      }
      if (revision !== playlistRevision(entries.find(entry => entry.id === id))) {
        throw new OperationError(409, 'This playlist changed. Review the updated tracks before confirming deletion again.');
      }
      const live = await liveSelection();
      if (current.id === id || live?.id === id) {
        throw new OperationError(409, 'Switch to the library or a different playlist before deleting this one.');
      }
      if (!live && current.revision) {
        throw new OperationError(503, 'The current broadcast source could not be checked. Try again when the transmitter is available.');
      }
      await writeState(savedFile, remaining);
      return { message: 'Playlist deleted.' };
    });
  }

  async function confirmSelection(state, message, { start = false } = {}) {
    const confirmation = await command('tx.playlist').catch(() => null);
    if (confirmation !== 'ok') return { confirmed: false, message: 'The selection was requested. The transmitter did not confirm the change.' };
    await recordings.prune(new Set(state.tracks)).catch(e => console.warn('Playout cache cleanup deferred:', e.code));
    if (!start) return { confirmed: true, message };

    const started = await command('tx.start').catch(() => null);
    return {
      confirmed: started === 'ok',
      message: started === 'ok' ? `${message} Transmitter enabled.` : `${message} The transmitter did not confirm starting.`,
    };
  }

  async function activateLocked(input, { canStart = () => true, revision = randomUUID(), deadline } = {}) {
    const id = input?.playlistId;
    if (id !== null && !validPlaylistId(id)) {
      throw new OperationError(400, 'Choose a saved playlist or the library rotation.');
    }

    const preparation = deadline !== undefined ? commit.allowTransport?.() : undefined;
    const ready = async () => {
      if (preparation) await preparation.drain();
      return !preparation?.cancelled && canStart();
    };
    const missed = () => ({ missed: true, confirmed: false, message: preparation?.cancelled
      ? 'The scheduled start was cancelled by a Stop request.'
      : 'The scheduled start minute has passed. Playback was left as selected.' });
    let current, state;
    let message = 'Library rotation selected.';
    const created = new Set();
    let written = false;
    try {
      current = await active();
      state = { ...current, id: id ?? '', revision, tracks: [], trackBytes: [] };
      if (id !== null) {
        if (!await ready()) return missed();
        const playlist = (await saved()).find(entry => entry.id === id);
        if (!playlist) throw missingPlaylist();
        if (!await ready()) return missed();
        const available = await library();
        const identify = async track => await ready() ? recordings.identify(track) : undefined;
        for (const ref of playlist.tracks) {
          if (!await ready()) return missed();
          const track = await resolveTrack(ref, available, identify);
          if (!await ready()) return missed();
          if (!track || (!state.tracks.length && !await playable(track))) continue;
          const digest = ref.digest ?? await identify(track);
          if (!await ready()) return missed();
          state.tracks.push(await recordings.pin(track, digest, created));
          state.trackBytes.push(track.bytes ?? null);
        }
        if (!await ready()) return missed();
        if (!state.tracks.length) throw new OperationError(409, 'This playlist has no available tracks.');
        message = state.tracks.length < playlist.tracks.length ? 'Playlist selected. Unavailable tracks were skipped.' : 'Playlist selected.';
      }
      if (deadline !== undefined) {
        await writeState(scheduledFile, state);
        // From here until selection is recorded, all commands must be serial again.
        await preparation?.close();
        if (preparation?.cancelled || !canStart()) {
          await unlink(scheduledFile);
          return missed();
        }
        // The candidate is never the startup playlist until selection is acknowledged.
        written = true;
        const ticket = JSON.stringify({ revision, deadline: deadline / 1000 });
        const reply = await command('tx.scheduled_start ' + ticket).catch(() => null);
        if (reply === 'expired' || reply === 'invalid') {
          written = false;
          await unlink(scheduledFile);
          if (reply === 'expired') return { missed: true, confirmed: false };
          throw new OperationError(503, 'The transmitter rejected the scheduled playlist.');
        }
        const selected = reply === 'ok' || reply === 'selected-expired' || matchesSelection(state, await liveSelection());
        if (!selected) return { confirmed: false, message: 'The transmitter did not confirm starting the scheduled playlist.' };
        try {
          await rename(scheduledFile, activeFile);
        } catch {
          return { confirmed: false, message: 'The transmitter selected the playlist, but the studio could not save it as the active selection.' };
        }
        await recordings.prune(new Set(state.tracks)).catch(e => console.warn('Playout cache cleanup deferred:', e.code));
        if (reply === 'selected-expired') return { missed: true, confirmed: false,
          message: 'The playlist was selected. Its start minute ended before the transmitter could enable the broadcast.' };
        if (reply !== 'ok') return { confirmed: false, message: 'Playlist selection confirmed. The transmitter did not confirm starting.' };
        return { confirmed: true, message: message + ' Transmitter enabled.' };
      }
      await writeState(activeFile, state);
      written = true;
    } finally {
      if (preparation) await preparation.close();
      if (!written && created.size) {
        await recordings.discard(created, new Set(current.tracks)).catch(e => console.warn('Unused playout copy cleanup deferred:', e.code));
      }
    }
    return confirmSelection(state, message, { start: id !== null });
  }

  function activate(input, options) {
    return commit(() => activateLocked(input, options));
  }

  function withScheduledPlayout(task) {
    return commit(() => task(activateLocked));
  }

  async function repeat(input) {
    if (typeof input?.enabled !== 'boolean') throw new OperationError(400, 'Choose whether to repeat the playlist.');
    return commit(async () => {
      const current = await active();
      if (!matchesSelection(current, await liveSelection())) {
        throw new OperationError(409, 'Confirm the broadcast source before changing auto-repeat.');
      }
      const state = { ...current, repeat: input.enabled };
      await writeState(activeFile, state);
      return confirmSelection(state, input.enabled ? 'Auto-repeat enabled.' : 'Auto-repeat disabled.');
    });
  }

  // Run offline before Liquidsoap reads an existing active.json on upgrade/restore.
  async function migrate({ checkOnly = false } = {}) {
    const entries = await saved();
    const current = await active();
    const available = await library();
    let changed = false;
    let unresolved = 0;
    for (const entry of entries) {
      if (!entry.revision) { entry.revision = playlistRevision(entry); changed = true; }
      for (let i = 0; i < entry.tracks.length; i++) {
        const ref = entry.tracks[i];
        if (ref.digest) continue;
        const track = available.byId.get(ref.id);
        if (track) { entry.tracks[i] = await reference(track); changed = true; }
        else unresolved++;
      }
    }
    const selected = entries.find(entry => entry.id === current.id);
    const paths = [];
    const trackBytes = [];
    let unresolvedActiveTracks = 0;
    let ready = false;
    for (const [index, path] of current.tracks.entries()) {
      const pinRef = recordings.pinned(path);
      if (pinRef) {
        try {
          if (await recordings.checksum(path) !== pinRef.digest) throw new Error('Damaged active playout copy');
          if (!checkOnly) {
            const savedRef = selected?.tracks.find(item => item.name === pinRef.name && item.digest === pinRef.digest);
            await recordings.adoptPin(path, available.byId, savedRef);
          }
          paths.push(path);
          trackBytes.push((await lstat(path)).size);
          ready ||= await canStartRecording(path);
          continue;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const name = basename(path);
      let track = available.byName.get(name);
      const ref = pinRef ?? selected?.tracks.find(t => t.name === name && t.id === track?.id);
      if (pinRef && (!track || await recordings.identify(track) !== pinRef.digest)) {
        const savedRef = selected?.tracks.find(item => item.digest === pinRef.digest);
        // The active revision can predate the saved playlist. Its immutable
        // path stores the digest. Older backups may not yet have a size hint.
        const size = current.trackBytes?.[index] ?? savedRef?.bytes;
        track = undefined;
        for (const candidate of available.byId.values()) {
          if ((size == null || candidate.bytes === size) && await recordings.identify(candidate) === pinRef.digest) {
            track = candidate;
            break;
          }
        }
        if (!track) {
          // A removed recording may legitimately leave an unavailable immutable path.
          paths.push(path);
          trackBytes.push(size ?? null);
          unresolvedActiveTracks++;
          continue;
        }
      }
      if (!track || !ref?.digest || await recordings.identify(track) !== ref.digest) {
        throw new OperationError(409, 'Cannot verify active recording: ' + name + '. Review the active playlist before updating.');
      }
      ready ||= await playable(track);
      trackBytes.push(track.bytes ?? null);
      paths.push(checkOnly ? path : await recordings.pin(track, ref.digest));
    }
    if (current.id && !ready) {
      throw new OperationError(409, 'The active playlist has no playable recording. Restore the audio or select another playlist before updating.');
    }
    if (!checkOnly) {
      if (changed) await writeState(savedFile, entries);
      const moved = paths.some((path, i) => path !== current.tracks[i]);
      if (moved || trackBytes.some((size, i) => size !== current.trackBytes?.[i])) {
        await writeState(activeFile, { ...current, tracks: paths, trackBytes, revision: moved ? randomUUID() : current.revision });
      }
    }
    return { playlists: entries.length, activeTracks: paths.length - unresolvedActiveTracks,
      unresolvedActiveTracks, unresolvedLegacyTracks: unresolved };
  }

  const switchFile = join(directory, 'switches.json');
  const validReceipt = record => record && validPlaylistId(record.id) &&
    (record.playlistId === null || validPlaylistId(record.playlistId)) &&
    (record.previousId === null || validPlaylistId(record.previousId)) &&
    ['pending', 'confirmed', 'unconfirmed', 'failed'].includes(record.state) && typeof record.message === 'string';
  const switches = createPlaylistSwitches({
    validId: validPlaylistId, activate,
    read: () => readState(switchFile, [], rows => Array.isArray(rows) && rows.length <= 32 && rows.every(validReceipt)),
    write: rows => writeState(switchFile, rows),
    observe: async record => {
      const live = await liveSelection();
      if (live?.revision !== record.id || live.id !== (record.playlistId ?? '')) return false;
      return record.playlistId === null || ['studio', 'rotation', 'waiting'].includes(await command('tx.status').catch(() => null));
    },
  });
  return { list, memberships, choices, ensureScheduledTracks, save, remove, active, liveSelection, activate, withScheduledPlayout, switches, repeat, migrate, commit };
}
