import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, routeFor, OOM_EXIT_CODE, FAILURE_KINDS } from './classifier.mjs';

test('exit code 137 always classifies as OOM (hard kill)', () => {
  const result = classifyFailure({ exit_code: 137, stderr_tail_16k: 'ModuleNotFoundError: No module named numpy' });
  assert.equal(result.kind, FAILURE_KINDS.OOM);
  assert.equal(result.route, 'oom-recovery');
  assert.equal(result.oomDetected, true);
});

test('dependency failures route to install-retry, never the OOM path (AC-8)', () => {
  const result = classifyFailure({ exit_code: 1, stderr_tail_16k: 'ModuleNotFoundError: No module named pandas' });
  assert.equal(result.kind, FAILURE_KINDS.DEPENDENCY);
  assert.equal(result.route, 'install-retry');
  assert.equal(result.oomDetected, false);
});

test('oom text signature without 137 still classifies as OOM', () => {
  const result = classifyFailure({ exit_code: 1, stderr_tail_16k: 'the process was KILLED: out of memory' });
  assert.equal(result.kind, FAILURE_KINDS.OOM);
});

test('generic non-zero exit is a plain failure', () => {
  const result = classifyFailure({ exit_code: 2, stderr_tail_16k: 'assertion failed' });
  assert.equal(result.kind, FAILURE_KINDS.FAILURE);
  assert.equal(result.route, 'generic-failure');
});

test('unknown when nothing signals', () => {
  const result = classifyFailure({ exit_code: null, stderr_tail_16k: '' });
  assert.equal(result.kind, FAILURE_KINDS.UNKNOWN);
});

test('routes are deterministic', () => {
  assert.equal(routeFor('dependency'), 'install-retry');
  assert.equal(routeFor('oom'), 'oom-recovery');
  assert.equal(routeFor('failure'), 'generic-failure');
  assert.equal(OOM_EXIT_CODE, 137);
});