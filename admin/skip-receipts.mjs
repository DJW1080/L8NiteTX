// Record uncertainty durably before writing any studio command to the transmitter socket.
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { OperationError } from './operation-error.mjs';

const lifetime = 8000;
const messages = {
  pending: 'Skip requested. Check its status before starting another skip.',
  confirmed: 'Skipped the current track.',
  rejected: 'Skip is available while the rotation is on air.',
  expired: 'The skip deadline passed. Check the current track before starting another skip.',
  unconfirmed: 'The transmitter did not confirm the skip. Check the current track before starting another skip.',
};
function receipt(id, state, request) {
  const { action, level } = request;
  if (action === 'skip') return { operationId: id, state, message: messages[state] };
  const command = action === 'level' ? 'level change' : action;
  const message = {
    confirmed: action === 'level' ? 'On-air level set to ' + level + '%.' :
      action === 'stop' ? 'Transmission stopped.' : 'Transmission enabled.',
    rejected: 'The transmitter rejected the ' + command + '.',
    expired: 'The ' + command + ' deadline passed. Check the current state before sending another command.',
    pending: 'The ' + command + ' is pending. Check its status.',
    unconfirmed: 'The ' + command + ' was not confirmed. Check the transmitter before trying again.',
  }[state];
  return { operationId: id, action, state, message,
    ...(action === 'level' && state === 'confirmed' && { masterLevel: level }) };
}

function checkRequest(row, request) {
  // Existing skip receipts predate storing the action.
  if ((row.action ?? 'skip') !== request.action || row.level !== request.level) {
    throw new OperationError(409, 'That operation ID belongs to a different studio command.');
  }
}
const skip = { action: 'skip' };

export function createCommandReceipts(file, commit, send, now = Date.now) {
  const pending = new Map();

  function deadline(id) {
    if (typeof id !== 'string' || !/^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
      throw new OperationError(400, 'Reload the studio to obtain a valid command ID.');
    }
    const issued = Number(id.slice(0, 13));
    if (issued > now() + 1000) throw new OperationError(400, 'Refresh the studio clock before sending a command.');
    return issued + lifetime;
  }

  async function read() {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  // The commit queue provides a single writer. Flush the claim and directory
  // before dispatch so an API restart cannot turn an uncertain skip into a second one.
  async function save(rows) {
    const temp = file + '.tmp';
    const handle = await open(temp, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(rows));
      await handle.sync();
    } finally { await handle.close(); }
    try {
      await rename(temp, file);
      const directory = await open(dirname(file), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }

  async function status(id, request = skip) {
    const expiry = deadline(id);
    if (pending.has(id)) {
      checkRequest(pending.get(id).request, request);
      return receipt(id, 'pending', request);
    }
    const stored = (await read()).find(row => row.id === id);
    if (stored) checkRequest(stored, request);
    // Missing records may have been evicted. Never infer non-delivery
    // from an old status query with no remaining acknowledgement.
    return receipt(id, stored?.state ?? (now() >= expiry ? 'unconfirmed' : 'pending'), request);
  }

  function start(id, request = skip, onStop) {
    const expiry = deadline(id);
    if (pending.has(id)) {
      checkRequest(pending.get(id).request, request);
      return pending.get(id).job;
    }
    const transport = request.action === 'start' || request.action === 'stop';
    const enqueue = transport && commit.transport ? commit.transport : commit;
    const job = enqueue(async cancelPreparation => {
      const history = await read();
      const stored = history.find(row => row.id === id);
      if (stored) {
        checkRequest(stored, request);
        return receipt(id, stored.state, request);
      }
      if (now() >= expiry) return receipt(id, 'expired', request);
      // Keep recent outcomes, and never evict an ID that is still eligible to run.
      const at = now();
      const rows = history.filter((row, i) => Number(row.id.slice(0, 13)) + lifetime > at ||
        (i >= history.length - 63 && Number(row.id.slice(0, 13)) > at - 86400000));
      const entry = { id, ...request, state: 'unconfirmed' };
      rows.push(entry);
      await save(rows);
      try {
        // Cancel automation only for a new, live Stop. A lost acknowledgement
        // must not let the pending schedule turn a stopped transmitter back on.
        let result = 'expired';
        if (now() < expiry) {
          if (request.action === 'stop' && typeof cancelPreparation === 'function') cancelPreparation();
          result = await send(expiry, request);
        }
        if (result === 'ok') {
          entry.state = 'confirmed';
          if (request.action === 'stop') onStop?.();
        }
        else if (result === 'unavailable' || result === 'invalid') entry.state = 'rejected';
        else if (result === 'expired') entry.state = 'expired';
      } catch { return receipt(id, 'unconfirmed', request); }
      await save(rows);
      return receipt(id, entry.state, request);
    }).finally(() => pending.delete(id));
    pending.set(id, { job, request });
    return job;
  }

  return { start, status };
}

export const createSkipReceipts = createCommandReceipts;
