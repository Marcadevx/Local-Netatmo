import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { followStation } from '../src/event-worker.js';
import { EventMonitor } from '../src/event-monitor.js';
import { configFromEnv } from '../src/config.js';
import { NetatmoAdapter } from '../src/adapter.js';
import { createApp } from '../src/app.js';

const config = configFromEnv({ UPDATE_MODE: 'events', RESYNC_INTERVAL_SECONDS: '30' });
const db = (temp, battery = 70) => ({ accessories: [
  { aid: 1, services: [{ iid: 10, type: '8A', characteristics: [
    { type: '11', iid: 11, value: temp, perms: ['pr', 'ev'] },
    { type: '10', iid: 12, value: 45, perms: ['pr', 'ev'] },
  ] }] },
  { aid: 2, services: [{ iid: 10, type: '96', characteristics: [
    { type: '68', iid: 11, value: battery, perms: ['pr'] },
  ] }] },
] });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('events require opt-in and bounded resync intervals', () => {
  assert.equal(configFromEnv({}).updateMode, 'poll');
  assert.equal(configFromEnv({}).resyncSeconds, 900);
  assert.throws(() => configFromEnv({ UPDATE_MODE: 'invalid' }));
  for (const value of ['0', '29', '3601', '1.5']) {
    assert.throws(() => configFromEnv({ RESYNC_INTERVAL_SECONDS: value }));
  }
});

test('full snapshots preserve other sensors, rejected IDs, faults and changes during reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const station = new EventEmitter();
  const change = (...characteristics) => station.emit('event', { characteristics });
  const first = { aid: 1, iid: 11 };
  const second = { aid: 1, iid: 12 };
  station.close = t.mock.fn();
  station.subscribeCharacteristics = async () => ({ characteristics: [
    { ...first, status: 0 }, { ...second, status: -70406 },
  ] });
  const slow = Promise.withResolvers();
  let reads = 0;
  station.getAccessories = async () => ++reads === 1 ? db(23) : reads === 2 ? db(24) : slow.promise;
  const output = [];
  const session = followStation(station, {
    signal: new AbortController().signal, resyncSeconds: 30, send: msg => output.push(structuredClone(msg)),
  });
  await tick();
  assert.equal(output[0].subscribed, 1);
  const values = () => output.at(-1).snapshot.accessories.flatMap(a => a.readings.map(r => r.value));
  assert.deepEqual(values(), [24, 45, 70]);
  change({ ...first, value: 0 }, { ...second, value: 10 });
  assert.deepEqual(values(), [0, 45, 70]);
  change({ ...first, value: 25, status: -70402 });
  assert.deepEqual(values(), [null, 45, 70]);
  assert.equal(output.at(-1).snapshot.accessories[0].readings[0].status, -70402);
  t.mock.timers.tick(30000);
  change({ ...first, value: 26 });
  slow.resolve(db(22, 64));
  await tick();
  assert.deepEqual(values(), [26, 45, 64]);
  assert.equal(reads, 3);
  station.emit('event-disconnect');
  assert.equal(await session, 'disconnected');
  assert.equal(station.close.mock.callCount(), 1);
});

test('one worker serves all requests, expires silent sessions and ignores stale messages', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const events = new EventMonitor({ ...config, token: 'private-token' }, () => {
    const child = new EventEmitter();
    child.kill = t.mock.fn();
    child.send = options => assert.equal(options.token, undefined);
    children.push(child);
    return child;
  });
  const readTask = t.mock.fn(async () => db(12));
  const adapter = new NetatmoAdapter(config, { events, readTask,
    readPairing: async () => ({ device: { id: 'fixture' } }) });
  const app = createApp(adapter, config);
  events.start();
  events.start();
  assert.equal(children.length, 1);
  const snapshot = { source: 'homekit', readAt: new Date().toISOString(), accessories: [],
    events: { verifiedAt: new Date().toISOString(), resyncSeconds: 30 } };
  const publish = child => child.emit('message', { subscribed: 2, snapshot });
  await adapter.read();
  publish(children[0]);
  assert.deepEqual(await (await app.request('/api/readings')).json(), snapshot);
  assert.equal((await (await app.request('/api/status')).json()).events.subscribed, 2);
  await adapter.read();
  assert.equal(readTask.mock.callCount(), 1);
  t.mock.timers.tick(40000);
  publish(children[0]);
  t.mock.timers.tick(5000);
  assert.equal(events.status().state, 'disconnected');
  assert.equal(children[0].kill.mock.callCount(), 1);
  await adapter.read();
  assert.equal(readTask.mock.callCount(), 2);
  t.mock.timers.tick(5000);
  publish(children[0]);
  assert.equal(events.current, undefined);
  publish(children[1]);
  assert.equal(events.status().state, 'connected');
  children[1].emit('exit');
  events.stop();
  t.mock.timers.tick(120000);
  assert.equal(children.length, 2);
});
