// RFC 9639 §§8–9, restricted to the FFmpeg relay in admin/broadcast-sync.mjs.
// A segment has exactly ten fixed-size frames. Their numbers continue across
// files, and STREAMINFO can omit the length. Never parse an open-ended stream.
const frameSamples = 4410;
const sampleRate = 44100;
const fixed = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

function check(ok) {
  if (!ok) throw new Error('Invalid or unsupported relay FLAC block');
}

function crcTable(width, polynomial) {
  return Uint16Array.from({ length: 256 }, (_, i) => {
    let n = i << (width - 8);
    for (let j = 0; j < 8; j++) n = (n << 1) ^ ((n >> (width - 1)) & 1 ? polynomial : 0);
    return n & ((1 << width) - 1);
  });
}

const crc8 = crcTable(8, 0x07);
const crc16 = crcTable(16, 0x8005);

class Bits {
  constructor(data, offset) {
    this.data = data;
    this.at = offset * 8;
  }

  read(n) {
    check(this.at + n <= this.data.length * 8);
    let value = 0;
    while (n > 0) {
      const available = 8 - (this.at & 7);
      const take = Math.min(available, n);
      const byte = this.data[this.at >> 3];
      value = (value << take) | ((byte >> (available - take)) & ((1 << take) - 1));
      this.at += take;
      n -= take;
    }
    return value;
  }

  signed(n) {
    const shift = 32 - n;
    return (this.read(n) << shift) >> shift;
  }

  // Count leading zeros, advancing even for malformed all-zero data.
  unary() {
    const start = this.at;
    while (this.at < this.data.length * 8) {
      const skip = this.at & 7;
      const byte = (this.data[this.at >> 3] << skip) & 255;
      if (byte) {
        this.at += Math.clz32(byte) - 24 + 1;
        return this.at - start - 1;
      }
      this.at += 8 - skip;
    }
    throw new Error('Truncated relay FLAC code');
  }

  number() {
    const first = this.read(8);
    if (first < 128) return first;
    const length = Math.clz32(~(first << 24));
    check(length >= 2 && length <= 6);
    let value = first & (127 >> length);
    for (let i = 1; i < length; i++) {
      const next = this.read(8);
      check((next & 192) === 128);
      value = value * 64 + (next & 63);
    }
    check(value >= (length === 2 ? 128 : 2 ** (length * 5 - 4)));
    return value;
  }
}

function predicted(bits, samples, depth, type) {
  const order = type >= 32 ? type - 31 : type - 8;
  for (let i = 0; i < order; i++) samples[i] = bits.signed(depth);
  let coefficients = fixed[order];
  let divisor = 1;
  if (type >= 32) {
    const precision = 1 + bits.read(4);
    const shift = bits.read(5);
    check(precision <= 15 && shift < 16);
    divisor = 1 << shift;
    coefficients = Array.from({ length: order }, () => bits.signed(precision));
  }

  const parameterBits = 4 + bits.read(2);
  const size = frameSamples / (1 << bits.read(4));
  check(parameterBits <= 5 && Number.isInteger(size) && size > order);
  const limit = 1 << (depth - 1);
  for (let end = size, i = order; end <= frameSamples; end += size) {
    const k = bits.read(parameterBits);
    const escape = k === (1 << parameterBits) - 1;
    const width = escape ? bits.read(5) : 0;
    for (; i < end; i++) {
      let residual;
      if (escape) residual = bits.signed(width);
      else {
        const folded = bits.unary() * (2 ** k) + bits.read(k);
        check(folded < 0xffffffff);
        residual = (folded >>> 1) ^ -(folded & 1);
      }
      // LPC products can exceed 32 bits, so use exact integer arithmetic
      // in Number and floor the division instead of a bitwise right shift.
      let sum = 0;
      for (let j = 0; j < order; j++) sum += samples[i - 1 - j] * coefficients[j];
      const value = Math.floor(sum / divisor) + residual;
      check(value >= -limit && value < limit);
      samples[i] = value;
    }
  }
}

function subframe(bits, samples, depth) {
  const type = bits.read(7); // Includes the mandatory leading zero.
  check(type < 2 || (type >= 8 && type <= 12) || (type >= 32 && type <= 63));
  const wasted = bits.read(1) ? bits.unary() + 1 : 0;
  depth -= wasted;
  check(depth > 0);
  if (type === 0) samples.fill(bits.signed(depth));
  else if (type === 1) {
    for (let i = 0; i < frameSamples; i++) samples[i] = bits.signed(depth);
  } else predicted(bits, samples, depth, type);
  if (wasted) for (let i = 0; i < frameSamples; i++) samples[i] <<= wasted;
}

export function decodeRelayFlac(context, arrayBuffer) {
  check(arrayBuffer instanceof ArrayBuffer && arrayBuffer.byteLength >= 42 && arrayBuffer.byteLength <= 192 * 1024);
  const data = new Uint8Array(arrayBuffer);
  const info = new DataView(arrayBuffer);
  check(info.getUint32(0) === 0x664c6143 && (info.getUint32(4) & 0x7fffffff) === 34);
  check(info.getUint16(8) === frameSamples && info.getUint16(10) === frameSamples);
  // 20-bit sample rate, stereo, 16 bits/sample, upper four sample-count bits zero.
  check(info.getUint32(18) === (sampleRate << 12 | 1 << 9 | 15 << 4));
  check(info.getUint32(22) === 0 || info.getUint32(22) === sampleRate);
  let offset = 42;
  let last = data[4] & 128;
  for (let i = 0; !last; i++) {
    check(i < 16 && offset + 4 <= data.length);
    const metadata = info.getUint32(offset);
    const type = data[offset] & 127;
    check(type > 0 && type <= 6);
    last = data[offset] & 128;
    offset += 4 + (metadata & 0xffffff);
  }
  check(offset < data.length);
  const bits = new Bits(data, offset);
  const a = new Int32Array(frameSamples), b = new Int32Array(frameSamples);
  const buffer = context.createBuffer(2, sampleRate, sampleRate);
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
  let previous;
  for (let base = 0; base < sampleRate; base += frameSamples) {
    const start = bits.at >> 3;
    check(bits.read(24) === 0xfff879); // fixed blocks, explicit 16-bit length, 44.1 kHz
    const mode = bits.read(4);
    check((mode === 1 || (mode >= 8 && mode <= 10)) && bits.read(4) === 8);
    const number = bits.number();
    check((previous === undefined || number === previous + 1) && bits.read(16) === frameSamples - 1);
    previous = number;
    let headerCrc = 0;
    for (let i = start; i < bits.at / 8; i++) headerCrc = crc8[headerCrc ^ data[i]];
    check(bits.read(8) === headerCrc);
    subframe(bits, a, mode === 9 ? 17 : 16);
    subframe(bits, b, mode === 8 || mode === 10 ? 17 : 16);
    check(bits.read((-bits.at) & 7) === 0);
    let crc = 0;
    for (let i = start; i < bits.at / 8; i++) crc = ((crc << 8) & 65535) ^ crc16[(crc >> 8) ^ data[i]];
    check(bits.read(16) === crc);
    for (let i = 0; i < frameSamples; i++) {
      let l = a[i], r = b[i];
      if (mode === 8) r = l - r;
      if (mode === 9) l += r;
      if (mode === 10) {
        r = l - (b[i] >> 1);
        l = r + b[i];
      }
      check(l >= -32768 && l < 32768 && r >= -32768 && r < 32768);
      left[base + i] = l / 32768;
      right[base + i] = r / 32768;
    }
  }
  check(bits.at === data.length * 8);
  return buffer;
}
