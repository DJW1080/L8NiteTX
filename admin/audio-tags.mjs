import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { extname } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
// Keep large lyrics, comments and arbitrary custom tags out of the bounded probe.
const tags = 'title,artist,album,track,tracknumber,track_number,disc,discnumber,disc_number';
const formats = new Map([
  ['.mp3', 'mp3'], ['.m4a', 'mov'], ['.flac', 'flac'],
  ['.ogg', 'ogg'], ['.oga', 'ogg'], ['.opus', 'ogg'], ['.wav', 'wav'], ['.aac', 'aac'],
]);

export function audioDemuxer(path) {
  return formats.get(extname(path).toLowerCase());
}

export function audioFileFingerprint(info) {
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : null;
}

// Count one signed 16-bit sample per frame at the original sample rate,
// without storing a decoded copy of the music.
export const countSamples = ['-progress', 'pipe:1', '-stats_period', '60', '-ac', '1', '-f', 's16le', '-y', devNull];

export function checkSamples(progress, expected) {
  const bytes = [...progress.matchAll(/^total_size=(\d+)/gm)].at(-1)?.[1];
  const samples = Number(bytes) / 2;
  if (!(samples > 0)) throw new Error('No audio samples decoded.');
  // A cut exactly on a frame boundary can otherwise look like a clean EOF.
  if (expected !== undefined && samples !== Number(expected)) throw new Error('Incomplete audio.');
}

export async function readAudioTags(path, format) {
  const input = ['-protocol_whitelist', 'file', '-f', format];
  if (format === 'mov') input.push('-enable_drefs', '0');
  const { stdout } = await run(process.env.L8NITE_FFPROBE || 'ffprobe', [
    '-v', 'error', '-max_alloc', '67108864', ...input, '-select_streams', 'a',
    '-show_entries', 'format_tags=' + tags + ':stream_tags=' + tags, '-of', 'json', path,
  ], { timeout: 3000, maxBuffer: 65536, windowsHide: true });
  const metadata = JSON.parse(stdout);
  return [metadata.format, ...(metadata.streams ?? [])];
}
