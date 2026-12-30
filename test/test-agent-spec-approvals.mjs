import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents/registry.mjs';
import { AgentLoader } from '../src/agents/loader.mjs';
import { approveAgentSpec, approvedWorkbenchCandidate, auditAgentApprovals, loadApprovedInvocation, proposeAgentSpec } from '../src/agents/agent-spec-approvals.mjs';
import { compileInstalledAgent, loadCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { stageOrchestratorPackage } from '../src/plugins/orchestrator-package-drafts.mjs';
import { approvePluginInstall, auditPluginInstall, proposePluginInstall } from '../src/plugins/installation-approvals.mjs';
import { PluginRegistry } from '../src/plugins/registry.mjs';
import { runNode } from '../src/orchestration/node-runner.mjs';

async function profile(t) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-approvals-'));
    const oldHome = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = path.join(dir, 'home');
    t.after(async () => {
        if (oldHome === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = oldHome;
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    return dir;
}

test('existing agent invocation uses a reviewed spec and enforces scoped creation', async t => {
    const dir = await profile(t);
    const agents = path.join(dir, '.bahulam', 'agents');
    await fs.mkdir(agents, { recursive: true });
    const authored = path.join(agents, 'writer.yaml');
    const yaml = [
        'apiVersion: agents.bahulam.ai/v1', 'kind: Agent', 'metadata: { id: project.writer, version: 1, name: Writer }',
        'spec:', '  role: specialist', '  instructions: ./writer.prompt.md',
        '  model: { policy: platform-default, route: platform }',
        '  tools: { allow: [builtin.write_file] }', '  execution: { kind: local, root: ., access: read-write }',
        '  limits: { max_turns: 3, timeout_seconds: 30 }',
    ].join('\n');
    await fs.writeFile(authored, yaml);
    await fs.writeFile(path.join(agents, 'writer.prompt.md'), 'Approved fixture instructions.');
    const agent = new AgentLoader().load(dir).get('writer');
    assert.equal(agent.compiledDefinitionId, 'project.writer');
    await assert.rejects(loadApprovedInvocation({ cwd: dir, agent }), /no approved definition/);
    const candidate = await proposeAgentSpec({ cwd: dir, source: authored, toolIds: ['builtin.write_file'] });
    await assert.rejects(loadApprovedInvocation({ cwd: dir, agent }), /no approved definition/);
    await approveAgentSpec({ cwd: dir, hash: candidate.definitionHash });
    const { spec, executor } = await loadApprovedInvocation({ cwd: dir, agent });
    assert.equal(spec.prompt, 'Approved fixture instructions.');
    assert.equal((await executor.execute('builtin__write_file', { path: '../out.txt', content: 'outside' })).success, false);
    assert.equal((await executor.execute('builtin__write_file', { path: '.env', content: 'secret' })).success, false);
    const models = [];
    const gateway = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const request = JSON.parse(body);
        models.push(request);
        const last = request.messages.at(-1);
        const message = last.role === 'tool' ? { content: last.content } : {
            tool_calls: [{ id: 'write-fixture', type: 'function', function: {
                name: 'builtin__write_file', arguments: JSON.stringify({ path: 'created.txt', content: 'fixture' }),
            } }],
        };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    try {
        const events = [];
        for await (const event of runNode({ id: 'writer', type: 'agent' }, agent, 'Make the fixture.',
            { cwd: dir, gatewayUrl: 'http://127.0.0.1:' + gateway.address().port + '/v1', gatewayToken: 'fixture-token' })) {
            events.push(event);
        }
        assert.equal(await fs.readFile(path.join(dir, 'created.txt'), 'utf8'), 'fixture');
        assert.ok(events.some(event => event.type === 'tool_done' && event.data.definitionHash === candidate.definitionHash));
        assert.deepEqual(models[0].tools.map(tool => tool.function.name), ['builtin__write_file']);
        assert.equal((await executor.execute('builtin__write_file', { path: 'created.txt', content: 'replace' })).success, false);
    } finally { await new Promise(resolve => gateway.close(resolve)); }

    await fs.writeFile(authored, yaml.replace('kind: local', 'kind: a2a').replace('access: read-write', 'access: read-only')
        .replace('builtin.write_file', 'builtin.read_file'));
    const worker = await proposeAgentSpec({ cwd: dir, source: authored, toolIds: ['builtin.read_file'] });
    assert.equal(await approvedWorkbenchCandidate(dir), null);
    await approveAgentSpec({ cwd: dir, hash: worker.definitionHash });
    assert.equal((await approvedWorkbenchCandidate(dir)).definitionHash, worker.definitionHash);
    const audit = await auditAgentApprovals(dir);
    assert.deepEqual(audit.active.map(({ adapter, verified }) => [adapter, verified]), [['local', true], ['a2a', true]]);
});

test('plugin approval installs a verified package without importing its handler', async t => {
    const dir = await profile(t);
    const source = path.join(dir, 'source');
    await fs.mkdir(source);
    const manifest = { apiVersion: 'bahulam.plugin/1', kind: 'Plugin',
        metadata: { name: 'approval-fixture', version: '1.0.0', description: 'Staged approval test' },
        config: { tools: [{ name: 'fixture_hello', description: 'Fixture tool for testing', tool: './tool.mjs',
            parameters: { type: 'object', properties: {} } }],
            agents: [{ slug: 'fixture-agent', name: 'fixture-agent', tools: ['fixture_hello'], prompt: 'Fixture legacy prompt.' }] } };
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(source, 'tool.mjs'), 'throw new Error("fixture handler was imported");\nexport async function call() {}');
    const proposal = await proposePluginInstall(source);
    assert.equal(new PluginRegistry().scan().get('approval-fixture'), null);
    const staged = path.join(process.env.BAHULAM_HOME, 'factory', 'plugin-proposals', proposal.digest, 'package', 'tool.mjs');
    const content = await fs.readFile(staged);
    await fs.appendFile(staged, '\n// Changed after review');
    await assert.rejects(approvePluginInstall(proposal.digest), /changed after validation/);
    await fs.writeFile(staged, content);
    const installed = await approvePluginInstall(proposal.digest);
    const pluginRegistry = new PluginRegistry().scan();
    assert.equal(pluginRegistry.get('approval-fixture').config.tools[0].name, 'fixture_hello');
    const agent = createAgentRegistry({ cwd: dir, pluginRegistry, channel: 'workspace' })
        .listRunnables().find(candidate => candidate.slug === 'fixture-agent');
    assert.equal(agent.source_scope, 'plugin');
    assert.equal(await loadApprovedInvocation({ cwd: dir, agent }), null);
    await fs.writeFile(path.join(dir, 'instructions.md'), 'Approved plugin agent prompt.');
    await fs.writeFile(path.join(dir, 'plugin-agent.yaml'), [
        'apiVersion: agents.bahulam.ai/v1', 'kind: Agent',
        'metadata: { id: plugin.approval-fixture.fixture-agent, version: 1, name: Fixture }',
        'spec:', '  role: specialist', '  instructions: ./instructions.md',
        '  model: { policy: platform-default, route: platform }',
        '  tools: { allow: [plugin.approval-fixture.fixture_hello] }',
        '  execution: { kind: plugin, root: ., access: read-only }',
        '  limits: { max_turns: 3, timeout_seconds: 30 }',
    ].join('\n'));
    const review = await proposeAgentSpec({ cwd: dir, source: 'plugin-agent.yaml', toolIds: ['plugin.approval-fixture.fixture_hello'] });
    await approveAgentSpec({ cwd: dir, hash: review.definitionHash });
    const runtime = await loadApprovedInvocation({ cwd: dir, agent });
    assert.equal(runtime.spec.prompt, 'Approved plugin agent prompt.');
    await fs.appendFile(path.join(installed.installation, 'tool.mjs'), '\n// Changed after install');
    await assert.rejects(loadApprovedInvocation({ cwd: dir, agent }), /differs from the approved package/);
});


test('orchestrator package stays inert until installation and only an approved AgentSpec can bind it', async t => {
    const cwd = await profile(t);
    const draft = await stageOrchestratorPackage({
        name: 'draft-fixture', version: '1.0.0', tool: 'fixture_reply', description: 'Return a test greeting',
        parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
        source: 'export function call({ name }) { return { success: true, output: "Hello, " + name }; }',
    }, { taskId: 'authoring-fixture', signal: new AbortController().signal });
    assert.equal((await auditPluginInstall(draft.digest)).approval, null);
    const tool = 'plugin.draft-fixture.fixture_reply';
    await fs.writeFile(path.join(cwd, 'agent.yaml'), JSON.stringify({
        apiVersion: 'agents.bahulam.ai/v1', kind: 'Agent',
        metadata: { id: 'project.test-worker', version: 1, name: 'Test Worker' },
        spec: { role: 'coding', instructions: './worker.md', model: { policy: 'platform-default', route: 'platform' },
            tools: { allow: [tool] }, execution: { kind: 'a2a', root: '.', access: 'read-only' },
            limits: { max_turns: 3, timeout_seconds: 30 } },
    }));
    await fs.writeFile(path.join(cwd, 'worker.md'), 'Call the approved tool.');
    const compile = ids => compileInstalledAgent({ cwd, source: 'agent.yaml', approvedIds: ids });
    await assert.rejects(compile([tool]), /no registered provider/);
    const installed = await approvePluginInstall(draft.digest);
    assert.equal(new PluginRegistry().scan().get('draft-fixture'), null);
    const audit = await auditPluginInstall(draft.digest);
    assert.equal(audit.proposal.authoring.taskId, 'authoring-fixture');
    assert.ok(audit.approval.approvedBy && audit.approval.installedAt && audit.verified);
    await assert.rejects(compile([]), /no registered provider/);
    const { artifact } = await compile([tool]);
    const { executor } = await loadCompiledAgent({ artifact, approvedIds: [tool], cwd });
    const output = await executor.execute('plugin__draft-fixture__fixture_reply', { name: 'Sunitha' });
    assert.equal(output.output, 'Hello, Sunitha');
    assert.equal(output.pluginPackageHash, draft.digest);
    await fs.appendFile(path.join(installed.installation, 'tool.mjs'), '\n// drift');
    const rejected = await executor.execute('plugin__draft-fixture__fixture_reply', { name: 'Sunitha' });
    assert.equal(rejected.success, false);
    assert.match(rejected.output, /Plugin files changed after startup/);
});
