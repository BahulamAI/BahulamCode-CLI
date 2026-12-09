import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preflightGatewayAndToken } from '../gateway-preflight.mjs';

const SECRET = 'tok_deadbeef00000000000000000000000000000000';

test('gateway preflight records RESULTS only — token value never surfaces', async () => {
    const fetchImpl = async (url, opts) => {
        assert.equal(opts.method, 'GET');
        assert.equal(url, 'http://127.0.0.1:8080/v1/models');
        return { status: 200 };
    };
    const result = await preflightGatewayAndToken({ gatewayUrl: 'http://127.0.0.1:8080/v1', token: SECRET, fetchImpl });
    assert.equal(result.gatewayReachable, true);
    assert.equal(result.gatewayHttpStatus, 200);
    assert.equal(result.tokenPresent, true);
    assert.equal(result.tokenValid, true);
    assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('401 token probe records invalid without leaking the value', async () => {
    const responses = [200, 401];
    const fetchImpl = async () => ({ status: responses.shift() });
    const result = await preflightGatewayAndToken({ gatewayUrl: 'http://127.0.0.1:8080', token: SECRET, fetchImpl });
    assert.equal(result.gatewayReachable, true);
    assert.equal(result.tokenValid, false);
    assert.equal(result.tokenProbeHttpStatus, 401);
    assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('unreachable gateway records a result, never a throw', async () => {
    const fetchImpl = async () => { throw Object.assign(new Error('ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } }); };
    const result = await preflightGatewayAndToken({ gatewayUrl: 'http://127.0.0.1:59999', token: SECRET, fetchImpl });
    assert.equal(result.gatewayReachable, false);
    assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('missing token reports tokenPresent=false and skips the validity probe', async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => { calls.push({ url, headers: opts.headers }); return { status: 200 }; };
    const result = await preflightGatewayAndToken({ gatewayUrl: 'http://127.0.0.1:8080', token: null, fetchImpl });
    assert.equal(result.tokenPresent, false);
    assert.equal(result.tokenValid, false);
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].headers);
});

test('gatewayUrl without a /v1 suffix gets the /v1/models probe path', async () => {
    let probed = '';
    const fetchImpl = async url => { probed = url; return { status: 200 }; };
    await preflightGatewayAndToken({ gatewayUrl: 'http://127.0.0.1:8080', token: 't1', fetchImpl });
    assert.equal(probed, 'http://127.0.0.1:8080/v1/models');
});