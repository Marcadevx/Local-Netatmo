import { fork } from 'node:child_process';

function spawnWorker() {
  return fork(new URL('./event-worker.js', import.meta.url), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { PATH: process.env.PATH, NODE_ENV: 'production' }, execArgv: [],
  });
}

// One shared subscription per API instance. Bound stalled HAP sockets even if
// the library never resolves a read or emits a disconnect.
export class EventMonitor {
  constructor(config, spawn = spawnWorker) {
    const { pairingFile, stationHost, stationPort, deviceId, resyncSeconds } = config;
    this.options = { pairingFile, stationHost, stationPort, deviceId, resyncSeconds };
    this.spawn = spawn;
    this.retry = 5000;
    this.listeners = new Set();
    this.generation = 0;
    this.state = 'stopped';
  }
  status() {
    return { state: this.state, subscribed: this.subscribed ?? 0,
      verifiedAt: this.current?.events.verifiedAt ?? null };
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  start() {
    if (this.child || this.timer) return;
    this.state = 'connecting';
    try {
      const child = this.child = this.spawn();
      const failed = () => { if (this.child === child) this.reset('disconnected'); };
      this.deadline = setTimeout(failed, 30000);
      child.once('error', failed);
      child.once('exit', failed);
      child.on('message', ({ snapshot, subscribed, unsupported }) => {
        if (this.child !== child) return;
        if (unsupported) return this.reset('unsupported');
        // Only a successful full read extends the watchdog, never an event.
        if (snapshot.events.verifiedAt !== this.current?.events.verifiedAt) {
          clearTimeout(this.deadline);
          this.deadline = setTimeout(failed, this.options.resyncSeconds * 1000 + 15000);
        }
        this.current = snapshot;
        this.subscribed = subscribed;
        this.state = 'connected';
        this.retry = 5000;
        for (const listener of this.listeners) listener(snapshot);
      });
      child.send(this.options, error => { if (error) failed(); });
    } catch {
      this.reset('disconnected');
    }
  }
  reset(state) {
    const child = this.child;
    this.child = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    this.timer = undefined;
    child?.kill('SIGKILL');
    this.state = state;
    if (this.current) this.generation++;
    this.current = undefined;
    this.subscribed = 0;
    for (const listener of this.listeners) listener(null);
    if (state === 'stopped') return;
    const wait = state === 'unsupported' ? this.options.resyncSeconds * 1000 : this.retry;
    this.retry = Math.min(60000, this.retry * 2);
    this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, wait);
  }
  stop() { this.reset('stopped'); }
}
