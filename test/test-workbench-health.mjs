import assert from 'node:assert/strict';
import http from 'node:http';
import { probeWorkstationServices } from '../src/factory/health.mjs';

const server = http.createServer((_req, res) => {
    res.writeHead(500).end();
});

await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
});

try {
    const { port } = server.address();
    const [probe] = await probeWorkstationServices({ host: '127.0.0.1', port, timeoutMs: 500 });
    assert.equal(probe.ok, true, 'TCP fallback accepts a reachable local service after a non-healthy HTTP response');
    assert.equal(probe.probeHttpStatus, 500);
} finally {
    await new Promise(resolve => server.close(resolve));
}

console.log('Workbench health host fallback test passed.');
