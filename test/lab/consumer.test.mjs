/**
 * B4 — the durable pull loop's ORDERING contract.
 *
 * The point of these tests is the negative control: it must be impossible to ack
 * before the fenced result is durably confirmed, and impossible to execute with
 * a stale or missing fence. A test that only shows the happy path would not prove
 * either, so every case below also mutates one observation and requires the
 * typed refusal.
 *
 * No network and no broker: `ports` are fakes that record their call order, so
 * the assertion is over the *observed* sequence rather than a comment.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PHASES,
  DeliveryState,
  OrderingViolation,
  createManagedConsumer,
  phaseAtLeast,
} from '../../src/a2a/lab/consumer.mjs';
import {
  CONSUMER_DISPATCH,
  STREAM_WORKBENCH,
  fencedResultRequest,
  sha256Hex,
} from '../../src/a2a/lab/contract.mjs';
import { activeSubscriptionCount, resetSubscriptionRegistry } from '../../src/a2a/lab/client.mjs';

const TENANT = 't1';
const WORKBENCH = 'w1';
const PROCESS = 'pi-1';

const DISPATCH = {
  tenant_id: TENANT,
  run_id: 'r1',
  task_id: 'k1',
  attempt_id: 'a1',
  dispatch_id: 'd1',
};

function message({ instruction = 'summarize the README', dispatch = DISPATCH } = {}) {
  return {
    subject: `wb.${TENANT}.${WORKBENCH}.dispatch.v1`,
    data: new TextEncoder().encode(JSON.stringify({ ...dispatch, instruction })),
    messageId: dispatch.dispatch_id,
  };
}

/**
 * A recording Control Plane + broker. `claim`/`submitResult`/`settle` all push
 * their name into one log, which is what the ordering assertion reads.
 */
function fakePorts({
  claimReceipt = { authorized: true, fence: 1, process_instance_id: PROCESS, attempt_id: 'a1' },
  resultReceipt = { recorded: true, fence: 1, dispatch_id: 'd1', result_id: 'res-1' },
  execute,
} = {}) {
  const log = [];
  return {
    log,
    ports: {
      async claim(dispatch) {
        log.push('claim');
        return typeof claimReceipt === 'function' ? claimReceipt(dispatch) : claimReceipt;
      },
      async submitResult(request) {
        log.push('submitResult');
        return typeof resultReceipt === 'function' ? resultReceipt(request) : resultReceipt;
      },
      async settle(_message, disposition) {
        log.push(`settle:${disposition}`);
      },
      ...(execute ? { execute } : {}),
    },
  };
}

function consumerWith({ ports, sessionId = 'sess-1' }) {
  return createManagedConsumer({
    tenantKey: TENANT,
    workbenchKey: WORKBENCH,
    sessionId,
    processInstanceId: PROCESS,
    ports,
  });
}

test('happy path runs pull -> claim -> execute -> result -> ack, in that order', async () => {
  resetSubscriptionRegistry();
  const executed = [];
  const { log, ports } = fakePorts({
    execute: async (dispatch) => {
      executed.push(dispatch.identity.dispatch_id);
      const payload = { synthetic: true, ok: true };
      return { ok: true, payload, digest: sha256Hex(payload) };
    },
  });
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();

  assert.deepEqual(log, ['claim', 'submitResult', 'settle:ack']);
  assert.deepEqual(executed, ['d1']);
  assert.equal(outcome.phase, 'acked');
  assert.equal(outcome.acked, true);
  assert.equal(outcome.executed, 1);
  assert.deepEqual(outcome.history, ['pulled', 'claimed', 'executed', 'result_confirmed', 'acked']);
});

test('NEGATIVE CONTROL: acking before the result is confirmed is refused', async () => {
  resetSubscriptionRegistry();
  const { ports } = fakePorts();
  const consumer = consumerWith({ ports });
  consumer.start();
  await consumer.deliver(message());

  // Same order machine, but the ack is attempted at `executed` — the state a
  // buggy implementation would be in if it acked before submitting the result.
  const early = new DeliveryState({ subject: 's', messageId: 'd' });
  early.advance('claimed', 'claim');
  early.advance('executed', 'fixture');
  assert.throws(() => early.assertDisposition('ack'), OrderingViolation);
  assert.throws(() => early.assertDisposition('ack'), (error) => error.code === 'ack_before_result');

  // ...and at `pulled` and `claimed`, too.
  const pulled = new DeliveryState({ subject: 's', messageId: 'd' });
  assert.throws(() => pulled.assertDisposition('ack'), OrderingViolation);
  const claimed = new DeliveryState({ subject: 's', messageId: 'd' });
  claimed.advance('claimed', 'claim');
  assert.throws(() => claimed.assertDisposition('ack'), OrderingViolation);

  // At result_confirmed the ack is legal — the control is the phase, not the test.
  early.advance('result_confirmed', 'result');
  assert.doesNotThrow(() => early.assertDisposition('ack'));
  consumer.stop();
});

test('NEGATIVE CONTROL: a missing fence executes zero tasks', async () => {
  resetSubscriptionRegistry();
  const executed = [];
  const { log, ports } = fakePorts({
    claimReceipt: { authorized: true, process_instance_id: PROCESS, attempt_id: 'a1' },
    execute: async () => {
      executed.push('ran');
      return { ok: true, payload: {}, digest: sha256Hex('x') };
    },
  });
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();

  assert.deepEqual(executed, [], 'no task may run without a fence');
  assert.equal(outcome.executed, 0);
  assert.equal(outcome.acked, false);
  assert.equal(outcome.phase, 'termed');
  assert.equal(outcome.reason, 'claim_unfenced');
  // A stale/denied claim is TERMINATED, never redelivered: retrying an
  // authorization failure would re-enter execution.
  assert.deepEqual(log, ['claim', 'settle:term']);
});

test('NEGATIVE CONTROL: fence 0 and a non-integer fence execute zero tasks', async () => {
  for (const fence of [0, -1, '1', null, 1.5]) {
    resetSubscriptionRegistry();
    const executed = [];
    const { log, ports } = fakePorts({
      claimReceipt: { authorized: true, fence, process_instance_id: PROCESS, attempt_id: 'a1' },
      execute: async () => {
        executed.push('ran');
        return { ok: true, payload: {}, digest: sha256Hex('x') };
      },
    });
    const consumer = consumerWith({ ports });
    consumer.start();
    const outcome = await consumer.deliver(message());
    consumer.stop();
    assert.deepEqual(executed, [], `fence ${String(fence)} must not execute`);
    assert.equal(outcome.executed, 0);
    assert.equal(outcome.phase, 'termed');
    assert.deepEqual(log, ['claim', 'settle:term']);
  }
});

test('a claim for a DIFFERENT process instance executes zero tasks', async () => {
  resetSubscriptionRegistry();
  const executed = [];
  const { ports } = fakePorts({
    claimReceipt: { authorized: true, fence: 2, process_instance_id: 'someone-else', attempt_id: 'a1' },
    execute: async () => {
      executed.push('ran');
      return { ok: true, payload: {}, digest: sha256Hex('x') };
    },
  });
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  assert.deepEqual(executed, []);
  assert.equal(outcome.reason, 'claim_process_mismatch');
});

test('an unconfirmed result is NAKed, never ACKed, and never left silent', async () => {
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts({
    resultReceipt: { recorded: false },
  });
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  assert.deepEqual(log, ['claim', 'submitResult', 'settle:nak']);
  assert.equal(outcome.acked, false);
  assert.equal(outcome.phase, 'naked');
  assert.equal(outcome.reason, 'result_not_durable');
});

test('a fenced result confirmed under a DIFFERENT fence is not durable confirmation', async () => {
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts({
    resultReceipt: { recorded: true, fence: 99, dispatch_id: 'd1' },
  });
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  assert.deepEqual(log, ['claim', 'submitResult', 'settle:nak']);
  assert.equal(outcome.reason, 'result_fence_mismatch');
});

test('a malformed message is quarantined before any claim', async () => {
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts();
  const consumer = consumerWith({ ports });
  consumer.start();
  const outcome = await consumer.deliver({
    subject: `wb.${TENANT}.${WORKBENCH}.dispatch.v1`,
    data: new TextEncoder().encode('{not json'),
  });
  consumer.stop();
  assert.deepEqual(log, ['settle:quarantine']);
  assert.equal(outcome.executed, 0);
  assert.equal(outcome.phase, 'quarantined');
});

test('the submitted request is the frozen fenced-result wire shape', async () => {
  resetSubscriptionRegistry();
  let submitted = null;
  const { ports } = fakePorts({
    resultReceipt: () => ({ recorded: true, fence: 1, dispatch_id: 'd1' }),
  });
  const original = ports.submitResult;
  ports.submitResult = async (request) => {
    submitted = request;
    return original(request);
  };
  const consumer = consumerWith({ ports });
  consumer.start();
  await consumer.deliver(message());
  consumer.stop();
  assert.ok(submitted, 'the consumer must submit a result');
  assert.equal(submitted.fence, 1);
  assert.equal(submitted.dispatch_id, 'd1');
  assert.equal(submitted.message_id, submitted.dispatch_id);
  assert.equal(submitted.process_instance_id, PROCESS);
  assert.equal(submitted.terminal, true);
  assert.equal(submitted.payload_digest.length, 64);
  assert.deepEqual(Object.keys(submitted).sort(), Object.keys(fencedResultRequest({
    identity: { ...DISPATCH },
    binding: { tenant_id: TENANT, dispatch_id: 'd1', attempt_id: 'a1', fence: 1, process_instance_id: PROCESS },
    terminal: true,
    payload_digest: submitted.payload_digest,
    artifact_ref: null,
  })).sort());
});

test('reattach cannot create a second subscription for the same session', async () => {
  resetSubscriptionRegistry();
  const first = consumerWith({ ports: fakePorts().ports, sessionId: 'sess-A' });
  first.start();
  assert.equal(activeSubscriptionCount(), 1);
  assert.equal(first.durableName, CONSUMER_DISPATCH);
  assert.equal(first.config.durable_name, CONSUMER_DISPATCH);
  assert.equal(first.config.stream ?? STREAM_WORKBENCH, STREAM_WORKBENCH);

  // A reattach in the same process, same session identity: refused.
  const second = consumerWith({ ports: fakePorts().ports, sessionId: 'sess-A' });
  assert.throws(() => second.start(), (error) => error.code === 'duplicate_subscription');
  assert.equal(activeSubscriptionCount(), 1);

  // Double start on one consumer is also refused.
  assert.throws(() => first.start(), (error) => error.code === 'duplicate_subscription');

  // A genuinely different session is allowed; releasing re-opens the slot.
  const other = consumerWith({ ports: fakePorts().ports, sessionId: 'sess-B' });
  other.start();
  assert.equal(activeSubscriptionCount(), 2);
  other.stop();
  first.stop();
  assert.equal(activeSubscriptionCount(), 0);
  const reattach = consumerWith({ ports: fakePorts().ports, sessionId: 'sess-A' });
  reattach.start();
  assert.equal(activeSubscriptionCount(), 1);
  reattach.stop();
});

test('the phase order is frozen and phaseAtLeast is monotonic', () => {
  assert.deepEqual(PHASES, ['pulled', 'claimed', 'executed', 'result_confirmed', 'acked']);
  assert.equal(phaseAtLeast('acked', 'result_confirmed'), true);
  assert.equal(phaseAtLeast('executed', 'result_confirmed'), false);
  assert.equal(phaseAtLeast('pulled', 'pulled'), true);
  assert.equal(phaseAtLeast('nonsense', 'pulled'), false);
  assert.equal(phaseAtLeast('pulled', 'nonsense'), false);
});

test('a phase cannot skip forward or move backward', () => {
  const state = new DeliveryState({ subject: 's', messageId: 'd' });
  assert.throws(() => state.advance('executed'), (error) => error.code === 'illegal_phase_transition');
  state.advance('claimed');
  assert.throws(() => state.advance('pulled'), (error) => error.code === 'illegal_phase_transition');
});

test('a run pulls one bounded batch and the loop stops at maxMessages', async () => {
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts();
  const consumer = consumerWith({ ports });
  const messages = [message(), message({ dispatch: { ...DISPATCH, dispatch_id: 'd2', attempt_id: 'a2' } })];
  const results = await consumer.run({
    pull: (async function* gen() { yield* messages; })(),
    maxMessages: 1,
  });
  consumer.stop();
  assert.equal(results.length, 1);
  assert.equal(results[0].acked, true);
  assert.deepEqual(log, ['claim', 'submitResult', 'settle:ack']);
});

test('a consumer without claim/submitResult/settle ports is refused at construction', () => {
  assert.throws(
    () => createManagedConsumer({ tenantKey: TENANT, workbenchKey: WORKBENCH, sessionId: 's', processInstanceId: PROCESS, ports: {} }),
    (error) => error.code === 'consumer_ports_missing',
  );
  assert.throws(
    () => createManagedConsumer({ tenantKey: TENANT, workbenchKey: WORKBENCH, sessionId: '', processInstanceId: PROCESS, ports: fakePorts().ports }),
    (error) => error.code === 'consumer_session_missing',
  );
});
