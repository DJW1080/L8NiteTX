const bands = [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const presets = new Map([
  ['Flat',         [0, 0, 0,  0,  0, 0, 0, 0, 0, 0]],
  ['Electronic',   [5, 6, 4,  1, -2, -1, 1, 3, 4, 3]],
  ['Bass boost',   [6, 5, 4,  2,  0, 0, 0, 0, 0, 0]],
  ['Vocal',        [-4, -3, -2, 0, 1, 3, 4, 2, 0, -1]],
  ['Treble boost', [0, 0, 0,  0,  0, 0, 1, 3, 5, 5]],
  ['Night',        [-6, -5, -3, -1, 0, 1, 2, 0, -2, -4]],
]);
const storageKey = 'l8nite-tx-equaliser';
const validGains = gains => Array.isArray(gains) && gains.length === bands.length &&
  gains.every(gain => Number.isInteger(gain) && Math.abs(gain) <= 12);

// This graph belongs to one listener. Use the same filters on both stereo
// channels, before the device output. No extra stream or compressor.
export function createEqualiser(context, output) {
  const input = context.createGain();
  const filters = bands.map(frequency => {
    const filter = context.createBiquadFilter();
    filter.type = 'peaking';
    filter.frequency.value = frequency;
    filter.Q.value = 1.4;
    return filter;
  });
  let previous = input;
  for (const filter of filters) {
    previous.connect(filter);
    previous = filter;
  }
  previous.connect(output);

  // Account for boosts overlapping neighbouring bands. An unconnected
  // filter measures the target response independently of the live ramps.
  const probe = context.createBiquadFilter();
  probe.type = 'peaking';
  probe.Q.value = filters[0].Q.value;
  const points = Float32Array.from({ length: 217 }, (_, i) => bands[0] * 2 ** (i / 24));
  const magnitude = new Float32Array(points.length);
  const phase = new Float32Array(points.length);
  const combined = new Float32Array(points.length);
  function headroom(gains) {
    combined.fill(1);
    for (const [index, db] of gains.entries()) {
      if (db <= 0) continue;
      probe.frequency.value = bands[index];
      probe.gain.value = db;
      probe.getFrequencyResponse(points, magnitude, phase);
      for (let i = 0; i < points.length; i++) {
        if (Number.isFinite(magnitude[i])) combined[i] *= magnitude[i];
      }
    }
    return 1 / Math.max(1, ...combined);
  }

  let trim = 1;
  return {
    input,
    set(gains, enabled) {
      const levels = enabled && validGains(gains) ? gains : presets.get('Flat');
      const target = headroom(levels);
      const now = context.currentTime;
      // Make room before a boost, and release attenuation after the filters settle.
      input.gain.setTargetAtTime(target, now, target < trim ? 0.004 : 0.045);
      trim = target;
      filters.forEach((filter, i) => filter.gain.setTargetAtTime(levels[i], now, 0.015));
    },
    disconnect() {
      input.disconnect();
      for (const filter of filters) filter.disconnect();
    },
  };
}

export function mountEqualiser(panel, AudioEngine, onChange) {
  if (!panel || !AudioEngine?.prototype?.createBiquadFilter) return;
  const preset = panel.querySelector('select');
  const power = panel.querySelector('[role="switch"]');
  const toggle = panel.querySelector('[aria-expanded]');
  const bank = panel.querySelector('.eq-bank');
  const curve = panel.querySelector('.eq-line');
  const shade = panel.querySelector('.eq-shade');
  let unlocked = false;
  let enabled = true;
  let gains = [...presets.get('Flat')];

  for (const name of presets.keys()) preset.add(new Option(name, name));
  const custom = new Option('Custom', 'Custom');
  custom.disabled = true;
  preset.add(custom);

  const controls = bands.map((frequency, index) => {
    const label = document.createElement('label');
    label.className = 'eq-band';
    label.style.gridColumn = index + 2;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = -12;
    input.max = 12;
    input.value = 0;
    input.setAttribute('aria-label', frequency + ' Hz');
    input.setAttribute('aria-orientation', 'vertical');
    const mark = document.createElement('span');
    mark.textContent = frequency >= 1000 ? frequency / 1000 + 'k' : Math.round(frequency);
    const reading = document.createElement('span');
    reading.setAttribute('aria-hidden', 'true');
    label.append(reading, input, mark);
    bank.append(label);
    input.addEventListener('input', () => {
      gains[index] = input.valueAsNumber;
      enabled = true;
      apply(true);
    });
    return { input, reading };
  });

  function apply(save) {
    if (save && unlocked) {
      try { localStorage.setItem(storageKey, JSON.stringify({ enabled, gains, collapsed: bank.hidden })); } catch {}
    }
    panel.hidden = !unlocked;
    power.setAttribute('aria-checked', String(enabled));
    power.querySelector('span').textContent = enabled ? 'On' : 'Off';
    toggle.setAttribute('aria-expanded', String(!bank.hidden));
    const match = [...presets].find(([, levels]) => levels.every((db, i) => db === gains[i]));
    preset.value = match?.[0] ?? 'Custom';
    controls.forEach(({ input, reading }, i) => {
      const db = gains[i];
      input.value = db;
      reading.textContent = db > 0 ? '+' + db : String(db);
      input.setAttribute('aria-valuetext', reading.textContent + ' dB');
    });
    const path = gains.map((db, i) => (i ? 'L' : 'M') + (i + .5) + ' ' + (12 - db)).join(' ');
    curve.setAttribute('d', path);
    shade.setAttribute('d', path + ' V24 H0.5 Z');
    onChange(gains, unlocked && enabled && gains.some(db => db !== 0));
  }

  function refresh() {
    let allowed = false;
    try { allowed = document.cookie.split(';').some(part => part.trim() === 'l8nite-equaliser=1'); } catch {}
    if (unlocked === allowed) return;
    unlocked = allowed;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
    gains = allowed && validGains(saved?.gains) ? saved.gains : [...presets.get('Flat')];
    enabled = saved?.enabled !== false;
    bank.hidden = saved?.collapsed === true;
    apply(false);
  }

  preset.addEventListener('change', () => {
    if (!presets.has(preset.value)) return;
    gains = [...presets.get(preset.value)];
    enabled = true;
    apply(true);
  });
  panel.querySelector('.eq-reset').addEventListener('click', () => {
    gains = [...presets.get('Flat')];
    apply(true);
  });
  power.addEventListener('click', () => { enabled = !enabled; apply(true); });
  toggle.addEventListener('click', () => { bank.hidden = !bank.hidden; apply(true); });
  window.addEventListener('focus', refresh);
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  refresh();
}
