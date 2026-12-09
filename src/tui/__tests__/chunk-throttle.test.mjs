import { test } from "node:test";
import assert from "node:assert/strict";
import { createChunkThrottle } from "../lib/chunk-throttle.mjs";

test("first chunk renders immediately, later chunks in same window merge", () => {
  let tick = 0;
  const batches = [];
  const throttle = createChunkThrottle({
    hz: 5,
    now: () => tick,
    onDisplay: (batch) => batches.push(batch),
  });
  throttle.push({ seq: 1 });
  assert.equal(batches.length, 1);
  for (let i = 2; i <= 10; i += 1) {
    tick += 10;
    throttle.push({ seq: i });
  }
  assert.equal(batches.length, 1);
  assert.equal(throttle.pendingCount(), 9);
  tick += 200;
  throttle.flush();
  assert.equal(batches.length, 2);
  assert.equal(batches[1].length, 9);
});

test("merged streams (stdout+stderr) share one display budget", () => {
  let tick = 0;
  let displayCount = 0;
  const throttle = createChunkThrottle({ hz: 5, now: () => tick, onDisplay: () => (displayCount += 1) });
  const events = [];
  for (let i = 0; i < 50; i += 1) {
    events.push({ stream: i % 2 === 0 ? "stdout" : "stderr", chunk: `c${i}` });
  }
  for (const event of events) {
    tick += 10;
    throttle.push(event);
  }
  flushAll(throttle, tick);
  assert.ok(displayCount <= 6, `merged display count ${displayCount} exceeds 5 Hz budget over 500ms`);
  assert.equal(throttle.pushed, 50);
  assert.equal(throttle.rendered, 50);
});

test("transcript-side events are never dropped by throttling", () => {
  let tick = 0;
  const seen = [];
  const throttle = createChunkThrottle({ hz: 5, now: () => tick, onDisplay: (batch) => seen.push(...batch) });
  for (let i = 0; i < 12; i += 1) {
    tick += 55;
    throttle.push({ i });
  }
  flushAll(throttle, tick);
  assert.equal(seen.length, 12);
});

function flushAll(throttle, tick) {
  while (throttle.pendingCount() > 0) {
    tick += throttle.intervalMs;
    throttle.flush(tick);
  }
}