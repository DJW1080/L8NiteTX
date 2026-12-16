// Map sample peaks to the desk's −60…0 dBFS scale. A silent strip stays dark.
function strip(name) {
  const element = document.querySelector(`[data-studio-meter="${name}"]`);
  let previous;
  return peak => {
    const db = peak > 0 ? 20 * Math.log10(peak) : -60;
    const level = Math.round(100 * (1 + Math.max(-60, Math.min(0, db)) / 60));
    if (level === previous) return;
    previous = level;
    element?.style.setProperty('--level', level + '%');
  };
}

function peakOf(analyser, samples) {
  analyser.getFloatTimeDomainData(samples);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  return peak;
}

export function mountStudioMeters() {
  const mic = strip('mic');
  const left = strip('left');
  const right = strip('right');
  const monitor = strip('monitor');
  const input = document.querySelector('[data-mic-level]');
  const audio = document.querySelector('[data-monitor-audio]');
  const page = audio.closest('.studio-page');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let source, timer;

  // The capture worklet already reports microphone peaks after input gain.
  if (input) {
    const update = () => mic(input.value);
    new MutationObserver(update).observe(input, { attributes: true, attributeFilter: ['value'] });
    update();
  }

  function stop() {
    clearTimeout(timer);
    source?.disconnect();
    source = null;
    left(0);
    right(0);
    monitor(0);
  }

  function start(context, stream) {
    stop();
    try {
      // A passive branch of the existing stereo monitor stream. Never connect
      // it to speakers, replace the selected sink, or start another decoder.
      source = context.createMediaStreamSource(stream);
      const split = source.connect(context.createChannelSplitter(2));
      const a = split.connect(context.createAnalyser(), 0);
      const b = split.connect(context.createAnalyser(), 1);
      let samples, refreshRate;

      function draw() {
        if (document.hidden || page?.hidden) {
          timer = setTimeout(draw, 250);
          return;
        }
        const rate = reduced.matches ? 4 : 30;
        if (refreshRate !== rate) {
          // Cover the full refresh interval, including peaks in reduced motion.
          refreshRate = rate;
          const size = Math.min(32768, 2 ** Math.ceil(Math.log2(context.sampleRate / rate)));
          a.fftSize = b.fftSize = size;
          samples = new Float32Array(size);
        }
        const l = peakOf(a, samples);
        const r = peakOf(b, samples);
        left(l);
        right(r);
        monitor(audio.muted || audio.paused ? 0 : Math.max(l, r) * audio.volume);
        timer = setTimeout(draw, 1000 / rate);
      }
      draw();
    } catch {
      // Some browsers can play the stream but cannot analyse its channels.
      stop();
    }
  }

  return { start, stop };
}
