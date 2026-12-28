import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileInstalledAgent, loadCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { parseAgentDefinition } from '../src/agents/parser.mjs';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { ensureWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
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
    const fixture = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-compiled-worker-'));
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
    const toolResults = [];
    const gateway = createServer(async (req, res) => {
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
    process.env.B0_TOKEN = 'fixture-gateway-token';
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
    assert.match(await send('Run the denial check.'), /not allowed for agent 'My Greeter'/);
    assert.equal(toolResults.length, 2);
    assert.ok(modelOffers.every(offer => offer.length === 1 && offer[0] === toolName));

    const events = readRecentRunEvents();
    assert.ok(events.some(event => event.kind === 'tool.finished' && event.success && event.toolId === approvedIds[0]
        && event.agentId === compiled.agentId && event.definitionHash === compiled.definitionHash));
    assert.ok(events.some(event => event.kind === 'tool.finished' && event.success === false && event.tool === denialTool));

    const spec = JSON.parse(await fs.readFile(compiled.artifact, 'utf8'));
    await fs.appendFile(path.join(plugin, spec.tools.bindings[0].implementation), '\n// local fixture drift\n');
    await assert.rejects(loadCompiledAgent({ artifact: compiled.artifact, approvedIds, cwd: repo }), /differs from compiled binding/);
});
