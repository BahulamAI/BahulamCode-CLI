/**
 * C4 — entry-surface reachability, reattach cycles and the S1 result route.
 *
 * The three questions this file answers, each with a failing control:
 *
 *  1. Which entry surfaces can reach `resolveTransport`, and which must never load
 *     a broker library at all? Answered by walking the STATIC import closure of the
 *     module each entry actually executes — so the answer is derived, not declared.
 *  2. Does a detach/reattach cycle add a subscription? Answered by counting, not by
 *     reading the comment that says it cannot.
 *  3. Can the client use S1's fenced-result route when it exists and fail closed when
 *     it does not? Answered against a stub `fetch`, for all three server behaviours.
 *
 * Offline: no socket, no broker, no HTTP. `globalThis.fetch` is replaced.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  createManagedConsumer,
} from '../../src/a2a/lab/consumer.mjs';
import {
  activeSubscriptionCount,
  resetSubscriptionRegistry,
} from '../../src/a2a/lab/client.mjs';
import {
  CONSUMER_DISPATCH,
  STREAM_WORKBENCH,
  sha256Hex,
} from '../../src/a2a/lab/contract.mjs';
import {
  brokerDisposition,
  inspectBrokerSupport,
  NATS_SERVICE,
} from '../../src/factory/compose.mjs';
import { submitFencedResult } from '../../src/a2a/control-plane-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../../src');

// ---------------------------------------------------------------------------
// Static import closure (same algorithm as the probe, asserted here too)
// ---------------------------------------------------------------------------

function importClosure(entryModule) {
  const entryPath = path.join(SRC, entryModule);
  const settled = new Set();
  const stack = [entryPath];
  while (stack.length) {
    const file = stack.pop();
    if (settled.has(file)) continue;
    settled.add(file);
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (file === entryPath) throw new Error(`unreadable entry ${entryModule}: ${error.message}`);
      continue;
    }
    text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    for (const match of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      if (match[1] === 'nats') { settled.add('nats'); continue; }
      if (match[1].startsWith('.')) stack.push(path.resolve(path.dirname(file), match[1]));
    }
    for (const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (match[1] === 'nats') { settled.add('nats'); continue; }
      if (match[1].startsWith('.')) stack.push(path.resolve(path.dirname(file), match[1]));
    }
  }
  return [...settled].map((file) => (file === 'nats' ? 'nats' : path.relative(SRC, file).split(path.sep).join('/')));
}

function message(dispatchId = 'd1') {
  return {
    subject: 'wb.t1.w1.dispatch.v1',
    data: new TextEncoder().encode(JSON.stringify({
      tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
      dispatch_id: dispatchId, instruction: 'synthetic fixture input',
    })),
    messageId: dispatchId,
  };
}

function ports(overrides = {}) {
  const log = [];
  return {
    log,
    ports: {
      async claim() { log.push('claim'); return { authorized: true, fence: 1, process_instance_id: 'pi-1', attempt_id: 'a1' }; },
      async submitResult(request) {
        log.push('submitResult');
        return { recorded: true, fence: request.fence, dispatch_id: request.dispatch_id };
      },
      async settle(_m, disposition) { log.push(`settle:${disposition}`); },
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Entry matrix
// ---------------------------------------------------------------------------

test('the three bin aliases share one entry, which reaches the selector', () => {
  const manifest = JSON.parse(readFileSync(path.resolve(SRC, '../package.json'), 'utf8'));
  assert.equal(Object.keys(manifest.bin).length, 3);
  assert.deepEqual([...new Set(Object.values(manifest.bin))], ['src/terminal/main.mjs']);
  const closure = importClosure('terminal/main.mjs');
  assert.ok(closure.includes('a2a/transport-select.mjs'));
  assert.ok(closure.includes('nats'), 'the entry owns the only broker reachability');
});

test('TUI reaches the Control Plane HTTP client but NOT the selector', () => {
  const closure = importClosure('terminal/repl.mjs');
  assert.ok(closure.includes('a2a/control-plane-client.mjs'), 'prompt-review uses the CP client');
  assert.ok(!closure.includes('a2a/transport-select.mjs'), 'the REPL must not pull durable dispatch');
  assert.ok(!closure.includes('nats'), 'the TUI must load zero broker library');
});

test('resume and daemon reach no consumer at all', () => {
  for (const entry of ['terminal/repl-resume.mjs', 'daemon/daemonize.mjs']) {
    const closure = importClosure(entry);
    assert.ok(!closure.includes('a2a/transport-select.mjs'), `${entry} must not select a transport`);
    assert.ok(!closure.includes('a2a/control-plane-client.mjs'), `${entry} must not claim`);
    assert.ok(!closure.includes('nats'), `${entry} must load zero broker library`);
  }
});

test('NEGATIVE CONTROL: the classifier reports no consumer for a surface without one', () => {
  // The same predicate that finds the selector in main.mjs must find nothing here;
  // an "always true" classifier would fail this.
  const consumerEntries = ['terminal/repl-resume.mjs', 'daemon/daemonize.mjs', 'terminal/repl.mjs'];
  for (const entry of consumerEntries) {
    assert.equal(importClosure(entry).includes('a2a/transport-select.mjs'), false);
  }
  assert.equal(importClosure('terminal/main.mjs').includes('a2a/transport-select.mjs'), true);
});

// ---------------------------------------------------------------------------
// 2. Reattach cycle
// ---------------------------------------------------------------------------

test('three detach/reattach cycles never exceed one subscription per identity', () => {
  resetSubscriptionRegistry();
  const identity = { sessionId: 'cycle', processInstanceId: 'pi-cycle' };
  const make = () => createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', ports: ports().ports, ...identity,
  });

  for (let cycle = 0; cycle < 3; cycle += 1) {
    const consumer = make();
    consumer.start();
    assert.equal(activeSubscriptionCount(), 1, `cycle ${cycle}: one active subscription`);
    assert.equal(consumer.durableName, CONSUMER_DISPATCH);
    consumer.stop();
    assert.equal(activeSubscriptionCount(), 0, `cycle ${cycle}: released on stop`);
  }
});

test('NEGATIVE CONTROL: a concurrent second binding is detected', () => {
  resetSubscriptionRegistry();
  const identity = { sessionId: 'concurrent', processInstanceId: 'pi-c' };
  const make = () => createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', ports: ports().ports, ...identity,
  });
  const holder = make();
  holder.start();
  assert.equal(activeSubscriptionCount(), 1);
  assert.throws(() => make().start(), (error) => error.code === 'duplicate_subscription');
  assert.equal(activeSubscriptionCount(), 1, 'the refused binding must not increment');
  holder.stop();
  // Release re-opens the slot, so the guard is per-identity and not permanent.
  const reattach = make();
  reattach.start();
  assert.equal(activeSubscriptionCount(), 1);
  reattach.stop();
});

test('the consumer binds the frozen stream and durable name', () => {
  resetSubscriptionRegistry();
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'frozen',
    processInstanceId: 'pi-1', ports: ports().ports,
  });
  assert.equal(consumer.config.durable_name, CONSUMER_DISPATCH);
  assert.equal(consumer.durableName, CONSUMER_DISPATCH);
  assert.equal(STREAM_WORKBENCH, 'WORKBENCH');
  assert.equal(consumer.config.ack_policy, 'explicit');
  consumer.stop();
});

// ---------------------------------------------------------------------------
// 3. The S1 fenced-result route
// ---------------------------------------------------------------------------

function request() {
  return {
    message_id: 'd1', tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
    dispatch_id: 'd1', process_instance_id: 'pi-1', fence: 1, terminal: true,
    payload_digest: 'a'.repeat(64), artifact_ref: null,
  };
}

function withFetch(stub, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.fetch = real; });
}

/**
 * Run `fn` with a synthetic credential so the Control Plane client reaches its
 * `fetch` call. The token is a literal placeholder, never a real credential, and
 * `fetch` is always stubbed — no request leaves the process.
 */
async function withControlPlaneEnv(fn) {
  const saved = {
    BAHULAM_HOME: process.env.BAHULAM_HOME,
    BAHULAM_CONTROL_PLANE_URL: process.env.BAHULAM_CONTROL_PLANE_URL,
    B0_TOKEN: process.env.B0_TOKEN,
  };
  process.env.BAHULAM_HOME = '/tmp/c4-stub-home';
  process.env.BAHULAM_CONTROL_PLANE_URL = 'http://127.0.0.1:8165';
  process.env.B0_TOKEN = 'synthetic-stub-token';
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('route absent (404) is a typed, permanent missing-capability failure', async () => {
  await withControlPlaneEnv(() => withFetch(async () => new Response('{}', { status: 404 }), async () => {
    await assert.rejects(
      () => submitFencedResult(request()),
      (error) => error.code === 'result_contract_absent' && error.permanent === true && error.status === 404,
    );
  }));
});

test('route present returns durable confirmation with the SAME fence', async () => {
  await withControlPlaneEnv(() => withFetch(
    async () => new Response(JSON.stringify({
      recorded: true, dispatch_id: 'd1', fence: 1, result_id: 'res-1',
    }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    async () => {
      const confirmed = await submitFencedResult(request());
      assert.equal(confirmed.durable, true);
      assert.equal(confirmed.fence, 1);
      assert.equal(confirmed.result_id, 'res-1');
    },
  ));
});

test('NEGATIVE CONTROL: a route that records nothing is not durable confirmation', async () => {
  await withControlPlaneEnv(() => withFetch(
    async () => new Response(JSON.stringify({ recorded: false }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    async () => {
      await assert.rejects(
        () => submitFencedResult(request()),
        (error) => error.code === 'result_not_durable',
      );
    },
  ));
});

test('route absent ⇒ the delivery NAKs and never acks', async () => {
  resetSubscriptionRegistry();
  const { log, ports: fake } = ports({
    submitResult: async () => {
      const error = new Error('route absent');
      error.code = 'result_contract_absent';
      error.permanent = true;
      throw error;
    },
  });
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'absent',
    processInstanceId: 'pi-1', ports: fake,
  });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  assert.equal(outcome.acked, false);
  assert.equal(outcome.reason, 'result_contract_absent');
  assert.ok(log.includes('settle:nak'));
  assert.ok(!log.includes('settle:ack'));
});

test('route present ⇒ the ack follows confirmation, never precedes it', async () => {
  resetSubscriptionRegistry();
  const order = [];
  const { ports: fake } = ports();
  const originalSubmit = fake.submitResult;
  const originalSettle = fake.settle;
  fake.submitResult = async (req) => { order.push('submitResult:start'); const r = await originalSubmit(req); order.push('submitResult:done'); return r; };
  fake.settle = async (m, d) => { order.push(`settle:${d}`); return originalSettle(m, d); };
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'present',
    processInstanceId: 'pi-1', ports: fake,
  });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  assert.equal(outcome.acked, true);
  assert.deepEqual(order, ['submitResult:start', 'submitResult:done', 'settle:ack']);
  // Negative control: the ack position is last, so moving it earlier changes the array.
  assert.notDeepEqual(order, ['settle:ack', 'submitResult:start', 'submitResult:done']);
});

// ---------------------------------------------------------------------------
// 4. compose.mjs broker disposition
// ---------------------------------------------------------------------------

test('a deployment without a broker is a configuration failure, not a silent success', () => {
  const noBroker = { services: { opensandbox: {} } };
  const disposition = brokerDisposition(noBroker, { mode: 'managed', transport: 'nats' });
  assert.equal(disposition.needsBroker, true);
  assert.equal(disposition.available, false);
  assert.equal(disposition.reason, 'broker_absent');
  assert.equal(disposition.exitCode, 12);
});

test('a healthy internal broker is available; local and http need none', () => {
  const healthy = { services: { [NATS_SERVICE]: { networks: ['bus'], image: 'nats@sha256:abc' } } };
  assert.equal(brokerDisposition(healthy, { mode: 'managed', transport: 'nats' }).available, true);
  assert.equal(brokerDisposition(healthy, { mode: 'local' }).needsBroker, false);
  assert.equal(brokerDisposition(healthy, { mode: 'managed', transport: 'http' }).needsBroker, false);
});

test('NEGATIVE CONTROL: a published or network-isolated broker is NOT available', () => {
  const published = { services: { [NATS_SERVICE]: { networks: ['bus'], ports: ['30302:4222'] } } };
  const isolated = { services: { [NATS_SERVICE]: { networks: [] } } };
  assert.equal(inspectBrokerSupport(published).available, false, 'a host-published broker is a policy problem');
  assert.equal(inspectBrokerSupport(isolated).available, false, 'a broker on no network is unreachable');
  assert.equal(inspectBrokerSupport({ services: {} }).available, false);
  // ...and the positive case still passes the same predicate, so it is not vacuous.
  assert.equal(inspectBrokerSupport({ services: { [NATS_SERVICE]: { networks: ['bus'] } } }).available, true);
});
