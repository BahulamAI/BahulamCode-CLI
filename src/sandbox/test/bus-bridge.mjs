import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    publishRecord, injectPublisher, RECORDS, EVENTS,
} from '../bus-bridge.mjs';

test('the publish seam uses the injected publisher deterministically and never throws', async () => {
    const collected = [];
    injectPublisher((type, fields) => collected.push({ type, fields }));
    await publishRecord(RECORDS.A_INIT, { probe_url: 'http://127.0.0.1:8090/health' });
    await publishRecord(EVENTS.TOOL_CALL_OUTPUT_CHUNK, { call_id: 'c1', stream: 'stdout', chunk: 'x' });
    assert.equal(collected.length, 2);
    assert.equal(collected[0].type, RECORDS.A_INIT);
    assert.equal(collected[1].type, EVENTS.TOOL_CALL_OUTPUT_CHUNK);
    injectPublisher(null);
});

test('the publish seam degrades without the central bus and never throws', async () => {
    injectPublisher(() => { throw new Error('bus exploded'); });
    const delivered = await publishRecord(RECORDS.B_REGISTRY_ROW, { id: 'x' });
    assert.equal(delivered, false);
    injectPublisher(null);
    // Without the bus module present in this build the seam must still resolve
    // without throwing (missing bus = display-only degradation).
    const missing = await publishRecord(RECORDS.E_SANDBOX, {});
    assert.equal(typeof missing, 'boolean');
});

test('record name constants carry the emission-contract/v1.0 names', () => {
    assert.equal(RECORDS.A_INIT, 'A_init');
    assert.equal(RECORDS.B_REGISTRY_ROW, 'B_registry_row');
    assert.equal(RECORDS.C_AGENT_CARD, 'C_agent_card');
    assert.equal(RECORDS.D_A2A_MESSAGE, 'D_a2a_message');
    assert.equal(RECORDS.E_SANDBOX, 'E_sandbox');
    assert.equal(RECORDS.F_RESULT, 'F_result');
    assert.equal(RECORDS.G_DEP_RECOVERY, 'G_dep_recovery');
    assert.equal(RECORDS.H_OOM, 'H_oom');
    assert.equal(EVENTS.TOOL_CALL_STARTED, 'tool-call.started');
    assert.equal(EVENTS.TOOL_CALL_OUTPUT_CHUNK, 'tool-call.output_chunk');
    assert.equal(EVENTS.DEP_INSTALL_OUTPUT_CHUNK, 'dep.install_output_chunk');
});