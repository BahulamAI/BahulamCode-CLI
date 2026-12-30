import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSetup } from '../../factory/setup.mjs';
import { orchestratorAgentPort, withWorkbenchRoutes } from '../../factory/workbench-routes.mjs';
import { startWorkbenchAgents } from '../discover.mjs';

const env = { BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT: '8877' };

test('reinitialization moves the existing registry and startup command to the configured port', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-port-'));
    const keys = ['BAHULAM_HOME', 'BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT'];
    const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
        process.env.BAHULAM_HOME = path.join(tmp, 'home');
        delete process.env.BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT;
        const cwd = path.join(tmp, 'repo');
        fs.mkdirSync(cwd);
        await runSetup({ cwd, composeDir: null, env: {} });
        process.env.BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT = '8877';
        const result = await runSetup({ cwd, composeDir: null, env: {} });
        assert.equal(result.orchestratorPort, 8877);
        const registry = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'factory', 'agent-registry.json')));
        const orchestrator = registry.agents.find(row => row.id === 'orchestrator');
        assert.equal(new URL(orchestrator.agent_card_url).port, '8877');
        assert.equal(new URL(orchestrator.routes.local).port, '8877');
        assert.equal(new URL(orchestrator.routes.managed).port, '8778');
    } finally {
        for (const key of keys) {
            if (before[key] === undefined) delete process.env[key];
            else process.env[key] = before[key];
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('override replaces an existing orchestrator route without changing the managed route or workers', () => {
    const row = {
        id: 'orchestrator', kind: 'orchestrator', workbench_mode: 'local',
        agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json',
        routes: {
            local: 'http://127.0.0.1:8777/.well-known/agent-card.json',
            managed: 'http://127.0.0.1:8778/.well-known/agent-card.json',
        },
    };
    const selected = withWorkbenchRoutes(row, 'local', { env });
    assert.equal(new URL(selected.agent_card_url).port, '8877');
    assert.equal(selected.routes.managed, row.routes.managed);
    const worker = { id: 'repo-test', kind: 'repository', project_hash: '0123456789abcdef' };
    assert.deepEqual(withWorkbenchRoutes(worker, 'local', { env }), withWorkbenchRoutes(worker, 'local', { env: {} }));
    assert.equal(orchestratorAgentPort('managed', { env }), 8778);
    assert.equal(orchestratorAgentPort('local', { env: {} }), 8777);
});

test('invalid overrides fail instead of silently using a conflicting default', () => {
    for (const value of ['', '0', '80', '65536', '8877x', '8877.5']) {
        assert.throws(() => orchestratorAgentPort('local', {
            env: { BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT: value },
        }), /must be an integer between/);
    }
});

test('discovery probes and reuses the configured port, never the default listener', async () => {
    const urls = [];
    const agents = await startWorkbenchAgents([], {
        env,
        probe: async url => {
            urls.push(url);
            return { ok: true, name: 'Bahulam agent:orchestrator', local: true };
        },
    });
    assert.equal(agents.orchestrator.port, 8877);
    assert.equal(agents.allHealthy, true);
    assert.deepEqual(agents.pids, []);
    assert.ok(urls.length > 0);
    assert.ok(urls.every(url => new URL(url).port === '8877'));
});
