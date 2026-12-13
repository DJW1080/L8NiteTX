// Both players have a permanent station image underneath the cover.
export function mountTrackArtwork(image) {
  let selected, retry, generation = 0;
  const delays = [1000, 3000, 7000];

  return (url, alt = '') => {
    image.alt = url ? alt : '';
    if (selected === url) return;
    selected = url;
    const ticket = ++generation;
    clearTimeout(retry);
    image.onload = image.onerror = null;
    image.hidden = true;
    image.removeAttribute('src');
    if (!url) return;

    function load(attempt) {
      if (generation !== ticket) return;
      image.onload = () => {
        if (generation === ticket && image.complete && image.naturalWidth &&
            image.currentSrc === image.src) image.hidden = false;
      };
      image.onerror = () => {
        if (generation !== ticket || !image.complete || image.naturalWidth) return;
        image.hidden = true;
        image.onerror = image.onload = null;
        image.removeAttribute('src');
        if (attempt < delays.length) retry = setTimeout(() => load(attempt + 1), delays[attempt]);
      };
      image.src = url;
    }
    load(0);
  };
}
