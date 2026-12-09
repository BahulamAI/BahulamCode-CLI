import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeWorkstationServices } from '../../factory/health.mjs';

test('probeWorkstationServices returns structured probe facts (probe_url/probe_http_status) for the A-record', async () => {
    const results = await probeWorkstationServices({ timeoutMs: 1_500 });
    assert.equal(results.length, 1);
    const probe = results[0];
    assert.equal(probe.name, 'opensandbox (8090)');
    assert.equal(probe.url, 'http://127.0.0.1:8090/health');
    assert.ok('ok' in probe);
    assert.ok('probeHttpStatus' in probe);
    assert.ok('error' in probe);
    // Zone hygiene: the probe result carries no credentials by construction.
    assert.ok(!JSON.stringify(probe).includes('token'));
    assert.ok(!JSON.stringify(probe).includes('Bearer'));
});