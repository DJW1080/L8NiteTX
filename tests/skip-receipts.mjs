import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createSkipReceipts } from '../admin/skip-receipts.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'skips.json');
}

test('a skip queued past its browser deadline expires before it reaches the transmitter', async t => {
  const file = await fixture(t);
  const commit = createCommitQueue();
  let at = Date.now(), unblock, count = 0;
  const blocking = commit(() => new Promise(resolve => { unblock = resolve; }));
  const skip = createSkipReceipts(file, commit, async () => { count++; return 'ok'; }, () => at);
  const id = at + '-' + randomUUID();
  const first = skip.start(id);
  await Promise.resolve();
  at += 10001;
  const retry = skip.start(id);
  assert.equal((await skip.status(id)).state, 'pending');
  unblock();
  await blocking;
  for (const result of await Promise.all([first, retry])) assert.equal(result.state, 'expired');
  assert.equal((await skip.start(id)).state, 'expired');
  assert.equal(count, 0);
});

test('a lost skip acknowledgement survives retries and an API restart with one dispatch', async t => {
  const file = await fixture(t);
  let at = Date.now(), count = 0, acknowledge, signal;
  const dispatched = new Promise(resolve => { signal = resolve; });
  const send = () => {
    count++; signal();
    return new Promise(resolve => { acknowledge = resolve; });
  };
  const make = () => createSkipReceipts(file, createCommitQueue(), send, () => at);
  const skip = make(), id = at + '-' + randomUUID();
  const first = skip.start(id);
  await dispatched;
  const retry = skip.start(id);
  // A newly started process has only the durable claim and no socket acknowledgement.
  assert.equal((await make().start(id)).state, 'unconfirmed');
  at += 10001;
  assert.equal((await skip.status(id)).state, 'pending');
  acknowledge('ok');
  for (const result of await Promise.all([first, retry])) assert.equal(result.state, 'confirmed');
  assert.equal((await make().start(id)).state, 'confirmed');
  assert.equal(count, 1);
});

test('disconnected transmitter returns an uncertain outcome and a retry cannot resend it', async t => {
  const file = await fixture(t), id = Date.now() + '-' + randomUUID();
  let count = 0;
  const skip = createSkipReceipts(file, createCommitQueue(), async () => { count++; throw Error('socket closed'); });
  assert.equal((await skip.start(id)).state, 'unconfirmed');
  assert.equal((await skip.status(id)).state, 'unconfirmed');
  assert.equal((await skip.start(id)).state, 'unconfirmed');
  assert.equal(count, 1);
});

for (const command of [{ action: 'start' }, { action: 'stop' }, { action: 'level', level: 63 }]) {
  test(command.action + ' expires in queue and a lost acknowledgement cannot replay across a restart', async t => {
    const file = await fixture(t);
    let at = Date.now(), unblock, sent = 0, stops = 0;
    const queue = createCommitQueue();
    const barrier = queue(() => new Promise(resolve => { unblock = resolve; }));
    const receipt = () => createSkipReceipts(file, queue, async (deadline, request) => {
      assert.deepEqual(request, command);
      assert.ok(deadline > at);
      if (++sent === 1) throw new Error('lost acknowledgement');
      return 'ok';
    }, () => at);
    const ledger = receipt();
    const next = () => at + '-' + randomUUID();
    const expired = next();
    const submitted = ledger.start(expired, command);
    assert.equal((await ledger.status(expired, command)).state, 'pending');
    at += 11000;
    unblock();
    await barrier;
    assert.equal((await submitted).state, 'expired');
    assert.equal(sent, 0);
    const lost = next();
    assert.equal((await ledger.start(lost, command)).state, 'unconfirmed');
    assert.equal((await receipt().start(lost, command)).state, 'unconfirmed');
    assert.equal((await receipt().status(lost, command)).state, 'unconfirmed');
    const different = command.action === 'level' ? { action: 'level', level: 95 } : { action: 'skip' };
    await assert.rejects(receipt().start(lost, different), { status: 409 });
    assert.equal(sent, 1);
    const id = next();
    const first = await ledger.start(id, command, () => stops++);
    assert.equal(first.state, 'confirmed');
    assert.deepEqual(await receipt().start(id, command, () => stops++), first);
    assert.equal(sent, 2);
    assert.equal(stops, command.action === 'stop' ? 1 : 0);
  });
}

test('a historic command whose receipt was evicted is never reported as unsent', async t => {
  const file = await fixture(t);
  let at = Date.now();
  const ledger = createSkipReceipts(file, createCommitQueue(), async () => 'ok', () => at);
  const cmd = { action: 'stop' }, id = at + '-' + randomUUID();
  await ledger.start(id, cmd);
  at += 86400001;
  await ledger.start(at + '-' + randomUUID(), { action: 'start' });
  assert.equal((await ledger.status(id, cmd)).state, 'unconfirmed');
});
