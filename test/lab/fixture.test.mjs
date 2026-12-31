/**
 * B4 — the bounded synthetic fixture and the whole-session assembly.
 *
 * The fixture must be bounded, deterministic and clearly synthetic: a broker
 * message is untrusted input, and a fixture that could name a command would make
 * the durable consumer a remote-execution surface. These tests assert the closed
 * operation set, the bounds and the determinism, plus the session assembly in
 * `lab/start.mjs` against a stub broker.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_ECHO_CHARS,
  OPERATIONS,
  SYNTHETIC_MARKER,
  boundedInstruction,
  executeFixture,
  fixtureInput,
} from '../../src/a2a/lab/fixture.mjs';
import { sessionIdentity, startManagedConsumerSession } from '../../src/a2a/lab/start.mjs';
import { CONSUMER_DISPATCH, STREAM_WORKBENCH } from '../../src/a2a/lab/contract.mjs';
import { activeSubscriptionCount, resetSubscriptionRegistry } from '../../src/a2a/lab/client.mjs';

const DISPATCH = {
  identity: { tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1', dispatch_id: 'd1' },
  instruction: 'summarize the README',
};

test('the fixture operation set is closed and unknown operations are permanent failures', () => {
  assert.deepEqual([...OPERATIONS].sort(), ['digest', 'echo', 'noop']);
  for (const operation of ['shell', 'exec', 'rm -rf /', '', null, 7]) {
    const outcome = executeFixture({ ...DISPATCH, operation });
    assert.equal(outcome.ok, false, `operation ${String(operation)} must not execute`);
    if (operation !== '' && operation !== null && operation !== 7) {
      assert.equal(outcome.code, 'fixture_operation_unknown');
      assert.equal(outcome.permanent, true);
    }
  }
  // The default (no operation) is `digest`, which does nothing but hash.
  assert.equal(executeFixture(DISPATCH).ok, true);
});

test('every fixture payload is marked synthetic', () => {
  for (const operation of OPERATIONS) {
    const outcome = executeFixture({ ...DISPATCH, operation });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.payload.synthetic, true);
    assert.equal(outcome.payload.marker, SYNTHETIC_MARKER);
    assert.equal(outcome.payload.dispatch_id, 'd1');
    assert.equal(outcome.payload.attempt_id, 'a1');
  }
});

test('the echo is bounded and cannot carry terminal control characters', () => {
  const long = 'x'.repeat(MAX_ECHO_CHARS * 2);
  const outcome = executeFixture({ ...DISPATCH, instruction: long, operation: 'echo' });
  assert.ok(outcome.payload.echo.length <= MAX_ECHO_CHARS + 1, 'the echo must be bounded');
  assert.ok(outcome.payload.echo.endsWith('…'));

  const hostile = executeFixture({ ...DISPATCH, instruction: '\u001b[31mevil\u0000\u0007', operation: 'echo' });
  assert.ok(!/\u001b|\u0000|\u0007/.test(hostile.payload.echo), 'control characters must be stripped');

  // A non-string instruction never becomes output.
  assert.equal(boundedInstruction(undefined), '');
  assert.equal(boundedInstruction({ toString: () => 'nope' }), '');
});

test('the fixture is deterministic: the same input yields the same digest', () => {
  const first = executeFixture({ ...DISPATCH, operation: 'digest' });
  const second = executeFixture({ ...DISPATCH, operation: 'digest' });
  assert.equal(first.digest, second.digest);
  assert.equal(first.digest.length, 64);
  // ...and a different instruction changes it.
  const other = executeFixture({ ...DISPATCH, instruction: 'different', operation: 'digest' });
  assert.notEqual(other.digest, first.digest);
});

test('fixtureInput only ever forwards the allowlisted operation', () => {
  const input = fixtureInput({ identity: DISPATCH.identity, instruction: 'x', operation: 'shell' }, { operation: 'digest' });
  assert.equal(input.operation, 'digest');
  assert.deepEqual(Object.keys(input).sort(), ['identity', 'instruction', 'operation']);
});

test('sessionIdentity is stable for one process instance and differs across processes', () => {
  const first = sessionIdentity({ tenantKey: 't1', workbenchKey: 'w1', processInstanceId: 'pi-1' });
  const repeat = sessionIdentity({ tenantKey: 't1', workbenchKey: 'w1', processInstanceId: 'pi-1' });
  const other = sessionIdentity({ tenantKey: 't1', workbenchKey: 'w1', processInstanceId: 'pi-2' });
  assert.equal(first.sessionId, repeat.sessionId, 'a reattach of the same process must reuse the session');
  assert.notEqual(first.sessionId, other.sessionId);
  assert.equal(first.sessionId.length, 32);
  assert.throws(() => sessionIdentity({ workbenchKey: 'w1' }), TypeError);
});

// ---------------------------------------------------------------------------
// Whole-session assembly against a stub broker
// ---------------------------------------------------------------------------

function stubAdapter() {
  const settled = [];
  const results = [];
  const module = {
    async connect() { return { drain: async () => {} }; },
    jetstream() {
      return {
        consumers: {
          async get() {
            return {
              async fetch() {
                return (async function* iterate() {
                  yield {
                    subject: 'wb.t1.w1.dispatch.v1',
                    data: new TextEncoder().encode(JSON.stringify({
                      tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
                      dispatch_id: 'd1', instruction: 'fixture input',
                    })),
                    info: { deliveryCount: 1 },
                    ack: async () => settled.push('ack'),
                    nak: async () => settled.push('nak'),
                    term: async () => settled.push('term'),
                  };
                })();
              },
            };
          },
        },
      };
    },
    jetstreamManager() {
      return {
        consumers: {
          async info() {
            return {
              name: CONSUMER_DISPATCH,
              config: { filter_subject: 'wb.t1.w1.dispatch.v1', ack_policy: 'explicit' },
            };
          },
          async add() { throw new Error('must not create a second consumer'); },
        },
      };
    },
  };
  return { module, settled, results };
}

test('startManagedConsumerSession assembles one session and acks only after the result', async () => {
  resetSubscriptionRegistry();
  const { createBrokerClient, createManagedNatsConsumer } = await import('../../src/a2a/nats-transport.mjs');
  const broker = stubAdapter();
  const events = [];
  const controlPlaneCalls = [];
  const session = await startManagedConsumerSession({
    adapter: { createBrokerClient, createManagedNatsConsumer, connectionOptions: () => ({ servers: ['nats://stub'] }) },
    controlPlane: {
      async claimDispatchScoped(request) {
        controlPlaneCalls.push('claim');
        return { authorized: true, fence: 1, process_instance_id: request.processInstanceId, attempt_id: 'a1' };
      },
      async submitFencedResult(request) {
        controlPlaneCalls.push('submitResult');
        return { recorded: true, fence: request.fence, dispatch_id: request.dispatch_id };
      },
    },
    tenantKey: 't1',
    workbenchKey: 'w1',
    servers: ['nats://stub'],
    loader: async () => broker.module,
    onEvent: (event) => events.push(event.type),
  });

  const results = await session.run({ max: 1 });
  await session.close();

  assert.equal(session.durableName, CONSUMER_DISPATCH);
  assert.equal(session.stream, STREAM_WORKBENCH);
  assert.deepEqual(controlPlaneCalls, ['claim', 'submitResult']);
  assert.deepEqual(broker.settled, ['ack']);
  assert.equal(results[0].acked, true);
  assert.ok(events.includes('delivery.acked'));
  assert.ok(events.includes('consumer.started'));
});

test('the session refuses to start without the Control Plane ports', async () => {
  const { createBrokerClient, createManagedNatsConsumer } = await import('../../src/a2a/nats-transport.mjs');
  await assert.rejects(
    () => startManagedConsumerSession({
      adapter: { createBrokerClient, createManagedNatsConsumer },
      controlPlane: {},
      tenantKey: 't1',
      workbenchKey: 'w1',
      servers: ['nats://stub'],
    }),
    (error) => error.code === 'consumer_ports_missing',
  );
  await assert.rejects(
    () => startManagedConsumerSession({
      adapter: null,
      controlPlane: {},
      tenantKey: 't1',
      workbenchKey: 'w1',
      servers: ['nats://stub'],
    }),
    (error) => error.code === 'transport_adapter_missing',
  );
});
