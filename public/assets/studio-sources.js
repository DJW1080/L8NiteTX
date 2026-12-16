// These are display choices for the studio feed, independent of the capture device.
export const studioSources = new Map([
  ['vinyl', { label: 'Vinyl', cover: './assets/midnight-vinyl.webp' }],
  ['tape', { label: 'Tape', cover: './assets/studio-tape.webp' }],
  ['cd', { label: 'CD', cover: './assets/studio-cd.webp' }],
  ['aux', { label: 'AUX', cover: './assets/studio-aux.webp' }],
  ['other', { label: 'Line-in', cover: './assets/studio-mic.webp' }],
]);

export const studioTitle = 'Live from the studio';

export function studioDisplay(source) {
  return studioSources.get(source) ?? studioSources.get('vinyl');
}
