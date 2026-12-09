export function createChunkThrottle(opts = {}) {
  const hz = opts.hz ?? 5;
  const intervalMs = Math.max(1, Math.floor(1000 / hz));
  const nowFn = opts.now ?? (() => Date.now());
  const onDisplay = opts.onDisplay ?? (() => {});
  let pending = [];
  let lastFlushAt = null;
  return {
    intervalMs,
    pushed: 0,
    rendered: 0,
    push(event) {
      this.pushed += 1;
      pending.push(event);
      const now = nowFn();
      if (lastFlushAt === null || now - lastFlushAt >= intervalMs) {
        this.flush(now);
      }
    },
    flush(now = nowFn()) {
      if (pending.length === 0) return 0;
      const batch = pending;
      pending = [];
      lastFlushAt = now;
      this.rendered += batch.length;
      onDisplay(batch);
      return batch.length;
    },
    pendingCount() {
      return pending.length;
    },
    stats() {
      return { pushed: this.pushed, rendered: this.rendered, pending: pending.length };
    },
  };
}

export function chunkWithinWindow(throttle, nowValue, events) {
  for (const event of events) {
    const intervalMs = throttle.intervalMs;
    throttle.push(event);
  }
  return throttle;
}