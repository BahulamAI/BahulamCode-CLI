/**
 * B4 — frozen DTO mirror conformance.
 *
 * Proves the Node mirror in `src/a2a/lab/contract.mjs` agrees with the frozen
 * Python protocol: same subject templates, same stream/consumer names, same
 * fences. Any drift here reopens the gate for S1/S2/S6, so every constant is
 * asserted, not sampled.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONSUMER_DISPATCH,
  STREAM_QUARANTINE,
  STREAM_WORKBENCH,
  SUBJECT_DISPATCH,
  SUBJECT_EVENT,
  SUBJECT_RESULT,
  subjectDispatch,
  subjectResult,
  subjectEvent,
  dispatchIdentity,
  executorBinding,
  bindingSupersedes,
  scopedReceipt,
  fencedResult,
  fencedResultRequest,
  resultConfirmation,
  parseDispatchMessage,
  canonicalJson,
  sha256Hex,
  durableConsumerConfig,
  ContractError,
} from '../../src/a2a/lab/contract.mjs';

const ID = {
  tenant_id: 't1',
  run_id: 'r1',
  task_id: 'k1',
  attempt_id: 'a1',
  dispatch_id: 'd1',
};

test('subject templates and stream names match the frozen protocol verbatim', () => {
  assert.equal(SUBJECT_DISPATCH, 'wb.{tenant_key}.{workbench_key}.dispatch.v1');
  assert.equal(SUBJECT_RESULT, 'wb.{tenant_key}.{workbench_key}.result.v1');
  assert.equal(SUBJECT_EVENT, 'wb.{tenant_key}.{workbench_key}.event.v1');
  assert.equal(STREAM_WORKBENCH, 'WORKBENCH');
  assert.equal(STREAM_QUARANTINE, 'WORKBENCH_QUARANTINE');
  assert.equal(CONSUMER_DISPATCH, 'workbench-dispatch-pull');
});

test('subject builders reject wildcards and separators', () => {
  assert.equal(subjectDispatch('t1', 'w1'), 'wb.t1.w1.dispatch.v1');
  assert.equal(subjectResult('t1', 'w1'), 'wb.t1.w1.result.v1');
  assert.equal(subjectEvent('t1', 'w1'), 'wb.t1.w1.event.v1');
  for (const bad of ['*', '>', 'a.b', '', 'a b']) {
    assert.throws(() => subjectDispatch(bad, 'w1'), (error) => error.code === 'invalid_subject_token');
  }
});

test('message_id is frozen to dispatch_id', () => {
  const identity = dispatchIdentity(ID);
  assert.equal(identity.message_id, identity.dispatch_id);
  assert.ok(Object.isFrozen(identity));
});

test('an empty identity field is rejected', () => {
  for (const field of ['tenant_id', 'run_id', 'task_id', 'attempt_id', 'dispatch_id']) {
    assert.throws(() => dispatchIdentity({ ...ID, [field]: '' }), (error) => error.code === 'invalid_identity');
  }
});

test('fence 0, a missing fence and a string fence are all refused', () => {
  const base = { tenant_id: 't', dispatch_id: 'd', attempt_id: 'a', process_instance_id: 'p' };
  for (const fence of [0, -1, undefined, null, '1', 1.5, NaN]) {
    assert.throws(
      () => executorBinding({ ...base, fence }),
      (error) => error.code === 'claim_unfenced' && error.permanent === true,
      `fence ${String(fence)} must be refused`,
    );
  }
  assert.equal(executorBinding({ ...base, fence: 1 }).fence, 1);
});

test('bindingSupersedes is strictly monotonic and lease-scoped', () => {
  const base = { tenant_id: 't', dispatch_id: 'd', attempt_id: 'a', process_instance_id: 'p' };
  const first = executorBinding({ ...base, fence: 1 });
  const second = executorBinding({ ...base, fence: 2 });
  const other = executorBinding({ ...base, attempt_id: 'a2', fence: 9 });
  assert.equal(bindingSupersedes(second, first), true);
  assert.equal(bindingSupersedes(first, second), false);
  assert.equal(bindingSupersedes(second, second), false);
  assert.equal(bindingSupersedes(other, first), false, 'a different lease is not superseded');
});

test('a scoped receipt without a fence is refused; with a fence it binds the exact process', () => {
  const expected = { tenant_id: 't', dispatch_id: 'd', attempt_id: 'a', process_instance_id: 'p' };
  assert.throws(
    () => scopedReceipt({ authorized: true, process_instance_id: 'p', attempt_id: 'a' }, expected),
    (error) => error.code === 'claim_unfenced' && error.permanent === true,
  );
  assert.throws(
    () => scopedReceipt({ authorized: false, fence: 2 }, expected),
    (error) => error.code === 'claim_denied',
  );
  assert.throws(
    () => scopedReceipt({ authorized: true, fence: 2, process_instance_id: 'other', attempt_id: 'a' }, expected),
    (error) => error.code === 'claim_process_mismatch',
  );
  assert.throws(
    () => scopedReceipt({ authorized: true, fence: 2, process_instance_id: 'p', attempt_id: 'a2' }, expected),
    (error) => error.code === 'claim_identity_mismatch',
  );
  const receipt = scopedReceipt(
    { authorized: true, fence: 3, process_instance_id: 'p', attempt_id: 'a' },
    expected,
  );
  assert.equal(receipt.binding.fence, 3);
  assert.equal(receipt.binding.process_instance_id, 'p');
  assert.equal(receipt.authorized, true);
});

test('FencedResult enforces every frozen cross-field invariant', () => {
  const identity = dispatchIdentity(ID);
  const binding = executorBinding({
    tenant_id: 't1', dispatch_id: 'd1', attempt_id: 'a1', fence: 4, process_instance_id: 'p1',
  });
  const digest = 'a'.repeat(64);
  const result = fencedResult({ identity, binding, payloadDigest: digest });
  assert.equal(result.terminal, true);
  assert.equal(result.payload_digest, digest);
  assert.equal(result.artifact_ref, null);

  assert.throws(
    () => fencedResult({ identity, binding: { ...binding, dispatch_id: 'other' }, payloadDigest: digest }),
    (error) => error.code === 'result_identity_mismatch',
  );
  assert.throws(
    () => fencedResult({ identity, binding, payloadDigest: 'nothex' }),
    (error) => error.code === 'invalid_payload_digest',
  );
  // Non-hex, short and uppercase digests are all invalid.
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    assert.throws(() => fencedResult({ identity, binding, payloadDigest: bad }));
  }
});

test('the fenced result request carries exactly the frozen wire fields', () => {
  const identity = dispatchIdentity(ID);
  const binding = executorBinding({
    tenant_id: 't1', dispatch_id: 'd1', attempt_id: 'a1', fence: 7, process_instance_id: 'p1',
  });
  const result = fencedResult({ identity, binding, payloadDigest: 'b'.repeat(64), artifactRef: 'art-1' });
  const body = fencedResultRequest(result);
  assert.deepEqual(Object.keys(body).sort(), [
    'artifact_ref', 'attempt_id', 'dispatch_id', 'fence', 'message_id',
    'payload_digest', 'process_instance_id', 'run_id', 'task_id', 'tenant_id', 'terminal',
  ]);
  assert.equal(body.message_id, body.dispatch_id);
  assert.equal(body.fence, 7);
  assert.equal(body.artifact_ref, 'art-1');
});

test('result confirmation requires recorded=true and the SAME fence', () => {
  const expected = { dispatch_id: 'd', fence: 5 };
  assert.throws(
    () => resultConfirmation({ recorded: false }, expected),
    (error) => error.code === 'result_not_durable',
  );
  assert.throws(
    () => resultConfirmation({ recorded: true, fence: 4 }, expected),
    (error) => error.code === 'result_fence_mismatch',
  );
  assert.throws(
    () => resultConfirmation({ capability_absent: true }, expected),
    (error) => error.code === 'result_contract_absent',
  );
  const confirmed = resultConfirmation({ recorded: true, fence: 5, result_id: 'r-1', duplicate: true }, expected);
  assert.equal(confirmed.durable, true);
  assert.equal(confirmed.duplicate, true);
});

test('a pulled message must carry a concrete dispatch subject and a matching id', () => {
  const body = JSON.stringify({ ...ID, instruction: 'hello' });
  const dispatch = parseDispatchMessage({
    subject: 'wb.t1.w1.dispatch.v1',
    data: new TextEncoder().encode(body),
    messageId: 'd1',
  });
  assert.equal(dispatch.identity.dispatch_id, 'd1');
  assert.equal(dispatch.tenantKey, 't1');
  assert.equal(dispatch.workbenchKey, 'w1');

  assert.throws(
    () => parseDispatchMessage({ subject: 'wb.*.w1.dispatch.v1', data: body }),
    (error) => error.code === 'wildcard_subject',
  );
  assert.throws(
    () => parseDispatchMessage({ subject: 'wb.t1.w1.result.v1', data: body }),
    (error) => error.code === 'invalid_subject',
  );
  assert.throws(
    () => parseDispatchMessage({ subject: 'wb.t1.w1.dispatch.v1', data: body, messageId: 'other' }),
    (error) => error.code === 'message_identity_mismatch',
  );
  assert.throws(
    () => parseDispatchMessage({ subject: 'wb.t1.w1.dispatch.v1', data: '{not json' }),
    (error) => error.code === 'malformed_dispatch' && error.permanent === true,
  );
  assert.throws(
    () => parseDispatchMessage({ subject: 'wb.t1.w1.dispatch.v1', data: JSON.stringify({ ...ID, event_class: 'result' }) }),
    (error) => error.code === 'unknown_event_class',
  );
});

test('canonical JSON is order-independent so a digest is reproducible', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }));
  assert.equal(sha256Hex('x'), sha256Hex('x'));
  assert.equal(sha256Hex('x').length, 64);
});

test('the durable consumer config uses the frozen name and an explicit ack policy', () => {
  const config = durableConsumerConfig({ subject: 'wb.t1.w1.dispatch.v1' });
  assert.equal(config.durable_name, CONSUMER_DISPATCH);
  assert.equal(config.name, CONSUMER_DISPATCH);
  assert.equal(config.ack_policy, 'explicit');
  assert.equal(config.filter_subject, 'wb.t1.w1.dispatch.v1');
  assert.equal(config.max_deliver, 5);
  assert.equal(config.ack_wait, 30_000 * 1_000_000);
  assert.throws(() => durableConsumerConfig({ subject: 'wb.t1.w1.result.v1' }), ContractError);
});
