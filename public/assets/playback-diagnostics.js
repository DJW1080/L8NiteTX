// Code 4 / NotSupportedError is ambiguous. A gateway error can look like
// unsupported media, so only count a decoder error when the browser says so.
export function playbackFailure(error, mediaError) {
  if (error?.name === 'NotAllowedError') return 'policy';
  if (mediaError?.code === 3 || error?.name === 'EncodingError') return 'decoder';
  if (mediaError?.code === 2 || error?.name === 'NetworkError') return 'network';
  if (mediaError?.code === 4 || error?.name === 'NotSupportedError') return 'source';
  if (mediaError?.code === 1 || error?.name === 'AbortError') return 'aborted';
  return 'unknown';
}

// Opt in by loading #audio-check. The fragment stays local to the browser.
// Only fixed event names, relative time and retry count go into this view.
export function playbackDiagnostics() {
  if (location.hash !== '#audio-check') return;
  const panel = document.createElement('details');
  panel.open = true;
  panel.dataset.playbackDiagnostics = '';
  const title = document.createElement('summary');
  title.textContent = 'Playback diagnostics · local to this tab for 10 minutes';
  const events = document.createElement('ol');
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'player-retry';
  close.textContent = 'Clear and close';
  panel.append(title, events, close);
  document.getElementById('listen').append(panel);

  let started, retry, unwatch;
  const expires = setTimeout(dispose, 600000);
  window.addEventListener('pagehide', dispose, { once: true });
  close.addEventListener('click', dispose);
  function dispose() {
    clearTimeout(expires);
    window.removeEventListener('pagehide', dispose);
    unwatch?.();
    events.replaceChildren();
    panel.remove();
  }
  function record(name) {
    if (!panel.isConnected || started === undefined) return;
    const item = document.createElement('li');
    const elapsed = Math.round(performance.now() - started);
    item.textContent = elapsed + ' ms · ' + name + ' · retries ' + retry;
    events.append(item);
    if (events.childElementCount > 30) events.firstElementChild.remove();
  }
  function begin(attempt = 1) {
    if (!panel.isConnected) return;
    if (attempt === 1) started = performance.now();
    retry = attempt - 1;
    record(retry ? 'retry' : 'play');
  }
  function watch(audio, attempt) {
    if (!panel.isConnected) return;
    begin(attempt);
    const events = new AbortController();
    unwatch = () => events.abort();
    const options = { signal: events.signal };
    let initial;
    for (const type of ['waiting', 'stalled', 'playing', 'pause']) {
      audio.addEventListener(type, () => {
        if (type === 'playing') initial ??= audio.currentTime;
        record(type);
      }, options);
    }
    function progressing() {
      if (initial === undefined || audio.paused || audio.seeking || audio.currentTime <= initial) return;
      record('first progress');
      audio.removeEventListener('timeupdate', progressing);
    }
    audio.addEventListener('timeupdate', progressing, options);
  }
  return { begin, watch, record, release() { unwatch?.(); unwatch = undefined; } };
}
