import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverAgentSources, resolveAgentSources, previewLegacyMigration, stageLegacyMigration } from '../src/agents/agent-spec-sources.mjs';

test('legacy preview preserves instructions and a staged draft leaves the source unchanged', async t => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'agent-source-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'project');
    const home = path.join(dir, 'home');
    const agents = path.join(root, '.bahulam', 'agents');
    await fs.mkdir(agents, { recursive: true });
    const source = path.join(agents, 'greeter.json');
    const legacy = { name: 'greeter', tools: ['hello'], prompt: 'Use hello.\n', maxTurns: 3 };
    await fs.writeFile(source, JSON.stringify(legacy));
    const options = { source, scope: 'project', toolMap: new Map([['hello', 'plugin.hello-world.hello']]),
        timeout: 60, maxTurns: 7, access: 'read-only' };
    const preview = await previewLegacyMigration(options);
    assert.equal(preview.instructions, legacy.prompt);
    assert.match(preview.yaml, /max_turns: 3/);
    assert.match(preview.yaml, /plugin.hello-world.hello/);
    const [legacyRecord] = await discoverAgentSources({ project: root, home });
    assert.equal(legacyRecord.id, preview.id);
    assert.equal(legacyRecord.format, 'legacy-json');
    const staged = await stageLegacyMigration(preview, home);
    assert.equal(await fs.readFile(source, 'utf8'), JSON.stringify(legacy));
    assert.equal(await fs.readFile(path.join(staged, 'greeter.prompt.md'), 'utf8'), legacy.prompt);
    await assert.rejects(stageLegacyMigration(preview, home), { code: 'EEXIST' });
    await fs.copyFile(path.join(staged, 'greeter.yaml'), path.join(agents, 'greeter.yaml'));
    await assert.rejects(discoverAgentSources({ project: root, home }), /greeter.json and .*greeter.yaml/);
    await fs.writeFile(source, JSON.stringify({ ...legacy, hooks: { start: [] } }));
    await assert.rejects(stageLegacyMigration(await previewLegacyMigration(options), home), /unsupported legacy fields.*hooks/);
    await assert.rejects(previewLegacyMigration({ ...options, toolMap: new Map() }), /Map legacy tool hello/);
    const markdown = path.join(dir, 'sample.md');
    await fs.writeFile(markdown, '---\nname: sample\ntools: [hello]\n---\nKeep the exact prompt.\n');
    assert.equal((await previewLegacyMigration({ ...options, source: markdown })).instructions, 'Keep the exact prompt.\n');
});

test('source resolution is stable and requires an exact cross-scope override', () => {
    const lower = { source: '/global/a.yaml', scope: 'global', id: 'example.agent', version: 2, aliases: ['example'] };
    const higher = { source: '/project/a.yaml', scope: 'project', id: lower.id, version: 1, aliases: [] };
    assert.throws(() => resolveAgentSources([higher, lower]), /Cross-scope identity/);
    const choice = { ...higher, overrides: [{ scope: lower.scope, id: lower.id, version: 2 }] };
    const resolved = resolveAgentSources([choice, lower]);
    assert.deepEqual(resolved, resolveAgentSources([lower, choice]));
    assert.deepEqual(resolved.map(row => row.selected), [false, true]);
    assert.throws(() => resolveAgentSources([lower, { ...choice, overrides: [{ ...choice.overrides[0], version: 1 }] }]), /Invalid override/);
});
