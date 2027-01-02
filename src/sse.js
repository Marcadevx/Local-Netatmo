const encoder = new TextEncoder();
const keepalive = encoder.encode(': keepalive\n\n');

// Send full snapshots, including on reconnect. Bound each client's queue so
// a slow reader cannot block the watcher or accumulate unbounded history.
export function streamReadings(c, monitor) {
  if (!monitor) return c.json({ error: 'events_disabled' }, 404);
  if (!monitor.current) return c.json({ error: 'events_unavailable' }, 503);
  if (c.req.method === 'HEAD') return c.body(null, 200);
  const signal = c.req.raw.signal;
  let cleanup;
  const body = new ReadableStream({
    start(controller) {
      let closed = false;
      const write = bytes => {
        if (closed) return;
        if (controller.desiredSize <= 0) {
          cleanup();
          controller.error(new Error('Event reader too slow'));
          return;
        }
        controller.enqueue(bytes);
      };
      const close = () => {
        if (closed) return;
        cleanup();
        controller.close();
      };
      const notify = snapshot => {
        if (!snapshot) return close();
        write(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`));
      };
      const unsubscribe = monitor.subscribe(notify);
      const timer = setInterval(() => write(keepalive), 15000);
      cleanup = () => {
        closed = true;
        clearInterval(timer);
        unsubscribe();
        signal.removeEventListener('abort', close);
      };
      if (signal.aborted) return close();
      signal.addEventListener('abort', close, { once: true });
      notify(monitor.current);
    },
    cancel() { cleanup(); },
  }, { highWaterMark: 16 });
  return c.body(body, 200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
}
