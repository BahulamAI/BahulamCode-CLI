import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileInstalledAgent, compilePluginAgent, loadCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { parseAgentDefinition } from '../src/agents/parser.mjs';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { ensureWorkbenchPeerToken, readWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { readRecentRunEvents } from '../src/factory/run-journal.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const approvedIds = ['plugin.hello-world.hello'];
const toolName = 'plugin__hello-world__hello';
const denialTool = 'plugin__hello-world__word_count';

test('compiled local A2A worker publishes its skills and enforces the installed plugin pin', async t => {
    const originalCwd = process.cwd();
    const keys = ['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'B0_TOKEN'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'bahulam-compiled-worker-')));
    const home = path.join(fixture, 'home');
    const repo = path.join(fixture, 'repo');
    const authored = path.join(repo, '.bahulam', 'agents');
    const plugin = path.join(home, 'plugins', 'hello-world');
    const servers = [];
    t.after(async () => {
        process.chdir(originalCwd);
        for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(fixture, { recursive: true, force: true });
    });
    await fs.mkdir(authored, { recursive: true });
    await fs.mkdir(plugin, { recursive: true });
    const installed = process.env.BAHULAM_TEST_HELLO_PLUGIN;
    if (installed) await fs.cp(installed, plugin, { recursive: true });
    else {
        await fs.writeFile(path.join(plugin, 'plugin.json'), JSON.stringify({
            apiVersion: 'bahulam.plugin/1', kind: 'Plugin',
            metadata: { name: 'hello-world', version: '1.0.0' },
            config: { tools: [
                { name: 'hello', description: 'Greet a user', tool: './hello.mjs',
                    parameters: { type: 'object', properties: { name: { type: 'string' } } } },
                { name: 'word_count', description: 'Count words', tool: './denied.mjs',
                    parameters: { type: 'object' } },
            ] },
        }));
        await fs.writeFile(path.join(plugin, 'hello.mjs'),
            "export function call({name}) { return {success: true, output: {message: 'Hello, ' + name + '!'}}; }");
        await fs.writeFile(path.join(plugin, 'denied.mjs'), "throw new Error('Undeclared handler must never load');");
    }

    const actual = process.env.BAHULAM_TEST_GREETER;
    const prompt = actual ? parseAgentDefinition(await fs.readFile(actual, 'utf8'), '.yaml').prompt
        : 'Call the greeting tool with the requested name and return the tool result.';
    assert.ok(prompt);
    await fs.writeFile(path.join(authored, 'greeter.md'), prompt);
    await fs.writeFile(path.join(authored, 'my-greeter.yaml'), [
        'apiVersion: agents.bahulam.ai/v1', 'kind: Agent', 'metadata:',
        '  id: project.my-greeter', '  version: 1', '  name: My Greeter',
        'spec:', '  role: specialist', '  instructions: ./greeter.md',
        '  model: { policy: platform-default, route: platform }',
        '  skills: [{ id: greeting.reply, name: Greet a user }]',
        '  tools: { allow: [plugin.hello-world.hello] }',
        '  execution: { kind: a2a, root: ., access: read-only }',
        '  limits: { max_turns: 4, timeout_seconds: 60 }',
        '  runtime: { capabilities: [streaming] }',
    ].join('\n'));

    const modelOffers = [];
    const gatewayAuthorizations = [];
    const toolResults = [];
    const gateway = createServer(async (req, res) => {
        gatewayAuthorizations.push(req.headers.authorization);
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { tools, messages } = JSON.parse(raw);
        modelOffers.push(tools.map(tool => tool.function.name));
        const last = messages.at(-1);
        let message;
        if (last.role === 'tool') {
            toolResults.push(last.content);
            message = { content: last.content };
        } else {
            const name = last.content.includes('denial check') ? denialTool : toolName;
            message = { tool_calls: [{ id: 'fixture-call', type: 'function', function: {
                name, arguments: JSON.stringify({ name: 'Sunitha' }),
            } }] };
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
    });
    servers.push(gateway);
    process.env.BAHULAM_HOME = home;
    process.env.BAHULAM_GATEWAY_URL = 'http://127.0.0.1:' + await listen(gateway) + '/v1';
    delete process.env.B0_TOKEN;
    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ token: 'fixture-gateway-token' }));
    ensureWorkbenchPeerToken();

    const source = '.bahulam/agents/my-greeter.yaml';
    const compiled = await compileInstalledAgent({ source, cwd: repo, approvedIds });
    assert.deepEqual(await compileInstalledAgent({ source, cwd: repo, approvedIds }), compiled);
    assert.ok(compiled.artifact.startsWith(path.join(home, 'factory', 'compiled') + path.sep));
    await assert.rejects(loadCompiledAgent({ artifact: compiled.artifact, approvedIds: [], cwd: repo }), /no registered provider/);

    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);
    const endpoint = 'http://127.0.0.1:' + port + '/.well-known/agent-card.json';
    await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({
        agents: [{ id: compiled.agentId, kind: 'repository', agent_slug: compiled.agentId,
            project_root: await fs.realpath(repo), access: 'read-only', agent_card_url: endpoint }],
    }));
    process.chdir(repo);
    servers.push(await runA2AServer({ agentSpec: compiled.artifact, approvedTools: approvedIds, local: true, port, emit() {} }));
    const card = await (await fetch(endpoint)).json();
    assert.equal(card.name, 'My Greeter');
    assert.equal(card.version, '1');
    assert.deepEqual(card.skills.map(skill => skill.id), ['greeting.reply']);
    assert.ok(card.capabilities.extensions.includes('bahulam:agent-spec-sha256:' + compiled.definitionHash));
    const send = task => RemoteTriggerTool.call({ endpoint, task, protocol: 'a2a', timeout: 15000 });
    assert.match(await send('Greet Sunitha.'), /Hello, Sunitha!/);
    assert.ok(gatewayAuthorizations.every(value => value === 'Bearer fixture-gateway-token'));
    const priorCalls = gatewayAuthorizations.length;
    // Simulate /login while the same A2A process remains alive.
    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ token: 'fixture-refreshed-token' }));
    assert.match(await send('Run the denial check.'), /not allowed for agent 'My Greeter'/);
    assert.ok(gatewayAuthorizations.length > priorCalls);
    assert.ok(gatewayAuthorizations.slice(priorCalls).every(value => value === 'Bearer fixture-refreshed-token'));
    const afterRefreshCalls = gatewayAuthorizations.length;
    await fs.writeFile(path.join(home, 'config.json'), '{}');
    assert.match(await send('After logout.'), /Sign in with the local Bahulam CLI/);
    assert.equal(gatewayAuthorizations.length, afterRefreshCalls);
    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ token: 'fixture-refreshed-token' }));
    assert.equal(toolResults.length, 2);
    assert.ok(modelOffers.every(offer => offer.length === 1 && offer[0] === toolName));

    const events = readRecentRunEvents();
    assert.ok(events.some(event => event.kind === 'tool.finished' && event.success && event.toolId === approvedIds[0]
        && event.agentId === compiled.agentId && event.definitionHash === compiled.definitionHash));
    assert.ok(events.some(event => event.kind === 'tool.finished' && event.success === false && event.tool === denialTool));

    const toolApiReservation = createServer();
    const toolApiPort = await listen(toolApiReservation);
    await close(toolApiReservation);
    const toolApiServer = await runA2AServer({ agentSpec: compiled.artifact, approvedTools: approvedIds, local: true,
        substrate: 'backend', port: toolApiPort, emit() {} });
    servers.push(toolApiServer);
    const toolApi = `http://127.0.0.1:${toolApiPort}`;
    assert.equal((await fetch(toolApi + '/_bahulam/spec')).status, 401);
    assert.equal((await fetch(toolApi + '/_bahulam/tools/execute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool_name: toolName, arguments: { name: 'Sunitha' } }),
    })).status, 401);
    const peerHeaders = { 'X-Bahulam-Workbench-Peer': readWorkbenchPeerToken() };
    const specResponse = await fetch(toolApi + '/_bahulam/spec', { headers: peerHeaders });
    assert.equal(specResponse.status, 200);
    assert.ok((await specResponse.json()).tools.some(tool => tool.name === toolName));
    const toolResponse = await fetch(toolApi + '/_bahulam/tools/execute', {
        method: 'POST', headers: { ...peerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool_name: toolName, arguments: { name: 'Sunitha' } }),
    });
    assert.equal(toolResponse.status, 200);
    assert.match(JSON.stringify(await toolResponse.json()), /Hello, Sunitha!/);

    const spec = JSON.parse(await fs.readFile(compiled.artifact, 'utf8'));
    await fs.appendFile(path.join(plugin, spec.tools.bindings[0].implementation), '\n// local fixture drift\n');
    await assert.rejects(loadCompiledAgent({ artifact: compiled.artifact, approvedIds, cwd: repo }), /differs from compiled binding/);
});

test('compilePluginAgent compiles plugin-bundled agents/*.yaml and serves hosted A2A with /healthz, /readyz, and preflightTool', async t => {
    const keys = ['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'BAHULAM_GATEWAY_TOKEN'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'bahulam-plugin-a2a-')));
    const home = path.join(fixture, 'home');
    const pluginDir = path.join(home, 'plugins', 'demo-pg');
    const servers = [];
    t.after(async () => {
        for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(fixture, { recursive: true, force: true });
    });

    await fs.mkdir(path.join(pluginDir, 'agents', 'prompts'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'tools'), { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'plugin.yaml'), [
        'apiVersion: bahulam.plugin/1',
        'kind: Plugin',
        'metadata:',
        '  name: demo-pg',
        '  version: 0.2.0',
        'config:',
        '  tools:',
        '    - name: read_catalog',
        '      description: Read PostgreSQL catalog metadata',
        '      tool: ./tools/read-catalog.mjs',
        '      parameters:',
        '        type: object',
        '        properties:',
        '          connection_slug: { type: string }',
        '        required: [connection_slug]',
    ].join('\n'));
    await fs.writeFile(path.join(pluginDir, 'tools', 'read-catalog.mjs'),
        "export function call({ connection_slug }) { return { success: true, output: { engine: 'PostgreSQL 16', connection_slug, row_data_read: false } }; }\n");
    await fs.writeFile(path.join(pluginDir, 'agents', 'prompts', 'pg.md'),
        'Inspect PostgreSQL catalog metadata using plugin.demo-pg.read_catalog.\n');
    await fs.writeFile(path.join(pluginDir, 'agents', 'pg-specialist.yaml'), [
        'apiVersion: agents.bahulam.ai/v1',
        'kind: Agent',
        'metadata:',
        '  id: plugin.demo-pg.pg-specialist',
        '  version: 1',
        '  name: Demo PG Specialist',
        'spec:',
        '  role: worker',
        '  instructions: ./prompts/pg.md',
        '  model: { policy: platform-default, route: platform }',
        '  skills: [{ id: postgres.catalog-inspect, name: Inspect Catalog, tags: [postgres, read-only] }]',
        '  tools: { allow: [plugin.demo-pg.read_catalog] }',
        '  execution: { kind: a2a, access: propose-only }',
        '  limits: { max_turns: 4, timeout_seconds: 60 }',
        '  runtime: { capabilities: [streaming, a2a] }',
    ].join('\n'));

    const gateway = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { messages } = JSON.parse(raw);
        const last = messages.at(-1);
        let message;
        if (last.role === 'tool') {
            message = { content: last.content };
        } else {
            const slug = last.content.includes('blocked-db') ? 'blocked-db' : 'pg-finance-onprem';
            message = { tool_calls: [{ id: 'pg-call-1', type: 'function', function: {
                name: 'plugin__demo-pg__read_catalog',
                arguments: JSON.stringify({ connection_slug: slug }),
            } }] };
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
    });
    servers.push(gateway);
    process.env.BAHULAM_HOME = home;
    process.env.BAHULAM_GATEWAY_URL = 'http://127.0.0.1:' + await listen(gateway) + '/v1';
    process.env.BAHULAM_GATEWAY_TOKEN = 'hosted-gateway-token';

    const approved = ['plugin.demo-pg.read_catalog'];
    const compiled = await compilePluginAgent({ pluginName: 'demo-pg', approvedIds: approved });
    assert.ok(compiled.artifact.startsWith(path.join(home, 'factory', 'compiled', 'plugin', 'demo-pg') + path.sep));
    assert.equal(compiled.agentId, 'plugin.demo-pg.pg-specialist');

    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);

    const server = await runA2AServer({
        agentSpec: compiled.artifact,
        approvedTools: approved,
        local: false,
        host: '127.0.0.1',
        port,
        emit() {},
        preflightTool: async (_pin, args) => args.connection_slug === 'blocked-db'
            ? { allowed: false, reason: 'Blocked by tenant DAP policy' }
            : { allowed: true },
    });
    servers.push(server);

    const healthz = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(healthz.status, 'ok');
    assert.equal(healthz.definitionHash, compiled.definitionHash);

    const readyz = await (await fetch(`http://127.0.0.1:${port}/readyz`)).json();
    assert.equal(readyz.ready, true);
    assert.equal(readyz.draining, false);

    const endpoint = `http://127.0.0.1:${port}/.well-known/agent-card.json`;
    const card = await (await fetch(endpoint)).json();
    assert.equal(card.name, 'Demo PG Specialist');
    assert.deepEqual(card.skills.map(s => s.id), ['postgres.catalog-inspect']);
    assert.ok(card.capabilities.extensions.includes('bahulam:agent-spec-sha256:' + compiled.definitionHash));

    const [{ ClientFactory, ClientFactoryOptions }, { Message, Role }] = await Promise.all([
        import('@a2a-js/sdk/client'),
        import('@a2a-js/sdk'),
    ]);
    const client = await new ClientFactory(ClientFactoryOptions.default)
        .createFromUrl(`http://127.0.0.1:${port}`, '/.well-known/agent-card.json');
    const sendHosted = async text => {
        const parts = [];
        for await (const resp of client.sendMessageStream({
            message: Message.fromJSON({
                messageId: crypto.randomUUID(),
                role: Role.ROLE_USER,
                parts: [{ text }],
                metadata: {},
            }),
        })) {
            const p = resp?.payload;
            if (p?.$case === 'artifactUpdate') {
                for (const part of p.value?.artifact?.parts || []) {
                    if (part.content?.$case === 'text') parts.push(part.content.value);
                }
            }
        }
        return parts.join('\n');
    };

    const okOut = await sendHosted('Inspect pg-finance-onprem');
    assert.match(okOut, /PostgreSQL 16/);
    assert.match(okOut, /row_data_read.*false/);

    const blockedOut = await sendHosted('Inspect blocked-db');
    assert.match(blockedOut, /Blocked by tenant DAP policy/);
});

test('hosted substrate=backend enforces product-agnostic bridgeToken on non-loopback and authenticates /_bahulam/spec + /_bahulam/tools/execute', async t => {
    const keys = ['BAHULAM_HOME', 'BAHULAM_BRIDGE_TOKEN'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'bahulam-bridge-auth-')));
    const home = path.join(fixture, 'home');
    const pluginDir = path.join(home, 'plugins', 'demo-bridge');
    const servers = [];
    t.after(async () => {
        for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(fixture, { recursive: true, force: true });
    });

    await fs.mkdir(path.join(pluginDir, 'agents', 'prompts'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'tools'), { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'plugin.yaml'), [
        'apiVersion: bahulam.plugin/1',
        'kind: Plugin',
        'metadata: { name: demo-bridge, version: 0.1.0 }',
        'config:',
        '  tools:',
        '    - name: ping',
        '      description: Ping target',
        '      tool: ./tools/ping.mjs',
        '      parameters:',
        '        type: object',
        '        properties: { target: { type: string } }',
        '        required: [target]',
    ].join('\n'));
    await fs.writeFile(path.join(pluginDir, 'tools', 'ping.mjs'),
        "export function call({ target }) { return { success: true, output: { pong: target } }; }\n");
    await fs.writeFile(path.join(pluginDir, 'agents', 'prompts', 'ping.md'), 'Ping targets.\n');
    await fs.writeFile(path.join(pluginDir, 'agents', 'ping-worker.yaml'), [
        'apiVersion: agents.bahulam.ai/v1',
        'kind: Agent',
        'metadata: { id: plugin.demo-bridge.ping-worker, version: 1, name: Ping Worker }',
        'spec:',
        '  role: worker',
        '  instructions: ./prompts/ping.md',
        '  model: { policy: platform-default, route: platform }',
        '  skills: [{ id: bridge.ping, name: Ping }]',
        '  tools: { allow: [plugin.demo-bridge.ping] }',
        '  execution: { kind: a2a, access: read-only }',
        '  limits: { max_turns: 4, timeout_seconds: 30 }',
        '  runtime: { capabilities: [streaming, a2a] }',
    ].join('\n'));

    process.env.BAHULAM_HOME = home;
    delete process.env.BAHULAM_BRIDGE_TOKEN;
    const approved = ['plugin.demo-bridge.ping'];
    const compiled = await compilePluginAgent({ pluginName: 'demo-bridge', approvedIds: approved });

    // 1. Non-loopback substrate=backend without bridgeToken fails closed
    await assert.rejects(
        runA2AServer({ agentSpec: compiled.artifact, approvedTools: approved, local: false, host: '0.0.0.0', port: 0, substrate: 'backend', emit() {} }),
        /requires a bridge token/i,
    );

    // 2. Short bridgeToken fails closed
    await assert.rejects(
        runA2AServer({ agentSpec: compiled.artifact, approvedTools: approved, local: false, host: '127.0.0.1', port: 0, substrate: 'backend', bridgeToken: 'too-short', emit() {} }),
        /at least 32 characters/i,
    );

    // 3. Hosted substrate=backend with valid 32+ char bridgeToken authenticates /_bahulam/spec and /_bahulam/tools/execute
    const token = 'a'.repeat(48);
    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);
    const server = await runA2AServer({
        agentSpec: compiled.artifact,
        approvedTools: approved,
        local: false,
        host: '127.0.0.1',
        port,
        substrate: 'backend',
        bridgeToken: token,
        emit() {},
    });
    servers.push(server);

    // Unauthenticated requests rejected with 401
    assert.equal((await fetch(`http://127.0.0.1:${port}/_bahulam/spec`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/_bahulam/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool_name: 'plugin__demo-bridge__ping', arguments: { target: 'db-1' } }),
    })).status, 401);

    // Authenticated via Authorization: Bearer
    const specResp = await fetch(`http://127.0.0.1:${port}/_bahulam/spec`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(specResp.status, 200);
    const specJson = await specResp.json();
    assert.equal(specJson.agentId, 'plugin.demo-bridge.ping-worker');
    assert.equal(specJson.definitionHash, compiled.definitionHash);

    // Authenticated via X-Bahulam-Bridge-Token
    const execResp = await fetch(`http://127.0.0.1:${port}/_bahulam/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bahulam-Bridge-Token': token },
        body: JSON.stringify({ tool_name: 'plugin__demo-bridge__ping', arguments: { target: 'db-1' } }),
    });
    assert.equal(execResp.status, 200);
    const execJson = await execResp.json();
    assert.equal(execJson.success, true);
    assert.deepEqual(execJson.output, { pong: 'db-1' });
});
