import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translateWrapperStatus, terminalReasonFor, TYPED_STATUS_VALUES, WRAPPER_STATUS_VALUES } from '../typed-status-bridge.mjs';

test('typed-status mapping matches the locked typed-status/v1 table', async () => {
    assert.equal(await translateWrapperStatus('passed'), 'pass');
    assert.equal(await translateWrapperStatus('failed'), 'fail');
    assert.equal(await translateWrapperStatus('error'), 'fail');
    assert.equal(await translateWrapperStatus('not-run'), 'not-run');
    assert.equal(await translateWrapperStatus('unsupported'), 'unsupported');
    await assert.rejects(() => translateWrapperStatus('bogus'), /Unknown wrapper ExecStatus/);
});

test('terminal-reason edge: only wrapper error classifies as infra_error', () => {
    assert.equal(terminalReasonFor('error'), 'infra_error');
    assert.equal(terminalReasonFor('passed'), null);
    assert.equal(terminalReasonFor('failed'), null);
});

test('the typed value set is exactly the locked F.status set', () => {
    assert.deepEqual([...TYPED_STATUS_VALUES], ['pass', 'fail', 'not-run', 'unsupported']);
    assert.deepEqual([...WRAPPER_STATUS_VALUES], ['passed', 'failed', 'error']);
});