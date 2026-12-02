import http from 'node:http';
import net from 'node:net';

/**
 * Step 3.5: fail-closed health verification. Any unhealthy dependency blocks
 * "workstation ready". HTTP GET first; falls back to TCP connect on non-HTTP.
 */
export async function verifyWorkstationHealth({ timeoutMs = 15_000 } = {}) {
    const probes = [
        { name: 'opensandbox (8090)', url: 'http://127.0.0.1:8090/healthz', port: 8090 },
        { name: 'a2a setup-agent (9101)', url: 'http://127.0.0.1:9101/.well-known/agent-card.json', port: 9101 },
        { name: 'a2a builder-agent (9102)', url: 'http://127.0.0.1:9102/.well-known/agent-card.json', port: 9102 },
    ];
    const results = await Promise.all(probes.map(p => probe(p, timeoutMs)));
    const failures = results.filter(r => !r.ok);
    if (failures.length) {
        const detail = failures.map(f => `  ✗ ${f.name}: ${f.error}`).join('\n');
        throw new Error(`Workstation health check FAILED:\n${detail}`);
    }
    return results.map(r => ({ name: r.name, ok: true }));
}

function probe({ name, url, port }, timeoutMs) {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            resolve({ name, ok: false, error: `timeout after ${timeoutMs}ms` });
        }, timeoutMs);
        const done = (ok, error) => {
            clearTimeout(timer);
            resolve({ name, ok, error });
        };
        const req = http.get(url, res => {
            res.resume();
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 500) {
                done(true);
            } else {
                fallbackTcp(port, timeoutMs).then(ok => done(ok, ok ? undefined : `HTTP ${res.statusCode}`));
            }
        });
        req.on('error', () => {
            fallbackTcp(port, timeoutMs).then(ok => done(ok, ok ? undefined : 'connection refused'));
        });
    });
}

function fallbackTcp(port, timeoutMs) {
    return new Promise(resolve => {
        const sock = net.connect({ host: '127.0.0.1', port }, () => {
            sock.destroy();
            resolve(true);
        });
        sock.on('error', () => resolve(false));
        sock.setTimeout(timeoutMs, () => {
            sock.destroy();
            resolve(false);
        });
    });
}