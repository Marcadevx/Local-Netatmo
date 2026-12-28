import { setTimeout as sleep } from 'node:timers/promises';
import { configFromEnv } from './config.js';
import { loadPairing } from './storage.js';
import { watchSession } from './watch.js';

const controller = new AbortController();
const { signal } = controller;
const log = message => console.log(new Date().toISOString(), message);
function fail(message) {
  // A stalled HAP handshake can leave a socket open outside client.close().
  console.error(message);
  process.exit(1);
}

async function main() {
  const config = configFromEnv();
  const saved = await loadPairing(config.pairingFile);
  if (!saved) fail('No saved pairing. Check PAIRING_FILE before running watch.');
  if (config.deviceId && config.deviceId !== saved.device.id) fail('Configured device differs from saved pairing.');
  const { id, address, port } = saved.device;
  // Never enable protocol debug output in this credential-bearing process.
  delete process.env.DEBUG;
  const { default: clientModule } = await import('hap-controller/lib/transport/ip/http-client.js');
  const HttpClient = clientModule.default;
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());

  let retry = 0;
  while (!signal.aborted) {
    const client = new HttpClient(id, config.stationHost || address, config.stationPort || port, saved.pairingData);
    const timer = setTimeout(() => fail('HomeKit watch setup timed out. Check station connectivity.'), 30000);
    try {
      const result = await watchSession(client, {
        signal, log,
        ready(count) {
          clearTimeout(timer);
          retry = 0;
          log(`Watching ${count} characteristic(s). Press Ctrl+C to stop.`);
        },
      });
      if (result === 'stopped') break;
      if (result === 'unsupported') {
        log('No supported event subscriptions. Stopping.');
        return;
      }
      log('HomeKit event connection lost.');
    } catch {
      if (!retry) fail('HomeKit watch failed. Check station connectivity and saved pairing.');
      log('Could not reconnect.');
    } finally {
      clearTimeout(timer);
    }
    retry = Math.min(60, retry ? retry * 2 : 5);
    log(`Reconnecting in ${retry}s.`);
    try { await sleep(retry * 1000, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
  log('Watch stopped.');
  process.exit(0);
}

main().catch(() => fail('Cannot start watch. Check configuration and saved pairing.'));
