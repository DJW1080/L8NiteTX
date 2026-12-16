function searchable(value) {
  return value.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export function byTitle(a, b) {
  return collator.compare(a.title, b.title) || collator.compare(a.name, b.name);
}

function compareTags(a, b) {
  if (!a || !b) return Number(Boolean(b)) - Number(Boolean(a));
  return collator.compare(a, b);
}

export function byAlbum(a, b) {
  return compareTags(a.artist, b.artist) || compareTags(a.album, b.album) ||
    (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
    (a.trackNumber ?? Infinity) - (b.trackNumber ?? Infinity) || byTitle(a, b);
}

export function byAdded(a, b) {
  const first = Number.isFinite(a.addedTime) ? a.addedTime : -Infinity;
  const second = Number.isFinite(b.addedTime) ? b.addedTime : -Infinity;
  return second - first || byTitle(a, b);
}

export function displayTrack(track) {
  const { name, artist, album } = track;
  const title = track.title || name.replace(/\.[^.]+$/u, '') || name;
  return {
    ...track,
    title,
    searchable: searchable([title, artist, album, name].filter(Boolean).join(' ')),
    addedTime: Date.parse(track.addedAt ?? track.modifiedAt),
  };
}

export function findTracks(tracks, query) {
  const text = searchable(query).trim();
  if (!text) return tracks;
  const terms = text.split(/\s+/u);
  return tracks.filter(track => terms.every(term => track.searchable.includes(term)));
}
