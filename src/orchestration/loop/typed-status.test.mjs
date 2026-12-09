import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  F_STATUS_VALUES, F_STATUS_PASS, F_STATUS_FAIL, F_STATUS_NOT_RUN, F_STATUS_UNSUPPORTED,
  mapWrapperStatus, isWrapperResponse, assertFStatus, truncateTo16k, tailIsTruncated,
  buildExecEvidence, buildCliSidedEvidence, buildErrorEvidence, WRAPPER_TO_F_STATUS,
} from './typed-status.mjs';

test('F.status value set matches interface-lock typed-status/v1', () => {
  assert.deepEqual(F_STATUS_VALUES, ['pass', 'fail', 'not-run', 'unsupported']);
});

test('wrapper ExecStatus maps onto F.status', () => {
  assert.equal(mapWrapperStatus('passed'), F_STATUS_PASS);
  assert.equal(mapWrapperStatus('failed'), F_STATUS_FAIL);
  assert.equal(mapWrapperStatus('error'), F_STATUS_FAIL);
  assert.throws(() => mapWrapperStatus('nope'));
});

test('wrapper-response/v1 shape validation', () => {
  const valid = { sandbox_id: 'sbx-1', exit_code: 0, status: 'passed', stdout: '', stderr: '', duration_ms: 12 };
  assert.equal(isWrapperResponse(valid), true);
  assert.equal(isWrapperResponse({ ...valid, status: 'crashed' }), false);
  assert.equal(isWrapperResponse({ ...valid, exit_code: 'zero' }), false);
  assert.equal(isWrapperResponse(null), false);
});

test('buildExecEvidence produces wrapper-exec-response/v1 with typed F.status', () => {
  const wrapperResponse = {
    sandbox_id: 'sbx-9',
    exit_code: 0,
    status: 'passed',
    stdout: 'hi',
    stderr: '',
    duration_ms: 7,
  };
  const built = buildExecEvidence({ wrapperResponse, command: 'pwd', agentSlug: 'worker', attempt: 2, bumpToMemoryMib: 1024 });
  assert.deepEqual(built.evidence, {
    sandbox_id: 'sbx-9',
    status: 'pass',
    exit_code: 0,
    stdout_tail_16k: 'hi',
    stderr_tail_16k: '',
    duration_ms: 7,
    attempt: 2,
    bump_to_memory_mib: 1024,
  });
  assert.equal(built.infra_error, false);
  assert.equal(built.stdout_bytes, 2);
});

test('wrapper error maps to fail + infra_error flag (I.terminal_reason=infra_error edge)', () => {
  const built = buildExecEvidence({
    wrapperResponse: { sandbox_id: 's', exit_code: 1, status: 'error', stdout: '', stderr: 'boom', duration_ms: 1 },
  });
  assert.equal(built.evidence.status, 'fail');
  assert.equal(built.infra_error, true);
});

test('cli-sided not-run/unsupported never round-trip the wrapper', () => {
  const notRun = buildCliSidedEvidence({ status: F_STATUS_NOT_RUN, attempt: 1 });
  assert.equal(notRun.evidence.sandbox_id, null);
  assert.equal(notRun.evidence.status, F_STATUS_NOT_RUN);
  assert.equal(notRun.infra_error, false);
  assert.throws(() => buildCliSidedEvidence({ status: 'pass' }));
});

test('error evidence is cli-sided fail with infra_error', () => {
  const built = buildErrorEvidence({ message: 'boom' });
  assert.equal(built.evidence.status, F_STATUS_FAIL);
  assert.equal(built.infra_error, true);
  assert.equal(built.evidence.stderr_tail_16k, 'boom');
});

test('16KiB tail truncation flags exact-limit tails as truncated', () => {
  const small = truncateTo16k('abc');
  assert.equal(small.truncated, false);
  const big = truncateTo16k('x'.repeat(50_000));
  assert.equal(big.truncated, true);
  assert.equal(big.tail.length <= 16 * 1024, true);
  assert.equal(tailIsTruncated('x'.repeat(16 * 1024)), true);
});

test('WRAPPER_TO_F_STATUS constant table is the locked mapping', () => {
  assert.deepEqual(WRAPPER_TO_F_STATUS, { passed: 'pass', failed: 'fail', error: 'fail' });
});