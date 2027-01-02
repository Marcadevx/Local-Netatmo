import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import { EventMonitor } from '../src/event-monitor.js';

const auth = { headers: { Authorization: 'Bearer test-only' } };
const snapshot = { source: 'homekit', readAt: new Date().toISOString(),
  accessories: [{ id: 1, name: 'Station', readings: [] }, { id: 2, name: 'Étage', readings: [] }] };
function setup() {
  const events = new EventMonitor({ resyncSeconds: 900 });
  const app = createApp({ events }, { token: 'test-only' });
  return { events, app };
}
const decode = chunk => new TextDecoder().decode(chunk.value);
const frame = value => 'event: snapshot\ndata: ' + JSON.stringify(value) + '\n\n';

test('SSE requires the same token, respects disabled and offline states, and HEAD never subscribes', async () => {
  const { events, app } = setup();
  assert.equal((await app.request('/api/events?token=test-only')).status, 401);
  assert.equal((await app.request('/api/events', auth)).status, 503);
  assert.equal((await createApp({}, {}).request('/api/events')).status, 404);
  events.current = snapshot;
  assert.equal((await app.request('/api/events', { ...auth, method: 'HEAD' })).status, 200);
  assert.equal(events.listeners.size, 0);
});

test('independent clients receive full snapshots, keepalives and closure on station loss', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { events, app } = setup();
  events.current = snapshot;
  const a = await app.request('/api/events', auth);
  const b = await app.request('/api/events', auth);
  assert.match(a.headers.get('content-type'), /^text\/event-stream/);
  assert.match(a.headers.get('cache-control'), /no-store/);
  const reader = a.body.getReader();
  assert.equal(decode(await reader.read()), frame(snapshot));
  assert.equal(events.listeners.size, 2);
  await b.body.cancel();
  assert.equal(events.listeners.size, 1);
  t.mock.timers.tick(15000);
  assert.equal(decode(await reader.read()), ': keepalive\n\n');
  const next = { ...snapshot, readAt: '2027-01-01T00:00:00.000Z' };
  for (const notify of events.listeners) notify(next);
  assert.equal(decode(await reader.read()), frame(next));
  events.stop();
  assert.equal((await reader.read()).done, true);
  assert.equal(events.listeners.size, 0);
});

test('slow readers are detached at a bounded queue size', async () => {
  const { events, app } = setup();
  events.current = snapshot;
  const response = await app.request('/api/events', auth);
  for (let i = 0; i < 20; i++) for (const notify of events.listeners) notify(snapshot);
  assert.equal(events.listeners.size, 0);
  await assert.rejects(response.body.getReader().read(), /too slow/);
});

test('real HTTP reader disconnect removes its listener', { timeout: 5000 }, async t => {
  const { events, app } = setup();
  events.current = snapshot;
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => { events.stop(); server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/events', auth);
  const reader = response.body.getReader();
  assert.equal(decode(await reader.read()), frame(snapshot));
  await reader.cancel();
  for (let i = 0; i < 100 && events.listeners.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(events.listeners.size, 0);
});
