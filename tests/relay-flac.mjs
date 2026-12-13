import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeRelayFlac } from '../public/assets/relay-flac.js';

const rate = 44100;
const context = {
  createBuffer(channels, length, sampleRate) {
    assert.deepEqual([channels, length, sampleRate], [2, rate, rate]);
    const data = [new Float32Array(rate), new Float32Array(rate)];
    return { getChannelData: i => data[i] };
  },
};

function ffmpeg(args, input) {
  return execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], { input });
}

const encode = ['-af', 'aresample=44100,asettb=1/44100,asetpts=N',
  '-ar', '44100', '-ac', '2', '-c:a', 'flac', '-sample_fmt', 's16', '-frame_size', '4410'];

function segment(pcm, ...options) {
  return ffmpeg(['-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0', ...encode,
    ...options, '-f', 'flac', 'pipe:1'], pcm);
}

function compare(block, original) {
  const bytes = new Uint8Array(block);
  const decoded = decodeRelayFlac(context, bytes.buffer);
  assert.equal(Buffer.compare(bytes, block), 0, 'source must remain unchanged');
  const pcm = Buffer.alloc(rate * 4);
  for (let channel = 0; channel < 2; channel++) {
    const samples = decoded.getChannelData(channel);
    for (let i = 0; i < rate; i++) pcm.writeInt16LE(samples[i] * 32768, i * 4 + channel * 2);
  }
  const reference = ffmpeg(['-f', 'flac', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], block);
  assert.equal(reference.length, rate * 4);
  assert.equal(pcm.compare(reference), 0, 'every sample should match FFmpeg');
  if (original) assert.equal(pcm.compare(original), 0, 'lossless round trip');
}

test('relay FLAC decodes ten frames with absolute indices starting after a segment wrap', t => {
  const dir = mkdtempSync(join(tmpdir(), 'l8-flac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The sample clock begins at 204s in this block. The ten indices cross the
  // two-byte to three-byte boundary in the FLAC frame numbering scheme.
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=473:sample_rate=44100:duration=206',
    ...encode, '-f', 'segment', '-segment_time', '1', '-reset_timestamps', '1',
    '-segment_wrap', '4', join(dir, '%02d.flac')]);
  const block = readFileSync(join(dir, '00.flac'));
  const pts = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts', '-of', 'csv=p=0',
    join(dir, '00.flac')], { encoding: 'utf8' });
  assert.equal(Number(pts.split('\n')[0]), 204 * rate);
  compare(block);
});

test('relay FLAC matches FFmpeg for silence, extreme samples, noise, predictors and all stereo modes', () => {
  const pcm = Buffer.alloc(rate * 4);
  let state = 12345;
  function random() {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return (state >>> 16) - 32768;
  }
  for (let i = 0; i < rate; i++) {
    const frame = Math.floor(i / 4410);
    let left = Math.round(30000 * Math.sin(i * 0.015));
    let right = left + i % 5 - 2;
    if (frame === 0) left = right = 0;
    if (frame === 1) { left = -32768; right = 32767; }
    if (frame === 2) { left = random(); right = random(); }
    if (frame === 3) { left &= ~127; right &= ~63; }
    if (frame === 4) right = -left;
    pcm.writeInt16LE(left, i * 4);
    pcm.writeInt16LE(right, i * 4 + 2);
  }
  for (const mode of ['auto', 'indep', 'left_side', 'right_side', 'mid_side']) {
    compare(segment(pcm, '-ch_mode', mode), pcm);
  }
  compare(segment(pcm, '-lpc_type', 'fixed'), pcm);
});

test('relay FLAC rejects corrupt, partial, oversized, misordered and non-relay input', () => {
  const good = segment(Buffer.alloc(rate * 4));
  const reject = data => assert.throws(() => decodeRelayFlac(context, new Uint8Array(data).buffer), /relay FLAC/);
  let first = 4;
  while (!(good[first] & 128)) first += good.readUIntBE(first + 1, 3) + 4;
  first += good.readUIntBE(first + 1, 3) + 4;
  const frameSize = (good.length - first) / 10;
  assert.ok(Number.isInteger(frameSize));
  for (const end of [0, 41, 42, first - 1, first + 5, first + 9, good.length - 1]) reject(good.subarray(0, end));
  for (const i of [0, 7, 10, 19, 23, first, first + 3, first + 7, first + 10, good.length - 1]) {
    const bad = Buffer.from(good);
    bad[i] ^= 1;
    reject(bad);
  }
  const duplicate = Buffer.from(good);
  good.copy(duplicate, first + frameSize, first, first + frameSize);
  reject(duplicate);
  const zeros = Buffer.from(good);
  zeros.fill(0, first + 8);
  zeros[first + 8] = 1;
  reject(zeros);
  reject(Buffer.concat([good, Buffer.from([0])]));
  reject(Buffer.concat([good, Buffer.alloc(192 * 1024)]));
  const known = Buffer.from(good);
  known.writeUInt32BE(rate, 22);
  compare(known);
});
