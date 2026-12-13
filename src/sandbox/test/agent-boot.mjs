import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { agentCardUrl, probeAgentCard, serveEntryPath, spawnServeProcess, startGeneratedAgents } from '../agent-boot.mjs';

test('agentCardUrl follows the agent-card path convention', () => {
    assert.equal(agentCardUrl({ host: '127.0.0.1', port: 8777 }), 'http://127.0.0.1:8777/.well-known/agent-card.json');
});

test('serveEntryPath resolves inside the cli worktree tree', () => {
    const entry = serveEntryPath();
    assert.ok(entry.endsWith(path.join('src', 'terminal', 'main.mjs')));
    assert.ok(fs.existsSync(entry));
});

test('probeAgentCard: ok on a healthy card, facts only', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            name: 'Bahulam agent:worker',
            skills: [{ id: 'sandbox.exec', name: 'Sandbox execution', tags: ['worker'] }],
            capabilities: { streaming: true },
        }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const card = await probeAgentCard(`http://127.0.0.1:${port}/.well-known/agent-card.json`);
    assert.equal(card.ok, true);
    assert.equal(card.httpStatus, 200);
    assert.equal(card.skills.length, 1);
    assert.equal(card.capabilities.streaming, true);
    await new Promise(resolve => server.close(resolve));
});

test('probeAgentCard: 401 reports unauthenticated without tokens', async () => {
    const server = http.createServer((req, res) => res.writeHead(401).end());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const card = await probeAgentCard(`http://127.0.0.1:${port}/.well-known/agent-card.json`);
    assert.equal(card.ok, false);
    assert.equal(card.httpStatus, 401);
    await new Promise(resolve => server.close(resolve));
});

test('spawnServeProcess refuses a missing agent slug', () => {
    assert.throws(() => spawnServeProcess({ agent: '', port: 1 }), /requires an agent slug/);
});

test('startGeneratedAgents reuses healthy registered agent cards on repeated init', async () => {
    const result = await startGeneratedAgents({
        orchestratorPort: 18777,
        workerPort: 18778,
        probe: async url => ({
            ok: true,
            httpStatus: 200,
            name: new URL(url).port === '18777' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker',
        }),
    });
    assert.equal(result.reused, true);
    assert.equal(result.processes.length, 0);
    assert.deepEqual(result.probes.map(probe => probe.ok), [true, true]);
});
