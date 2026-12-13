import { encoderPlatform } from './encoder-install.js';
import { checkSession, transmitEndpoint } from './transmit-api.js?v=studio-guard';
import { waitForInput, watchInput } from './input-health.js';

const panel = document.querySelector('[data-pc-source]');
const detect = panel.querySelector('[data-pc-detect]');
const picker = panel.querySelector('[data-pc-device]');
const take = panel.querySelector('[data-pc-take]');
const stop = panel.querySelector('[data-pc-stop]');
const feedback = panel.querySelector('[data-pc-feedback]');
const current = panel.querySelector('[data-pc-current]');
const endpoint = transmitEndpoint('line-in');
const devices = navigator.mediaDevices;
const operator = document.documentElement.dataset.studioRole === 'admin';
const browserReady = Boolean(devices?.getUserMedia && devices.enumerateDevices && window.AudioWorkletNode && window.AudioContext);
let platform, available = false, stationSource, finding, choiceVersion = 0, session;
let switching = false, releasing = false, notice = '';
let refreshTimer, lastStatusRequest = -Infinity;

// Follow the actual transmitter during handovers. Its studio input can
// still be buffering after upload starts or draining after release.
function followHandover() {
  clearTimeout(refreshTimer);
  let remaining = 8;
  function poll() {
    window.dispatchEvent(new Event('l8nite:source-refresh'));
    if (--remaining) refreshTimer = setTimeout(poll, 1000);
  }
  poll();
}

function render() {
  const canSelect = operator && platform && browserReady && available;
  detect.disabled = !canSelect || Boolean(finding) || switching || releasing;
  picker.disabled = !canSelect || picker.options.length < 2 || Boolean(finding) || switching || releasing;
  take.disabled = picker.disabled || !picker.value || session?.deviceId === picker.value;
  take.textContent = session?.ready ? 'Switch input' : 'Broadcast selected input';
  stop.disabled = !session;
  const source = stationSource === 'studio' ? 'Live encoder on air' :
    stationSource === 'rotation' ? 'Scheduled playback' : 'Source unconfirmed';
  const sending = session?.sentAt !== undefined;
  // A fresh status can confirm the studio route, but cannot identify which
  // device the encoder's buffered samples came from.
  const air = sending && lastStatusRequest < session.sentAt ? 'Awaiting transmitter' : source;
  current.textContent = !session ? (available ? source : 'This PC is idle') :
    session.muted ? 'Input muted · ' + session.label :
    sending ? 'Sending ' + session.label + ' · ' + air : 'Connecting PC input… · ' + source;
  feedback.textContent = platform === null ? 'PC input supports Windows 11 and Linux Mint.' :
    !browserReady ? 'Open the studio over HTTPS in a browser with audio capture support.' : notice;
}

if (operator) void encoderPlatform().then(value => { platform = value; render(); });

export function showPCSourceStatus(status, requestedAt = performance.now()) {
  if (!operator) return;
  // A failed status poll need not interrupt independently acknowledged audio.
  if (status.lineInAvailable === false || status.transmitter === 'disabled') {
    const message = status.lineInAvailable === false ? 'PC input is unavailable on this transmitter.' : 'Start the broadcast to use PC input.';
    available = false;
    stationSource = undefined;
    if (session || finding) release(message);
    else notice = message;
  } else if (status.lineInAvailable && status.transmitter === 'enabled') {
    if (!available) notice = '';
    available = true;
    stationSource = status.state === 'on-air' ? status.source : undefined;
    lastStatusRequest = requestedAt;
    if (session?.sentAt !== undefined && requestedAt >= session.sentAt && stationSource === 'studio') {
      clearTimeout(refreshTimer);
    }
  } else {
    stationSource = undefined;
  }
  render();
}

function stopTracks(stream) {
  stream?.getTracks().forEach(track => track.stop());
}

async function listInputs(requestPermission) {
  const ticket = ++choiceVersion;
  finding = ticket;
  let probe;
  render();
  try {
    let items = await devices.enumerateDevices();
    // A busy default input must not prevent choosing an already permitted USB input.
    if (requestPermission && !session && !items.some(d => d.kind === 'audioinput' && d.deviceId && d.label)) {
      probe = await devices.getUserMedia({audio: true});
      items = await devices.enumerateDevices();
    }
    if (ticket !== choiceVersion) return;
    const selected = picker.value;
    picker.replaceChildren(new Option('Choose an input', ''));
    const inputs = items.filter(item => item.kind === 'audioinput' && item.deviceId);
    const specificInputs = inputs.filter(item => !['default', 'communications'].includes(item.deviceId));
    for (const item of specificInputs.length ? specificInputs : inputs) {
      picker.add(new Option(item.label || 'Recording input ' + picker.options.length, item.deviceId));
    }
    picker.value = selected;
    if (!picker.value) picker.selectedIndex = 0;
    if (requestPermission) notice = picker.options.length < 2 ? 'No recording inputs found. Connect a line-in or USB interface.' : '';
  } catch (error) {
    if (ticket === choiceVersion) notice = error.name === 'NotAllowedError' ?
      'Allow recording-device access to list this PC’s inputs.' : 'Could not list recording inputs.';
  } finally {
    stopTracks(probe);
    if (ticket === choiceVersion) { finding = undefined; render(); }
  }
}

function release(message = '') {
  choiceVersion++;
  finding = undefined;
  const old = session;
  session = undefined;
  switching = false;
  notice = message;
  if (old) {
    old.unwatch?.();
    old.abort.abort();
    clearTimeout(old.timeout);
    if (old.node) {
      old.node.port.onmessage = null;
      old.node.disconnect();
    }
    stopTracks(old.stream);
    if (old.context) void old.context.close().catch(() => {});
    if (old.claimed) {
      releasing = true;
      void fetch(endpoint, {method: 'DELETE', headers: {'X-Talk-Id': old.id}, keepalive: true,
        signal: AbortSignal.timeout(2500)}).catch(() => {}).finally(() => {
          releasing = false;
          render();
          if (available && !document.hidden) followHandover();
        });
    }
  }
  render();
}

function watch(active) {
  clearTimeout(active.timeout);
  active.timeout = setTimeout(() => {
    if (session === active) release('PC input timed out. Select an input and try again.');
  }, 2500);
}

async function send(active, method, body) {
  const headers = {'X-Talk-Id': active.id};
  if (body) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['X-Talk-Sequence'] = String(active.sequence++);
  }
  const response = await fetch(endpoint, {method, headers, body, signal: active.abort.signal});
  checkSession(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || 'The transmitter lost the PC input.');
  }
}

async function drain(active) {
  if (active.sending || !active.ready) return;
  active.sending = true;
  try {
    while (session === active && active.queue.length) {
      const version = active.version;
      await send(active, 'PUT', new Blob(active.queue.splice(0, 2)));
      if (session === active) {
        watch(active);
        if (version === active.version && active.sentAt === undefined) {
          active.sentAt = performance.now();
          render();
          followHandover();
        }
      }
    }
  } catch (error) {
    if (session === active) release(error.message);
  } finally { active.sending = false; }
}

async function useSelection() {
  if (take.disabled) return;
  const deviceId = picker.value;
  const label = picker.selectedOptions[0].textContent;
  const active = session ?? {id: crypto.randomUUID(), abort: new AbortController(), queue: [], sequence: 0};
  session = active;
  switching = true;
  notice = '';
  render();
  let nextStream;
  try {
    if (!active.context) {
      active.context = new AudioContext({sampleRate: 48000});
      await active.context.resume();
      await active.context.audioWorklet.addModule(new URL('./pc-source-capture.js?v=input-health', import.meta.url));
      if (session !== active) return;
      active.node = new AudioWorkletNode(active.context, 'pc-source-capture', {channelCount: 2, channelCountMode: 'explicit'});
      active.node.connect(active.context.destination);
      active.node.onprocessorerror = () => { if (session === active) release('PC audio capture stopped.'); };
      active.node.port.onmessage = ({data}) => {
        if (session !== active || !active.ready || active.muted || data.version !== active.version) return;
        if (active.queue.length >= 4) return release('The PC connection fell behind. Broadcast the input again to reconnect.');
        active.queue.push(data.pcm);
        void drain(active);
      };
    }
    if (session !== active) return;
    nextStream = await devices.getUserMedia({audio: {
      deviceId: {exact: deviceId}, channelCount: {ideal: 2}, echoCancellation: false,
      noiseSuppression: false, autoGainControl: false,
    }});
    if (session !== active) return;
    const track = nextStream.getAudioTracks()[0];
    if (track?.muted) {
      notice = 'Waiting for the selected input to unmute…';
      render();
    }
    await waitForInput(track, active.abort.signal);
    if (session !== active) return;
    const nextSource = active.context.createMediaStreamSource(nextStream);
    if (!active.ready) {
      active.claimed = true;
      watch(active);
      await send(active, 'POST');
      if (session !== active) return;
    }
    if (track.readyState === 'ended') throw new Error('The selected input disconnected.');
    if (track.muted) throw new Error('The selected input is muted. Check the device and try again.');
    // Both graph edits occur in one task. The existing source stays on air while
    // permission and device opening are pending, using the same studio session.
    nextSource.connect(active.node);
    active.unwatch?.();
    active.source?.disconnect();
    stopTracks(active.stream);
    active.source = nextSource;
    active.stream = nextStream;
    nextStream = undefined;
    active.deviceId = deviceId;
    active.label = label;
    active.sentAt = undefined;
    active.muted = false;
    active.ready = true;
    notice = '';
    function resetFrames() {
      active.queue.length = 0;
      active.version = (active.version ?? 0) + 1;
      active.node.port.postMessage(active.version);
    }
    resetFrames();
    active.unwatch = watchInput(track, muted => {
      if (session !== active || active.source !== nextSource) return;
      active.muted = muted;
      resetFrames();
      notice = muted ? 'Device muted. Waiting briefly for it to recover…' : '';
      render();
    }, reason => {
      if (session === active && active.source === nextSource) release('PC input ' + reason + '. Input released.');
    });
    watch(active);
  } catch (error) {
    if (session !== active) return;
    const message = error.name === 'NotAllowedError' ? 'Recording-device access was denied.' :
      error.name === 'OverconstrainedError' || error.name === 'NotFoundError' ? 'The selected input is unavailable.' : error.message;
    if (!active.ready) release(message);
    else { notice = message; picker.value = active.deviceId; }
  } finally {
    stopTracks(nextStream);
    if (session === active) { switching = false; render(); }
  }
}

detect.addEventListener('click', () => { if (!detect.disabled) void listInputs(true); });
picker.addEventListener('change', render);
take.addEventListener('click', useSelection);
stop.addEventListener('click', () => release('PC input released.'));
devices?.addEventListener?.('devicechange', () => {
  if (operator && available && !finding && !switching && picker.options.length > 1) void listInputs(false);
});
for (const event of ['pagehide', 'l8nite:session-expired']) {
  window.addEventListener(event, () => {
    available = false;
    clearTimeout(refreshTimer);
    release();
  });
}
window.addEventListener('offline', () => release('PC connection lost.'));
render();
