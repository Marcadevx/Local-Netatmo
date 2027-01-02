import { normalizeAccessories } from './readings.js';

const idOf = ({ aid, iid }) => `${aid}.${iid}`;
const valueOf = ({ value, status }) => !status && Number.isFinite(value) ? value : 'unavailable';

export function sensors(database) {
  const events = new Set();
  for (const { aid, services } of database.accessories) {
    for (const { characteristics } of services) {
      for (const { iid, perms } of characteristics) {
        if (perms?.includes('ev')) events.add(idOf({ aid, iid }));
      }
    }
  }
  const readings = new Map();
  for (const { readings: items } of normalizeAccessories(database)) {
    for (const item of items) {
      const id = item.characteristic;
      if (!/^\d+\.\d+$/.test(id)) continue;
      readings.set(id, {
        label: `[${id}] ${item.metric}`, unit: item.unit ? ' ' + item.unit : '',
        value: valueOf(item), state: events.has(id) ? 'pending' : 'read only',
      });
    }
  }
  return readings;
}

async function subscribe(client, readings) {
  const ids = [...readings.keys()].filter(id => readings.get(id).state === 'pending');
  if (!ids.length) return;
  // hap-controller returns {} for HTTP 204. Its local subscription list also
  // includes rejected IDs after HTTP 207, so check each returned status.
  const reply = await client.subscribeCharacteristics(ids);
  const allAccepted = reply && Object.keys(reply).length === 0;
  const statuses = new Map();
  if (Array.isArray(reply?.characteristics)) {
    for (const row of reply.characteristics) {
      if (row) statuses.set(idOf(row), row.status);
    }
  }
  for (const id of ids) {
    const status = allAccepted ? 0 : statuses.get(id);
    readings.get(id).state = status === 0 ? 'subscribed'
      : Number.isInteger(status) ? `rejected (${status})` : 'unconfirmed';
  }
}

// One independent session. A reconnect starts with a fresh accessory database.
export async function watchSession(client, { signal, log, ready, changed }) {
  const { promise: ended, resolve: finish } = Promise.withResolvers();
  const stop = () => finish('stopped');
  const disconnect = () => finish('disconnected');
  let readings;
  let pending = [];
  function onEvent(message) {
    if (pending) {
      // A notification can arrive with the subscription acknowledgement.
      pending.push(message);
      return;
    }
    if (!Array.isArray(message?.characteristics)) return;
    const updates = [];
    for (const change of message.characteristics) {
      if (!change) continue;
      const item = readings.get(idOf(change));
      if (item?.state !== 'subscribed') continue;
      const next = valueOf(change);
      log(`event ${item.label} ${item.value} -> ${next}${next === 'unavailable' ? '' : item.unit}`);
      item.value = next;
      updates.push({
        characteristic: idOf(change),
        status: Number.isInteger(change.status) ? change.status : 0,
        value: Number.isFinite(next) ? next : null,
      });
    }
    if (updates.length) changed?.(updates);
  }
  signal.addEventListener('abort', stop, { once: true });
  client.once('event-disconnect', disconnect);
  try {
    if (signal.aborted) return 'stopped';
    const database = await Promise.race([client.getAccessories(), ended]);
    if (typeof database === 'string') return database;
    readings = sensors(database);
    client.on('event', onEvent);
    const interrupted = await Promise.race([subscribe(client, readings), ended]);
    if (interrupted) return interrupted;
    let active = 0;
    for (const item of readings.values()) {
      log(`${item.label} ${item.state}, initial ${item.value}${item.value === 'unavailable' ? '' : item.unit}`);
      if (item.state === 'subscribed') active++;
    }
    if (!active) return 'unsupported';
    ready(active, database);
    const initial = pending;
    pending = null;
    for (const message of initial) onEvent(message);
    return await ended;
  } finally {
    signal.removeEventListener('abort', stop);
    client.off('event', onEvent);
    client.off('event-disconnect', disconnect);
    await client.close();
  }
}
