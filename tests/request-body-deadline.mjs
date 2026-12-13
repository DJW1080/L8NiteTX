import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createStationServer } from '../admin/http-server.mjs';

for (const method of ['GET', 'POST']) {
  test(`request body deadline with a streaming response to ${method}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let incoming;
    const server = createStationServer((req, res) => {
      incoming = req;
      res.write('first audio bytes');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });

    const client = request({ host: '127.0.0.1', port: server.address().port, method });
    t.after(() => client.destroy());
    const received = once(client, 'response');
    if (method === 'GET') client.end();
    else client.write('partial body');
    const [response] = await received;
    response.resume();

    assert.equal(incoming.complete, method === 'GET');
    t.mock.timers.tick(300_000);
    assert.equal(incoming.destroyed, method === 'POST');
  });
}
