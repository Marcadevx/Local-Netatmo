import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchSession } from '../src/watch.js';

const temp = { aid: 1, iid: 11 };
const humidity = { aid: 2, iid: 11 };
function database() {
  return { accessories: [
    { aid: 1, services: [{ iid: 10, type: '8A', characteristics: [
      { iid: 11, type: '00000011-0000-1000-8000-0026BB765291', value: 24, perms: ['pr', 'ev'] },
      { iid: 12, type: '68', value: 70, perms: ['pr'] },
      { iid: 13, type: '23', value: 'private-room', perms: ['pr', 'ev'] },
      { iid: 14, type: '93', value: 800, perms: ['ev'] },
    ] }] },
    { aid: 2, services: [{ iid: 10, type: '82', characteristics: [
      { iid: 11, type: '10', value: 42, perms: ['pr', 'ev'] },
    ] }] },
  ] };
}
function fixture(t) {
  const client = new EventEmitter();
  client.getAccessories = t.mock.fn(async () => database());
  client.subscribeCharacteristics = t.mock.fn(async () => ({}));
  client.close = t.mock.fn(async () => {});
  const lines = [];
  const controller = new AbortController();
  const { promise: ready, resolve } = Promise.withResolvers();
  const start = () => watchSession(client, { signal: controller.signal, log: line => lines.push(line), ready: resolve });
  return { client, lines, controller, start, ready };
}

test('watch filters permissions, preserves per-module values and releases listeners on stop', async t => {
  const { client, lines, controller, start, ready } = fixture(t);
  const done = start();
  assert.equal(await ready, 2);
  assert.deepEqual(client.subscribeCharacteristics.mock.calls[0].arguments[0], ['1.11', '2.11']);
  assert.match(lines.join('\n'), /battery read only/);
  client.emit('event', { characteristics: [{ ...temp, value: 0 }, { ...humidity, value: 44 }] });
  client.emit('event', { characteristics: [{ ...temp, value: 25 }, { ...humidity, status: -70402, value: 0 }] });
  assert.deepEqual(lines.slice(-4), [
    'event [1.11] temperature 24 -> 0 °C', 'event [2.11] humidity 42 -> 44 %',
    'event [1.11] temperature 0 -> 25 °C', 'event [2.11] humidity 44 -> unavailable',
  ]);
  assert.equal(client.getAccessories.mock.callCount(), 1);
  assert.doesNotMatch(lines.join('\n'), /private-room|carbonDioxide/);
  controller.abort();
  assert.equal(await done, 'stopped');
  assert.equal(client.close.mock.callCount(), 1);
  assert.deepEqual(client.eventNames(), []);
});

test('watch checks partial subscription results before releasing early notifications', async t => {
  const { client, lines, start, ready } = fixture(t);
  client.subscribeCharacteristics = async () => {
    client.emit('event', { characteristics: [{ ...temp, value: 26 }, { ...humidity, value: 99 }] });
    return { characteristics: [{ ...temp, status: 0 }, { ...humidity, status: -70406 }] };
  };
  const done = start();
  assert.equal(await ready, 1);
  assert.match(lines.join('\n'), /humidity rejected \(-70406\)/);
  assert.deepEqual(lines.filter(line => line.startsWith('event')), ['event [1.11] temperature 24 -> 26 °C']);
  client.emit('event-disconnect');
  assert.equal(await done, 'disconnected');
  assert.equal(client.close.mock.callCount(), 1);
});

test('watch does not assume missing multi-status entries succeeded', async t => {
  const { client, lines, start } = fixture(t);
  client.subscribeCharacteristics = async () => ({ characteristics: [{ ...humidity, status: -70406 }] });
  assert.equal(await start(), 'unsupported');
  assert.match(lines.join('\n'), /temperature unconfirmed/);
  assert.equal(client.close.mock.callCount(), 1);
});

test('watch exits cleanly without subscribing when no readings advertise events', async t => {
  const { client, start } = fixture(t);
  client.getAccessories = async () => ({ accessories: [] });
  assert.equal(await start(), 'unsupported');
  assert.equal(client.subscribeCharacteristics.mock.callCount(), 0);
  assert.equal(client.close.mock.callCount(), 1);
});

test('watch closes the client on a stalled read interrupted by shutdown', async t => {
  const { client, controller, start } = fixture(t);
  client.getAccessories = () => new Promise(() => {});
  const done = start();
  controller.abort();
  assert.equal(await done, 'stopped');
  assert.equal(client.close.mock.callCount(), 1);
});

test('watch CLI refuses missing, invalid and mismatched pairings without exposing secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'netatmo-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'pairing.json');
  const cli = fileURLToPath(new URL('../src/watch-cli.js', import.meta.url));
  for (const [contents, expected] of [
    [null, /No saved pairing/],
    ['private-key', /Check configuration/],
    [JSON.stringify({ version: 1, device: { id: 'sensitive-id' }, pairingData: { secret: 'private-key' } }), /differs/],
  ]) {
    if (contents) await writeFile(file, contents);
    const result = spawnSync(process.execPath, [cli], {
      env: { PAIRING_FILE: file, NETATMO_DEVICE_ID: 'other', NETATMO_PORT: '1234' },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr + result.stdout, /sensitive-id|private-key|netatmo-watch-/);
  }
});
