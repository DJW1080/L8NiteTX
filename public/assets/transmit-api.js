const dashboardPath = new URL('../transmit', import.meta.url).pathname;

export function transmitEndpoint(path) {
  return `${dashboardPath}/${path}`;
}

export function checkSession(status) {
  if (status !== 401) return;
  // Multiple status, telemetry and audio requests can expire together.
  // A same-document hash navigation leaves the old dashboard mounted.
  if (!window.l8niteSessionExpired) {
    window.l8niteSessionExpired = true;
    window.dispatchEvent(new Event('l8nite:session-expired'));
    window.location.reload();
  }
  throw new Error('Your session expired. Sign in again.');
}

export async function transmitRequest(path, { timeoutMs = 10000, ...options } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(transmitEndpoint(path), { cache: 'no-store', ...options, signal: controller.signal });
    checkSession(response.status);
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) {
      const error = new Error(payload?.error || 'The station could not complete the request.');
      error.status = response.status;
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

export function confirmOperation(title, message, action) {
  const dialog = document.querySelector('[data-operation-dialog]');
  // A delayed second result must not overwrite an open Stop confirmation
  // or resolve both actions with a single click. close is queued by the UA.
  if (dialog.open || dialog.dataset.confirming) return Promise.resolve(false);
  dialog.dataset.confirming = 'true';
  dialog.querySelector('[data-operation-title]').textContent = title;
  dialog.querySelector('[data-operation-message]').textContent = message;
  dialog.querySelector('[data-operation-confirm]').textContent = action;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      delete dialog.dataset.confirming;
      resolve(dialog.returnValue === 'confirm');
    }, { once: true });
  });
}
