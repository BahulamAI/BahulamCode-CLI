import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileInstalledAgent, loadCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { ensureWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';
import { startDemoMcp } from './fixtures/compiled-mcp-demo.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const approvedIds = ['builtin.read_file', 'mcp.demo.hello'];

test('compiled A2A worker permits scoped built-in and MCP calls and rejects other tools and paths', async t => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-tool-bindings-'));
    const cwd = process.cwd();
    const previous = Object.fromEntries(['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'B0_TOKEN'].map(key => [key, process.env[key]]));
    const servers = [];
    t.after(async () => {
        process.chdir(cwd);
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(dir, { recursive: true, force: true });
    });
    const repo = path.join(dir, 'repo');
    const home = path.join(dir, 'home');
    const factory = path.join(home, 'factory');
    await fs.mkdir(repo);
    await fs.mkdir(factory, { recursive: true });
    await fs.writeFile(path.join(repo, 'fixture.txt'), 'Allowed repository evidence.');
    await fs.writeFile(path.join(dir, 'outside.txt'), 'Outside the project.');
    await fs.writeFile(path.join(repo, 'instructions.md'), 'Call exactly the requested tool.');
    await fs.writeFile(path.join(repo, 'worker.yaml'), [
        'apiVersion: agents.bahulam.ai/v1', 'kind: Agent', 'metadata: { id: project.fixture, version: 1, name: Fixture }',
        'spec:', '  role: specialist', '  instructions: ./instructions.md',
        '  model: { policy: platform-default, route: platform }',
        '  tools: { allow: [builtin.read_file, mcp.demo.hello] }',
        '  execution: { kind: a2a, root: ., access: read-only }', '  limits: { max_turns: 3, timeout_seconds: 30 }',
        '  runtime: { capabilities: [streaming] }',
    ].join('\n'));

    const fixture = await startDemoMcp();
    servers.push(fixture.server);
    await fs.writeFile(path.join(factory, 'compiled-mcp.json'), JSON.stringify({
        servers: { demo: { url: fixture.url, name: 'compiled-mcp-fixture', tools: ['hello'] } },
    }));
    const offers = [];
    const gateway = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { messages, tools } = JSON.parse(raw);
        offers.push(tools.map(tool => tool.function.name));
        const last = messages.at(-1);
        const scenarios = {
            'Read fixture': ['builtin__read_file', { path: 'fixture.txt' }],
            'Read outside': ['builtin__read_file', { path: '../outside.txt' }],
            'Call MCP greeting': ['mcp__demo__hello', { name: 'Sunitha' }],
            'Call unapproved MCP': ['mcp__demo__other', { name: 'Sunitha' }],
            'Call unapproved shell': ['shell', {}],
        };
        const message = last.role === 'tool' ? { content: last.content } : {
            tool_calls: [{ id: 'fixture-call', type: 'function', function: {
                name: scenarios[last.content][0], arguments: JSON.stringify(scenarios[last.content][1]),
            } }],
        };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
    });
    servers.push(gateway);
    process.env.BAHULAM_HOME = home;
    process.env.BAHULAM_GATEWAY_URL = 'http://127.0.0.1:' + await listen(gateway) + '/v1';
    process.env.B0_TOKEN = 'fixture-token';
    ensureWorkbenchPeerToken();
    const compiled = await compileInstalledAgent({ cwd: repo, source: 'worker.yaml', approvedIds });
    await assert.rejects(loadCompiledAgent({ cwd: repo, artifact: compiled.artifact, approvedIds: ['builtin.read_file'] }), /no registered provider/);
    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);
    const endpoint = 'http://127.0.0.1:' + port + '/.well-known/agent-card.json';
    await fs.writeFile(path.join(factory, 'agent-registry.json'), JSON.stringify({
        agents: [{ id: compiled.agentId, agent_slug: compiled.agentId, kind: 'repository',
            project_root: await fs.realpath(repo), access: 'read-only', agent_card_url: endpoint }],
    }));
    process.chdir(repo);
    servers.push(await runA2AServer({ local: true, port, agentSpec: compiled.artifact, approvedTools: approvedIds, emit() {} }));
    const send = task => RemoteTriggerTool.call({ endpoint, task, protocol: 'a2a', timeout: 15000 });
    assert.match(await send('Read fixture'), /Allowed repository evidence/);
    assert.match(await send('Read outside'), /outside the compiled repository root/);
    assert.match(await send('Call MCP greeting'), /MCP hello, Sunitha!/);
    assert.match(await send('Call unapproved MCP'), /not allowed/);
    assert.match(await send('Call unapproved shell'), /not allowed/);
    assert.deepEqual(fixture.calls, ['hello']);
    assert.ok(offers.every(offer => JSON.stringify(offer) === JSON.stringify(['builtin__read_file', 'mcp__demo__hello'])));

    // Exercise HTTPS credential policy with a mocked transport and the real MCP fixture.
    const httpsUrl = 'https://mcp.example.test/mcp';
    await fs.writeFile(path.join(factory, 'compiled-mcp.json'), JSON.stringify({
        servers: { demo: { url: httpsUrl, name: 'compiled-mcp-fixture', tools: ['hello'], tokenEnv: 'TEST_MCP_APPROVAL_TOKEN' } },
    }));
    const args = { cwd: repo, source: 'worker.yaml', approvedIds, dryRun: true };
    await assert.rejects(compileInstalledAgent(args), /credential reference is unset/);
    const plainFetch = globalThis.fetch;
    const token = 'test-fixture-bearer-token';
    const previousToken = process.env.TEST_MCP_APPROVAL_TOKEN;
    process.env.TEST_MCP_APPROVAL_TOKEN = token;
    t.after(() => {
        if (previousToken === undefined) delete process.env.TEST_MCP_APPROVAL_TOKEN;
        else process.env.TEST_MCP_APPROVAL_TOKEN = previousToken;
    });
    const remoteRequests = [];
    t.mock.method(globalThis, 'fetch', (input, init) => {
        if (String(input) !== httpsUrl) return plainFetch(input, init);
        remoteRequests.push({ authorization: new Headers(init.headers).get('authorization'), redirect: init.redirect });
        return plainFetch(fixture.url, init);
    });
    const remote = await compileInstalledAgent(args);
    assert.equal(remote.json.includes(token), false);
    const runtime = await loadCompiledAgent({ cwd: repo, json: remote.json, approvedIds });
    const result = await runtime.executor.execute('mcp__demo__hello', { name: 'Remote' });
    assert.match(result.output, /MCP hello, Remote!/);
    assert.ok(remoteRequests.length > 0);
    assert.ok(remoteRequests.every(request => request.authorization === 'Bearer ' + token && request.redirect === 'error'));
});
