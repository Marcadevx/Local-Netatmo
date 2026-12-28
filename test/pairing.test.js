import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPairingStorageWritable, loadPairing } from '../src/storage.js';
import { runTask } from '../src/homekit-worker.js';

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'local-netatmo-pair-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('preflight creates a private directory and leaves no placeholder or probe', async (t) => {
  const dir = join(await sandbox(t), 'data');
  await assertPairingStorageWritable(join(dir, 'pairing.json'));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(dir), []);
});

test('preflight preserves existing credentials without parsing or logging them', async (t) => {
  const file = join(await sandbox(t), 'pairing.json');
  await writeFile(file, 'private-key', { mode: 0o600 });
  await assert.rejects(assertPairingStorageWritable(file), /Pairing file already exists/);
  assert.equal(await readFile(file, 'utf8'), 'private-key');
});

test('pair CLI stops before the PIN prompt when storage is read-only', async (t) => {
  const dir = await sandbox(t);
  // Deny filesystem writes even when the test runner has elevated privileges.
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', cli, 'pair'], {
    env: { PAIRING_FILE: join(dir, 'pairing.json'), NETATMO_HOST: '192.0.2.1',
      NETATMO_DEVICE_ID: 'test', NETATMO_PORT: '1234' },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Cannot write PAIRING_FILE.*No HomeKit pairing was attempted/);
  assert.doesNotMatch(result.stderr, /interactive terminal|HomeKit setup code/);
  assert.deepEqual(await readdir(dir), []);
});

test('failed rename removes only the probe and hides filesystem details', async (t) => {
  const dir = await sandbox(t);
  await writeFile(join(dir, 'other.tmp'), 'keep');
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('sensitive path'); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(assertPairingStorageWritable(join(dir, 'pairing.json')), /Cannot write PAIRING_FILE/);
    assert.equal(rename.mock.callCount(), 1);
    assert.deepEqual(await readdir(dir), ['other.tmp']);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test('worker persists credentials before reporting success', async (t) => {
  const file = join(await sandbox(t), 'pairing.json');
  await assertPairingStorageWritable(file);
  const device = { id: 'test', pairMethod: 1 };
  const pairingData = { secret: 'private-key' };
  const result = await runTask({
    async pairSetup(pin, method) { assert.equal(method, 1); },
    getLongTermData: () => pairingData,
  }, { operation: 'pair', device, pairingFile: file });
  assert.deepEqual(result, { ok: true, value: { paired: true } });
  assert.deepEqual(await loadPairing(file), { version: 1, device, pairingData });
  await assert.rejects(assertPairingStorageWritable(file), /already exists/);
  assert.deepEqual(await loadPairing(file), { version: 1, device, pairingData });
});

test('worker distinguishes setup errors from late save failures without exposing keys', async (t) => {
  const dir = join(await sandbox(t), 'data');
  const task = { operation: 'pair', device: { id: 'test' }, pin: '123-45-678', pairingFile: join(dir, 'pairing.json') };
  await assertPairingStorageWritable(task.pairingFile);
  const failed = await runTask({ pairSetup: async () => { throw new Error(task.pin); } }, task);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /HomeKit pairing failed/);
  assert.doesNotMatch(failed.error, /123-45-678/);

  // Storage becomes unavailable between the successful preflight and save.
  const unsaved = await runTask({
    async pairSetup() {
      await rm(dir, { recursive: true });
      await writeFile(dir, 'blocked');
    },
    getLongTermData: () => ({ secret: 'private-key' }),
  }, task);
  assert.equal(unsaved.ok, false);
  assert.match(unsaved.error, /pairing succeeded but credentials could not be saved/);
  assert.doesNotMatch(JSON.stringify(unsaved), /123-45-678|private-key|local-netatmo-pair-/);
});
