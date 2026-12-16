import { startBroadcastSync } from './broadcast-sync.js?v=block-recovery';
import { showPCSourceStatus } from './pc-source.js?v=studio-guard';
import { showMicrophoneAvailability } from './microphone.js?v=desk-2';
import { mountStudioMeters } from './studio-meters.js?v=desk';
import { studioCommand } from './studio-commands.js';
import { showMaster } from './studio-output.js?v=desk-2';
import { mountListenerSpectrum } from './listener-spectrum.js?v=retained-peaks';
import { checkSession, confirmOperation, transmitRequest } from './transmit-api.js?v=studio-guard';
import { createStationClock, formatTrackTime, formatUptime } from './radio-clock.js';
import { mountTrackArtwork } from './track-artwork.js';
import { studioSources, studioTitle } from './studio-sources.js';

const refreshButton = document.querySelector('[data-refresh]');
const stateLabel = document.querySelector('[data-broadcast-state]');
const stateText = stateLabel.querySelector('[data-broadcast-state-label]');
const stateDetail = document.querySelector('[data-broadcast-detail]');
const trackLabel = document.querySelector('[data-track]');
const artistLabel = document.querySelector('[data-artist]');
const sourcePicker = document.querySelector('[data-studio-source]');
const sourceFeedback = document.querySelector('[data-source-feedback]');
const operator = document.documentElement.dataset.studioRole === 'admin';
const showArtwork = mountTrackArtwork(document.querySelector('[data-track-artwork]'));
const timingPanel = document.querySelector('[data-track-timing]');
const progress = document.querySelector('[data-track-progress]');
const elapsedLabel = document.querySelector('[data-track-elapsed]');
const durationLabel = document.querySelector('[data-track-duration]');
const listenersLabel = document.querySelector('[data-listeners]');
const formatLabel = document.querySelector('[data-live-format]');
const uptimeLabel = document.querySelector('[data-uptime]');
const broadcastButton = document.querySelector('[data-broadcast-toggle]');
const broadcastLabel = document.querySelector('[data-broadcast-label]');
const skipButton = document.querySelector('[data-skip]');
const controlFeedback = document.querySelector('[data-control-feedback]');
const monitorButton = document.querySelector('[data-monitor]');
const monitorLabel = document.querySelector('[data-monitor-label]');
const monitorFeedback = document.querySelector('[data-monitor-feedback]');
const audio = document.querySelector('[data-monitor-audio]');
const meters = mountStudioMeters();
const studioDate = document.querySelector('[data-studio-date]');
const dateFormat = new Intl.DateTimeFormat('en-AU', { dateStyle: 'full', timeZone: 'Australia/Melbourne' });
for (const scale of document.querySelectorAll('.meter-scale')) {
  for (let db = 0; db >= -60; db -= 6) {
    const mark = document.createElement('span');
    mark.textContent = String(db).replace('-', '−');
    scale.append(mark);
  }
}

const signalLabels = new Map([
  ['on-air', 'On air'],
  ['off-air', 'Off air'],
  ['unavailable', 'Unavailable'],
]);
let statusTimer;
let liveMonitor;
let refreshing;
let statusPaused = false;
let workingControl = false;
const skipRequest = studioCommand('Skip', ['skip']);
const broadcastRequest = studioCommand('Broadcast', ['start', 'stop']);
let monitorState = 'idle';
let timing;
let broadcastStartedAt = null;
let onAir = false;
let transmitter = 'unavailable';
let source;
let savedSource;
let requestedSource;
let attempt = 0;
const stationClock = createStationClock();
const showSpectrum = mountListenerSpectrum(document.querySelector('.programme-spectrum'),
  new URL('../radio-sync', import.meta.url), () => liveMonitor?.position());

function updateMonitorSpectrum() {
  if (monitorState !== 'playing') return showSpectrum(monitorState);
  if (audio.paused || audio.muted || audio.volume === 0) return showSpectrum('idle');
  showSpectrum(audio.readyState >= audio.HAVE_FUTURE_DATA ? 'playing' : 'loading');
}

function updateControlButtons() {
  const enabled = transmitter === 'enabled';
  broadcastButton.disabled = workingControl || (!broadcastRequest.pending && transmitter === 'unavailable');
  broadcastButton.toggleAttribute('data-enabled', enabled);
  broadcastLabel.textContent = broadcastRequest.pending ? 'Check broadcast status' : enabled ? 'Stop broadcast' : 'Start broadcast';
  skipButton.disabled = workingControl || (!skipRequest.pending && (!enabled || !onAir || source !== 'rotation'));
  skipButton.hidden = !skipRequest.pending && source !== 'rotation';
  skipButton.querySelector('span').textContent = skipRequest.pending ? 'Check skip status' : 'Skip track';
}

function updateMonitorButton() {
  const active = monitorState !== 'idle';
  monitorButton.toggleAttribute('data-active', active);
  monitorButton.disabled = !onAir && !active;
  monitorLabel.textContent = monitorState === 'loading' ? 'Cancel' : active ? 'Stop monitor' : 'Start monitor';
  updateMonitorSpectrum();
}

function stopMonitor(message = '') {
  attempt += 1;
  meters.stop();
  liveMonitor?.stop();
  liveMonitor = undefined;
  monitorState = 'idle';
  audio.pause();
  audio.srcObject = null;
  monitorFeedback.textContent = message;
  updateMonitorButton();
}

function renderTrackTime() {
  if (!timing) return;
  const elapsed = timing.elapsed + (performance.now() - timing.receivedAt) / 1000;
  const position = timing.duration === null ? elapsed : Math.min(elapsed, timing.duration);
  const label = formatTrackTime(position);
  if (elapsedLabel.textContent !== label) elapsedLabel.textContent = label;
  if (timing.duration !== null) progress.value = position;
}

function syncTrackTime(trackTiming, transitMs) {
  const elapsed = trackTiming?.elapsed;
  const duration = trackTiming?.duration;
  if (!onAir || !Number.isFinite(elapsed) || elapsed < 0) {
    timing = undefined;
    timingPanel.hidden = true;
    return;
  }

  const knownDuration = Number.isFinite(duration) && duration > 0;
  timing = { elapsed: elapsed + transitMs / 1000, duration: knownDuration ? duration : null, receivedAt: performance.now() };
  progress.hidden = !knownDuration;
  durationLabel.hidden = !knownDuration;
  if (knownDuration) {
    progress.max = duration;
    durationLabel.textContent = formatTrackTime(duration);
  }
  renderTrackTime();
  timingPanel.hidden = false;
}

function renderUptime() {
  const value = broadcastStartedAt === null
    ? '—'
    : formatUptime(Math.max(0, (stationClock.now() - broadcastStartedAt) / 1000));
  if (uptimeLabel.textContent !== value) uptimeLabel.textContent = value;
}

function syncUptime(status) {
  let startedAt = status.broadcastStartedAt;
  if (startedAt === undefined) {
    if (status.state === 'unavailable') return;
    startedAt = onAir ? status.startedAt : null;
  }
  const parsed = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
  const next = Number.isFinite(parsed) ? parsed : null;
  if (next === broadcastStartedAt) return;

  broadcastStartedAt = next;
  uptimeLabel.title = next === null ? '' : `Started ${new Date(next).toLocaleString()}`;
  renderUptime();
}

function sameOriginArtwork(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, window.location.href);
    if (url.origin === window.location.origin && url.protocol === window.location.protocol &&
        !url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

function syncTrackArtwork(artworkUrl, album, studio) {
  const path = onAir ? sameOriginArtwork(artworkUrl) : null;
  const albumName = typeof album === 'string' ? album.trim() : '';
  if (!path && studio) showArtwork(studio.cover, studio.label);
  else showArtwork(path, albumName ? `Cover art for ${albumName}` : 'Album cover');
}

for (const [id, { label, cover }] of studioSources) {
  const key = document.createElement('button');
  key.type = 'button';
  key.value = id;
  key.disabled = true;
  key.setAttribute('aria-pressed', 'false');
  key.title = 'Show ' + label + ' to listeners during live input';
  const picture = new Image(88, 88);
  picture.alt = '';
  picture.src = cover;
  key.append(picture, label);
  key.addEventListener('click', () => selectStudioSource(id));
  sourcePicker.append(key);
}

function showStudioSource(value) {
  if (!studioSources.has(value)) return;
  if (!requestedSource && savedSource !== value) sourceFeedback.textContent = '';
  savedSource = value;
  for (const key of sourcePicker.children) {
    key.disabled = !operator;
    key.setAttribute('aria-pressed', String(key.value === value));
  }
}

async function selectStudioSource(studioSource) {
  const busy = Boolean(requestedSource);
  if (!operator || !savedSource || (!busy && studioSource === savedSource)) return;
  requestedSource = studioSource;
  sourceFeedback.textContent = 'Saving ' + studioSources.get(studioSource).label + '…';
  if (busy) return;
  sourcePicker.setAttribute('aria-busy', 'true');
  try {
    // Serialize writes and keep only the latest selection made during a save.
    await withStatusPaused(async () => {
      let target;
      do {
        target = requestedSource;
        try {
          const result = await transmitRequest('studio-source', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ studioSource: target }),
          });
          if (result.studioSource !== target) throw new Error('The station did not confirm the source.');
          showStudioSource(target);
        } catch (error) {
          if (target === requestedSource || window.l8niteSessionExpired) throw error;
        }
      } while (target !== requestedSource);
    });
    sourceFeedback.textContent = studioSources.get(savedSource).label + ' saved.';
  } catch (error) {
    showStudioSource(savedSource);
    sourceFeedback.textContent = error.message;
  } finally {
    requestedSource = undefined;
    sourcePicker.removeAttribute('aria-busy');
    void refreshStatus();
  }
}

const warning = document.querySelector('[data-session-warning]');
const remaining = document.querySelector('[data-session-remaining]');
let expiryTimer;
function updateSession(expires) {
  if (!Number.isFinite(expires)) return;
  clearTimeout(expiryTimer);
  const left = expires - stationClock.now();
  if (left <= 0) {
    try { checkSession(401); } catch { /* Navigation is already underway. */ }
    return;
  }
  const minutes = Math.ceil(left / 60000);
  const text = minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm' :
    left < 60000 ? 'less than a minute' : minutes + ' min';
  if (remaining) {
    remaining.hidden = false;
    remaining.textContent = 'Studio session ends in ' + text + '. Browser inputs stop when it expires.';
  }
  if (warning) {
    warning.hidden = left > 600000;
    const label = warning.querySelector('[data-session-warning-label]');
    const message = 'Session ends in ' + text + '. Signing in again stops browser audio inputs and discards unsaved edits.';
    if (!warning.hidden && label.textContent !== message) label.textContent = message;
  }
  expiryTimer = setTimeout(() => updateSession(expires), Math.min(left, 30000));
}
window.addEventListener('l8nite:session-expired', () => {
  clearTimeout(expiryTimer);
  if (monitorState !== 'idle') stopMonitor();
}, { once: true });

function renderStatus(status, transitMs = 0, requestedAt) {
  updateSession(status.sessionExpiresAt);
  const state = signalLabels.has(status.state) ? status.state : 'unavailable';
  onAir = state === 'on-air';
  transmitter = status.transmitter ?? 'unavailable';
  source = status.source;
  showMaster(status.masterLevel, stationClock, requestedAt);
  showMicrophoneAvailability(status);
  showPCSourceStatus(status, requestedAt);
  if (!requestedSource) showStudioSource(status.studioSource);

  if (stateLabel.dataset.broadcastState !== state) {
    stateLabel.dataset.broadcastState = state;
    stateText.textContent = signalLabels.get(state);
  }

  let detail = '';
  if (transmitter === 'unavailable') detail = 'Automation unavailable on this host.';
  else if (state === 'unavailable') detail = 'Cannot reach Icecast.';
  else if (!onAir && transmitter === 'enabled') detail = 'Waiting for music or a live encoder.';
  stateDetail.textContent = detail;

  const studio = onAir && source === 'studio' ? studioSources.get(savedSource) : null;
  trackLabel.closest('.broadcast-track').toggleAttribute('data-live-input', Boolean(studio));
  trackLabel.textContent = status.title || (studio ? studioTitle : '—');
  artistLabel.textContent = status.artist || studio?.label || '';
  syncTrackArtwork(status.artworkUrl, status.album, studio);
  listenersLabel.textContent = Number.isFinite(status.listeners) ? status.listeners.toLocaleString() : '—';
  formatLabel.textContent = onAir ? 'FLAC' : '—';
  syncUptime(status);
  syncTrackTime(status.trackTiming, transitMs);
  updateControlButtons();
  updateMonitorButton();
}

export async function withStatusPaused(action) {
  statusPaused = true;
  clearTimeout(statusTimer);
  try {
    await refreshing;
    return await action();
  } finally {
    statusPaused = false;
    statusTimer = setTimeout(refreshStatus, 8000);
  }
}

export function refreshStatus(manual = false) {
  if (statusPaused) return;
  if (refreshing) return refreshing;
  clearTimeout(statusTimer);
  refreshButton.disabled = true;
  if (manual) refreshButton.setAttribute('aria-busy', 'true');

  const requestedAt = performance.now();
  refreshing = transmitRequest('status')
    .then(status => {
      const transitMs = stationClock.sync(status.clock, requestedAt);
      renderStatus(status, transitMs, requestedAt);
    })
    .catch(() => renderStatus({ state: 'unavailable' }, 0, requestedAt))
    .finally(() => {
      refreshing = undefined;
      refreshButton.disabled = false;
      refreshButton.removeAttribute('aria-busy');
      if (!statusPaused) statusTimer = setTimeout(refreshStatus, 8000);
    });
  return refreshing;
}

async function runControl(action) {
  if (workingControl) return;
  const command = action === 'skip' ? skipRequest : broadcastRequest;
  const checking = Boolean(command.pending);
  if (!checking && action === 'stop' && !await confirmOperation('Stop broadcasting?', 'This disconnects listeners until you start the broadcast again.', 'Stop broadcast')) return;
  workingControl = true;
  updateControlButtons();
  try {
    controlFeedback.textContent = 'Working…';
    const result = await command.run({ action }, stationClock.now());
    if (!checking && action === 'stop' && result.state === 'confirmed') {
      showMicrophoneAvailability({ transmitter: 'disabled' });
      showPCSourceStatus({ transmitter: 'disabled' });
      if (monitorState !== 'idle') stopMonitor();
    }
    controlFeedback.textContent = checking && result.state === 'confirmed' && action !== 'skip'
      ? 'Previous command confirmed. The display shows the current broadcast.' : result.message;
    await refreshing;
    await refreshStatus();
  } catch (error) {
    controlFeedback.textContent = !command.pending ? error.message : action === 'skip'
      ? 'Skip outcome pending. Use Check skip status to see the result.'
      : 'The broadcast command has no response yet. Check broadcast status before trying again.';
  } finally {
    workingControl = false;
    updateControlButtons();
  }
}

monitorButton.addEventListener('click', () => {
  if (monitorState !== 'idle') {
    stopMonitor();
    return;
  }
  if (!onAir) return;

  const currentAttempt = ++attempt;
  monitorState = 'loading';
  monitorFeedback.textContent = 'Connecting…';
  updateMonitorButton();
  try {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    const context = new AudioEngine({ latencyHint: 'interactive' });
    const output = context.createMediaStreamDestination();
    audio.srcObject = output.stream;
    meters.start(context, output.stream);
    liveMonitor = startBroadcastSync(context, new URL('../transmit/monitor', import.meta.url), 1, 0, playing => {
      if (attempt !== currentAttempt) return;
      monitorState = playing ? 'playing' : 'loading';
      monitorFeedback.textContent = playing ? '' : 'Connecting…';
      updateMonitorButton();
    }, message => { if (attempt === currentAttempt) stopMonitor(message); }, output);
    audio.play().catch(() => {
      if (attempt === currentAttempt) stopMonitor('Could not start the monitor. Try again.');
    });
  } catch {
    stopMonitor('This browser could not start the live monitor.');
  }
});

for (const event of ['playing', 'waiting', 'pause', 'emptied', 'volumechange']) {
  audio.addEventListener(event, updateMonitorSpectrum);
}
audio.addEventListener('ended', () => stopMonitor('The stream ended.'));
audio.addEventListener('error', () => {
  if (monitorState !== 'idle') stopMonitor('The audio connection was lost. Try again.');
});
window.addEventListener('l8nite:source-refresh', () => refreshStatus());
refreshButton.addEventListener('click', () => refreshStatus(true));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshStatus();
});
broadcastButton.addEventListener('click', () => runControl(transmitter === 'enabled' ? 'stop' : 'start'));
skipButton.addEventListener('click', () => runControl('skip'));
function updateDate() {
  studioDate.textContent = dateFormat.format(new Date()) + ' · Melbourne';
}
updateDate();
setInterval(updateDate, 30000);
setInterval(() => {
  renderTrackTime();
  renderUptime();
}, 500);
refreshStatus();
