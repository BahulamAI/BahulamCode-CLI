import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileInstalledAgent, loadCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { previewLegacyMigration } from '../src/agents/agent-spec-sources.mjs';

test('migrated repository worker keeps its instructions and enforces the approved tool contract', async t => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-repo-worker-'));
    const repo = path.join(fixture, 'repo');
    const home = path.join(fixture, 'home');
    const original = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = home;
    t.after(async () => {
        if (original === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = original;
        await fs.rm(fixture, { recursive: true, force: true });
    });
    await fs.mkdir(repo);
    await fs.mkdir(path.join(home, 'factory'), { recursive: true });
    const composeFile = path.join(fixture, 'compose.yml');
    await fs.writeFile(composeFile, 'services: {}\n');
    await fs.writeFile(path.join(home, 'factory', 'compiled-shell.json'), JSON.stringify({ composeFile }));

    const mappings = new Map([
        ['read_file', 'builtin.read_file'], ['write_file', 'builtin.repo_write_file'],
        ['list_files', 'builtin.list_files'], ['search_code', 'builtin.search_code'],
        ['run_command', 'builtin.shell'], ['RemoteTrigger', 'builtin.remote_trigger'],
    ]);
    const approvedIds = [...mappings.values()];
    const legacy = path.join(repo, 'worker.json');
    const prompt = 'Use RemoteTrigger with the registered Agent Card URL and return repository evidence.';
    await fs.writeFile(legacy, JSON.stringify({ name: 'worker', role: 'coding', prompt, tools: [...mappings.keys()],
        capabilities: ['repository.inspect', 'repository.change'], can_delegate: true }));
    const preview = await previewLegacyMigration({ source: legacy, scope: 'project', toolMap: mappings,
        timeout: 60, maxTurns: 5, access: 'read-write' });
    assert.deepEqual(preview.needsManualReview, []);
    await fs.writeFile(path.join(repo, 'worker.yaml'), preview.yaml);
    await fs.writeFile(path.join(repo, 'worker.prompt.md'), preview.instructions);
    const compile = ids => compileInstalledAgent({ cwd: repo, source: 'worker.yaml', approvedIds: ids, dryRun: true });
    await assert.rejects(compile(approvedIds.filter(id => id !== 'builtin.shell')), /no registered provider/);

    const candidate = await compile(approvedIds);
    const load = () => loadCompiledAgent({ cwd: repo, json: candidate.json, approvedIds });
    const { spec, executor } = await load();
    assert.equal(spec.prompt.trim(), prompt);
    assert.equal(spec.execution.access, 'read-write');
    assert.equal(spec.delegation.allowed, true);
    assert.deepEqual(spec.skills.map(skill => skill.id).sort(), ['repository.change', 'repository.inspect']);
    assert.equal(executor.listPluginToolSchemas().length, 6);
    const execute = (name, args, task) => executor.execute(name, args, task);
    const write = (file, content) => execute('builtin__repo_write_file', { path: file, content });
    assert.equal((await write('new/proof.txt', 'old')).success, true);
    assert.equal((await write('new/proof.txt', 'updated')).success, true);
    assert.equal(await fs.readFile(path.join(repo, 'new/proof.txt'), 'utf8'), 'updated');
    for (const forbidden of ['../outside.txt', '.bahulam/proof.txt', '.env.local']) {
        assert.equal((await write(forbidden, 'denied')).success, false);
    }
    await assert.rejects(fs.stat(path.join(fixture, 'outside.txt')), { code: 'ENOENT' });
    assert.equal((await execute('builtin__shell', { command: 'printf fixture' })).success, false);
    assert.equal((await execute('RemoteTrigger', { endpoint: 'http://127.0.0.1:1', task: 'fixture', protocol: 'http' })).success, false);
    const peerCall = { endpoint: 'http://127.0.0.1:8819/.well-known/agent-card.json', task: 'fixture', protocol: 'a2a' };
    assert.equal((await execute('RemoteTrigger', peerCall)).success, false);
    assert.equal((await execute('RemoteTrigger', peerCall, {
        delegate(args) { assert.deepEqual(args, peerCall); return { success: true, output: 'fixture' }; },
    })).toolId, 'builtin.remote_trigger');

    await fs.appendFile(composeFile, '# changed\n');
    await assert.rejects(load(), /differs from compiled binding/);
    const result = await execute('builtin__shell', { command: 'printf fixture' }, { signal: new AbortController().signal });
    assert.match(result.output, /Compose changed after worker startup/);
});
