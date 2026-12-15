import test from 'node:test';
import assert from 'node:assert/strict';
import { startGeneratedAgents } from '../agent-boot.mjs';

const managedCard = (name) => ({ ok: true, httpStatus: 200, name, local: true, managed: true });
const staleCard = (name) => ({ ok: true, httpStatus: 200, name, local: true, managed: false });

test('managed discovery auto-replaces a stale non-managed agent', async () => {
    const workerPort = 40042;
    let workerProbes = 0;
    const terminated = [];
    const spawned = [];

    const probe = async (url) => {
        if (url.includes(String(workerPort))) {
            workerProbes += 1;
            return workerProbes === 1 ? staleCard('Bahulam agent:worker') : managedCard('Bahulam agent:worker');
        }
        return managedCard('Bahulam agent:orchestrator');
    };
    const spawnProcess = (opts) => {
        spawned.push({ agent: opts.agent, port: opts.port });
        return { child: { kill: () => {} }, pid: 7777, agent: opts.agent, port: opts.port };
    };

    const result = await startGeneratedAgents({
        workerPort,
        host: '127.0.0.1',
        extraArgs: ['--local', '--control-plane'],
        probe,
        spawnProcess,
        assertPortsAvailable: async () => {},
        terminateAgent: async (port) => { terminated.push(port); },
        startupTimeoutMs: 1000,
        probeIntervalMs: 10,
    });

    assert.deepEqual(terminated, [workerPort], 'stale worker port must be terminated');
    assert.ok(spawned.some((t) => t.agent === 'worker' && t.port === workerPort), 'worker must be re-spawned');
    assert.equal(result.probes.find((p) => p.agent === 'worker')?.ok, true, 're-spawned worker must probe healthy');
});

test('managed discovery reuses a healthy managed agent without terminating it', async () => {
    const workerPort = 40043;
    const terminated = [];
    const spawned = [];

    const probe = async (url) => {
        if (url.includes(String(workerPort))) return managedCard('Bahulam agent:worker');
        return managedCard('Bahulam agent:orchestrator');
    };
    const spawnProcess = (opts) => {
        spawned.push({ agent: opts.agent, port: opts.port });
        return { child: { kill: () => {} }, pid: 7777, agent: opts.agent, port: opts.port };
    };

    const result = await startGeneratedAgents({
        workerPort,
        host: '127.0.0.1',
        extraArgs: ['--local', '--control-plane'],
        probe,
        spawnProcess,
        assertPortsAvailable: async () => {},
        terminateAgent: async (port) => { terminated.push(port); },
        startupTimeoutMs: 1000,
        probeIntervalMs: 10,
    });

    assert.equal(terminated.length, 0, 'a managed agent must never be terminated');
    assert.equal(spawned.length, 0, 'a managed agent must be reused, not re-spawned');
    assert.equal(result.reused, true);
});

test('a non-local agent still throws (fail-closed --local guard unchanged)', async () => {
    const workerPort = 40044;

    const probe = async (url) => {
        if (url.includes(String(workerPort))) return { ok: true, httpStatus: 200, name: 'Bahulam agent:worker', local: false, managed: false };
        return managedCard('Bahulam agent:orchestrator');
    };

    await assert.rejects(
        () => startGeneratedAgents({
            workerPort,
            host: '127.0.0.1',
            extraArgs: ['--local', '--control-plane'],
            probe,
            spawnProcess: () => { throw new Error('should not spawn'); },
            assertPortsAvailable: async () => {},
            terminateAgent: async () => { throw new Error('should not terminate'); },
            startupTimeoutMs: 1000,
            probeIntervalMs: 10,
        }),
        /without --local/,
    );
});