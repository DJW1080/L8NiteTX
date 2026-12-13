// A muted MediaStreamTrack means the device cannot supply data. Quiet music
// and an intentionally disabled push-to-talk track are both valid.
const recoveryMs = 900; // Leave room for the next frame within the relay's 1.6 s lease.

export function waitForInput(track, signal) {
  if (!track || track.readyState === 'ended') throw new Error('The selected input disconnected.');
  if (!track.muted) return;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish('The selected input is muted. Check the device and try again.'), 2000);
    const ready = () => { if (!track.muted) finish(); };
    const ended = () => finish('The selected input disconnected.');
    const cancel = () => finish('Input cancelled.');
    function finish(message) {
      clearTimeout(timer);
      track.removeEventListener('unmute', ready);
      track.removeEventListener('ended', ended);
      signal.removeEventListener('abort', cancel);
      if (message) reject(new Error(message));
      else resolve();
    }
    track.addEventListener('unmute', ready);
    track.addEventListener('ended', ended);
    signal.addEventListener('abort', cancel);
    if (signal.aborted) cancel();
  });
}

export function watchInput(track, changed, lost) {
  let timer;
  function mute() {
    if (timer !== undefined) return;
    timer = setTimeout(() => lost('muted'), recoveryMs);
    changed(true);
  }
  function unmute() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    changed(false);
  }
  const ended = () => lost('disconnected');
  track.addEventListener('mute', mute);
  track.addEventListener('unmute', unmute);
  track.addEventListener('ended', ended);
  return () => {
    clearTimeout(timer);
    track.removeEventListener('mute', mute);
    track.removeEventListener('unmute', unmute);
    track.removeEventListener('ended', ended);
  };
}
