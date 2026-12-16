import { studioCommand } from './studio-commands.js';
const levelRequest = studioCommand('Level', ['level']);
let clock;

const audio = document.querySelector('[data-monitor-audio]');
const volume = document.querySelector('[data-monitor-volume]');
const speakers = document.querySelector('[data-monitor-speaker]');
const choose = document.querySelector('[data-speaker-pick]');
const help = document.querySelector('[data-speaker-help]');
const master = document.querySelector('[data-master-level]');
const masterValue = document.querySelector('[data-master-value]');
const apply = document.querySelector('[data-master-apply]');
const feedback = document.querySelector('[data-master-feedback]');
let confirmed = null;
let confirmedAt = -Infinity;
let editing = false;
let saving = false;

function displayLevel() {
  master.disabled = saving || Boolean(levelRequest.pending) || confirmed === null;
  masterValue.textContent = confirmed === null ? 'Unavailable' : master.value + '%';
  apply.textContent = levelRequest.pending ? 'Check level status' : 'Apply to broadcast';
  apply.disabled = saving || (!levelRequest.pending && (master.disabled || Number(master.value) === confirmed));
}

export function showMaster(level, stationClock, requestedAt) {
  clock = stationClock;
  // A poll can finish after Apply with a reading taken before the change.
  if (saving || requestedAt <= confirmedAt) return;
  if (level !== confirmed && !levelRequest.pending) feedback.textContent = '';
  confirmed = Number.isInteger(level) && level >= 0 && level <= 100 ? level : null;
  if (confirmed === null) editing = false;
  if (!editing && confirmed !== null) master.value = confirmed;
  displayLevel();
}
master.addEventListener('input', () => {
  editing = Number(master.value) !== confirmed;
  feedback.textContent = '';
  displayLevel();
});
document.querySelector('[data-master-form]').addEventListener('submit', async event => {
  event.preventDefault();
  if (apply.disabled) return;
  const checking = Boolean(levelRequest.pending);
  saving = true;
  displayLevel();
  try {
    const result = await levelRequest.run({ action: 'level', level: Number(master.value) }, clock.now());
    if (result.state === 'confirmed') {
      confirmedAt = performance.now();
      if (!checking) confirmed = result.masterLevel;
      if (confirmed !== null) master.value = confirmed;
      editing = false;
    }
    feedback.textContent = checking && result.state === 'confirmed'
      ? 'Previous level change confirmed. Checking the current level.' : result.message;
  } catch (error) {
    feedback.textContent = levelRequest.pending ? 'Check level status before sending another change.' : error.message;
  } finally {
    saving = false;
    displayLevel();
    if (checking) window.dispatchEvent(new Event('l8nite:source-refresh'));
  }
});

function monitorVolume() {
  audio.volume = Number(volume.value) / 100;
  document.querySelector('[data-monitor-percent]').textContent = volume.value + '%';
}
try {
  const stored = localStorage.getItem('l8nite-monitor-volume');
  if (stored !== null && /^\d{1,3}$/.test(stored) && Number(stored) <= 100) volume.value = stored;
} catch {}
monitorVolume();
volume.addEventListener('input', () => {
  monitorVolume();
  try { localStorage.setItem('l8nite-monitor-volume', volume.value); } catch {}
});

const devices = navigator.mediaDevices;
async function refreshSpeakers() {
  if (!devices?.enumerateDevices || !audio.setSinkId) {
    speakers.disabled = true;
    help.textContent = 'Select the monitor output in your device’s sound settings.';
    return;
  }
  choose.hidden = !devices.selectAudioOutput;
  try {
    const outputs = (await devices.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
    speakers.replaceChildren(new Option('System default', ''));
    outputs.forEach((d, i) => speakers.add(new Option(d.label || 'Output ' + (i + 1), d.deviceId)));
    if (audio.sinkId && !outputs.some(d => d.deviceId === audio.sinkId)) speakers.add(new Option('Selected output', audio.sinkId));
    speakers.value = audio.sinkId || '';
    speakers.disabled = speakers.options.length < 2;
    help.textContent = speakers.disabled && choose.hidden ? 'Select the monitor output in your device’s sound settings.' : '';
  } catch {
    help.textContent = 'Speaker selection is unavailable. The monitor uses the system output.';
  }
}
async function changeSpeaker(pick) {
  try {
    const id = pick ? (await devices.selectAudioOutput()).deviceId : speakers.value;
    await audio.setSinkId(id);
    await refreshSpeakers();
  } catch (error) {
    speakers.value = audio.sinkId || '';
    help.textContent = error.name === 'NotAllowedError' ? 'Speaker selection was not authorized.' : 'Could not switch monitor speakers.';
  }
}
speakers.addEventListener('change', () => changeSpeaker(false));
choose.addEventListener('click', () => changeSpeaker(true));
devices?.addEventListener?.('devicechange', refreshSpeakers);
void refreshSpeakers();
