/**
 * B4 — the real broker PRIMITIVES, against a stub broker.
 *
 * Wave 1 finding F-2: the transport had no connect/subscribe/pull/ack/claim/
 * result/quarantine path at all. These tests drive the ones that now exist with
 * an in-memory stub `nats` module, so the primitives are exercised for real
 * (durable bind, idempotent reattach, bounded fetch, ack/nak/term/quarantine)
 * without a network, a broker binary or Docker.
 *
 * The stub is injected through the documented seam (`loader`/`connector`), which
 * is the same seam `lab/client.mjs` exposes to production. Nothing here imports
 * `nats`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBrokerClient,
  connectionOptions,
  loadNatsModule,
  resetSubscriptionRegistry,
  NatsUnavailableError,
} from '../../src/a2a/lab/client.mjs';
import {
  createBrokerClient as createTransportClient,
  createManagedNatsConsumer,
  ensureDurableConsumer,
  createQuarantine,
  QUARANTINE_CEILING,
  DELIVERY_POLICY,
} from '../../src/a2a/nats-transport.mjs';
import { CONSUMER_DISPATCH, STREAM_WORKBENCH } from '../../src/a2a/lab/contract.mjs';

// ---------------------------------------------------------------------------
// Stub broker
// ---------------------------------------------------------------------------

/**
 * Minimal JetStream stub. It records every management call so an idempotency
 * assertion is over observed behaviour, not over a promise.
 */
function stubBroker({ existing = null, messages = [] } = {}) {
  const calls = [];
  const consumers = new Map();
  if (existing) consumers.set(`${STREAM_WORKBENCH}/${CONSUMER_DISPATCH}`, existing);
  const settleLog = [];

  const manager = {
    consumers: {
      async info(stream, name) {
        calls.push(['info', stream, name]);
        const found = consumers.get(`${stream}/${name}`);
        if (!found) {
          const error = new Error('consumer not found');
          error.code = 'consumer_not_found';
          throw error;
        }
        return found;
      },
      async add(stream, config) {
        calls.push(['add', stream, config.durable_name]);
        const info = { name: config.durable_name, config };
        consumers.set(`${stream}/${config.durable_name}`, info);
        return info;
      },
    },
  };

  const pullConsumer = {
    async fetch(options) {
      calls.push(['fetch', options.max_messages, options.expires]);
      return (async function* iterate() {
        for (const entry of messages) {
          yield {
            subject: entry.subject,
            data: entry.data,
            info: { deliveryCount: 1, streamSequence: 1 },
            ack: async () => settleLog.push('ack'),
            nak: async () => settleLog.push('nak'),
            term: async () => settleLog.push('term'),
          };
        }
      })();
    },
  };

  const connection = { closed: false, drain: async () => { connection.closed = true; }, close: async () => { connection.closed = true; } };
  const module = {
    async connect() { calls.push(['connect']); return connection; },
    jetstream() { calls.push(['jetstream']); return { consumers: { async get(stream, name) { calls.push(['get', stream, name]); return pullConsumer; } } }; },
    jetstreamManager() { calls.push(['jetstreamManager']); return manager; },
  };
  return { module, calls, consumers, settleLog, connection, pullConsumer };
}

function dispatchMessage({ subject = 'wb.t1.w1.dispatch.v1', dispatchId = 'd1' } = {}) {
  return {
    subject,
    data: new TextEncoder().encode(JSON.stringify({
      tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
      dispatch_id: dispatchId, instruction: 'synthetic fixture input',
    })),
  };
}

function ports(overrides = {}) {
  const log = [];
  return {
    log,
    ports: {
      async claim() { log.push('claim'); return { authorized: true, fence: 1, process_instance_id: 'pi-1', attempt_id: 'a1' }; },
      async submitResult(request) { log.push('submitResult'); return { recorded: true, fence: request.fence, dispatch_id: request.dispatch_id }; },
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

test('nothing connects until connect() is awaited, and the module loads once', async () => {
  resetSubscriptionRegistry();
  const broker = stubBroker();
  let loads = 0;
  const client = createBrokerClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => { loads += 1; return broker.module; },
    connector: (module, options) => module.connect(options),
  });
  assert.equal(loads, 0, 'construction must not load the broker');
  assert.equal(client.connected, false);
  await client.connect();
  assert.equal(loads, 1);
  assert.equal(client.connected, true);
  await client.connect();
  assert.equal(loads, 1, 'connect() must be idempotent');
  assert.deepEqual(broker.calls.filter((entry) => entry[0] === 'connect').length, 1);
  await client.close();
  assert.equal(client.connected, false);
  assert.equal(broker.connection.closed, true);
});

test('a missing broker module surfaces as nats_unavailable, never a silent null', async () => {
  const client = createBrokerClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => {
      const error = new Error("Cannot find module 'nats'");
      error.code = 'ERR_MODULE_NOT_FOUND';
      throw error;
    },
  });
  await assert.rejects(() => client.connect(), (error) => error.code === 'nats_unavailable');
  await assert.rejects(() => client.module(), NatsUnavailableError);
});

test('connectionSettings refuse a non-nats endpoint instead of guessing one', () => {
  assert.throws(() => connectionOptions({ servers: ['http://127.0.0.1:8165'] }), (error) => error.code === 'nats_endpoint_invalid');
  assert.throws(() => connectionOptions({ servers: [] }), (error) => error.code === 'nats_endpoint_invalid');
  const options = connectionOptions({ servers: 'tls://broker:4222', tls: { caFile: '/ca.pem' } });
  assert.deepEqual(options.servers, ['tls://broker:4222']);
  assert.equal(options.tls.ca_file, '/ca.pem');
  assert.equal(options.noEcho, true);
});

test('a broker that cannot connect is a retryable failure, not an ambiguous fallback', async () => {
  const client = createBrokerClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => ({ connect: async () => { throw new Error('connection refused'); } }),
  });
  await assert.rejects(() => client.connect(), (error) => {
    assert.equal(error.code, 'nats_connect_failed');
    assert.notEqual(error.code, 'ambiguous');
    return true;
  });
});

// ---------------------------------------------------------------------------
// Durable consumer binding (F-6)
// ---------------------------------------------------------------------------

test('the first bind CREATES the frozen durable consumer name', async () => {
  const broker = stubBroker();
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const binding = await ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' });
  assert.equal(binding.durable_name, CONSUMER_DISPATCH);
  assert.equal(binding.created, true);
  assert.equal(binding.filter_subject, 'wb.t1.w1.dispatch.v1');
  assert.deepEqual(broker.calls.filter((entry) => entry[0] === 'add').length, 1);
  assert.equal(broker.calls.find((entry) => entry[0] === 'add')[0], 'add');
});

test('a REATTACH reuses the durable consumer and creates zero new subscriptions', async () => {
  const broker = stubBroker();
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const first = await ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' });
  assert.equal(first.created, true);
  const createsAfterFirst = broker.calls.filter((entry) => entry[0] === 'add').length;

  // Reattach: same process, same scope. The consumer already exists.
  const second = await ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' });
  assert.equal(second.created, false, 'a reattach must NOT create a consumer');
  assert.equal(second.durable_name, first.durable_name);
  assert.equal(
    broker.calls.filter((entry) => entry[0] === 'add').length,
    createsAfterFirst,
    'reattach must add zero consumers',
  );
  assert.equal(broker.calls.filter((entry) => entry[0] === 'info').length, 2);
});

test('NEGATIVE CONTROL: a durable consumer bound to a different scope is refused', async () => {
  const broker = stubBroker({
    existing: {
      name: CONSUMER_DISPATCH,
      config: {
        durable_name: CONSUMER_DISPATCH,
        filter_subject: 'wb.other.w1.dispatch.v1',
        ack_policy: 'explicit',
      },
    },
  });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  await assert.rejects(
    () => ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' }),
    (error) => error.code === 'consumer_scope_conflict' && error.permanent === true,
  );
  assert.equal(broker.calls.filter((entry) => entry[0] === 'add').length, 0, 'a conflict must not rebind');
});

test('NEGATIVE CONTROL: a durable consumer with missing filter_subject is refused', async () => {
  const broker = stubBroker({
    existing: {
      name: CONSUMER_DISPATCH,
      config: { durable_name: CONSUMER_DISPATCH, ack_policy: 'none' },
    },
  });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  await assert.rejects(
    () => ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' }),
    (error) => error.code === 'consumer_scope_conflict' && error.permanent === true,
  );
});

test('NEGATIVE CONTROL: a durable consumer with multi-subject foreign filter_subjects is refused', async () => {
  const broker = stubBroker({
    existing: {
      name: CONSUMER_DISPATCH,
      config: {
        durable_name: CONSUMER_DISPATCH,
        filter_subjects: ['wb.t1.w1.dispatch.v1', 'wb.t1.other.dispatch.v1'],
        ack_policy: 'explicit',
      },
    },
  });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  await assert.rejects(
    () => ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' }),
    (error) => error.code === 'consumer_scope_conflict' && error.permanent === true,
  );
});

test('NEGATIVE CONTROL: a durable consumer without explicit ack_policy is refused', async () => {
  const broker = stubBroker({
    existing: {
      name: CONSUMER_DISPATCH,
      config: {
        durable_name: CONSUMER_DISPATCH,
        filter_subject: 'wb.t1.w1.dispatch.v1',
        ack_policy: 'none',
      },
    },
  });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  await assert.rejects(
    () => ensureDurableConsumer({ client, tenantKey: 't1', workbenchKey: 'w1' }),
    (error) => error.code === 'consumer_policy_conflict' && error.permanent === true,
  );
});

// ---------------------------------------------------------------------------
// Pull / settle ordering through the real transport
// ---------------------------------------------------------------------------

test('the real transport pulls, claims, submits the fenced result and acks LAST', async () => {
  resetSubscriptionRegistry();
  const broker = stubBroker({ messages: [dispatchMessage()] });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const { log, ports: consumerPorts } = ports();
  const session = await createManagedNatsConsumer({
    client,
    tenantKey: 't1',
    workbenchKey: 'w1',
    sessionId: 'sess-1',
    processInstanceId: 'pi-1',
    ports: consumerPorts,
  });
  const results = await session.run({ maxMessages: 1 });
  assert.equal(results.length, 1);
  assert.equal(results[0].acked, true);
  assert.deepEqual(log, ['claim', 'submitResult']);
  assert.deepEqual(broker.settleLog, ['ack'], 'the broker sees exactly one ack, and it is last');
  session.consumer.stop();
});

test('an unfenced claim over the real transport settles with term() and never acks', async () => {
  resetSubscriptionRegistry();
  const broker = stubBroker({ messages: [dispatchMessage()] });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const executed = [];
  const { ports: consumerPorts } = ports({
    async claim() { return { authorized: true, process_instance_id: 'pi-1', attempt_id: 'a1' }; },
    async execute() { executed.push('ran'); return { ok: true, payload: {}, digest: 'a'.repeat(64) }; },
  });
  const session = await createManagedNatsConsumer({
    client,
    tenantKey: 't1',
    workbenchKey: 'w1',
    sessionId: 'sess-2',
    processInstanceId: 'pi-1',
    ports: consumerPorts,
  });
  const results = await session.run({ maxMessages: 1 });
  assert.equal(results[0].acked, false);
  assert.equal(results[0].reason, 'claim_unfenced');
  assert.deepEqual(executed, []);
  assert.deepEqual(broker.settleLog, ['term']);
  session.consumer.stop();
});

test('a malformed broker body is quarantined via term(), not dropped', async () => {
  resetSubscriptionRegistry();
  const broker = stubBroker({
    messages: [{ subject: 'wb.t1.w1.dispatch.v1', data: new TextEncoder().encode('{broken') }],
  });
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const session = await createManagedNatsConsumer({
    client,
    tenantKey: 't1',
    workbenchKey: 'w1',
    sessionId: 'sess-3',
    processInstanceId: 'pi-1',
    ports: ports().ports,
  });
  const results = await session.run({ maxMessages: 1 });
  assert.equal(results[0].phase, 'quarantined');
  assert.deepEqual(broker.settleLog, ['term']);
  assert.equal(session.quarantine.count, 1);
  session.consumer.stop();
});

test('the bounded fetch uses the delivery policy, not an unbounded consume', async () => {
  resetSubscriptionRegistry();
  const broker = stubBroker();
  const client = createTransportClient({
    settings: { servers: ['nats://127.0.0.1:30302'] },
    loader: async () => broker.module,
  });
  const session = await createManagedNatsConsumer({
    client,
    tenantKey: 't1',
    workbenchKey: 'w1',
    sessionId: 'sess-4',
    processInstanceId: 'pi-1',
    ports: ports().ports,
    fetchOptions: { max_messages: 1 },
  });
  const iterator = session.pull();
  await iterator.next(); // triggers the fetch
  const fetchCall = broker.calls.find((entry) => entry[0] === 'fetch');
  assert.ok(fetchCall, 'the pull must use the bounded fetch primitive');
  assert.equal(fetchCall[1], 1);
  assert.equal(fetchCall[2], DELIVERY_POLICY.ackWaitMs);
  session.consumer.stop();
});

test('the quarantine ceiling is a real bound: over capacity throws instead of dropping', async () => {
  const audit = [];
  const quarantine = createQuarantine({ capacity: 1, onAudit: (event) => audit.push(event) });
  const message = { term: async () => {} };
  await quarantine.record(message, 'malformed');
  assert.equal(quarantine.count, 1);
  assert.equal(quarantine.atCapacity, true);
  await assert.rejects(() => quarantine.record(message, 'malformed'), (error) => error.code === 'quarantine_full');
  assert.ok(audit.some((event) => event.type === 'quarantine.over_capacity'));
  assert.equal(QUARANTINE_CEILING, 1000);
});
