import { transmitEndpoint, checkSession } from './transmit-api.js?v=studio-guard';
import { waitForInput, watchInput } from './input-health.js';

const panel = document.querySelector('.mic-panel');
const enable = panel.querySelector('[data-mic-enable]');
const talk = panel.querySelector('[data-mic-talk]');
const talkLabel = talk.querySelector('[data-mic-label]');
const state = panel.querySelector('[data-mic-state]');
const feedback = panel.querySelector('[data-mic-feedback]');
const device = panel.querySelector('[data-mic-device]');
const level = panel.querySelector('[data-mic-level]');
const volume = panel.querySelector('[data-mic-volume]');
const percent = panel.querySelector('[data-mic-percent]');
const volumeKey = 'l8nite-mic-volume';
try {
  const saved = localStorage.getItem(volumeKey);
  if (saved !== null && /^(?:100|[1-9]?\d)$/.test(saved)) volume.value = saved;
} catch {}
function showVolume() {
  volume.setAttribute('aria-valuetext', volume.value + '%');
  percent.textContent = volume.value + '%';
}
showVolume();
volume.addEventListener('input', () => {
  showVolume();
  if (input) input.gain.gain.setTargetAtTime(Number(volume.value) / 100, input.context.currentTime, 0.008);
  try { localStorage.setItem(volumeKey, volume.value); } catch {}
});

const inputs = panel.querySelector('[data-mic-input]');
const monitor = document.querySelector('[data-monitor-audio]');
const devices = navigator.mediaDevices;
const supported = Boolean(devices?.getUserMedia && window.AudioWorkletNode && window.AudioContext);
const endpoint = transmitEndpoint('microphone');
let available = false;
let opening;
let pendingInput;
let generation = 0;
let input;
let selectedDevice = '';
let session;
let releasing = false;

function render() {
  const connecting = opening === 'talk' || (session && !session.ready);
  const on = Boolean(session?.ready && !session.ending);
  const closing = releasing || Boolean(session?.ending);
  enable.disabled = !available || !supported || opening === 'talk' || Boolean(session) || releasing;
  enable.textContent = opening === 'setup' ? 'Cancel setup' : input ? 'Close input' : 'Set up input';
  talk.disabled = !available || !supported || opening === 'setup' || (input?.muted && !session);
  // A native disabled button drops keyboard focus. Guard clicks while the
  // last frames drain and the server releases this input.
  if (closing && !talk.disabled) talk.setAttribute('aria-disabled', 'true');
  else talk.removeAttribute('aria-disabled');
  talkLabel.textContent = connecting ? 'Cancel' : on ? 'Mic On' : 'Mic Off';
  talk.setAttribute('aria-label', connecting ? 'Cancel microphone connection' :
    on ? 'Mic On, turn microphone off' : 'Mic Off, turn microphone on');
  talk.setAttribute('aria-pressed', String(on));
  panel.toggleAttribute('data-talking', on && !input?.muted);
  state.textContent = closing && available ? 'Releasing…' : input?.muted ? 'Muted' : on ? 'On' : connecting ? 'Connecting…' :
    opening ? 'Opening…' : input ? 'Ready' : 'Off';
  inputs.hidden = !input;
  device.disabled = Boolean(session || opening);
}

function disable(message = '') {
  generation++;
  pendingInput?.abort();
  pendingInput = undefined;
  opening = null;
  if (session) {
    const previous = session;
    session = null;
    input.node.port.postMessage(null);
    input.track.enabled = false;
    monitor.muted = previous.monitorMuted;
    clearTimeout(previous.timeout);
    previous.abort.abort();
    // keepalive also covers leaving the page with the microphone on.
    releasing = true;
    void fetch(endpoint, { method: 'DELETE', headers: { 'X-Talk-Id': previous.id }, keepalive: true,
      signal: AbortSignal.timeout(2500) }).catch(() => {}).finally(() => {
        releasing = false;
        render();
      });
  }
  if (input) {
    input.unwatch?.();
    input.stream.getTracks().forEach(track => track.stop());
    void input.context.close().catch(() => {});
    input = null;
  }
  level.value = 0;
  feedback.textContent = message;
  render();
}

// Stop capture immediately, then deliver the final fraction of a word already captured.
function finish() {
  if (!session || session.ending) return;
  if (!session.ready || input.muted) return disable();
  session.ending = true;
  input.track.enabled = false;
  input.node.port.postMessage({ id: session.id, finish: true });
  monitor.muted = session.monitorMuted;
  level.value = 0;
  clearTimeout(session.timeout);
  session.timeout = setTimeout(() => disable(), 650);
  render();
}

function watchConnection(active) {
  clearTimeout(active.timeout);
  active.timeout = setTimeout(() => {
    if (session === active) disable('Microphone connection timed out. Switch the mic on to retry.');
  }, 2200);
}

export function showMicrophoneAvailability({ microphoneAvailable: configured, state, transmitter }) {
  const onAir = state === 'on-air' && transmitter === 'enabled';
  const offAir = state === 'off-air' || transmitter === 'disabled';
  // A dashboard timeout says nothing about a healthy, independently acknowledged talk stream.
  if (configured !== false && !offAir && !(configured === true && onAir)) return;
  available = configured === true && onAir;
  if (!available || !supported) {
    disable(configured === false ? 'Microphone input requires a connected local transmitter.' :
      !onAir ? 'Start the broadcast to use the microphone.' : 'Open the studio over HTTPS or localhost in a browser with microphone support.');
  } else {
    if (enable.disabled && !session && !opening && !releasing) feedback.textContent = '';
    render();
  }
}

async function loadDevices(selected) {
  if (!devices.enumerateDevices) return;
  const choices = await devices.enumerateDevices();
  if (!input || input !== selected) return;
  device.replaceChildren(new Option('System default', ''));
  for (const mic of choices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')) {
    device.add(new Option(mic.label || 'Microphone ' + device.options.length, mic.deviceId));
  }
  device.value = selected.deviceId || '';
}

async function openInput(deviceId = '', mode = 'setup') {
  disable();
  const ticket = generation;
  opening = mode;
  pendingInput = new AbortController();
  render();
  let stream, context;
  try {
    context = new AudioContext({ sampleRate: 48000 });
    // A browser permission prompt can remain pending even after Cancel.
    pendingInput.signal.addEventListener('abort', () => void context.close().catch(() => {}), { once: true });
    await context.resume();
    if (ticket !== generation) return;
    await context.audioWorklet.addModule(new URL('./microphone-capture.js', import.meta.url));
    if (ticket !== generation) return;
    stream = await devices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, autoGainControl: false,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    } });
    if (ticket !== generation) return;
    const track = stream.getAudioTracks()[0];
    if (track?.muted) feedback.textContent = 'Waiting for the microphone to unmute…';
    await waitForInput(track, pendingInput.signal);
    if (ticket !== generation) return;
    feedback.textContent = '';
    track.enabled = false;
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'talk-capture', { channelCount: 1, channelCountMode: 'explicit' });
    const gain = context.createGain();
    gain.gain.value = Number(volume.value) / 100;
    source.connect(gain).connect(node).connect(context.destination);
    selectedDevice = deviceId;
    input = { track, stream, context, node, source, gain, deviceId };
    node.port.onmessage = ({ data }) => {
      if (!session || data.id !== session.id || input?.muted) return;
      if (!session.ending) level.value = data.peak;
      if (data.final) session.final = true;
      if (session.queue.length >= 3) return disable('Microphone connection fell behind. Switch the mic on to retry.');
      if (data.pcm.byteLength) session.queue.push(data.pcm);
      void sendFrames(session);
    };
    input.unwatch = watchInput(track, muted => {
      if (input?.track !== track) return;
      input.muted = muted;
      if (session && !session.ending) {
        session.queue.length = 0;
        node.port.postMessage(muted ? null : session.id);
      }
      level.value = 0;
      feedback.textContent = muted ? 'Device muted. Waiting briefly for it to recover…' : '';
      render();
    }, reason => {
      if (input?.track === track) disable('Microphone ' + reason + '. Check the input and try again.');
    });
    node.onprocessorerror = () => { if (input?.node === node) disable('Microphone capture stopped. Switch the mic on to retry.'); };
    void loadDevices(input).catch(() => {});
  } catch (error) {
    if (ticket === generation) feedback.textContent = error.name === 'NotAllowedError' ?
      'Allow microphone access in your browser to use the mic.' : stream?.getAudioTracks()[0]?.muted ?
        'Microphone muted. Check the device and try again.' : 'Could not open the microphone. Check your input device.';
  } finally {
    if (!input || input.stream !== stream) stream?.getTracks().forEach(track => track.stop());
    if (ticket === generation && context && context !== input?.context) void context.close().catch(() => {});
    if (ticket === generation) { opening = null; pendingInput = undefined; render(); }
  }
  if (ticket === generation && input && mode === 'talk') void start();
}

async function send(active, method, body) {
  const headers = { 'X-Talk-Id': active.id };
  if (body) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['X-Talk-Sequence'] = String(active.sequence++);
  }
  const response = await fetch(endpoint, { method, headers, body, signal: active.abort.signal });
  checkSession(response.status);
  if (!response.ok) throw new Error((await response.json()).error || 'The microphone connection was lost.');
}

async function sendFrames(active) {
  if (!active.ready || active.sending) return;
  active.sending = true;
  try {
    while (active === session && active.queue.length) {
      const frames = active.queue.splice(0, 2);
      await send(active, 'PUT', new Blob(frames));
      if (session === active && !active.ending) watchConnection(active);
    }
    if (session === active && active.final) disable();
  } catch (error) {
    if (session === active) disable(error.message);
  } finally { active.sending = false; }
}

async function start() {
  if (session || releasing || talk.disabled || document.hidden || input.track.muted || input.track.readyState === 'ended') return;
  const active = { id: crypto.randomUUID(), abort: new AbortController(), sequence: 0,
    monitorMuted: monitor.muted, ready: false, sending: false, queue: [] };
  session = active;
  watchConnection(active);
  monitor.muted = true;
  input.track.enabled = true;
  input.node.port.postMessage(active.id);
  feedback.textContent = '';
  render();
  try {
    await send(active, 'POST');
    if (active !== session) return;
    active.ready = true;
    render();
    void sendFrames(active);
  } catch (error) {
    if (active === session) disable(error.message);
  }
}

enable.addEventListener('click', () => input || opening ? disable() : void openInput());
device.addEventListener('change', () => void openInput(device.value));
devices?.addEventListener?.('devicechange', () => { if (input) void loadDevices(input).catch(() => {}); });
// Native click covers touch, pointer, keyboard and assistive technology.
talk.addEventListener('keydown', event => {
  if (event.repeat && event.key === 'Enter') event.preventDefault();
});
talk.addEventListener('click', () => {
  if (releasing || session?.ending) return;
  if (opening === 'talk') return disable();
  if (session) return finish();
  if (input) void start();
  else void openInput(selectedDevice, 'talk');
});
window.addEventListener('pagehide', () => disable());
window.addEventListener('l8nite:session-expired', () => { available = false; disable(); });
window.addEventListener('hashchange', () => { if (location.hash && location.hash !== '#transmit') disable(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) disable(); });
