import clientModule from 'hap-controller/lib/transport/ip/http-client.js';
import { loadPairing } from './storage.js';
import { normalizeAccessories } from './readings.js';
import { sensors, watchSession } from './watch.js';

// Events contain partial changes. Always send the complete normalized state to
// the parent, including read-only characteristics and other accessories.
export async function followStation(client, { signal, resyncSeconds, send }) {
  let accessories, subscribed, verifiedAt, timer, duringRead, live = false;
  const byId = new Map();
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  function publish() {
    send({
      subscribed,
      snapshot: { source: 'homekit', readAt: new Date().toISOString(), accessories,
        events: { verifiedAt, resyncSeconds } },
    });
  }
  function replace(database) {
    accessories = normalizeAccessories(database);
    verifiedAt = new Date().toISOString();
    byId.clear();
    for (const module of accessories) {
      for (const item of module.readings) byId.set(item.characteristic, item);
    }
  }
  function apply(update) {
    const item = byId.get(update.characteristic);
    if (item) Object.assign(item, update);
  }
  const eligible = entries => [...entries].filter(([, item]) => item.state === 'pending')
    .map(([id]) => id).sort().join(',');
  let topology;
  async function resync() {
    try {
      duringRead = new Map();
      const database = await client.getAccessories();
      if (combined.aborted) return;
      if (eligible(sensors(database)) !== topology) return controller.abort();
      replace(database);
      // A notification received during a slow read must win over that read.
      for (const update of duringRead.values()) apply(update);
      duringRead = undefined;
      live = true;
      publish();
      timer = setTimeout(resync, resyncSeconds * 1000);
    } catch {
      controller.abort();
    }
  }
  try {
    return await watchSession(client, {
      signal: combined, log() {},
      ready(count, database) {
        subscribed = count;
        topology = eligible(sensors(database));
        replace(database);
        // Close the gap between discovery and subscription before going live.
        void resync();
      },
      changed(updates) {
        for (const update of updates) {
          apply(update);
          duringRead?.set(update.characteristic, update);
        }
        if (live) publish();
      },
    });
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

async function run(config) {
  const saved = await loadPairing(config.pairingFile);
  if (!saved || (config.deviceId && saved.device.id !== config.deviceId)) return;
  const { id, address, port } = saved.device;
  const client = new clientModule.default(id, config.stationHost || address, config.stationPort || port, saved.pairingData);
  const controller = new AbortController();
  process.once('disconnect', () => process.exit(0));
  process.once('SIGTERM', () => controller.abort());
  const result = await followStation(client, {
    signal: controller.signal, resyncSeconds: config.resyncSeconds, send: message => process.send(message),
  });
  if (result === 'unsupported') await new Promise(resolve => process.send({ unsupported: true }, resolve));
}

if (process.send) process.once('message', config => {
  run(config).then(() => process.exit(0)).catch(() => process.exit(1));
});
