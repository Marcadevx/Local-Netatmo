import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function loadPairing(file) {
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.version !== 1 || !saved.device?.id || !saved.pairingData) throw new Error('Invalid pairing file');
    return saved;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Exercise the same private write and rename as a real save, without ever
// putting placeholder data at the credential path.
async function writePrivateFile(file, contents, { probe = false } = {}) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const base = `${file}.${randomUUID()}`;
  const temporary = `${base}.tmp`;
  const destination = probe ? `${base}.chk` : file;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(contents); }
    finally { await handle.close(); }
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  if (probe) await unlink(destination);
}

export async function assertPairingStorageWritable(file) {
  // Refuse any existing entry, including a broken symlink or malformed file.
  const failure = new Error('Cannot write PAIRING_FILE. Check directory permissions and volume ownership. No HomeKit pairing was attempted.');
  const existing = await lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw failure;
  });
  if (existing) throw new Error('Pairing file already exists. Back it up; do not overwrite working credentials.');
  try {
    await writePrivateFile(file, 'probe', { probe: true });
  } catch {
    throw failure;
  }
}

export async function savePairing(file, device, pairingData) {
  await writePrivateFile(file, JSON.stringify({ version: 1, device, pairingData }, null, 2));
}
