import { loadPairing } from './storage.js';
import { normalizeAccessories } from './readings.js';
import { runHomeKitTask } from './homekit.js';
export class AdapterError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}
export class NetatmoAdapter {
  constructor(config, { readTask = runHomeKitTask, readPairing = loadPairing, now = Date.now, events } = {}) {
    this.config = config;
    this.events = events;
    this.readTask = readTask;
    this.readPairing = readPairing;
    this.now = now;
    this.cache = null;
    this.inflight = null;
  }
  async paired() { return Boolean(await this.readPairing(this.config.pairingFile)); }
  async read() {
    if (this.events?.current) return this.events.current;
    if (this.cache && this.cache.generation === this.events?.generation && this.now() - this.cache.time < this.config.cacheTtlMs) return this.cache.value;
    if (this.inflight) return this.inflight;
    this.inflight = this.fetchReadings().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  async fetchReadings() {
    const generation = this.events?.generation;
    const saved = await this.readPairing(this.config.pairingFile);
    if (!saved) throw new AdapterError('not_paired', 'Run npm run discover, then npm run pair on the station LAN', 503);
    if (this.config.deviceId && this.config.deviceId !== saved.device.id) {
      throw new AdapterError('device_mismatch', 'Configured device differs from saved pairing', 503);
    }
    const device = {
      ...saved.device,
      address: this.config.stationHost || saved.device.address,
      port: this.config.stationPort || saved.device.port,
    };
    try {
      const database = await this.readTask({ operation: 'read', device, pairingData: saved.pairingData });
      const value = {
        readAt: new Date(this.now()).toISOString(),
        source: 'homekit',
        accessories: normalizeAccessories(database),
      };
      if (this.events?.current) return this.events.current;
      if (generation !== this.events?.generation) throw new Error('Subscription changed');
      this.cache = { value, time: this.now(), generation };
      return value;
    } catch {
      throw new AdapterError('station_unavailable', 'Could not read the station over HomeKit; check connectivity and pairing', 502);
    }
  }
}
