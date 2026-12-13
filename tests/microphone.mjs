import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createLineIn, createMicrophone } from '../admin/microphone.mjs';

for (const [name, createInput, mount, user, mime, channels] of [
  ['microphone', createMicrophone, '/talk', 'microphone', 'audio/x-l8nite-talk', 1],
  ['line-in', createLineIn, '/studio', 'source', 'audio/x-l8nite-line-in', 2],
]) test(`${name} delivers ordered PCM with the correct channel layout and expires after release or a lost browser`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-talk-test-'));
  const credential = join(dir, 'microphone');
  await writeFile(credential, 'local-test');
  const server = createServer();
  const connections = [];
  server.on('connection', socket => {
    const connection = { data: Buffer.alloc(0), closed: once(socket, 'close') };
    connections.push(connection);
    let headers = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (!headers) { connection.data = Buffer.concat([connection.data, chunk]); return; }
      headers = Buffer.concat([headers, chunk]);
      if (headers.includes('\r\n\r\n')) {
        assert.ok(headers.toString().startsWith('SOURCE ' + mount + ' HTTP/1.0\r\n'));
        assert.ok(headers.includes('Content-Type: ' + mime));
        assert.ok(headers.includes('Authorization: Basic ' + Buffer.from(user + ':local-test').toString('base64')));
        socket.write('HTTP/1.0 200 OK\r\n\r\n');
        headers = null;
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let onAir = true;
  const input = createInput({ credential, port: server.address().port, canTalk: () => onAir });
  const a = randomUUID(), b = randomUUID();
  function request(method, id, owner, body, seq = 0) {
    const req = Readable.from(body ? [body] : []);
    req.method = method;
    req.headers = { 'x-talk-id': id, 'content-length': String(body?.length ?? 0), 'x-talk-sequence': String(seq), 'content-type': 'application/octet-stream' };
    return input.handle(req, owner);
  }
  try {
    await request('POST', a, 'operator');
    await assert.rejects(request('POST', b, 'other'), { status: 409 });
    await request('DELETE', a, 'other');
    await assert.rejects(request('PUT', a, 'other', Buffer.alloc(4)), { status: 409 });
    await assert.rejects(request('PUT', a, 'operator', Buffer.alloc(30720 * channels + 4)), { status: 400 });
    if (channels === 2) await assert.rejects(request('PUT', a, 'operator', Buffer.alloc(2)), { status: 400 });
    // Two complete 160 ms frames, with distinct values in each stereo channel.
    const pcm = Buffer.alloc(30720 * channels, Buffer.from([0, 128, 255, 127]));
    await request('PUT', a, 'operator', pcm);
    await assert.rejects(request('PUT', a, 'operator', pcm), { status: 409 });
    await request('DELETE', a, 'operator');
    await connections[0].closed;
    assert.equal(connections[0].data.subarray(0, 4).toString(), 'RIFF');
    assert.equal(connections[0].data.readUInt16LE(22), channels);
    assert.equal(connections[0].data.readUInt32LE(24), 48000);
    assert.equal(connections[0].data.readUInt32LE(28), 48000 * 2 * channels);
    assert.equal(connections[0].data.readUInt16LE(32), 2 * channels);
    assert.equal(connections[0].data.readUInt16LE(34), 16);
    assert.deepEqual(connections[0].data.subarray(44), pcm);
    await request('POST', b, 'operator');
    await request('DELETE', a, 'operator');
    await request('PUT', b, 'operator', pcm);
    await connections[1].closed;
    await assert.rejects(request('PUT', b, 'operator', pcm, 1), { status: 409 });
    onAir = false;
    await assert.rejects(request('POST', b, 'operator'), { status: 409 });
  } finally {
    input.close();
    server.close();
    await rm(dir, { recursive: true });
  }
});
