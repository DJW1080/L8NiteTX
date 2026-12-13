// A rollback can restore a studio older than the update marker. Run its own
// listener and sign-in probes without starting the scheduler or accepting edits.
import { statSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const socket = '/run/l8nite-admin/proxy/http.sock';
const { createAdminHandler, createAdminServer } = await import(pathToFileURL(resolve('server.mjs')));
const studio = (process.env.L8NITE_BASE_PATH ?? '') + '/transmit';
let handler = createAdminHandler({ proxySocketPath: socket, monitorHistory: false, runStudio: false });
let held = true;
const server = createAdminServer((request, response) => {
  const path = request.url.split('?')[0];
  if (held && (!['GET', 'HEAD'].includes(request.method) ||
      (path.startsWith(studio) && ![studio, studio + '/', studio + '/status'].includes(path)))) {
    request.resume();
    response.writeHead(503, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
    response.end('Restoring the studio. Please retry shortly.');
    return true;
  }
  return handler(request, response);
});
server.listen(socket, async () => { await chmod(socket, 0o660); });

const timer = setInterval(() => {
  try {
    statSync('/etc/l8nite-tx/update-pending');
  } catch (error) {
    if (error.code !== 'ENOENT') return;
    handler = createAdminHandler({ proxySocketPath: socket, monitorHistory: true });
    held = false;
    clearInterval(timer);
  }
}, 1000);
timer.unref();
