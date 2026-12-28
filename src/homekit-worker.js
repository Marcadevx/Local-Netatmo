import clientModule from 'hap-controller/lib/transport/ip/http-client.js';
import { savePairing } from './storage.js';
const HttpClient = clientModule.default;

export async function runTask(client, { operation, device, pin, pairingFile }) {
  // Library errors can contain protocol buffers; only send fixed diagnostics.
  let failure = operation === 'pair'
    ? 'HomeKit pairing failed. Check code and pairing availability; avoid repeated attempts.'
    : 'HomeKit read failed. Check station connectivity and saved pairing.';
  try {
    if (operation === 'pair') {
      await client.pairSetup(pin, device.pairMethod ?? 0);
      failure = 'HomeKit pairing succeeded but credentials could not be saved. Check PAIRING_FILE and station status before retrying.';
      const keys = client.getLongTermData();
      if (!keys) throw new Error('Pairing returned no credentials');
      // Persist before the verification read: a failed read must not lose keys.
      await savePairing(pairingFile, device, keys);
      return { ok: true, value: { paired: true } };
    }
    if (operation === 'read') return { ok: true, value: await client.getAccessories() };
    throw new Error('Unknown HomeKit operation');
  } catch {
    return { ok: false, error: failure };
  }
}

if (process.send) process.once('message', async (task) => {
  const { device, pairingData } = task;
  const client = new HttpClient(device.id, device.address, device.port, pairingData);
  try {
    process.send(await runTask(client, task));
  } finally {
    await client.closePersistentConnection();
  }
});
