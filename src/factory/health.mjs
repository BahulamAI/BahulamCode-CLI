import http from 'node:http';
import net from 'node:net';
import { DEFAULT_OPENSANDBOX_HOST_PORT } from './compose.mjs';

/**
 * Step 3.5: fail-closed health verification for the local OpenSandbox service.
 * npm A2A agents are started separately with `bahulam serve` and are not
 * managed by the workstation Compose stack.
 *
 * Structured probe facts (probe_url / probe_http_status) feed the A-record
 * (GAP-01) and the `workbench status` surface.
 */

export async function verifyWorkstationHealth({ timeoutMs = 15_000, port = DEFAULT_OPENSANDBOX_HOST_PORT, host = '127.0.0.1' } = {}) {
    const results = await probeWorkstationServices({ timeoutMs, port, host });
    const failures = results.filter(r => !r.ok);
    if (failures.length) {
        const detail = failures.map(f => `  ✗ ${f.name}: ${f.error}`).join('\n');
        throw new Error(`Workstation health check FAILED:\n${detail}`);
    }
    return results.map(({ name, ok }) => ({ name, ok }));
}

/** Probe every workstation service; results only (no credentials ever surface). */
export async function probeWorkstationServices({ timeoutMs = 15_000, port = DEFAULT_OPENSANDBOX_HOST_PORT, host = '127.0.0.1' } = {}) {
    const probes = [
        { name: `opensandbox (${host}:${port})`, url: `http://${host}:${port}/health`, port, host },
    ];
    const results = await Promise.all(probes.map(p => probe(p, timeoutMs)));
    return results.map(r => ({
        name: r.name,
        ok: r.ok,
        url: r.url,
        probeHttpStatus: r.httpStatus ?? null,
        error: r.error ?? null,
    }));
}

function probe({ name, url, port, host }, timeoutMs) {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            resolve({ name, ok: false, error: `timeout after ${timeoutMs}ms`, httpStatus: null, url });
        }, timeoutMs);
        const done = (ok, error, httpStatus) => {
            clearTimeout(timer);
            resolve({ name, ok, error, httpStatus, url });
        };
        const req = http.get(url, res => {
            res.resume();
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 500) {
                done(true, undefined, res.statusCode);
            } else {
                fallbackTcp(port, timeoutMs, host).then(ok => done(ok, ok ? undefined : `HTTP ${res.statusCode}`, ok ? res.statusCode : null));
            }
        });
        req.on('error', () => {
            fallbackTcp(port, timeoutMs, host).then(ok => done(ok, ok ? undefined : 'connection refused', null));
        });
    });
}

function fallbackTcp(port, timeoutMs, host) {
    return new Promise(resolve => {
        const sock = net.connect({ host, port }, () => {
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
