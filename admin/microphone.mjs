import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { OperationError } from './operation-error.mjs';

const rate = 48000;
const talk = { mount: 'talk', user: 'microphone', mime: 'audio/x-l8nite-talk', channels: 1, label: 'microphone' };
const programme = { mount: 'studio', user: 'source', mime: 'audio/x-l8nite-line-in', channels: 2, label: 'PC audio' };

function waveHeader(channels) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(0xffffffff, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function handshake(socket, password, input, unavailable) {
  return new Promise((resolve, reject) => {
    let headers = '';
    const closed = () => reject(unavailable());
    socket.once('close', closed);
    socket.on('data', function receive(chunk) {
      headers += chunk.toString('latin1');
      if (headers.length > 4096) return socket.destroy();
      if (!headers.includes('\r\n\r\n')) return;
      socket.off('data', receive);
      if (!/^HTTP\/1\.[01] 200\b/.test(headers)) {
        if (/^HTTP\/1\.[01] (?:409\b|403[^\r\n]*(?:mount|in use|taken|connected))/i.test(headers)) {
          reject(new OperationError(409, 'Another encoder is already using the input.'));
        }
        return socket.destroy();
      }
      socket.off('close', closed);
      socket.write(waveHeader(input.channels));
      resolve();
    });
    const auth = Buffer.from(input.user + ':' + password).toString('base64');
    socket.write(`SOURCE /${input.mount} HTTP/1.0\r\nAuthorization: Basic ${auth}\r\nContent-Type: ${input.mime}\r\n\r\n`);
  });
}

export const createMicrophone = options => createInput(talk, 'microphone', options);
export const createLineIn = options => createInput(programme, 'studio', options);

function createInput(input, credentialName, {
  credential = process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, credentialName),
  port = 8005, canTalk,
} = {}) {
  const { channels, label } = input;
  const sampleBytes = channels * 2;
  const maxBytes = 2 * 7680 * sampleBytes; // Two 160 ms frames of 48 kHz PCM.
  const unavailable = () => new OperationError(503, `The ${label} input is unavailable on this transmitter.`);
  let active;

  function release(hold) {
    if (!hold || hold !== active) return;
    active = null;
    clearTimeout(hold.timer);
    hold.socket?.destroy();
  }

  function renew(hold) {
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => release(hold), 1600).unref();
  }

  async function handle(request, owner) {
    const id = request.headers['x-talk-id'];
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new OperationError(400, 'Invalid input session.');
    let hold = active;
    const owns = hold && hold.id === id && hold.owner === owner;
    if (request.method === 'DELETE') {
      if (owns) release(hold);
      return;
    }
    if (!credential) throw unavailable();
    if (request.method === 'POST') {
      if (hold) throw new OperationError(409, `Another session is using the ${label} input.`);
      hold = { id, owner, sequence: 0, ready: false };
      active = hold;
      renew(hold);
      try {
        if (!await canTalk()) throw new OperationError(409, `Start the broadcast before using the ${label} input.`);
        const password = (await readFile(credential, 'utf8')).trim();
        if (!password || active !== hold) throw unavailable();
        const socket = createConnection({ host: '127.0.0.1', port });
        hold.socket = socket;
        socket.on('error', () => release(hold));
        socket.once('close', () => release(hold));
        await handshake(socket, password, input, unavailable);
        if (active !== hold) throw unavailable();
        hold.ready = true;
        hold.queuedUntil = performance.now();
        renew(hold);
      } catch (error) {
        release(hold);
        throw error instanceof OperationError ? error : unavailable();
      }
      return;
    }

    if (!owns || !hold.ready) throw new OperationError(409, 'The input session has ended.');
    const sequence = request.headers['x-talk-sequence'];
    const size = Number(request.headers['content-length']);
    if (request.headers['content-type'] !== 'application/octet-stream' || !Number.isInteger(size) ||
        size <= 0 || size > maxBytes || size % sampleBytes) throw new OperationError(400, 'Invalid PCM audio frame.');
    const chunks = [];
    let received = 0;
    for await (const chunk of request) {
      received += chunk.length;
      if (received > size) throw new OperationError(413, 'Audio frame is too large.');
      chunks.push(chunk);
    }
    if (hold !== active || sequence !== String(hold.sequence) || received !== size) {
      throw new OperationError(409, 'Audio arrived out of sequence.');
    }
    // Cap bursts without accumulating credit during silence. Capture clocks can
    // run slightly faster than the server's clock during a long programme.
    const now = performance.now();
    const durationMs = size * 1000 / (rate * sampleBytes);
    const queuedUntil = Math.max(now, hold.queuedUntil) + durationMs / 1.005;
    if (queuedUntil > now + 650 || hold.socket.writableLength > maxBytes) {
      release(hold);
      throw new OperationError(409, 'Audio connection fell behind. Reconnect the input to try again.');
    }
    hold.socket.write(Buffer.concat(chunks, size));
    hold.queuedUntil = queuedUntil;
    hold.sequence++;
    renew(hold);
  }
  return { configured: Boolean(credential), handle, close(owner) {
    if (owner === undefined || active?.owner === owner) release(active);
  } };
}
