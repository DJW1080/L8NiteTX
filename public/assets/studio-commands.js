import { confirmOperation, transmitRequest } from './transmit-api.js?v=studio-guard';

// Reloading or losing a response must turn the next click into a status
// query. A new command requires a separate click after the outcome is known.
export function studioCommand(name, allowed) {
  const key = 'l8nite.pending' + name;
  let pending;
  function remember(value) {
    pending = value;
    try {
      if (value) sessionStorage.setItem(key, JSON.stringify(value));
      else sessionStorage.removeItem(key);
    } catch { /* Still protect this page when storage is unavailable. */ }
  }
  try {
    const saved = sessionStorage.getItem(key);
    // Retain pending skips from the previous studio.
    const value = name === 'Skip' && /^\d{13}-/.test(saved) ? { action: 'skip', operationId: saved } : JSON.parse(saved);
    if (value && allowed.includes(value.action) && typeof value.operationId === 'string') pending = value;
  } catch { /* The last session may not have persisted. */ }

  async function run(input, now) {
    const checking = Boolean(pending);
    if (!pending) remember({ ...input, operationId: Math.floor(now) + '-' + crypto.randomUUID() });
    const body = { ...pending };
    if (checking) body.action += '-status';
    try {
      const result = await transmitRequest('control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (result.operationId !== pending.operationId) throw new Error('Missing command receipt.');
      if (['confirmed', 'rejected', 'expired'].includes(result.state)) remember(null);
      else if (result.state === 'unconfirmed' && checking &&
        await confirmOperation(name + ' outcome unknown', result.message, 'Clear this request')) remember(null);
      return result;
    } catch (error) {
      if (error.status === 400 || error.status === 403 || error.status === 409) remember(null);
      throw error;
    }
  }
  return { run, get pending() { return pending; } };
}
