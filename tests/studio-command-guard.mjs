import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createOperations } from '../admin/operations.mjs';
import { createAdminHandler } from '../admin/server.mjs';
import { createCredentials } from '../admin/auth.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'studio-controls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('the control route binds levels and command IDs, suppresses stale writes and closes inputs once', async t => {
  const root = await setup(t);
  const socket = join(root, 'tx.sock');
  const history = [];
  let closed = 0;
  const tx = createSocket(peer => peer.once('data', data => {
    history.push(data.toString().trim());
    peer.end('ok\nEND\n');
  }));
  await new Promise(resolve => tx.listen(socket, resolve));
  t.after(() => tx.close());
  const ops = createOperations({ libraryPath: join(root,'music'), controlSocket: socket, levelsFile: join(root,'levels') });
  function send(action, operationId, level) {
    const request = Readable.from([Buffer.from(JSON.stringify({ action, operationId, level }))]);
    request.headers = { 'content-type': 'application/json' };
    return ops.control(request, () => closed++);
  }
  const fresh = () => Date.now() + '-' + randomUUID();
  await assert.rejects(send('stop'), { status: 400 });
  assert.equal((await send('stop', (Date.now() - 10000) + '-' + randomUUID())).state, 'expired');
  assert.deepEqual(history, []);
  const id = fresh();
  assert.equal((await send('stop', id)).state, 'confirmed');
  await send('stop-status', id);
  await send('stop', id);
  assert.equal(closed, 1);
  assert.equal((await send('start', fresh())).state, 'confirmed');
  const level = fresh();
  assert.equal((await send('level', level, 71)).masterLevel, 71);
  assert.equal((await send('level-status', level, 71)).masterLevel, 71);
  await assert.rejects(send('level', level, 72), { status: 409 });
  assert.deepEqual(history, ['tx.stop', 'tx.start', 'tx.level 71']);
});

test('a guarded studio serves login but holds studio writes, startup recovery and scheduling until commit', async t => {
  const directory = await setup(t);
  const updateMarker = join(directory, 'update-pending');
  const target = join(directory, 'journal');
  await mkdir(target);
  await symlink(target, updateMarker);
  const credentialsPath = join(directory,'login.json');
  const password = randomUUID();
  await writeFile(credentialsPath, JSON.stringify(await createCredentials('operator', password)));
  const calls = [];
  const operations = {
    playlists: { withScheduledPlayout: async () => calls.push('schedule') },
    control: async req => { req.resume(); calls.push('control'); return { state: 'confirmed' }; },
    refreshLevels: () => calls.push('scan')
  };
  const app = createServer(createAdminHandler({ credentialsPath, secure: false, updateMarker,
    programDirectory: directory, operations, visitors: {}, listenerTelemetry: { get: () => new Promise(() => {}) }, runStudio: true }));
  await new Promise(resolve => app.listen(0,'127.0.0.1',resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const origin = 'http://127.0.0.1:' + app.address().port;
  const url = origin + '/transmit';
  const session = await fetch(url+'/login', { method:'POST', headers:{ origin }, redirect:'manual',
    body: new URLSearchParams({ username:'operator', password }) });
  assert.equal(session.status,303);
  const headers = { origin, cookie:session.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(url,{ headers })).status,200);
  const change = () => fetch(url+'/control', { headers, method:'POST', body:'{}' });
  assert.equal((await change()).status,503);
  assert.deepEqual(calls,[]);
  await rename(target,target+'.retired');
  for(let i=0;i<40 && calls.length<2;i++) await delay(50);
  assert.deepEqual(calls,['scan','schedule']);
  assert.equal((await change()).status,200);
  assert.deepEqual(calls,['scan','schedule','control']);
});
