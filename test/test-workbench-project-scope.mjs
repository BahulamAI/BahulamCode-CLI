import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';
import { ensureWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { selectSessionRegistry, resolveWorkerScope } from '../src/workbench/session-scope.mjs';
import { LocalAgent } from '../src/core/local-agent.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });

test('session inventory excludes old workspaces and rejects caller-invented destinations', () => {
    const registry = [{ id: 'orchestrator' },
        { id: 'current', kind: 'repository', project_hash: 'a', project_root: '/current', agent_card_url: 'http://127.0.0.1:1234/card' },
        { id: 'old', kind: 'repository', project_hash: 'b', project_root: '/old', agent_card_url: 'http://127.0.0.1:4321/card' }];
    assert.deepEqual(selectSessionRegistry([{ hash: 'a' }], registry).map(row => row.id), ['orchestrator', 'current']);
    assert.equal(resolveWorkerScope(['current'], registry)[0].endpoint, registry[1].agent_card_url);
    assert.throws(() => resolveWorkerScope(['invented'], registry), /not registered/);
    assert.throws(() => resolveWorkerScope(['current', 'current'], registry), /Invalid/);
    assert.throws(() => resolveWorkerScope([], registry), /Invalid/);
});

test('custom local agent prompts retain runtime project IDs without mutating the supplied context', () => {
    const agent = new LocalAgent({ apiKey: 'fixture', systemPromptOverride: 'Custom repository instructions.' });
    const context = { project_resources: [{ project_id: '123456789abc', root: '/fixture', name: 'fixture' }],
        project_context: { prompt_block: 'AGENTS instructions.' } };
    const prompt = agent._buildSystemPrompt(context);
    assert.match(prompt, /Custom repository instructions/);
    assert.match(prompt, /"project_id":"123456789abc"/);
    assert.match(prompt, /not tool project_id/);
    assert.equal(context.project_context.prompt_block, 'AGENTS instructions.');
});

test('session-scoped A2A uses registered tool IDs, reads Compose, and isolates concurrent workspaces', { timeout: 30000 }, async t => {
    const originalCwd = process.cwd(); const originalEnv = { ...process.env };
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-project-scope-'));
    const servers = []; const entries = []; const observed = []; const fixtureErrors = [];
    t.after(async () => {
        process.chdir(originalCwd);
        for (const key of ['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'B0_TOKEN', 'BAHULAM_SKIP_AUTO_REGISTER']) {
            if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
        }
        await Promise.all(servers.map(close));
        await fs.rm(home, { recursive: true, force: true });
    });
    process.env.BAHULAM_HOME = home; process.env.B0_TOKEN = 'project-scope-fixture';
    process.env.BAHULAM_SKIP_AUTO_REGISTER = 'true'; // Serve must still explicitly register its declared root.
    ensureWorkbenchPeerToken();
    const toolCall = (name, args) => ({ tool_calls: [{ id: 'call-' + name, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] });
    const gateway = createServer(async (req, res) => {
        try {
            let raw = ''; for await (const part of req) raw += part;
            const { messages, tools = [] } = JSON.parse(raw);
            const system = messages.find(message => message.role === 'system')?.content || '';
            const instruction = messages.find(message => message.role === 'user')?.content || '';
            const last = messages.at(-1); let message;
            if (tools.some(tool => tool.function.name === 'RemoteTrigger')) {
                assert.ok(!tools.some(tool => tool.function.name === 'read_file'));
                assert.ok(!tools.some(tool => tool.function.name === 'search_code'));
                assert.match(system, /Local A2A tasks do not depend on the Control Plane/);
                const inventory = JSON.parse(system.split('\n').find(line => line.startsWith('[{"agent_id":')));
                assert.equal(inventory.length, 1);
                observed.push({ kind: 'coordinator', instruction, inventory });
                if (last.role === 'tool') message = { content: last.content };
                else message = toolCall('RemoteTrigger', { endpoint: instruction === 'reject-stale'
                    ? entries.find(row => row.id === 'repo-b').agent_card_url : inventory[0].endpoint,
                    task: instruction });
            } else {
                const resources = JSON.parse(system.split('\n').find(line => line.startsWith('[{"project_id":')));
                assert.equal(resources.length, 1);
                const resource = resources[0];
                const expectedId = createHash('sha256').update(resource.root).digest('hex').slice(0, 12);
                assert.equal(resource.project_id, expectedId);
                observed.push({ kind: 'worker', root: resource.root });
                if (last.role !== 'tool') message = toolCall('list_files', { project_id: resource.project_id, pattern: 'docker-compose.yml' });
                else if (last.tool_call_id === 'call-list_files') {
                    assert.match(last.content, /docker-compose.yml/);
                    assert.doesNotMatch(last.content, /Unknown project_id/);
                    message = toolCall('read_file', { project_id: resource.project_id, path: 'docker-compose.yml' });
                } else {
                    assert.match(last.content, /services:/);
                    message = { content: `Verified Compose in ${path.basename(resource.root)}: ${last.content}` };
                }
            }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
        } catch (error) { fixtureErrors.push(error); res.writeHead(500); res.end('Fixture assertion failed'); }
    });
    servers.push(gateway);
    process.env.BAHULAM_GATEWAY_URL = `http://127.0.0.1:${await listen(gateway)}/v1`;
    for (const id of ['orchestrator', 'repo-a', 'repo-b']) {
        const root = await fs.mkdir(path.join(home, id), { recursive: true }).then(() => fs.realpath(path.join(home, id)));
        const profiles = path.join(root, '.bahulam', 'agents'); await fs.mkdir(profiles, { recursive: true });
        const slug = id === 'orchestrator' ? 'orchestrator' : 'worker';
        await fs.writeFile(path.join(profiles, slug + '.json'), JSON.stringify({ name: slug,
            prompt: 'Follow repository instructions.', tools: slug === 'worker' ? ['list_files', 'read_file']
                : ['read_file', 'search_code', 'RemoteTrigger'], max_iterations: 6 }));
        if (slug === 'worker') await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:\n  ${id}:\n    image: fixture:local\n`);
        const reservation = createServer(); const port = await listen(reservation); await close(reservation);
        entries.push({ id, kind: slug === 'worker' ? 'repository' : 'orchestrator', agent_slug: slug,
            project_root: root, project_hash: createHash('sha256').update(root).digest('hex').slice(0, 16),
            port, agent_card_url: `http://127.0.0.1:${port}/.well-known/agent-card.json` });
    }
    await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({ agents: entries }));
    for (const entry of entries) {
        process.chdir(entry.project_root);
        servers.push(await runA2AServer({ agent: entry.agent_slug, port: entry.port, local: true, emit() {} }));
    }
    const send = input => RemoteTriggerTool.call({ endpoint: entries[0].agent_card_url, protocol: 'a2a', timeout: 8000, ...input });
    const [a, b] = await Promise.all([
        send({ task: 'inspect-a', workerIds: ['repo-a'] }), send({ task: 'inspect-b', workerIds: ['repo-b'] }),
    ]);
    assert.deepEqual(fixtureErrors, []);
    assert.match(a, /Verified Compose in repo-a/); assert.doesNotMatch(a, /Verified Compose in repo-b/);
    assert.match(b, /Verified Compose in repo-b/); assert.doesNotMatch(b, /Verified Compose in repo-a/);
    const workerCalls = observed.filter(row => row.kind === 'worker').length;
    assert.match(await send({ task: 'reject-stale', workerIds: ['repo-a'] }), /outside this Workbench session/);
    assert.equal(observed.filter(row => row.kind === 'worker').length, workerCalls);
    assert.match(await send({ task: 'explicit stale', workerIds: ['repo-a'], delegateTo: 'repo-b' }), /outside this Workbench session/);
    assert.equal(observed.filter(row => row.kind === 'worker').length, workerCalls);
    assert.match(await send({ task: 'invented', workerIds: ['not-registered'] }), /not registered/);
    assert.deepEqual(fixtureErrors, []);
});
